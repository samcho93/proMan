// GitHub 저장소 / GitHub Pages 정보 수집 (Cloudflare Worker와 Node 브리지에서 함께 사용)
const API = 'https://api.github.com';

export class GithubError extends Error {
  constructor(message, status = 500) {
    super(message);
    this.status = status;
  }
}

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

/**
 * 입력 주소를 해석한다.
 *  - https://github.com/{owner}/{repo}[/...]       → type 'repo'
 *  - https://{owner}.github.io[/{repo}][/...]      → type 'pages'
 */
export function parseGithubUrl(input) {
  if (typeof input !== 'string') return null;
  let s = input.trim();
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const parts = u.pathname.split('/').filter(Boolean);

  if (host === 'github.com' || host === 'www.github.com') {
    if (parts.length < 2) return null;
    const owner = parts[0];
    const repo = parts[1].replace(/\.git$/i, '');
    if (!OWNER_RE.test(owner) || !REPO_RE.test(repo)) return null;
    return { type: 'repo', owner, repo, url: `https://github.com/${owner}/${repo}`, pagesUrl: null, rootRepo: null };
  }

  const m = host.match(/^([a-z0-9-]+)\.github\.io$/);
  if (m) {
    const owner = m[1];
    if (!OWNER_RE.test(owner)) return null;
    const rootRepo = `${owner}.github.io`;
    // 첫 경로가 파일(index.html 등)이면 사용자 루트 사이트로 본다
    const first = parts[0];
    const repo = first && !/\.[a-z0-9]{1,5}$/i.test(first) && REPO_RE.test(first) ? first : rootRepo;
    const pagesUrl = `https://${host}${u.pathname}`;
    return { type: 'pages', owner, repo, url: pagesUrl, pagesUrl, rootRepo };
  }

  // 그 밖의 공개 웹사이트 (Vercel, Netlify, Notion, 개인 도메인 등)
  if ((u.protocol === 'https:' || u.protocol === 'http:') && host.includes('.') && isSafeHost(host) && !u.username && !u.password) {
    u.hash = '';
    const url = u.href;
    return { type: 'site', owner: null, repo: null, url, pagesUrl: url, rootRepo: null, host: host.replace(/^www\./, '') };
  }
  return null;
}

function headers(token) {
  const h = { 'User-Agent': 'proMan-project-gallery', Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

function b64ToUtf8(b64) {
  const bin = atob(String(b64).replace(/\s+/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8').decode(bytes);
}

async function gh(pathname, token) {
  let res;
  try {
    res = await fetch(API + pathname, { headers: headers(token), signal: AbortSignal.timeout(15000) });
  } catch (e) {
    throw new GithubError('GitHub에 연결할 수 없습니다 (네트워크 확인)', 502);
  }
  if (res.status === 404) return null;
  if (res.status === 403 || res.status === 429) {
    throw new GithubError('GitHub API 요청 한도를 초과했습니다. (GITHUB_TOKEN 설정 시 한도 증가)', 429);
  }
  if (!res.ok) throw new GithubError(`GitHub API 오류 (${res.status})`, 502);
  return res.json();
}

function isSafeHost(hostname) {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return false;
  if (/^[\d.]+$/.test(h) || h.includes(':')) return false; // IP 리터럴 차단
  return true;
}

function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
}

export function htmlToText(html) {
  const title = decodeEntities(((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').trim());
  const desc = decodeEntities(
    ((html.match(/<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["']/i) || [])[1] || '').trim()
  );
  const text = decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
  // 사용 기술 추정용 단서: 외부 스크립트·스타일 주소와 generator 메타
  const gen = ((html.match(/<meta[^>]+name=["']generator["'][^>]*content=["']([^"']*)["']/i) || [])[1] || '').trim();
  const assets = [...html.matchAll(/<(?:script|link)[^>]+(?:src|href)=["']([^"']+\.(?:js|css|mjs)(?:\?[^"']*)?)["']/gi)]
    .map((m) => m[1].replace(/\?.*$/, ''))
    .filter((x, i, a) => a.indexOf(x) === i)
    .slice(0, 25);
  const hints = [
    gen && `generator: ${decodeEntities(gen)}`,
    /__NEXT_DATA__|\/_next\//.test(html) && 'Next.js 흔적',
    /data-reactroot|react(-dom)?(\.production)?(\.min)?\.js/i.test(html) && 'React 흔적',
    /data-v-[0-9a-f]{6,}|vue(\.runtime)?(\.global)?(\.prod)?(\.min)?\.js/i.test(html) && 'Vue 흔적',
    /\/assets\/index-[\w-]+\.js/.test(html) && 'Vite 빌드 흔적',
    /streamlit/i.test(html) && 'Streamlit 흔적',
    /gradio/i.test(html) && 'Gradio 흔적',
  ].filter(Boolean);
  return { title, desc, text: text.slice(0, 6000), assets, hints };
}

class PageError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status;
  }
}

/** GitHub Pages(또는 github.io에서 리다이렉트된 공개 사이트)의 텍스트를 가져온다 */
export async function fetchPageText(pageUrl) {
  let url = pageUrl;
  for (let i = 0; i < 4; i++) {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('잘못된 주소');
    if (!isSafeHost(u.hostname)) throw new Error('허용되지 않는 주소');
    const res = await fetch(url, {
      redirect: 'manual',
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; proMan-project-gallery)', Accept: 'text/html,*/*;q=0.8' },
      signal: AbortSignal.timeout(15000),
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      url = new URL(res.headers.get('location'), url).href;
      continue;
    }
    if (!res.ok) throw new PageError(`웹페이지 응답 오류 (${res.status})`, res.status);
    const html = (await res.text()).slice(0, 500_000);
    return htmlToText(html);
  }
  throw new Error('리다이렉트가 너무 많습니다');
}

/**
 * 저장소/페이지 정보를 모은다. 저장소가 없으면 GithubError(404)를 던진다.
 * 일시적인 오류(한도 초과 등)는 fetchError 에 기록하고 가능한 만큼 반환한다.
 */
export async function collectRepoData(parsed, { token } = {}) {
  if (parsed.type === 'site') return collectSiteData(parsed);
  const g = (p) => gh(p, token);
  const out = {
    owner: parsed.owner,
    repo: parsed.repo,
    title: parsed.repo,
    repoDesc: null,
    language: null,
    topics: [],
    stars: 0,
    readme: null,
    readmePath: null,
    readmeBranch: null,
    treeText: null,
    pagesUrl: parsed.pagesUrl,
    pageText: null,
    errors: [],
  };

  let info = null;
  try {
    info = await g(`/repos/${parsed.owner}/${parsed.repo}`);
    if (!info && parsed.type === 'pages' && parsed.rootRepo && parsed.repo !== parsed.rootRepo) {
      // owner.github.io/some-path 가 실제로는 루트 사이트의 하위 경로인 경우
      info = await g(`/repos/${parsed.owner}/${parsed.rootRepo}`);
    }
  } catch (e) {
    if (parsed.type === 'repo') throw e;
    out.errors.push(e.message);
  }

  if (!info && parsed.type === 'repo' && out.errors.length === 0) {
    throw new GithubError('공개 저장소를 찾을 수 없습니다. 주소와 공개(Public) 여부를 확인하세요.', 404);
  }

  if (info) {
    if (info.private) throw new GithubError('비공개 저장소는 등록할 수 없습니다.', 400);
    out.owner = info.owner?.login || parsed.owner;
    out.repo = info.name;
    out.title = info.name;
    out.repoDesc = info.description || null;
    out.language = info.language || null;
    out.topics = Array.isArray(info.topics) ? info.topics : [];
    out.stars = info.stargazers_count || 0;
    out.readmeBranch = info.default_branch || 'main';

    try {
      const rd = await g(`/repos/${out.owner}/${out.repo}/readme`);
      if (rd && rd.content) {
        out.readme = b64ToUtf8(rd.content);
        out.readmePath = rd.path || 'README.md';
      }
    } catch (e) {
      out.errors.push('README: ' + e.message);
    }

    try {
      const tree = await g(
        `/repos/${out.owner}/${out.repo}/git/trees/${encodeURIComponent(out.readmeBranch)}?recursive=1`
      );
      if (tree && Array.isArray(tree.tree)) {
        out.treeText = tree.tree
          .filter((t) => t.type === 'blob' && !/(^|\/)(node_modules|\.git|dist|build|venv|\.venv)\//.test(t.path))
          .map((t) => t.path)
          .slice(0, 300)
          .join('\n');
      }
    } catch (e) {
      out.errors.push('파일 목록: ' + e.message);
    }

    if (!out.pagesUrl) {
      if (info.homepage && /^https?:\/\//i.test(info.homepage)) out.pagesUrl = info.homepage;
      else if (info.has_pages) {
        const o = out.owner.toLowerCase();
        out.pagesUrl =
          out.repo.toLowerCase() === `${o}.github.io` ? `https://${o}.github.io/` : `https://${o}.github.io/${out.repo}/`;
      }
    }
  }

  if (out.pagesUrl) {
    try {
      const pt = await fetchPageText(out.pagesUrl);
      out.pageText = pageTextOf(pt);
      if (!info && pt.title) out.title = pt.title.slice(0, 80);
    } catch (e) {
      if (parsed.type === 'pages' && !info) {
        throw new GithubError('웹페이지를 불러올 수 없습니다. 주소를 확인하세요. (' + e.message + ')', 404);
      }
      out.errors.push('웹페이지: ' + e.message);
    }
  }

  return out;
}

const pageTextOf = (pt) =>
  [
    pt.title && `제목: ${pt.title}`,
    pt.desc && `설명: ${pt.desc}`,
    pt.hints?.length && `기술 단서: ${pt.hints.join(', ')}`,
    pt.assets?.length && `불러오는 파일: ${pt.assets.join(', ')}`,
    pt.text,
  ].filter(Boolean).join('\n');

/**
 * 일반 웹사이트 정보. 없는 주소(404/410)면 GithubError(404)를 던지고,
 * 그 밖의 실패(봇 차단, 시간 초과 등)는 등록은 받되 브리지가 다시 가져오도록 표시한다.
 */
async function collectSiteData(parsed) {
  const out = {
    owner: null, repo: null, title: parsed.host, repoDesc: null, language: null, topics: [], stars: 0,
    readme: null, readmePath: null, readmeBranch: null, treeText: null,
    pagesUrl: parsed.url, pageText: null, errors: [],
  };
  try {
    const pt = await fetchPageText(parsed.url);
    out.pageText = pageTextOf(pt);
    if (pt.title) out.title = pt.title.slice(0, 80);
    if (pt.desc) out.repoDesc = pt.desc.slice(0, 1000);
  } catch (e) {
    if (e instanceof PageError && (e.status === 404 || e.status === 410)) {
      throw new GithubError('웹페이지를 찾을 수 없습니다 (404). 주소를 확인하세요.', 404);
    }
    out.errors.push('웹페이지에 연결할 수 없습니다: ' + (e.name === 'TimeoutError' ? '응답 시간 초과' : e.message));
  }
  return out;
}
