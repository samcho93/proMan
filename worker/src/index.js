// AI응용SW과 프로젝트 갤러리 - Cloudflare Worker API (D1 저장소)
// 분석은 관리자 PC에서 실행되는 "Claude 브리지"(bridge/bridge.js)가 작업을 받아가 처리한다.
import { parseGithubUrl, collectRepoData, GithubError } from './github.js';
import { buildPrompt, parseResult, termLabel } from './prompt.js';
import { hashPassword, verifyPassword, randomToken, safeEqual } from './crypto.js';

const VERSION = '2.9.0';
const BRIDGE_ONLINE_MS = 45_000; // 브리지가 이 시간 안에 접속했으면 "연결됨"
const BRIDGE_SEEN_WRITE_MS = 15_000; // 접속 시각 기록 간격 (D1 쓰기 절약)
const LEASE_MS = 10 * 60_000; // 분석 작업 임대 시간 (브리지가 죽으면 다시 대기열로)
const SESSION_MS = 8 * 60 * 60_000;

// ───────────────── DB 초기화 ─────────────────
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cohort_year INTEGER NOT NULL, cohort_term INTEGER NOT NULL,
    name TEXT NOT NULL, url TEXT NOT NULL, url_type TEXT NOT NULL,
    owner TEXT, repo TEXT, pages_url TEXT,
    field TEXT NOT NULL, summary TEXT NOT NULL, pw_hash TEXT NOT NULL,
    title TEXT, repo_desc TEXT, language TEXT, topics TEXT, stars INTEGER DEFAULT 0,
    readme TEXT, readme_path TEXT, readme_branch TEXT, tree_text TEXT, page_text TEXT,
    fetch_error TEXT, fetched_at TEXT, needs_fetch INTEGER NOT NULL DEFAULT 0,
    ai_oneliner TEXT, analysis TEXT, analysis_status TEXT NOT NULL DEFAULT 'none',
    analysis_error TEXT, analyzed_at TEXT, queued_at INTEGER, claimed_at INTEGER,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`,
  `CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, expires INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS cohorts (year INTEGER NOT NULL, term INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (year, term))`,
  `CREATE TABLE IF NOT EXISTS likes (project_id INTEGER NOT NULL, voter TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (project_id, voter))`,
  `CREATE INDEX IF NOT EXISTS idx_projects_queue ON projects(analysis_status, queued_at)`,
  // D1 읽기 한도 절약용 색인 (전체 표를 훑지 않도록)
  `CREATE INDEX IF NOT EXISTS idx_likes_voter ON likes(voter)`,
  `CREATE INDEX IF NOT EXISTS idx_projects_fetch ON projects(needs_fetch)`,
  `CREATE INDEX IF NOT EXISTS idx_projects_cohort ON projects(cohort_year, cohort_term)`,
  // PDF: R2 없이 D1에 1MB씩 base64로 나눠 저장 (upload_id 단위로 올린 뒤 done=1 로 교체)
  `CREATE TABLE IF NOT EXISTS pdf_uploads (upload_id TEXT PRIMARY KEY, project_id INTEGER NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, chunks INTEGER NOT NULL, created_at INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS pdf_chunks (upload_id TEXT NOT NULL, seq INTEGER NOT NULL, project_id INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (upload_id, seq))`,
  `CREATE INDEX IF NOT EXISTS idx_pdf_project ON pdf_uploads(project_id, done)`,
  // 기술·링크 공유 게시판
  `CREATE TABLE IF NOT EXISTS shares (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, title TEXT NOT NULL, url TEXT, body TEXT, tags TEXT, pw_hash TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  // 접속 기록
  `CREATE TABLE IF NOT EXISTS access_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, ip TEXT NOT NULL, country TEXT, kind TEXT NOT NULL, path TEXT, ua TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_access_at ON access_log(at)`,
  `CREATE INDEX IF NOT EXISTS idx_access_ip ON access_log(ip, kind, at)`,
];

let ready = null;
function init(env) {
  if (!ready) {
    ready = (async () => {
      await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
      if (!(await getSetting(env, 'admin_pw'))) await setSetting(env, 'admin_pw', await hashPassword('1234'));
      if ((await getSetting(env, 'auto_analyze')) == null) await setSetting(env, 'auto_analyze', '1');
      if (!(await getSetting(env, 'cohorts_seeded'))) {
        // 처음 한 번: 이미 등록된 프로젝트의 기수 + 현재 기수를 기수 목록에 넣는다
        const t = nowIso();
        const d = new Date(Date.now() + 9 * 3600_000); // 한국 시간
        await env.DB.batch([
          env.DB.prepare('INSERT OR IGNORE INTO cohorts(year, term, created_at) SELECT DISTINCT cohort_year, cohort_term, ? FROM projects').bind(t),
          env.DB.prepare('INSERT OR IGNORE INTO cohorts(year, term, created_at) VALUES(?, ?, ?)').bind(d.getUTCFullYear(), d.getUTCMonth() < 6 ? 1 : 2, t),
        ]);
        await setSetting(env, 'cohorts_seeded', '1');
      }
    })().catch((e) => {
      ready = null;
      throw e;
    });
  }
  return ready;
}

async function getSetting(env, key, def = null) {
  const r = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return r ? r.value : def;
}
async function setSetting(env, key, value) {
  await env.DB.prepare('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, value == null ? null : String(value))
    .run();
}
const nowIso = () => new Date().toISOString();

// ───────────────── 공통 ─────────────────
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Voter, X-Access',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Max-Age': '86400',
};
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS } });
const fail = (status, error) => json({ error }, status);
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// 간단한 요청 제한 (Worker 인스턴스 단위, 최선의 노력)
const buckets = new Map();
function rateLimit(key, max, windowMs) {
  const t = Date.now();
  const arr = (buckets.get(key) || []).filter((x) => x > t - windowMs);
  if (arr.length >= max) return false;
  arr.push(t);
  buckets.set(key, arr);
  if (buckets.size > 5000) buckets.clear();
  return true;
}

function bearer(req) {
  const h = req.headers.get('Authorization') || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : null;
}
async function isAdmin(req, env) {
  const t = bearer(req);
  if (!t || t.length > 100) return false;
  const r = await env.DB.prepare('SELECT expires FROM sessions WHERE token = ?').bind(t).first();
  return !!r && r.expires > Date.now();
}
async function requireAdmin(req, env) {
  if (!(await isAdmin(req, env))) throw new HttpError(401, '관리자 로그인이 필요합니다.');
}
async function requireBridge(req, env) {
  const t = bearer(req);
  const saved = await getSetting(env, 'bridge_token');
  if (!t || !saved || !safeEqual(t, saved)) throw new HttpError(401, '브리지 토큰이 올바르지 않습니다. 관리자 페이지에서 토큰을 확인하세요.');
}

async function body(req) {
  const text = await req.text();
  if (text.length > 200_000) throw new HttpError(413, '요청이 너무 큽니다.');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, '잘못된 요청 형식입니다.');
  }
}

function toProject(r, full = false) {
  let topics = [];
  try { topics = JSON.parse(r.topics || '[]'); } catch {}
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
    topics,
    stars: r.stars,
    likes: r.likes || 0,
    pdf: r.pdf_size ? { name: r.pdf_name, size: r.pdf_size } : null,
    aiOneliner: r.ai_oneliner,
    analysisStatus: r.analysis_status,
    analyzedAt: r.analyzed_at,
    fetchError: r.fetch_error,
    needsFetch: !!r.needs_fetch,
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
const LIKES_COL =
  '(SELECT COUNT(*) FROM likes l WHERE l.project_id = projects.id) AS likes, ' +
  '(SELECT name FROM pdf_uploads u WHERE u.project_id = projects.id AND u.done = 1) AS pdf_name, ' +
  '(SELECT size FROM pdf_uploads u WHERE u.project_id = projects.id AND u.done = 1) AS pdf_size';
const LIST_COLS =
  LIKES_COL + ', id, cohort_year, cohort_term, name, url, url_type, owner, repo, pages_url, field, summary, title, repo_desc, language, topics, stars, ai_oneliner, analysis_status, analyzed_at, fetch_error, needs_fetch, created_at, updated_at';

const getRow = (env, id) => env.DB.prepare(`SELECT *, ${LIKES_COL} FROM projects WHERE id = ?`).bind(id).first();

// 좋아요: 회원가입이 없으므로 브라우저마다 만든 무작위 ID(해시해서 저장)로 한 번씩만 누를 수 있다
async function voterKey(v) {
  if (typeof v !== 'string' || !/^[a-f0-9]{32}$/.test(v)) return null;
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('proman-voter:' + v));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function likedIds(env, req) {
  const k = await voterKey(req.headers.get('X-Voter'));
  if (!k) return new Set();
  const { results } = await env.DB.prepare('SELECT project_id FROM likes WHERE voter = ?').bind(k).all();
  return new Set(results.map((r) => r.project_id));
}

function str(v, max) {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

function validateInput(b, { requirePassword }) {
  const cohortYear = Number(b.cohortYear);
  const cohortTerm = Number(b.cohortTerm);
  const name = str(b.name, 30);
  const field = str(b.field, 30);
  const summary = str(b.summary, 500);
  const url = str(b.url, 300);
  const password = typeof b.password === 'string' ? b.password : '';
  if (!Number.isInteger(cohortYear) || cohortYear < 2000 || cohortYear > 2100) return { error: '기수(년도)를 선택하세요.' };
  if (!Number.isInteger(cohortTerm) || cohortTerm < 1 || cohortTerm > 9) return { error: '기수를 선택하세요.' };
  if (!name) return { error: '등록명(이름 또는 별명)을 입력하세요.' };
  if (!url) return { error: '깃허브 주소를 입력하세요.' };
  const parsed = parseGithubUrl(url);
  if (!parsed)
    return { error: '올바른 웹 주소(https://...)를 입력하세요. 깃허브 저장소·깃허브 페이지·일반 웹사이트 모두 가능합니다. (localhost, IP 주소는 불가)' };
  if (!field) return { error: '분야를 입력하세요.' };
  if (!summary) return { error: '요약을 입력하세요.' };
  if ((requirePassword || password) && (password.length < 4 || password.length > 64))
    return { error: '비밀번호는 4~64자로 입력하세요.' };
  return { cohortYear, cohortTerm, name, field, summary, parsed, password };
}

const cohortExists = async (env, y, t) =>
  !!(await env.DB.prepare('SELECT 1 FROM cohorts WHERE year = ? AND term = ?').bind(y, t).first());
async function listCohorts(env) {
  const { results } = await env.DB.prepare(
    `SELECT c.year, c.term, (SELECT COUNT(*) FROM projects p WHERE p.cohort_year = c.year AND p.cohort_term = c.term) AS count
     FROM cohorts c ORDER BY c.year DESC, c.term DESC`
  ).all();
  return results;
}

// ───────── 사이트 정보 (같은 코드로 과정마다 따로 운영) ─────────
// 기본값은 wrangler 설정의 [vars] (SITE_TITLE, SITE_ORG, COURSE_NAME, TERM_STYLE), 이름은 관리자 페이지에서 바꿀 수 있다.
const termStyle = (env) => (env.TERM_STYLE === 'half' ? 'half' : 'term');
async function siteInfo(env) {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings WHERE key IN ('site_title', 'site_org', 'site_course')").all();
  const m = Object.fromEntries(results.map((r) => [r.key, r.value]));
  const pick = (k, envKey, def) => (m[k] != null ? m[k] : env[envKey] != null ? env[envKey] : def);
  return {
    title: pick('site_title', 'SITE_TITLE', 'AI응용SW과 프로젝트 갤러리') || '프로젝트 갤러리',
    org: pick('site_org', 'SITE_ORG', '분당융합기술교육원'),
    course: pick('site_course', 'COURSE_NAME', 'AI응용소프트웨어과'),
    termStyle: termStyle(env),
  };
}

// 대문 화면 한 행당 프로젝트 열 개수 (1~4, 기본 2)
async function listColumns(env) {
  const n = Number(await getSetting(env, 'list_columns', '2'));
  return Number.isInteger(n) && n >= 1 && n <= 4 ? n : 2;
}

const TRANSIENT = /한도|연결할 수 없|API 오류/;

/** GitHub 정보 수집. 저장소가 없으면 오류, 일시적 실패(한도 초과 등)면 브리지가 나중에 가져오도록 표시 */
async function gather(env, parsed) {
  try {
    const data = await collectRepoData(parsed, { token: env.GITHUB_TOKEN });
    data.needsFetch = data.errors.some((e) => TRANSIENT.test(e)) ? 1 : 0;
    return data;
  } catch (e) {
    if (e instanceof GithubError && (e.status === 429 || e.status === 502)) {
      return {
        owner: parsed.owner, repo: parsed.repo, title: parsed.repo, repoDesc: null, language: null, topics: [], stars: 0,
        readme: null, readmePath: null, readmeBranch: null, treeText: null, pagesUrl: parsed.pagesUrl, pageText: null,
        errors: [e.message + ' → 관리자 브리지가 연결되면 다시 가져옵니다.'],
        needsFetch: 1,
      };
    }
    throw e;
  }
}

async function applyRepoData(env, id, d) {
  await env.DB.prepare(
    `UPDATE projects SET owner=?, repo=?, pages_url=?, title=?, repo_desc=?, language=?, topics=?, stars=?,
     readme=?, readme_path=?, readme_branch=?, tree_text=?, page_text=?, fetch_error=?, fetched_at=?, needs_fetch=? WHERE id=?`
  )
    .bind(
      str(d.owner, 100) || null,
      str(d.repo, 100) || null,
      str(d.pagesUrl, 300) || null,
      str(d.title, 120) || null,
      str(d.repoDesc, 1000) || null,
      str(d.language, 60) || null,
      JSON.stringify(Array.isArray(d.topics) ? d.topics.slice(0, 20).map((t) => String(t).slice(0, 50)) : []),
      Number(d.stars) || 0,
      typeof d.readme === 'string' ? d.readme.slice(0, 200_000) : null,
      str(d.readmePath, 300) || null,
      str(d.readmeBranch, 100) || null,
      typeof d.treeText === 'string' ? d.treeText.slice(0, 30_000) : null,
      typeof d.pageText === 'string' ? d.pageText.slice(0, 10_000) : null,
      Array.isArray(d.errors) && d.errors.length ? d.errors.join(' / ').slice(0, 1000) : null,
      nowIso(),
      d.needsFetch ? 1 : 0,
      id
    )
    .run();
}

async function enqueue(env, id) {
  await env.DB.prepare(
    "UPDATE projects SET analysis_status='pending', analysis_error=NULL, queued_at=?, claimed_at=NULL WHERE id=?"
  )
    .bind(Date.now(), id)
    .run();
}
async function afterContentChange(env, id) {
  if ((await getSetting(env, 'auto_analyze', '1')) === '1') await enqueue(env, id);
  else await env.DB.prepare("UPDATE projects SET analysis_status='none' WHERE id=? AND analysis_status!='done'").bind(id).run();
}

async function bridgeState(env) {
  const seen = Number(await getSetting(env, 'bridge_seen', '0'));
  let info = {};
  try { info = JSON.parse((await getSetting(env, 'bridge_info')) || '{}'); } catch {}
  const online = Date.now() - seen < BRIDGE_ONLINE_MS && info.state !== 'offline';
  return { online, lastSeen: seen ? new Date(seen).toISOString() : null, ...info };
}

async function queuePosition(env, row) {
  if (row.analysis_status !== 'pending') return -1;
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM projects WHERE analysis_status='pending' AND queued_at < ?")
    .bind(row.queued_at || 0)
    .first();
  return r ? r.n : 0;
}

async function authorizeProject(req, env, row, pw) {
  if (await isAdmin(req, env)) return true;
  return verifyPassword(typeof pw === 'string' ? pw : '', row.pw_hash);
}

// ───────────────── 라우트 ─────────────────
const routes = [];
const route = (method, pattern, handler) => routes.push({ method, re: new RegExp(`^${pattern}$`), handler });

route('GET', '/api/health', async (req, env, _, ip) => {
  const b = await bridgeState(env);
  return json({
    ok: true,
    version: VERSION,
    time: nowIso(),
    autoAnalyze: (await getSetting(env, 'auto_analyze', '1')) === '1',
    bridge: { online: b.online, claude: !!b.claudeAvailable, lastSeen: b.lastSeen },
    access: await accessInfo(req, env, ip),
    site: await siteInfo(env),
    dataVer: await getSetting(env, 'data_ver', '0'),
  });
});

// 화면 이름·기수 표기 (index.html이 먼저 불러감)
route('GET', '/api/site.js', async (req, env) =>
  new Response(`window.PROMAN_SITE = ${JSON.stringify(await siteInfo(env)).replace(/</g, '\\u003c')};\n`, {
    headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', ...CORS },
  }));

route('GET', '/api/projects', async (req, env, _, ip, ctx) => {
  ctx.waitUntil(logAccess(env, req, ip, 'visit', '/', 10 * 60_000));
  const { results } = await env.DB.prepare(`SELECT ${LIST_COLS} FROM projects ORDER BY id DESC`).all();
  const mine = await likedIds(env, req);
  const per = new Map();
  for (const r of results) per.set(`${r.cohort_year}-${r.cohort_term}`, (per.get(`${r.cohort_year}-${r.cohort_term}`) || 0) + 1);
  const { results: cs } = await env.DB.prepare('SELECT year, term FROM cohorts ORDER BY year DESC, term DESC').all();
  return json({
    dataVer: await getSetting(env, 'data_ver', '0'),
    projects: results.map((r) => ({ ...toProject(r), liked: mine.has(r.id) })),
    cohorts: cs.map((c) => ({ year: c.year, term: c.term, count: per.get(`${c.year}-${c.term}`) || 0 })),
    display: { columns: await listColumns(env) },
    latestShares: await latestShares(env, 2),
  });
});

route('GET', '/api/projects/(\\d+)', async (req, env, [id]) => {
  const r = await getRow(env, Number(id));
  if (!r) return fail(404, '프로젝트를 찾을 수 없습니다.');
  const b = await bridgeState(env);
  const mine = await likedIds(env, req);
  return json({ project: { ...toProject(r, true), liked: mine.has(r.id) }, queuePosition: await queuePosition(env, r), bridgeOnline: b.online });
});

route('POST', '/api/projects', async (req, env, _, ip) => {
  if (!rateLimit('reg:' + ip, 10, 10 * 60_000)) return fail(429, '등록 요청이 너무 많습니다. 잠시 후 다시 시도하세요.');
  const v = validateInput(await body(req), { requirePassword: true });
  if (v.error) return fail(400, v.error);
  if (!(await cohortExists(env, v.cohortYear, v.cohortTerm))) return fail(400, '등록할 수 없는 기수입니다. 목록에서 기수를 다시 선택하세요.');
  const dup = await env.DB.prepare(
    'SELECT id FROM projects WHERE lower(url) = lower(?) AND cohort_year = ? AND cohort_term = ?'
  )
    .bind(v.parsed.url, v.cohortYear, v.cohortTerm)
    .first();
  if (dup) return fail(409, '같은 기수에 이미 등록된 주소입니다.');

  const data = await gather(env, v.parsed);
  const t = nowIso();
  const res = await env.DB.prepare(
    `INSERT INTO projects (cohort_year, cohort_term, name, url, url_type, field, summary, pw_hash, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(v.cohortYear, v.cohortTerm, v.name, v.parsed.url, v.parsed.type, v.field, v.summary, await hashPassword(v.password), t, t)
    .run();
  const id = res.meta.last_row_id;
  await applyRepoData(env, id, data);
  await afterContentChange(env, id);
  return json({ project: toProject(await getRow(env, id), true) }, 201);
});

route('POST', '/api/projects/(\\d+)/verify', async (req, env, [id], ip) => {
  if (!rateLimit('pw:' + ip, 20, 10 * 60_000)) return fail(429, '시도가 너무 많습니다. 잠시 후 다시 시도하세요.');
  const r = await getRow(env, Number(id));
  if (!r) return fail(404, '프로젝트를 찾을 수 없습니다.');
  const b = await body(req);
  if (!(await authorizeProject(req, env, r, b.password))) return fail(403, '비밀번호가 일치하지 않습니다.');
  return json({ ok: true });
});

route('PUT', '/api/projects/(\\d+)', async (req, env, [idStr], ip) => {
  if (!rateLimit('pw:' + ip, 20, 10 * 60_000)) return fail(429, '시도가 너무 많습니다. 잠시 후 다시 시도하세요.');
  const id = Number(idStr);
  const r = await getRow(env, id);
  if (!r) return fail(404, '프로젝트를 찾을 수 없습니다.');
  const b = await body(req);
  if (!(await authorizeProject(req, env, r, b.currentPassword))) return fail(403, '비밀번호가 일치하지 않습니다.');
  const v = validateInput({ ...b, password: b.newPassword || '' }, { requirePassword: false });
  if (v.error) return fail(400, v.error);
  const sameCohort = v.cohortYear === r.cohort_year && v.cohortTerm === r.cohort_term;
  if (!sameCohort && !(await cohortExists(env, v.cohortYear, v.cohortTerm))) return fail(400, '등록할 수 없는 기수입니다. 목록에서 기수를 다시 선택하세요.');
  const urlChanged = v.parsed.url.toLowerCase() !== r.url.toLowerCase();
  const data = urlChanged ? await gather(env, v.parsed) : null;
  await env.DB.prepare(
    'UPDATE projects SET cohort_year=?, cohort_term=?, name=?, url=?, url_type=?, field=?, summary=?, pw_hash=?, updated_at=? WHERE id=?'
  )
    .bind(
      v.cohortYear, v.cohortTerm, v.name, v.parsed.url, v.parsed.type, v.field, v.summary,
      v.password ? await hashPassword(v.password) : r.pw_hash, nowIso(), id
    )
    .run();
  if (data) await applyRepoData(env, id, data);
  if (urlChanged || v.summary !== r.summary || v.field !== r.field) await afterContentChange(env, id);
  return json({ project: toProject(await getRow(env, id), true) });
});

route('DELETE', '/api/projects/(\\d+)', async (req, env, [idStr], ip) => {
  if (!rateLimit('pw:' + ip, 20, 10 * 60_000)) return fail(429, '시도가 너무 많습니다. 잠시 후 다시 시도하세요.');
  const id = Number(idStr);
  const r = await getRow(env, id);
  if (!r) return fail(404, '프로젝트를 찾을 수 없습니다.');
  const b = await body(req);
  if (!(await authorizeProject(req, env, r, b.password))) return fail(403, '비밀번호가 일치하지 않습니다.');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM projects WHERE id = ?').bind(id),
    env.DB.prepare('DELETE FROM likes WHERE project_id = ?').bind(id),
    env.DB.prepare('DELETE FROM pdf_chunks WHERE project_id = ?').bind(id),
    env.DB.prepare('DELETE FROM pdf_uploads WHERE project_id = ?').bind(id),
  ]);
  return json({ ok: true });
});

// ───────────────── 기술·링크 공유 ─────────────────
// 학생이 프로젝트를 하며 알게 된 기술·자료 링크를 올리는 게시판. 등록 즉시 공개, 수정·삭제는 비밀번호(또는 관리자).
const SHARE_COLS = 'id, name, title, url, body, tags, created_at, updated_at';
function toShare(r) {
  let tags = [];
  try { tags = JSON.parse(r.tags || '[]'); } catch {}
  return { id: r.id, name: r.name, title: r.title, url: r.url || null, body: r.body || '', tags, createdAt: r.created_at, updatedAt: r.updated_at };
}
async function latestShares(env, n) {
  const { results } = await env.DB.prepare(`SELECT ${SHARE_COLS} FROM shares ORDER BY id DESC LIMIT ?`).bind(n).all();
  return results.map(toShare);
}
function shareUrl(v) {
  const s = str(v, 500);
  if (!s) return { url: null };
  let u;
  try { u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`); } catch { return { error: '링크 주소가 올바르지 않습니다.' }; }
  const h = u.hostname.toLowerCase();
  if (!/^https?:$/.test(u.protocol) || !h.includes('.') || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || /^[\d.]+$/.test(h) || h.includes(':'))
    return { error: '누구나 열 수 있는 공개 웹 주소(https://...)만 올릴 수 있습니다.' };
  return { url: u.toString() };
}
function validateShare(b, { requirePassword }) {
  const name = str(b.name, 30);
  const title = str(b.title, 80);
  const body = str(b.body, 2000);
  const tags = [...new Set((Array.isArray(b.tags) ? b.tags : String(b.tags || '').split(/[,#]/))
    .map((t) => String(t).trim().replace(/\s+/g, ' ').slice(0, 20)).filter(Boolean))].slice(0, 5);
  const u = shareUrl(b.url);
  const password = typeof b.password === 'string' ? b.password : typeof b.newPassword === 'string' ? b.newPassword : '';
  if (!name) return { error: '등록명(이름 또는 별명)을 입력하세요.' };
  if (!title) return { error: '제목을 입력하세요.' };
  if (u.error) return { error: u.error };
  if (!u.url && !body) return { error: '링크나 설명 중 하나는 입력하세요.' };
  if ((requirePassword || password) && (password.length < 4 || password.length > 64)) return { error: '비밀번호는 4~64자로 입력하세요.' };
  return { name, title, body, tags, url: u.url, password };
}
async function authorizeShare(req, env, row, pw) {
  if (await isAdmin(req, env)) return true;
  return verifyPassword(typeof pw === 'string' ? pw : '', row.pw_hash);
}

route('GET', '/api/shares', async (req, env) => {
  const { results } = await env.DB.prepare(`SELECT ${SHARE_COLS} FROM shares ORDER BY id DESC LIMIT 1000`).all();
  return json({ shares: results.map(toShare) });
});

route('POST', '/api/shares', async (req, env, _, ip) => {
  if (!rateLimit('share:' + ip, 10, 10 * 60_000)) return fail(429, '등록 요청이 너무 많습니다. 잠시 후 다시 시도하세요.');
  const v = validateShare(await body(req), { requirePassword: true });
  if (v.error) return fail(400, v.error);
  const t = nowIso();
  const r = await env.DB.prepare('INSERT INTO shares(name, title, url, body, tags, pw_hash, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(v.name, v.title, v.url, v.body, JSON.stringify(v.tags), await hashPassword(v.password), t, t)
    .run();
  const row = await env.DB.prepare(`SELECT ${SHARE_COLS} FROM shares WHERE id = ?`).bind(r.meta.last_row_id).first();
  return json({ share: toShare(row) }, 201);
});

route('PUT', '/api/shares/(\\d+)', async (req, env, [idStr], ip) => {
  if (!rateLimit('pw:' + ip, 20, 10 * 60_000)) return fail(429, '시도가 너무 많습니다. 잠시 후 다시 시도하세요.');
  const id = Number(idStr);
  const row = await env.DB.prepare('SELECT * FROM shares WHERE id = ?').bind(id).first();
  if (!row) return fail(404, '글을 찾을 수 없습니다.');
  const b = await body(req);
  if (!(await authorizeShare(req, env, row, b.currentPassword))) return fail(403, '비밀번호가 일치하지 않습니다.');
  const v = validateShare({ ...b, password: undefined }, { requirePassword: false });
  if (v.error) return fail(400, v.error);
  const pw = v.password ? await hashPassword(v.password) : row.pw_hash;
  await env.DB.prepare('UPDATE shares SET name=?, title=?, url=?, body=?, tags=?, pw_hash=?, updated_at=? WHERE id=?')
    .bind(v.name, v.title, v.url, v.body, JSON.stringify(v.tags), pw, nowIso(), id)
    .run();
  return json({ share: toShare(await env.DB.prepare(`SELECT ${SHARE_COLS} FROM shares WHERE id = ?`).bind(id).first()) });
});

route('POST', '/api/shares/(\\d+)/verify', async (req, env, [idStr], ip) => {
  if (!rateLimit('pw:' + ip, 20, 10 * 60_000)) return fail(429, '시도가 너무 많습니다. 잠시 후 다시 시도하세요.');
  const row = await env.DB.prepare('SELECT pw_hash FROM shares WHERE id = ?').bind(Number(idStr)).first();
  if (!row) return fail(404, '글을 찾을 수 없습니다.');
  const b = await body(req);
  if (!(await authorizeShare(req, env, row, b.password))) return fail(403, '비밀번호가 일치하지 않습니다.');
  return json({ ok: true });
});

route('DELETE', '/api/shares/(\\d+)', async (req, env, [idStr], ip) => {
  if (!rateLimit('pw:' + ip, 20, 10 * 60_000)) return fail(429, '시도가 너무 많습니다. 잠시 후 다시 시도하세요.');
  const id = Number(idStr);
  const row = await env.DB.prepare('SELECT pw_hash FROM shares WHERE id = ?').bind(id).first();
  if (!row) return fail(404, '글을 찾을 수 없습니다.');
  const b = await body(req);
  if (!(await authorizeShare(req, env, row, b.password))) return fail(403, '비밀번호가 일치하지 않습니다.');
  await env.DB.prepare('DELETE FROM shares WHERE id = ?').bind(id).run();
  return json({ ok: true });
});

// ───────────────── PDF 자료 ─────────────────
// Worker의 CPU 시간을 아끼려고 base64 변환은 브라우저가 하고, 서버는 1MB 조각을 그대로 저장·전달한다.
const PDF_MAX = 20 * 1024 * 1024;
const PDF_CHUNK = 1024 * 1024; // 조각 하나의 원본 크기
const PDF_CHUNK_B64 = Math.ceil(PDF_CHUNK / 3) * 4;
const UPLOAD_TTL = 6 * 3600_000;

const currentPdf = (env, id) =>
  env.DB.prepare('SELECT upload_id, name, size, chunks, created_at FROM pdf_uploads WHERE project_id = ? AND done = 1').bind(id).first();

function pdfName(v) {
  let n = String(v || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().slice(0, 120);
  if (!n) n = 'document.pdf';
  if (!/\.pdf$/i.test(n)) n += '.pdf';
  return n;
}

// 올리기 시작: 프로젝트 비밀번호(또는 관리자) 확인 → 업로드 ID 발급
route('POST', '/api/projects/(\\d+)/pdf', async (req, env, [idStr], ip) => {
  if (!rateLimit('pw:' + ip, 20, 10 * 60_000)) return fail(429, '시도가 너무 많습니다. 잠시 후 다시 시도하세요.');
  const id = Number(idStr);
  const r = await getRow(env, id);
  if (!r) return fail(404, '프로젝트를 찾을 수 없습니다.');
  const b = await body(req);
  if (!(await authorizeProject(req, env, r, b.password))) return fail(403, '비밀번호가 일치하지 않습니다.');
  const size = Number(b.size);
  if (!Number.isInteger(size) || size < 5) return fail(400, 'PDF 파일이 비어 있습니다.');
  if (size > PDF_MAX) return fail(413, `PDF는 ${PDF_MAX / 1024 / 1024}MB 이하만 올릴 수 있습니다.`);
  const chunks = Math.ceil(size / PDF_CHUNK);
  const uid = randomToken(16);
  const old = Date.now() - UPLOAD_TTL;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM pdf_chunks WHERE upload_id IN (SELECT upload_id FROM pdf_uploads WHERE done = 0 AND created_at < ?)').bind(old),
    env.DB.prepare('DELETE FROM pdf_uploads WHERE done = 0 AND created_at < ?').bind(old),
    env.DB.prepare('INSERT INTO pdf_uploads(upload_id, project_id, name, size, chunks, created_at, done) VALUES(?, ?, ?, ?, ?, ?, 0)')
      .bind(uid, id, pdfName(b.name), size, chunks, Date.now()),
  ]);
  return json({ uploadId: uid, chunks, chunkSize: PDF_CHUNK });
});

// 조각 올리기 (본문 = base64 텍스트). 업로드 ID 자체가 권한 (128비트 무작위, 6시간 유효)
route('PUT', '/api/pdf-uploads/([a-f0-9]{32})/(\\d+)', async (req, env, [uid, seqStr], ip) => {
  if (!rateLimit('pdfup:' + ip, 300, 10 * 60_000)) return fail(429, '요청이 너무 많습니다. 잠시 후 다시 시도하세요.');
  const u = await env.DB.prepare('SELECT project_id, chunks, created_at, done FROM pdf_uploads WHERE upload_id = ?').bind(uid).first();
  if (!u || u.done || u.created_at < Date.now() - UPLOAD_TTL) return fail(404, '업로드가 만료되었습니다. 다시 올려 주세요.');
  const seq = Number(seqStr);
  if (seq >= u.chunks) return fail(400, '잘못된 조각 번호입니다.');
  const data = await req.text();
  if (!data || data.length > PDF_CHUNK_B64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return fail(400, '잘못된 파일 조각입니다.');
  if (seq < u.chunks - 1 && data.length !== PDF_CHUNK_B64) return fail(400, '잘못된 파일 조각입니다.');
  if (seq === 0 && !data.startsWith('JVBERi')) return fail(400, 'PDF 파일이 아닙니다. (.pdf 파일만 올릴 수 있습니다)');
  await env.DB.prepare('INSERT OR REPLACE INTO pdf_chunks(upload_id, seq, project_id, data) VALUES(?, ?, ?, ?)').bind(uid, seq, u.project_id, data).run();
  return json({ ok: true });
});

// 마무리: 모든 조각 확인 후 기존 PDF와 교체
route('POST', '/api/pdf-uploads/([a-f0-9]{32})/finish', async (req, env, [uid]) => {
  const u = await env.DB.prepare('SELECT project_id, size, chunks, done FROM pdf_uploads WHERE upload_id = ?').bind(uid).first();
  if (!u || u.done) return fail(404, '업로드가 만료되었습니다. 다시 올려 주세요.');
  const c = await env.DB.prepare(
    `SELECT COUNT(*) AS n, SUM(length(data) * 3 / 4 - (CASE WHEN substr(data, -2) = '==' THEN 2 WHEN substr(data, -1) = '=' THEN 1 ELSE 0 END)) AS bytes
     FROM pdf_chunks WHERE upload_id = ?`,
  ).bind(uid).first();
  if (c.n !== u.chunks || c.bytes !== u.size) return fail(400, '파일 조각이 모두 올라오지 않았습니다. 다시 올려 주세요.');
  if (!(await env.DB.prepare('SELECT 1 FROM projects WHERE id = ?').bind(u.project_id).first())) return fail(404, '프로젝트를 찾을 수 없습니다.');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM pdf_chunks WHERE project_id = ? AND upload_id IN (SELECT upload_id FROM pdf_uploads WHERE project_id = ? AND done = 1)').bind(u.project_id, u.project_id),
    env.DB.prepare('DELETE FROM pdf_uploads WHERE project_id = ? AND done = 1').bind(u.project_id),
    env.DB.prepare('UPDATE pdf_uploads SET done = 1 WHERE upload_id = ?').bind(uid),
  ]);
  const p = await currentPdf(env, u.project_id);
  return json({ pdf: { name: p.name, size: p.size } });
});

route('DELETE', '/api/projects/(\\d+)/pdf', async (req, env, [idStr], ip) => {
  if (!rateLimit('pw:' + ip, 20, 10 * 60_000)) return fail(429, '시도가 너무 많습니다. 잠시 후 다시 시도하세요.');
  const id = Number(idStr);
  const r = await getRow(env, id);
  if (!r) return fail(404, '프로젝트를 찾을 수 없습니다.');
  const b = await body(req);
  if (!(await authorizeProject(req, env, r, b.password))) return fail(403, '비밀번호가 일치하지 않습니다.');
  await env.DB.batch([
    env.DB.prepare('DELETE FROM pdf_chunks WHERE project_id = ?').bind(id),
    env.DB.prepare('DELETE FROM pdf_uploads WHERE project_id = ?').bind(id),
  ]);
  return json({ ok: true });
});

// 보기: 정보 → 조각을 차례로 받아 브라우저에서 합친다
route('GET', '/api/projects/(\\d+)/pdf', async (req, env, [idStr], ip, ctx) => {
  const id = Number(idStr);
  const p = await currentPdf(env, id);
  if (!p) return fail(404, '이 프로젝트에는 PDF가 없습니다.');
  ctx.waitUntil(logAccess(env, req, ip, 'pdf', `/p/${id}`, 60_000));
  return json({ pdf: { uploadId: p.upload_id, name: p.name, size: p.size, chunks: p.chunks, uploadedAt: new Date(p.created_at).toISOString() } });
});

route('GET', '/api/pdf/([a-f0-9]{32})/(\\d+)', async (req, env, [uid, seq]) => {
  const r = await env.DB.prepare('SELECT c.data FROM pdf_chunks c JOIN pdf_uploads u ON u.upload_id = c.upload_id WHERE c.upload_id = ? AND c.seq = ? AND u.done = 1')
    .bind(uid, Number(seq)).first();
  if (!r) return fail(404, 'PDF 조각을 찾을 수 없습니다.');
  return new Response(r.data, { headers: { 'Content-Type': 'text/plain; charset=us-ascii', 'Cache-Control': 'private, max-age=86400, immutable', ...CORS } });
});

route('POST', '/api/projects/(\\d+)/like', async (req, env, [idStr], ip) => {
  if (!rateLimit('like:' + ip, 60, 10 * 60_000)) return fail(429, '요청이 너무 많습니다. 잠시 후 다시 시도하세요.');
  const id = Number(idStr);
  const b = await body(req);
  const k = await voterKey(b.voter);
  if (!k) return fail(400, '잘못된 요청입니다.');
  if (!(await env.DB.prepare('SELECT 1 FROM projects WHERE id = ?').bind(id).first())) return fail(404, '프로젝트를 찾을 수 없습니다.');
  if (b.like === false) await env.DB.prepare('DELETE FROM likes WHERE project_id = ? AND voter = ?').bind(id, k).run();
  else await env.DB.prepare('INSERT OR IGNORE INTO likes(project_id, voter, created_at) VALUES(?, ?, ?)').bind(id, k, nowIso()).run();
  const n = (await env.DB.prepare('SELECT COUNT(*) AS n FROM likes WHERE project_id = ?').bind(id).first()).n;
  return json({ likes: n, liked: b.like !== false });
});

route('POST', '/api/projects/(\\d+)/refresh', async (req, env, [idStr]) => {
  const id = Number(idStr);
  const r = await getRow(env, id);
  if (!r) return fail(404, '프로젝트를 찾을 수 없습니다.');
  const b = await body(req);
  const admin = await isAdmin(req, env);
  if (!(await authorizeProject(req, env, r, b.password))) return fail(403, '비밀번호가 일치하지 않습니다.');
  const data = await gather(env, parseGithubUrl(r.url));
  await applyRepoData(env, id, data);
  if (admin || (await getSetting(env, 'auto_analyze', '1')) === '1') await enqueue(env, id);
  return json({ project: toProject(await getRow(env, id), true) });
});

// ───────────────── 관리자 ─────────────────
route('POST', '/api/admin/login', async (req, env, _, ip, ctx) => {
  if (!rateLimit('admin:' + ip, 10, 10 * 60_000)) return fail(429, '시도가 너무 많습니다. 10분 후 다시 시도하세요.');
  const b = await body(req);
  const stored = await getSetting(env, 'admin_pw');
  if (!(await verifyPassword(String(b.password || ''), stored))) {
    ctx.waitUntil(logAccess(env, req, ip, 'admin-fail', '/admin'));
    return fail(403, '관리자 비밀번호가 일치하지 않습니다.');
  }
  ctx.waitUntil(logAccess(env, req, ip, 'admin-login', '/admin'));
  const token = randomToken();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires < ?').bind(Date.now()),
    env.DB.prepare('INSERT INTO sessions(token, expires) VALUES(?, ?)').bind(token, Date.now() + SESSION_MS),
  ]);
  return json({ token, isDefaultPassword: await verifyPassword('1234', stored) });
});

route('POST', '/api/admin/logout', async (req, env) => {
  const t = bearer(req);
  if (t) await env.DB.prepare('DELETE FROM sessions WHERE token = ?').bind(t).run();
  return json({ ok: true });
});

route('GET', '/api/admin/status', async (req, env) => {
  await requireAdmin(req, env);
  const { results } = await env.DB.prepare('SELECT analysis_status AS s, COUNT(*) AS n FROM projects GROUP BY analysis_status').all();
  const counts = Object.fromEntries(results.map((x) => [x.s, x.n]));
  const fetchPending = (await env.DB.prepare('SELECT COUNT(*) AS n FROM projects WHERE needs_fetch = 1').first()).n;
  const running = await env.DB.prepare("SELECT id, title, repo FROM projects WHERE analysis_status='running' LIMIT 1").first();
  let test = null;
  try { test = JSON.parse((await getSetting(env, 'bridge_test')) || 'null'); } catch {}
  return json({
    bridge: await bridgeState(env),
    bridgeToken: await getSetting(env, 'bridge_token'),
    test,
    counts,
    fetchPending,
    running,
    settings: {
      autoAnalyze: (await getSetting(env, 'auto_analyze', '1')) === '1',
      claudeModel: (await getSetting(env, 'claude_model', '')) || '',
      listColumns: await listColumns(env),
      site: await siteInfo(env),
    },
    isDefaultPassword: await verifyPassword('1234', await getSetting(env, 'admin_pw')),
    githubToken: !!env.GITHUB_TOKEN,
    serverUrl: new URL(req.url).origin,
  });
});

route('POST', '/api/admin/password', async (req, env) => {
  await requireAdmin(req, env);
  const b = await body(req);
  if (!(await verifyPassword(String(b.currentPassword || ''), await getSetting(env, 'admin_pw'))))
    return fail(403, '현재 비밀번호가 일치하지 않습니다.');
  if (typeof b.newPassword !== 'string' || b.newPassword.length < 4 || b.newPassword.length > 64)
    return fail(400, '새 비밀번호는 4~64자로 입력하세요.');
  await setSetting(env, 'admin_pw', await hashPassword(b.newPassword));
  const token = randomToken();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions'),
    env.DB.prepare('INSERT INTO sessions(token, expires) VALUES(?, ?)').bind(token, Date.now() + SESSION_MS),
  ]);
  return json({ ok: true, token });
});

route('PUT', '/api/admin/settings', async (req, env) => {
  await requireAdmin(req, env);
  const b = await body(req);
  if (typeof b.autoAnalyze === 'boolean') await setSetting(env, 'auto_analyze', b.autoAnalyze ? '1' : '0');
  if (b.site && typeof b.site === 'object') {
    const t = typeof b.site.title === 'string' ? b.site.title.trim() : null;
    const o = typeof b.site.org === 'string' ? b.site.org.trim() : null;
    const c = typeof b.site.course === 'string' ? b.site.course.trim() : null;
    if (t !== null && (!t || t.length > 40)) return fail(400, '사이트 이름은 1~40자로 입력하세요.');
    if ((o && o.length > 40) || (c && c.length > 40)) return fail(400, '기관·과정 이름은 40자 이내로 입력하세요.');
    if (t !== null) await setSetting(env, 'site_title', t);
    if (o !== null) await setSetting(env, 'site_org', o);
    if (c !== null) await setSetting(env, 'site_course', c);
  }
  if (b.listColumns !== undefined) {
    const n = Number(b.listColumns);
    if (!Number.isInteger(n) || n < 1 || n > 4) return fail(400, '열 개수는 1~4 중에서 고르세요.');
    await setSetting(env, 'list_columns', String(n));
  }
  if (typeof b.claudeModel === 'string') {
    const m = b.claudeModel.trim();
    if (m && !/^[A-Za-z0-9._\-[\]]{1,60}$/.test(m)) return fail(400, '모델 이름 형식이 올바르지 않습니다.');
    await setSetting(env, 'claude_model', m);
  }
  return json({ ok: true });
});

route('GET', '/api/cohorts', async (req, env) => json({ cohorts: await listCohorts(env) }));

route('POST', '/api/admin/cohorts', async (req, env) => {
  await requireAdmin(req, env);
  const b = await body(req);
  const year = Number(b.year);
  const term = Number(b.term);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return fail(400, '년도를 2000~2100 사이로 입력하세요.');
  const half = termStyle(env) === 'half';
  if (!Number.isInteger(term) || term < 1 || term > (half ? 2 : 9)) return fail(400, half ? '상반기 또는 하반기를 고르세요.' : '기수는 1~9 사이로 입력하세요.');
  if (await cohortExists(env, year, term)) return fail(409, `이미 있는 기수입니다. (${termLabel(year, term, termStyle(env))})`);
  await env.DB.prepare('INSERT INTO cohorts(year, term, created_at) VALUES(?, ?, ?)').bind(year, term, nowIso()).run();
  return json({ cohorts: await listCohorts(env) }, 201);
});

route('DELETE', '/api/admin/cohorts/(\\d+)/(\\d+)', async (req, env, [y, t]) => {
  await requireAdmin(req, env);
  const n = (await env.DB.prepare('SELECT COUNT(*) AS n FROM projects WHERE cohort_year = ? AND cohort_term = ?').bind(Number(y), Number(t)).first()).n;
  if (n > 0) return fail(409, `이 기수에 등록된 프로젝트가 ${n}개 있어 삭제할 수 없습니다. 프로젝트를 먼저 삭제하거나 다른 기수로 옮기세요.`);
  const r = await env.DB.prepare('DELETE FROM cohorts WHERE year = ? AND term = ?').bind(Number(y), Number(t)).run();
  if (!r.meta.changes) return fail(404, '없는 기수입니다.');
  return json({ cohorts: await listCohorts(env) });
});

route('POST', '/api/admin/bridge/token', async (req, env) => {
  await requireAdmin(req, env);
  const token = 'pmb_' + randomToken(24);
  await setSetting(env, 'bridge_token', token);
  return json({ token });
});

route('POST', '/api/admin/bridge/test', async (req, env) => {
  await requireAdmin(req, env);
  const test = { id: randomToken(6), status: 'pending', createdAt: nowIso() };
  await setSetting(env, 'bridge_test', JSON.stringify(test));
  return json({ test });
});

route('POST', '/api/admin/analyze-all', async (req, env) => {
  await requireAdmin(req, env);
  const b = await body(req);
  const where = b.mode === 'all' ? '' : "WHERE analysis_status != 'done'";
  const { results } = await env.DB.prepare(`SELECT id FROM projects ${where} ORDER BY id`).all();
  const t = Date.now();
  if (results.length)
    await env.DB.batch(
      results.map((r, i) =>
        env.DB.prepare("UPDATE projects SET analysis_status='pending', analysis_error=NULL, queued_at=?, claimed_at=NULL WHERE id=?").bind(t + i, r.id)
      )
    );
  return json({ queued: results.length });
});

route('POST', '/api/admin/projects/(\\d+)/analyze', async (req, env, [id]) => {
  await requireAdmin(req, env);
  if (!(await getRow(env, Number(id)))) return fail(404, '프로젝트를 찾을 수 없습니다.');
  await enqueue(env, Number(id));
  return json({ ok: true });
});

// ───────────────── 브리지 (관리자 PC의 Claude CLI 연결) ─────────────────
async function touchBridge(env, info, force = false) {
  const seen = Number(await getSetting(env, 'bridge_seen', '0'));
  const prev = (await getSetting(env, 'bridge_info')) || '';
  const next = JSON.stringify(info);
  if (force || Date.now() - seen > BRIDGE_SEEN_WRITE_MS || prev !== next) {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO settings(key, value) VALUES('bridge_seen', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(String(Date.now())),
      env.DB.prepare("INSERT INTO settings(key, value) VALUES('bridge_info', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(next),
    ]);
  }
}

function bridgeInfo(b) {
  return {
    state: 'online',
    host: str(b.host, 60),
    bridgeVersion: str(b.version, 20),
    claudeAvailable: !!b.claudeAvailable,
    claudeVersion: str(b.claudeVersion, 80),
    claudeError: str(b.claudeError, 300) || null,
  };
}

route('POST', '/api/bridge/claim', async (req, env) => {
  await requireBridge(req, env);
  const b = await body(req);
  await touchBridge(env, bridgeInfo(b));
  const model = (await getSetting(env, 'claude_model', '')) || '';
  if (!b.claudeAvailable) {
    // CLI가 없으면 GitHub 정보 수집 작업만 처리
    const f = await env.DB.prepare('SELECT id, url FROM projects WHERE needs_fetch = 1 ORDER BY id LIMIT 1').first();
    return json({ job: f ? { type: 'fetch', id: f.id, url: f.url } : null });
  }

  // 1) 연결 테스트
  let test = null;
  try { test = JSON.parse((await getSetting(env, 'bridge_test')) || 'null'); } catch {}
  if (test && test.status === 'pending') {
    test.status = 'running';
    await setSetting(env, 'bridge_test', JSON.stringify(test));
    return json({ job: { type: 'test', id: test.id, model, prompt: '연결 테스트입니다. "연결 성공" 이라고만 답하세요.' } });
  }

  // 2) 분석 대기열 (임대 시간이 지난 작업도 다시 가져감)
  const stale = Date.now() - LEASE_MS;
  const row = await env.DB.prepare(
    "SELECT * FROM projects WHERE analysis_status='pending' OR (analysis_status='running' AND (claimed_at IS NULL OR claimed_at < ?)) ORDER BY queued_at, id LIMIT 1"
  )
    .bind(stale)
    .first();
  if (row) {
    const upd = await env.DB.prepare(
      "UPDATE projects SET analysis_status='running', claimed_at=? WHERE id=? AND (analysis_status='pending' OR claimed_at IS NULL OR claimed_at < ?)"
    )
      .bind(Date.now(), row.id, stale)
      .run();
    if (upd.meta.changes) {
      return json({
        job: { type: 'analyze', id: row.id, url: row.url, needsFetch: !!row.needs_fetch, model, prompt: row.needs_fetch ? null : buildPrompt(row, await siteInfo(env)) },
      });
    }
  }

  // 3) GitHub 정보 다시 가져오기만 필요한 항목
  const f = await env.DB.prepare('SELECT id, url FROM projects WHERE needs_fetch = 1 ORDER BY id LIMIT 1').first();
  if (f) return json({ job: { type: 'fetch', id: f.id, url: f.url } });
  return json({ job: null });
});

route('POST', '/api/bridge/repo-data', async (req, env) => {
  await requireBridge(req, env);
  const b = await body(req);
  const id = Number(b.id);
  const r = await getRow(env, id);
  if (!r) return fail(404, '프로젝트를 찾을 수 없습니다.');
  if (b.notFound) {
    await env.DB.prepare('UPDATE projects SET needs_fetch=0, fetch_error=?, fetched_at=? WHERE id=?')
      .bind(str(b.error, 500) || '저장소를 찾을 수 없습니다.', nowIso(), id)
      .run();
  } else {
    const d = b.data || {};
    d.errors = Array.isArray(d.errors) ? d.errors.map((e) => String(e)) : [];
    d.needsFetch = 0;
    await applyRepoData(env, id, d);
  }
  return json({ prompt: buildPrompt(await getRow(env, id), await siteInfo(env)) });
});

route('POST', '/api/bridge/result', async (req, env) => {
  await requireBridge(req, env);
  const b = await body(req);
  if (b.type === 'test') {
    let test = null;
    try { test = JSON.parse((await getSetting(env, 'bridge_test')) || 'null'); } catch {}
    if (test && test.id === b.id) {
      Object.assign(test, {
        status: b.ok ? 'done' : 'failed',
        output: str(b.output, 300),
        error: str(b.error, 500),
        ms: Number(b.ms) || 0,
        doneAt: nowIso(),
      });
      await setSetting(env, 'bridge_test', JSON.stringify(test));
    }
    return json({ ok: true });
  }
  const id = Number(b.id);
  if (!(await getRow(env, id))) return json({ ok: true, gone: true });
  if (b.ok) {
    const { oneliner, body: md } = parseResult(b.output);
    await env.DB.prepare(
      "UPDATE projects SET analysis=?, ai_oneliner=?, analysis_status='done', analysis_error=NULL, analyzed_at=?, claimed_at=NULL WHERE id=? AND analysis_status='running'"
    )
      .bind(md, oneliner, nowIso(), id)
      .run();
  } else {
    await env.DB.prepare("UPDATE projects SET analysis_status='failed', analysis_error=?, claimed_at=NULL WHERE id=? AND analysis_status='running'")
      .bind(str(b.error, 500) || '알 수 없는 오류', id)
      .run();
  }
  return json({ ok: true });
});

route('POST', '/api/bridge/bye', async (req, env) => {
  await requireBridge(req, env);
  const b = await body(req);
  await touchBridge(env, { ...bridgeInfo(b), state: 'offline' }, true);
  // 이 브리지가 처리하던 작업은 대기열로 되돌림
  await env.DB.prepare("UPDATE projects SET analysis_status='pending', claimed_at=NULL WHERE analysis_status='running'").run();
  return json({ ok: true });
});

// ───────────────── 접근 제한 · 접속 기록 ─────────────────
// scope: off(제한 없음) | admin(관리자 페이지만) | site(사이트 전체)
// 허용 IP 대역 안에서는 그대로 접속, 밖에서는 관리자가 정한 접근 코드를 입력하면 30일짜리 승인 토큰(X-Access)을 받는다.
const ACCESS_DAYS = 30;
const ACCESS_KEYS = ['access_scope', 'access_ranges', 'access_code', 'access_ver', 'access_secret'];
let accessCache = null;

async function accessConf(env, fresh = false) {
  if (!fresh && accessCache && Date.now() - accessCache.at < 20_000) return accessCache;
  const { results } = await env.DB.prepare(`SELECT key, value FROM settings WHERE key IN (${ACCESS_KEYS.map(() => '?').join(',')})`)
    .bind(...ACCESS_KEYS)
    .all();
  const m = Object.fromEntries(results.map((r) => [r.key, r.value]));
  const rangesText = m.access_ranges || '';
  accessCache = {
    at: Date.now(),
    scope: ['admin', 'site'].includes(m.access_scope) ? m.access_scope : 'off',
    rangesText,
    ranges: parseRanges(rangesText).ranges,
    codeHash: m.access_code || '',
    ver: m.access_ver || '',
    secret: m.access_secret || '',
  };
  return accessCache;
}

// IPv4 / IPv6 → { v, n(BigInt) }
function ipToBig(ip) {
  ip = String(ip || '').trim();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    const p = ip.split('.').map(Number);
    if (p.some((x) => x > 255)) return null;
    return { v: 4, n: p.reduce((a, x) => (a << 8n) + BigInt(x), 0n) };
  }
  if (!ip.includes(':') || !/^[0-9a-fA-F:.]+$/.test(ip)) return null;
  const m4 = ip.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/); // ::ffff:1.2.3.4
  if (m4) {
    const v4 = ipToBig(m4[2]);
    if (!v4) return null;
    const hi = (v4.n >> 16n).toString(16);
    const lo = (v4.n & 0xffffn).toString(16);
    return ipToBig(`${m4[1]}${hi}:${lo}`);
  }
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let parts;
  if (halves.length === 2) {
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null;
    parts = [...head, ...Array(fill).fill('0'), ...tail];
  } else parts = head;
  if (parts.length !== 8 || parts.some((x) => !/^[0-9a-fA-F]{1,4}$/.test(x))) return null;
  return { v: 6, n: parts.reduce((a, x) => (a << 16n) + BigInt(parseInt(x, 16)), 0n) };
}

// "203.0.113.0/24", "198.51.100.7", "2001:db8::/48" (한 줄 또는 쉼표로 구분, # 뒤는 메모)
function parseRanges(text) {
  const ranges = [];
  const bad = [];
  for (const raw of String(text || '').split(/[\n,]/)) {
    const s = raw.replace(/#.*/, '').trim();
    if (!s) continue;
    const [addr, bits, extra] = s.split('/');
    const a = ipToBig(addr);
    const max = a && a.v === 4 ? 32 : 128;
    const b = bits === undefined ? max : /^\d{1,3}$/.test(bits) ? Number(bits) : -1;
    if (!a || extra !== undefined || b < 0 || b > max) {
      bad.push(s);
      continue;
    }
    const shift = BigInt(max - b);
    ranges.push({ v: a.v, shift, net: a.n >> shift });
  }
  return { ranges, bad };
}

function inRanges(ip, ranges) {
  const a = ipToBig(ip);
  return !!a && ranges.some((r) => r.v === a.v && a.n >> r.shift === r.net);
}

async function hmacHex(secret, msg) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const s = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg));
  return [...new Uint8Array(s)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
async function makeAccessToken(conf) {
  const exp = Date.now() + ACCESS_DAYS * 86_400_000;
  return `${exp}.${await hmacHex(conf.secret, `${conf.ver}.${exp}`)}`;
}
async function validAccessToken(conf, t) {
  if (!t || t.length > 200 || !conf.secret || !conf.codeHash) return false;
  const [exp, sig] = t.split('.');
  if (!/^\d{10,16}$/.test(exp || '') || Number(exp) < Date.now()) return false;
  return safeEqual(sig || '', await hmacHex(conf.secret, `${conf.ver}.${exp}`));
}

// 접근 제한을 받지 않는 API: 상태 확인, 코드 입력, 브리지(토큰으로 따로 인증)
function gateApplies(scope, path) {
  if (scope === 'site') return !/^\/api\/(health|site\.js$|access(\/|$)|bridge\/)/.test(path);
  if (scope === 'admin') return path.startsWith('/api/admin/');
  return false;
}
async function accessAllowed(req, conf, ip) {
  if (inRanges(ip, conf.ranges)) return 'inside';
  if (await validAccessToken(conf, req.headers.get('X-Access'))) return 'code';
  return null;
}
async function accessInfo(req, env, ip) {
  const conf = await accessConf(env);
  const how = conf.scope === 'off' ? 'open' : await accessAllowed(req, conf, ip);
  return {
    scope: conf.scope,
    ip,
    inside: inRanges(ip, conf.ranges),
    unlocked: how === 'code',
    locked: conf.scope === 'site' && !how, // 사이트 전체가 잠김
    adminLocked: conf.scope !== 'off' && !how, // 관리자 페이지가 잠김
    hasCode: !!conf.codeHash,
    days: ACCESS_DAYS,
  };
}

// 접속 기록 (dedupeMs 동안 같은 IP·종류는 한 번만 기록해 D1 쓰기를 아낀다)
const logSeen = new Map();
async function logAccess(env, req, ip, kind, path, dedupeMs = 0) {
  try {
    if (dedupeMs) {
      const key = `${ip}|${kind}|${path}`;
      const last = logSeen.get(key);
      if (last && Date.now() - last < dedupeMs) return;
      logSeen.set(key, Date.now());
      if (logSeen.size > 5000) logSeen.clear();
      const dup = await env.DB.prepare('SELECT 1 FROM access_log WHERE ip = ? AND kind = ? AND path IS ? AND at > ? LIMIT 1')
        .bind(ip, kind, path || null, Date.now() - dedupeMs)
        .first();
      if (dup) return;
    }
    await env.DB.prepare('INSERT INTO access_log(at, ip, country, kind, path, ua) VALUES(?, ?, ?, ?, ?, ?)')
      .bind(Date.now(), ip, (req.cf && req.cf.country) || null, kind, path ? String(path).slice(0, 200) : null, (req.headers.get('User-Agent') || '').slice(0, 300))
      .run();
  } catch (e) {
    console.error('access log', e);
  }
}

route('GET', '/api/access', async (req, env, _, ip) => json(await accessInfo(req, env, ip)));

route('POST', '/api/access/unlock', async (req, env, _, ip, ctx) => {
  if (!rateLimit('acc:' + ip, 10, 10 * 60_000)) return fail(429, '시도가 너무 많습니다. 10분 후 다시 시도하세요.');
  const conf = await accessConf(env, true);
  const b = await body(req);
  if (!conf.codeHash || !(await verifyPassword(String(b.code || ''), conf.codeHash))) {
    ctx.waitUntil(logAccess(env, req, ip, 'code-fail', '/access'));
    return fail(403, '접근 코드가 일치하지 않습니다.');
  }
  ctx.waitUntil(logAccess(env, req, ip, 'code-ok', '/access'));
  return json({ token: await makeAccessToken(conf), days: ACCESS_DAYS });
});

async function adminAccessView(req, env, ip) {
  const conf = await accessConf(env, true);
  return { scope: conf.scope, ranges: conf.rangesText, hasCode: !!conf.codeHash, ip, inside: inRanges(ip, conf.ranges), days: ACCESS_DAYS };
}

route('GET', '/api/admin/access', async (req, env, _, ip) => {
  await requireAdmin(req, env);
  return json(await adminAccessView(req, env, ip));
});

route('PUT', '/api/admin/access', async (req, env, _, ip) => {
  await requireAdmin(req, env);
  const b = await body(req);
  const scope = ['off', 'admin', 'site'].includes(b.scope) ? b.scope : null;
  if (!scope) return fail(400, '적용 범위를 고르세요.');
  const rangesText = String(b.ranges ?? '').slice(0, 5000);
  const { ranges, bad } = parseRanges(rangesText);
  if (bad.length) return fail(400, `IP 대역 형식이 올바르지 않습니다: ${bad.slice(0, 3).join(', ')}`);
  const code = typeof b.code === 'string' ? b.code : '';
  if (code && (code.length < 4 || code.length > 64)) return fail(400, '접근 코드는 4~64자로 정하세요.');
  const cur = await accessConf(env, true);
  if (scope !== 'off' && !code && !cur.codeHash) return fail(400, '외부 접속용 접근 코드를 먼저 정하세요.');
  if (scope !== 'off' && !ranges.length && !code && !cur.codeHash) return fail(400, '허용 IP 대역이나 접근 코드가 필요합니다.');
  await setSetting(env, 'access_ranges', rangesText.trim());
  if (code) await setSetting(env, 'access_code', await hashPassword(code));
  if (!cur.secret) await setSetting(env, 'access_secret', randomToken(32));
  if (code || b.resetTokens === true || !cur.ver) await setSetting(env, 'access_ver', randomToken(8)); // 기존 외부 승인 만료
  await setSetting(env, 'access_scope', scope);
  const conf = await accessConf(env, true);
  // 관리자 본인이 허용 대역 밖이면, 저장과 동시에 이 브라우저용 승인 토큰을 준다 (스스로 잠기지 않도록)
  const token = conf.scope !== 'off' && !inRanges(ip, conf.ranges) && conf.codeHash ? await makeAccessToken(conf) : null;
  return json({ ...(await adminAccessView(req, env, ip)), token });
});

route('GET', '/api/admin/access-log', async (req, env) => {
  await requireAdmin(req, env);
  const q = new URL(req.url).searchParams;
  const days = Math.min(Math.max(Number(q.get('days')) || 7, 1), 90);
  const since = Date.now() - days * 86_400_000;
  await env.DB.prepare('DELETE FROM access_log WHERE at < ?').bind(Date.now() - 90 * 86_400_000).run(); // 90일 보관
  const conf = await accessConf(env);
  const ipQ = (q.get('ip') || '').trim().slice(0, 64);
  const { results: rows } = await env.DB.prepare(
    `SELECT at, ip, country, kind, path, ua FROM access_log WHERE at >= ? ${ipQ ? 'AND ip = ?' : ''} ORDER BY at DESC LIMIT 500`,
  ).bind(...(ipQ ? [since, ipQ] : [since])).all();
  const { results: byIp } = await env.DB.prepare(
    `SELECT ip, MAX(country) AS country, COUNT(*) AS n, MIN(at) AS first, MAX(at) AS last,
       SUM(kind = 'visit') AS visits, SUM(kind = 'pdf') AS pdfs, SUM(kind = 'blocked') AS blocked,
       SUM(kind IN ('code-ok', 'code-fail')) AS codes, SUM(kind IN ('admin-login', 'admin-fail')) AS admins
     FROM access_log WHERE at >= ? GROUP BY ip ORDER BY last DESC LIMIT 300`,
  ).bind(since).all();
  const mark = (r) => ({ ...r, inside: inRanges(r.ip, conf.ranges) });
  return json({ days, rows: rows.map(mark), byIp: byIp.map(mark) });
});

route('DELETE', '/api/admin/access-log', async (req, env) => {
  await requireAdmin(req, env);
  await env.DB.prepare('DELETE FROM access_log').run();
  return json({ ok: true });
});


// ───────── 변경 표시 ─────────
// 브라우저는 /api/health 의 dataVer 만 보고, 바뀌었을 때만 목록 전체를 다시 받는다 (D1 읽기 절약).
// 화면 내용이 안 바뀌는 쓰기 요청은 제외.
const NO_BUMP = /^\/api\/(access|admin\/(login|logout|access|bridge|password)|bridge\/(claim|bye)|pdf-uploads\/[a-f0-9]+\/\d+$|projects\/\d+\/verify|shares\/\d+\/verify)/;
async function bumpDataVer(env) {
  try { await setSetting(env, 'data_ver', String(Date.now())); } catch {}
}

// ───────────────── 진입점 ─────────────────
export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const ip = req.headers.get('CF-Connecting-IP') || 'local';
    try {
      await init(env);
      const conf = await accessConf(env);
      if (gateApplies(conf.scope, url.pathname) && !(await accessAllowed(req, conf, ip))) {
        ctx.waitUntil(logAccess(env, req, ip, 'blocked', url.pathname, 10 * 60_000));
        return json({ error: '외부에서 접속하셨습니다. 접근 코드를 입력하세요.', code: 'ACCESS_REQUIRED', scope: conf.scope }, 403);
      }
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = url.pathname.match(r.re);
        if (m) {
          const res = await r.handler(req, env, m.slice(1), ip, ctx);
          if (req.method !== 'GET' && res.status < 400 && !NO_BUMP.test(url.pathname)) ctx.waitUntil(bumpDataVer(env));
          return res;
        }
      }
      return fail(404, '없는 API 입니다.');
    } catch (e) {
      if (e instanceof HttpError) return fail(e.status, e.message);
      if (e instanceof GithubError) return fail(e.status >= 400 && e.status < 600 ? e.status : 400, e.message);
      console.error(e);
      return fail(500, '서버 오류가 발생했습니다.');
    }
  },
};
