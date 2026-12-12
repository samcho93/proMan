#!/usr/bin/env node
// ───────────────────────────────────────────────────────────────
// Claude 브리지: Cloudflare에서 돌아가는 프로젝트 갤러리 서버와
// 이 컴퓨터의 Claude CLI(claude)를 연결합니다.
//   - 서버에서 분석 작업을 받아와 claude -p 로 분석하고 결과를 올립니다.
//   - GitHub 한도 초과로 서버가 못 가져온 README도 이 컴퓨터에서 대신 가져옵니다.
// 실행:  node bridge/bridge.js            (처음 실행 시 서버 주소·토큰을 물어보고 저장)
//        node bridge/bridge.js --server https://... --token pmb_...
//        node bridge/bridge.js --config bridge/config-proman2.json   (다른 사이트용 설정 파일, 동시에 여러 개 실행 가능)
// ───────────────────────────────────────────────────────────────
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseGithubUrl, collectRepoData, GithubError } from '../worker/src/github.js';

const VERSION = '2.2.0';
const DIR = path.dirname(fileURLToPath(import.meta.url));
function argv(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const CONFIG_FILE = argv('config') ? path.resolve(argv('config')) : path.join(DIR, 'config.json');
const WORK_DIR = path.join(os.tmpdir(), 'proman-claude-work'); // 빈 작업 폴더 (CLI가 파일을 건드리지 않도록)
fs.mkdirSync(WORK_DIR, { recursive: true });

const IDLE_MS = 5000;
const SAFE = /^[A-Za-z0-9._\-[\]:\\/ ]+$/;

// ── 설정 ──
function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    return {};
  }
}
async function resolveConfig() {
  const saved = loadConfig();
  const cfg = {
    server: arg('server') || process.env.PROMAN_SERVER || saved.server,
    token: arg('token') || process.env.PROMAN_BRIDGE_TOKEN || saved.token,
    claude: arg('claude') || process.env.PROMAN_CLAUDE || saved.claude || 'claude',
    githubToken: process.env.GITHUB_TOKEN || saved.githubToken || '',
  };
  // 저장된 설정이 없을 때나 직접 입력받았을 때만 config.json에 저장한다
  // (--server/--token 으로 다른 서버에 잠깐 붙여도 저장된 설정을 덮어쓰지 않도록)
  let save = !fs.existsSync(CONFIG_FILE);
  if (!cfg.server || !cfg.token) {
    save = true;
    if (!process.stdin.isTTY) {
      console.error('서버 주소와 브리지 토큰이 필요합니다: --server <주소> --token <토큰>');
      process.exit(1);
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    console.log('\n처음 실행입니다. 관리자 페이지 > [Claude 브리지] 에 표시된 값을 입력하세요.');
    cfg.server = (await rl.question(`서버 주소 ${cfg.server ? `[${cfg.server}]` : '(예: https://proman.xxx.workers.dev)'}: `)).trim() || cfg.server;
    cfg.token = (await rl.question('브리지 토큰 (pmb_로 시작): ')).trim() || cfg.token;
    rl.close();
  }
  cfg.server = String(cfg.server || '').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(cfg.server) || !cfg.token) {
    console.error('서버 주소 또는 토큰이 올바르지 않습니다.');
    process.exit(1);
  }
  if (!SAFE.test(cfg.claude)) cfg.claude = 'claude';
  if (save) fs.writeFileSync(CONFIG_FILE, JSON.stringify({ server: cfg.server, token: cfg.token, claude: cfg.claude, githubToken: saved.githubToken }, null, 2));
  return cfg;
}

// ── Claude CLI 실행 ──
function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  else child.kill('SIGKILL');
}
function runCli(cfg, args, input, timeoutMs) {
  return new Promise((resolve, reject) => {
    const cmd = cfg.claude.includes(' ') ? `"${cfg.claude}"` : cfg.claude;
    let child;
    try {
      // 모든 인자는 고정값 또는 검증된 값 → Windows의 claude.cmd 실행을 위해 shell 사용
      child = spawn([cmd, ...args].join(' '), { shell: true, cwd: WORK_DIR, windowsHide: true, env: process.env });
    } catch (e) {
      return reject(e);
    }
    let out = '';
    let err = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      killTree(child);
      reject(new Error(`시간 초과 (${Math.round(timeoutMs / 1000)}초)`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code === 0 && out.trim()) resolve(out.trim());
      else reject(new Error((err || out || `종료 코드 ${code}`).trim().slice(0, 500)));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '', 'utf8');
  });
}

const claudeState = { claudeAvailable: false, claudeVersion: '', claudeError: '' };
async function checkClaude(cfg) {
  try {
    const v = await runCli(cfg, ['--version'], null, 30000);
    Object.assign(claudeState, { claudeAvailable: true, claudeVersion: v.split('\n')[0].trim(), claudeError: '' });
  } catch (e) {
    Object.assign(claudeState, { claudeAvailable: false, claudeVersion: '', claudeError: 'Claude CLI 실행 실패: ' + e.message });
  }
  return claudeState;
}

function claudeArgs(model) {
  const a = ['-p', '--output-format', 'text'];
  if (model && /^[A-Za-z0-9._\-[\]]{1,60}$/.test(model)) a.push('--model', model);
  return a;
}

// ── 서버 통신 ──
async function call(cfg, pathname, payload) {
  const res = await fetch(cfg.server + pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.token}` },
    body: JSON.stringify(payload ?? {}),
    signal: AbortSignal.timeout(30000),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  if (!res.ok) {
    const e = new Error((data && data.error) || `서버 응답 오류 (${res.status})`);
    e.status = res.status;
    throw e;
  }
  return data;
}

const hello = () => ({ host: os.hostname(), version: VERSION, ...claudeState });
const ts = () => new Date().toLocaleTimeString('ko-KR', { hour12: false });
const log = (...a) => console.log(`[${ts()}]`, ...a);

async function fetchRepo(cfg, job) {
  const parsed = parseGithubUrl(job.url);
  try {
    const data = await collectRepoData(parsed, { token: cfg.githubToken });
    return call(cfg, '/api/bridge/repo-data', { id: job.id, data });
  } catch (e) {
    if (e instanceof GithubError && (e.status === 404 || e.status === 400)) {
      return call(cfg, '/api/bridge/repo-data', { id: job.id, notFound: true, error: e.message });
    }
    throw e;
  }
}

async function handle(cfg, job) {
  if (job.type === 'test') {
    log('연결 테스트 요청 수신 → Claude에게 질문 중…');
    const t0 = Date.now();
    try {
      const out = await runCli(cfg, claudeArgs(job.model), job.prompt, 120000);
      await call(cfg, '/api/bridge/result', { type: 'test', id: job.id, ok: true, output: out, ms: Date.now() - t0 });
      log('연결 테스트 성공:', out.slice(0, 60));
    } catch (e) {
      await call(cfg, '/api/bridge/result', { type: 'test', id: job.id, ok: false, error: e.message, ms: Date.now() - t0 });
      log('연결 테스트 실패:', e.message);
    }
    return;
  }

  if (job.type === 'fetch') {
    log(`#${job.id} GitHub 정보 가져오는 중… ${job.url}`);
    await fetchRepo(cfg, job);
    return;
  }

  if (job.type === 'analyze') {
    let prompt = job.prompt;
    if (job.needsFetch) {
      log(`#${job.id} GitHub 정보를 먼저 가져옵니다… ${job.url}`);
      try {
        prompt = (await fetchRepo(cfg, job)).prompt;
      } catch (e) {
        log(`#${job.id} GitHub 정보 수집 실패(${e.message}) → 등록 정보만으로 분석`);
      }
    }
    if (!prompt) {
      await call(cfg, '/api/bridge/result', { id: job.id, ok: false, error: '분석 자료를 준비하지 못했습니다.' });
      return;
    }
    log(`#${job.id} 분석 시작 (${job.url})`);
    const t0 = Date.now();
    try {
      const out = await runCli(cfg, claudeArgs(job.model), prompt, 300000);
      await call(cfg, '/api/bridge/result', { id: job.id, ok: true, output: out, ms: Date.now() - t0 });
      log(`#${job.id} 분석 완료 (${Math.round((Date.now() - t0) / 1000)}초)`);
    } catch (e) {
      await call(cfg, '/api/bridge/result', { id: job.id, ok: false, error: e.message });
      log(`#${job.id} 분석 실패: ${e.message}`);
    }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log(`\n=== 프로젝트 갤러리 Claude 브리지 v${VERSION} ===`);
  const cfg = await resolveConfig();
  console.log(`서버: ${cfg.server}`);
  console.log(`설정 파일: ${CONFIG_FILE}`);
  await checkClaude(cfg);
  console.log(claudeState.claudeAvailable ? `Claude CLI: ${claudeState.claudeVersion}` : `⚠ ${claudeState.claudeError}\n  (claude 설치·로그인 후 자동으로 다시 확인합니다)`);
  console.log('종료하려면 Ctrl+C\n');

  let stopping = false;
  const stop = async () => {
    if (stopping) process.exit(0);
    stopping = true;
    log('브리지를 종료합니다…');
    try {
      await call(cfg, '/api/bridge/bye', hello());
    } catch {}
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  let connected = false;
  let failCount = 0;
  let lastClaudeCheck = Date.now();

  while (!stopping) {
    if (!claudeState.claudeAvailable && Date.now() - lastClaudeCheck > 60000) {
      lastClaudeCheck = Date.now();
      await checkClaude(cfg);
      if (claudeState.claudeAvailable) log('Claude CLI 연결됨:', claudeState.claudeVersion);
    }
    try {
      const { job } = await call(cfg, '/api/bridge/claim', hello());
      if (!connected) {
        log('✅ 서버에 연결되었습니다. 작업을 기다리는 중…');
        connected = true;
      }
      failCount = 0;
      if (job) {
        await handle(cfg, job);
        continue; // 다음 작업 바로 확인
      }
    } catch (e) {
      failCount++;
      if (e.status === 401) {
        log('❌ ' + e.message);
        log(`   토큰을 다시 입력하려면 ${CONFIG_FILE} 파일을 지우고 다시 실행하세요.`);
        process.exit(1);
      }
      if (connected || failCount === 1) log('⚠ 서버에 연결할 수 없습니다:', e.message, '— 다시 시도합니다.');
      connected = false;
    }
    await sleep(failCount ? Math.min(60000, IDLE_MS * 2 ** Math.min(failCount, 4)) : IDLE_MS);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
