import express from 'express';
import os from 'node:os';
import path from 'node:path';
import { db, ROOT, getSetting, setSetting, now } from './db.js';
import { parseGithubUrl, collectRepoData, GithubError } from './github.js';
import { analyzer } from './analyzer.js';
import {
  hashPassword,
  verifyPassword,
  createSession,
  checkSession,
  dropSession,
  dropAllSessions,
  rateLimit,
} from './auth.js';

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const VERSION = '1.0.0';

// 관리자 비밀번호 기본값 1234
if (!getSetting('admin_pw')) setSetting('admin_pw', hashPassword('1234'));
if (getSetting('auto_analyze') == null) setSetting('auto_analyze', '1');

const app = express();
app.set('trust proxy', 'loopback'); // 터널(cloudflared 등) 뒤에서도 실제 IP 사용
app.disable('x-powered-by');

// CORS: GitHub Pages(다른 출처)에서 이 서버 API를 호출할 수 있도록 허용
app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.set('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: '100kb' }));

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const fail = (res, status, message) => res.status(status).json({ error: message });

function isAdmin(req) {
  const h = req.get('Authorization') || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  return checkSession(token);
}
function requireAdmin(req, res, next) {
  if (!isAdmin(req)) return fail(res, 401, '관리자 로그인이 필요합니다.');
  next();
}

function toProject(r, full = false) {
  const p = {
    id: r.id,
    cohortYear: r.cohort_year,
    cohortTerm: r.cohort_term,
    name: r.name,
    url: r.url,
    urlType: r.url_type,
    owner: r.owner,
    repo: r.repo,
    repoUrl: r.owner && r.repo ? `https://github.com/${r.owner}/${r.repo}` : null,
    pagesUrl: r.pages_url,
    field: r.field,
    summary: r.summary,
    title: r.title,
    repoDesc: r.repo_desc,
    language: r.language,
    topics: JSON.parse(r.topics || '[]'),
    stars: r.stars,
    aiOneliner: r.ai_oneliner,
    analysisStatus: r.analysis_status,
    analyzedAt: r.analyzed_at,
    fetchError: r.fetch_error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
  if (full) {
    p.readme = r.readme;
    p.readmePath = r.readme_path;
    p.readmeBranch = r.readme_branch;
    p.analysis = r.analysis;
    p.analysisError = r.analysis_error;
    p.fetchedAt = r.fetched_at;
  }
  return p;
}

function str(v, max) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function validateInput(body, { requirePassword }) {
  const cohortYear = Number(body.cohortYear);
  const cohortTerm = Number(body.cohortTerm);
  const name = str(body.name, 30);
  const field = str(body.field, 30);
  const summary = str(body.summary, 500);
  const url = str(body.url, 300);
  const password = typeof body.password === 'string' ? body.password : '';
  if (!Number.isInteger(cohortYear) || cohortYear < 2000 || cohortYear > 2100) return { error: '기수(년도)를 선택하세요.' };
  if (cohortTerm !== 1 && cohortTerm !== 2) return { error: '기수(1기/2기)를 선택하세요.' };
  if (!name) return { error: '등록명(이름 또는 별명)을 입력하세요.' };
  if (!url) return { error: '깃허브 주소를 입력하세요.' };
  const parsed = parseGithubUrl(url);
  if (!parsed)
    return { error: '깃허브 저장소(https://github.com/아이디/저장소) 또는 깃허브 페이지(https://아이디.github.io/...) 주소만 등록할 수 있습니다.' };
  if (!field) return { error: '분야를 입력하세요.' };
  if (!summary) return { error: '요약을 입력하세요.' };
  if (requirePassword || password) {
    if (password.length < 4 || password.length > 64) return { error: '비밀번호는 4~64자로 입력하세요.' };
  }
  return { cohortYear, cohortTerm, name, field, summary, parsed, password };
}

function applyRepoData(id, data) {
  db.prepare(
    `UPDATE projects SET owner=?, repo=?, pages_url=?, title=?, repo_desc=?, language=?, topics=?, stars=?,
     readme=?, readme_path=?, readme_branch=?, tree_text=?, page_text=?, fetch_error=?, fetched_at=? WHERE id=?`
  ).run(
    data.owner,
    data.repo,
    data.pagesUrl,
    data.title,
    data.repoDesc,
    data.language,
    JSON.stringify(data.topics || []),
    data.stars || 0,
    data.readme,
    data.readmePath,
    data.readmeBranch,
    data.treeText,
    data.pageText,
    data.errors.length ? data.errors.join(' / ') : null,
    now(),
    id
  );
}

function afterContentChange(id) {
  if (analyzer.autoEnabled()) analyzer.enqueue(id);
  else db.prepare("UPDATE projects SET analysis_status = 'none' WHERE id = ? AND analysis_status != 'done'").run(id);
}

// ───────────────── 공개 API ─────────────────
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    version: VERSION,
    time: now(),
    claude: { available: analyzer.claude.available, version: analyzer.claude.version },
    autoAnalyze: analyzer.autoEnabled(),
  });
});

app.get('/api/projects', (req, res) => {
  const rows = db.prepare('SELECT * FROM projects ORDER BY id DESC').all();
  res.json({ projects: rows.map((r) => toProject(r)) });
});

app.get('/api/projects/:id', (req, res) => {
  const r = db.prepare('SELECT * FROM projects WHERE id = ?').get(Number(req.params.id));
  if (!r) return fail(res, 404, '프로젝트를 찾을 수 없습니다.');
  res.json({ project: toProject(r, true), queuePosition: analyzer.queue.indexOf(r.id) });
});

app.post(
  '/api/projects',
  wrap(async (req, res) => {
    if (!rateLimit('reg:' + req.ip, 10, 10 * 60 * 1000)) return fail(res, 429, '등록 요청이 너무 많습니다. 잠시 후 다시 시도하세요.');
    const v = validateInput(req.body || {}, { requirePassword: true });
    if (v.error) return fail(res, 400, v.error);

    const dup = db
      .prepare('SELECT id FROM projects WHERE lower(url) = lower(?) AND cohort_year = ? AND cohort_term = ?')
      .get(v.parsed.url, v.cohortYear, v.cohortTerm);
    if (dup) return fail(res, 409, '같은 기수에 이미 등록된 주소입니다.');

    const data = await collectRepoData(v.parsed); // 저장소가 없으면 오류
    const t = now();
    const info = db
      .prepare(
        `INSERT INTO projects (cohort_year, cohort_term, name, url, url_type, field, summary, pw_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(v.cohortYear, v.cohortTerm, v.name, v.parsed.url, v.parsed.type, v.field, v.summary, hashPassword(v.password), t, t);
    const id = Number(info.lastInsertRowid);
    applyRepoData(id, data);
    afterContentChange(id);
    console.log(`[등록] #${id} ${v.name} ${v.parsed.url}`);
    const r = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
    res.status(201).json({ project: toProject(r, true) });
  })
);

function authorizeProject(req, row) {
  if (isAdmin(req)) return true;
  const pw = req.body?.password ?? req.body?.currentPassword;
  return verifyPassword(typeof pw === 'string' ? pw : '', row.pw_hash);
}

app.post('/api/projects/:id/verify', (req, res) => {
  if (!rateLimit('pw:' + req.ip, 20, 10 * 60 * 1000)) return fail(res, 429, '시도가 너무 많습니다. 잠시 후 다시 시도하세요.');
  const r = db.prepare('SELECT * FROM projects WHERE id = ?').get(Number(req.params.id));
  if (!r) return fail(res, 404, '프로젝트를 찾을 수 없습니다.');
  if (!authorizeProject(req, r)) return fail(res, 403, '비밀번호가 일치하지 않습니다.');
  res.json({ ok: true });
});

app.put(
  '/api/projects/:id',
  wrap(async (req, res) => {
    if (!rateLimit('pw:' + req.ip, 20, 10 * 60 * 1000)) return fail(res, 429, '시도가 너무 많습니다. 잠시 후 다시 시도하세요.');
    const id = Number(req.params.id);
    const r = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
    if (!r) return fail(res, 404, '프로젝트를 찾을 수 없습니다.');
    if (!isAdmin(req) && !verifyPassword(String(req.body?.currentPassword || ''), r.pw_hash))
      return fail(res, 403, '비밀번호가 일치하지 않습니다.');

    const body = { ...req.body, password: req.body?.newPassword || '' };
    const v = validateInput(body, { requirePassword: false });
    if (v.error) return fail(res, 400, v.error);

    const urlChanged = v.parsed.url.toLowerCase() !== r.url.toLowerCase();
    let data = null;
    if (urlChanged) data = await collectRepoData(v.parsed);

    db.prepare(
      `UPDATE projects SET cohort_year=?, cohort_term=?, name=?, url=?, url_type=?, field=?, summary=?, pw_hash=?, updated_at=? WHERE id=?`
    ).run(
      v.cohortYear,
      v.cohortTerm,
      v.name,
      v.parsed.url,
      v.parsed.type,
      v.field,
      v.summary,
      v.password ? hashPassword(v.password) : r.pw_hash,
      now(),
      id
    );
    if (data) applyRepoData(id, data);
    if (urlChanged || v.summary !== r.summary || v.field !== r.field) afterContentChange(id);
    res.json({ project: toProject(db.prepare('SELECT * FROM projects WHERE id = ?').get(id), true) });
  })
);

app.delete('/api/projects/:id', (req, res) => {
  if (!rateLimit('pw:' + req.ip, 20, 10 * 60 * 1000)) return fail(res, 429, '시도가 너무 많습니다. 잠시 후 다시 시도하세요.');
  const id = Number(req.params.id);
  const r = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  if (!r) return fail(res, 404, '프로젝트를 찾을 수 없습니다.');
  if (!authorizeProject(req, r)) return fail(res, 403, '비밀번호가 일치하지 않습니다.');
  db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  analyzer.queue = analyzer.queue.filter((x) => x !== id);
  console.log(`[삭제] #${id} ${r.name}`);
  res.json({ ok: true });
});

// README/웹페이지 다시 가져오기 + 재분석 (본인 비밀번호 또는 관리자)
app.post(
  '/api/projects/:id/refresh',
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const r = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
    if (!r) return fail(res, 404, '프로젝트를 찾을 수 없습니다.');
    if (!authorizeProject(req, r)) return fail(res, 403, '비밀번호가 일치하지 않습니다.');
    const parsed = parseGithubUrl(r.url);
    const data = await collectRepoData(parsed);
    applyRepoData(id, data);
    if (analyzer.autoEnabled() || isAdmin(req)) analyzer.enqueue(id);
    res.json({ project: toProject(db.prepare('SELECT * FROM projects WHERE id = ?').get(id), true) });
  })
);

// ───────────────── 관리자 API ─────────────────
app.post('/api/admin/login', (req, res) => {
  if (!rateLimit('admin:' + req.ip, 10, 10 * 60 * 1000)) return fail(res, 429, '시도가 너무 많습니다. 10분 후 다시 시도하세요.');
  if (!verifyPassword(String(req.body?.password || ''), getSetting('admin_pw')))
    return fail(res, 403, '관리자 비밀번호가 일치하지 않습니다.');
  res.json({ token: createSession(), isDefaultPassword: verifyPassword('1234', getSetting('admin_pw')) });
});

app.post('/api/admin/logout', (req, res) => {
  const h = req.get('Authorization') || '';
  if (h.startsWith('Bearer ')) dropSession(h.slice(7));
  res.json({ ok: true });
});

app.get('/api/admin/status', requireAdmin, (req, res) => {
  const counts = db
    .prepare('SELECT analysis_status AS s, COUNT(*) AS n FROM projects GROUP BY analysis_status')
    .all()
    .reduce((a, x) => ((a[x.s] = x.n), a), {});
  res.json({
    ...analyzer.status(),
    counts,
    settings: {
      autoAnalyze: analyzer.autoEnabled(),
      claudeModel: getSetting('claude_model', ''),
      claudeCommand: getSetting('claude_command', 'claude'),
    },
    isDefaultPassword: verifyPassword('1234', getSetting('admin_pw')),
    githubToken: !!process.env.GITHUB_TOKEN,
    server: { port: PORT, addresses: lanAddresses() },
  });
});

app.post('/api/admin/password', requireAdmin, (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!verifyPassword(String(currentPassword || ''), getSetting('admin_pw'))) return fail(res, 403, '현재 비밀번호가 일치하지 않습니다.');
  if (typeof newPassword !== 'string' || newPassword.length < 4 || newPassword.length > 64)
    return fail(res, 400, '새 비밀번호는 4~64자로 입력하세요.');
  setSetting('admin_pw', hashPassword(newPassword));
  dropAllSessions();
  res.json({ ok: true, token: createSession() });
});

app.put(
  '/api/admin/settings',
  requireAdmin,
  wrap(async (req, res) => {
    const b = req.body || {};
    if (typeof b.autoAnalyze === 'boolean') setSetting('auto_analyze', b.autoAnalyze ? '1' : '0');
    if (typeof b.claudeModel === 'string') {
      const m = b.claudeModel.trim();
      if (m && !/^[A-Za-z0-9._\-[\]]+$/.test(m)) return fail(res, 400, '모델 이름 형식이 올바르지 않습니다.');
      setSetting('claude_model', m);
    }
    let recheck = false;
    if (typeof b.claudeCommand === 'string') {
      const c = b.claudeCommand.trim() || 'claude';
      if (!/^[A-Za-z0-9._\-[\]:\\/ ]+$/.test(c)) return fail(res, 400, '명령어 경로 형식이 올바르지 않습니다.');
      if (c !== getSetting('claude_command', 'claude')) recheck = true;
      setSetting('claude_command', c);
    }
    if (recheck) await analyzer.checkClaude();
    analyzer.pump();
    res.json({ ok: true });
  })
);

app.post(
  '/api/admin/claude/check',
  requireAdmin,
  wrap(async (req, res) => {
    const c = await analyzer.checkClaude();
    analyzer.pump();
    res.json({ claude: c });
  })
);

app.post(
  '/api/admin/claude/test',
  requireAdmin,
  wrap(async (req, res) => {
    try {
      const r = await analyzer.testClaude();
      res.json({ ok: true, ...r });
    } catch (e) {
      res.json({ ok: false, error: e.message });
    }
  })
);

app.post('/api/admin/analyze-all', requireAdmin, (req, res) => {
  const mode = req.body?.mode === 'all' ? 'all' : 'missing';
  const rows =
    mode === 'all'
      ? db.prepare('SELECT id FROM projects ORDER BY id').all()
      : db.prepare("SELECT id FROM projects WHERE analysis_status != 'done' ORDER BY id").all();
  for (const r of rows) analyzer.enqueue(r.id);
  res.json({ queued: rows.length });
});

app.post('/api/admin/projects/:id/analyze', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!db.prepare('SELECT id FROM projects WHERE id = ?').get(id)) return fail(res, 404, '프로젝트를 찾을 수 없습니다.');
  analyzer.enqueue(id);
  res.json({ ok: true });
});

app.get('/api/*', (req, res) => fail(res, 404, '없는 API 입니다.'));

// 웹 화면 (GitHub Pages와 동일한 docs 폴더를 그대로 서비스)
app.use(express.static(path.join(ROOT, 'docs'), { extensions: ['html'] }));

// 오류 처리
app.use((err, req, res, next) => {
  if (err instanceof GithubError) return fail(res, err.status >= 400 && err.status < 600 ? err.status : 400, err.message);
  if (err?.type === 'entity.parse.failed') return fail(res, 400, '잘못된 요청 형식입니다.');
  if (err?.type === 'entity.too.large') return fail(res, 413, '요청이 너무 큽니다.');
  console.error(err);
  fail(res, 500, '서버 오류가 발생했습니다.');
});

function lanAddresses() {
  const list = [];
  for (const ifs of Object.values(os.networkInterfaces())) {
    for (const i of ifs || []) if (i.family === 'IPv4' && !i.internal) list.push(i.address);
  }
  return list;
}

app.listen(PORT, HOST, async () => {
  console.log('\n=== 프로젝트 갤러리 서버 실행 중 ===');
  console.log(`  이 컴퓨터:   http://localhost:${PORT}`);
  for (const a of lanAddresses()) console.log(`  같은 네트워크: http://${a}:${PORT}`);
  console.log('  관리자 페이지: 화면 오른쪽 위 [관리자] (기본 비밀번호 1234)\n');

  analyzer.restore();
  const c = await analyzer.checkClaude();
  console.log(c.available ? `[Claude CLI 연결됨] ${c.version}` : `[Claude CLI 미연결] ${c.error}`);
  analyzer.pump();
  // 주기적으로 CLI 상태 확인 → 연결되면 대기 중인 분석을 자동 진행
  setInterval(async () => {
    if (!analyzer.claude.available || analyzer.queue.length) {
      if (!analyzer.running) await analyzer.checkClaude();
      analyzer.pump();
    }
  }, 60_000);
});
