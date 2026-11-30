// AI응용SW과 프로젝트 갤러리 - Cloudflare Worker API (D1 저장소)
// 분석은 관리자 PC에서 실행되는 "Claude 브리지"(bridge/bridge.js)가 작업을 받아가 처리한다.
import { parseGithubUrl, collectRepoData, GithubError } from './github.js';
import { buildPrompt, parseResult } from './prompt.js';
import { hashPassword, verifyPassword, randomToken, safeEqual } from './crypto.js';

const VERSION = '2.4.0';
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
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Voter',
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
const LIKES_COL = '(SELECT COUNT(*) FROM likes l WHERE l.project_id = projects.id) AS likes';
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

route('GET', '/api/health', async (req, env) => {
  const b = await bridgeState(env);
  return json({
    ok: true,
    version: VERSION,
    time: nowIso(),
    autoAnalyze: (await getSetting(env, 'auto_analyze', '1')) === '1',
    bridge: { online: b.online, claude: !!b.claudeAvailable, lastSeen: b.lastSeen },
  });
});

route('GET', '/api/projects', async (req, env) => {
  const { results } = await env.DB.prepare(`SELECT ${LIST_COLS} FROM projects ORDER BY id DESC`).all();
  const mine = await likedIds(env, req);
  return json({
    projects: results.map((r) => ({ ...toProject(r), liked: mine.has(r.id) })),
    cohorts: await listCohorts(env),
    display: { columns: await listColumns(env) },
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
  ]);
  return json({ ok: true });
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
route('POST', '/api/admin/login', async (req, env, _, ip) => {
  if (!rateLimit('admin:' + ip, 10, 10 * 60_000)) return fail(429, '시도가 너무 많습니다. 10분 후 다시 시도하세요.');
  const b = await body(req);
  const stored = await getSetting(env, 'admin_pw');
  if (!(await verifyPassword(String(b.password || ''), stored))) return fail(403, '관리자 비밀번호가 일치하지 않습니다.');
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
  if (!Number.isInteger(term) || term < 1 || term > 9) return fail(400, '기수는 1~9 사이로 입력하세요.');
  if (await cohortExists(env, year, term)) return fail(409, '이미 있는 기수입니다.');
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
        job: { type: 'analyze', id: row.id, url: row.url, needsFetch: !!row.needs_fetch, model, prompt: row.needs_fetch ? null : buildPrompt(row) },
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
  return json({ prompt: buildPrompt(await getRow(env, id)) });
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

// ───────────────── 진입점 ─────────────────
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const ip = req.headers.get('CF-Connecting-IP') || 'local';
    try {
      await init(env);
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = url.pathname.match(r.re);
        if (m) return await r.handler(req, env, m.slice(1), ip);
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
