/* AI응용SW과 프로젝트 갤러리 - 프론트엔드 (빌드 도구 없이 동작) */
(() => {
  'use strict';

  // ───────── 서버 주소 결정 ─────────
  const CFG = window.PROMAN_CONFIG || {};
  const LS_SERVER = 'proman.server';
  const LS_ACCESS = 'proman.access'; // 외부 접속 승인 토큰 (접근 코드 확인 후 30일)
  const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const lsSet = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} };
  const ssGet = (k) => { try { return sessionStorage.getItem(k); } catch { return null; } };
  const ssSet = (k, v) => { try { v == null ? sessionStorage.removeItem(k) : sessionStorage.setItem(k, v); } catch {} };

  // 좋아요용 브라우저 ID (회원가입 없이 한 브라우저에서 프로젝트당 한 번)
  let voterId = lsGet('proman.voter');
  if (!/^[a-f0-9]{32}$/.test(voterId || '')) {
    const a = new Uint8Array(16);
    crypto.getRandomValues(a);
    voterId = [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
    lsSet('proman.voter', voterId);
  }

  const qsServer = new URLSearchParams(location.search).get('server');
  if (qsServer) lsSet(LS_SERVER, qsServer);
  const servedByServer = !location.hostname.endsWith('github.io') && location.protocol !== 'file:';

  function apiBase() {
    const saved = lsGet(LS_SERVER);
    if (saved) return saved.replace(/\/+$/, '');
    if (servedByServer) return '';
    return String(CFG.apiBase || 'http://localhost:3000').replace(/\/+$/, '');
  }
  function apiBaseLabel() {
    return apiBase() || location.origin;
  }

  // ───────── 상수 ─────────
  const FIELDS = [
    '웹 프론트엔드', '웹 풀스택', '백엔드/API', '모바일 앱', 'AI/머신러닝', '딥러닝/컴퓨터비전',
    '자연어처리/LLM', '데이터 분석/시각화', 'IoT/임베디드', '게임', '자동화/업무도구', '기타',
  ];
  const STATUS = {
    none: { t: 'AI 분석 대기 안 함', c: '' },
    pending: { t: 'AI 분석 대기', c: 'warn' },
    running: { t: 'AI 분석 중', c: 'warn' },
    done: { t: 'AI 분석 완료', c: 'ok' },
    failed: { t: 'AI 분석 실패', c: 'danger' },
  };

  // ───────── 상태 ─────────
  const state = {
    server: 'unknown', // unknown | ok | down
    health: null,
    projects: [],
    cohorts: [], // 관리자가 만든 기수 목록 [{year, term, count}]
    loaded: false,
    filter: { q: '', cohort: '', field: '', sort: 'new' },
    columns: 2, // 대문 화면 한 행당 열 개수 (관리자 설정)
    statsBy: null, // 등록자 랭킹 기준: likes(좋아요 순) | count(자료 올린 순), null이면 자동
    adminToken: ssGet('proman.admin'),
    adminStatus: null,
    detailTimer: null,
    locked: null, // 접근 제한: null | 'site'(사이트 전체 잠김) | 'admin'(관리자 페이지 잠김)
    access: null,
    adminDirty: false, // 관리자 화면에서 고치는 중이면 자동 새로고침 안 함
    cameFromApp: false,
  };

  // ───────── 유틸 ─────────
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
  // 사이트 정보 (서버의 /api/site.js 가 먼저 넣어 줌). termStyle: term = "26년 2기", half = "26년 하반기"
  let site = Object.assign(
    { title: 'AI응용SW과 프로젝트 갤러리', org: '분당융합기술교육원', course: 'AI응용소프트웨어과', termStyle: 'term' },
    window.PROMAN_SITE || {},
  );
  const isHalf = () => site.termStyle === 'half';
  const halfName = (t) => (Number(t) === 1 ? '상반기' : '하반기');
  const cohortLabel = (y, t) => `${String(y).slice(-2)}년 ${isHalf() ? halfName(t) : `${t}기`}`;
  const cohortFull = (y, t) => `${y}년 ${isHalf() ? halfName(t) : `${t}기`}`;
  function applySite(next) {
    if (next) site = Object.assign({}, site, next);
    const who = [site.org, site.course].filter(Boolean).join(' ');
    document.title = site.title;
    const strong = document.querySelector('.brand-text strong');
    const small = document.querySelector('.brand-text small');
    if (strong) strong.textContent = site.title;
    if (small) small.textContent = site.org || site.course || '';
    const foot = document.querySelector('footer.footer');
    if (foot) foot.textContent = `${who ? `${who} · ` : ''}학생 프로젝트 공유 공간`;
    const meta = document.querySelector('meta[name=description]');
    if (meta) meta.content = `${who} 기수별 프로젝트 등록·검색 갤러리`.trim();
  }
  applySite();
  const fmtDate = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
  };
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

  class ServerDownError extends Error {}
  class LockedError extends ServerDownError {} // 접근 코드가 필요함 (화면은 잠금 안내로 바뀌므로 조용히 처리)

  async function api(path, { method = 'GET', body, admin = false } = {}) {
    const headers = apiHeaders(admin);
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res;
    try {
      res = await fetch(apiBase() + path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout ? AbortSignal.timeout(60000) : undefined,
      });
    } catch (e) {
      setServer('down');
      throw new ServerDownError('서버가 켜져 있지 않습니다.');
    }
    setServer('ok');
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok) {
      if (res.status === 403 && data && data.code === 'ACCESS_REQUIRED') {
        lsSet(LS_ACCESS, null);
        const next = data.scope === 'site' ? 'site' : 'admin';
        if (state.locked !== next) {
          state.locked = next;
          render();
        }
        throw new LockedError(data.error);
      }
      if (res.status === 401 && admin) {
        state.adminToken = null;
        ssSet('proman.admin', null);
      }
      const err = new Error((data && data.error) || `요청 실패 (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  let toastTimer;
  function toast(msg, isError = false) {
    const el = $('#toast');
    el.textContent = msg;
    el.className = 'toast' + (isError ? ' error' : '');
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.hidden = true), 3200);
  }

  function setServer(s) {
    if (state.server === s) return;
    const prev = state.server;
    state.server = s;
    const pill = $('#serverPill');
    pill.classList.toggle('ok', s === 'ok');
    pill.classList.toggle('down', s === 'down');
    $('.label', pill).textContent = s === 'ok' ? '서버 연결됨' : s === 'down' ? '서버 꺼짐' : '확인 중';
    if (s === 'down') {
      closeModal();
      render();
    } else if (prev === 'down' && s === 'ok') {
      loadProjects().then(render);
    }
  }

  async function checkHealth() {
    try {
      state.health = await api('/api/health');
      if (state.health.site && JSON.stringify(state.health.site) !== JSON.stringify(site)) {
        const styleChanged = state.health.site.termStyle !== site.termStyle;
        applySite(state.health.site);
        if (styleChanged && state.loaded) render();
      }
      applyAccess(state.health.access);
    } catch {}
  }

  // ───────── 라우팅 ─────────
  function route() {
    const h = location.hash.replace(/^#/, '') || '/';
    const [path, id] = h.split('/').filter(Boolean);
    return { path: path || 'list', id };
  }

  function render() {
    const r = route();
    $$('.nav a').forEach((a) => a.classList.toggle('active', a.dataset.nav === r.path || (r.path === 'p' && a.dataset.nav === 'list')));
    const app = $('#app');
    if (state.server === 'down') {
      app.innerHTML = downView();
      bindDown();
      return;
    }
    if (state.locked === 'site' || (state.locked === 'admin' && r.path === 'admin')) {
      closePdfView();
      app.innerHTML = gateView();
      bindGate();
      return;
    }
    if (r.path !== 'pdf') closePdfView();
    if (r.path === 'pdf' && r.id) return renderPdf(app, Number(r.id));
    if (r.path === 'register') return renderRegister(app);
    if (r.path === 'admin') return renderAdmin(app);
    if (r.path === 'shares') return renderShares(app);
    renderList(app);
    if (r.path === 'p' && r.id) openDetail(Number(r.id), false);
  }

  // ───────── 접근 제한 (외부 접속 시 접근 코드) ─────────
  function gateView() {
    const a = state.access || {};
    const adminOnly = state.locked === 'admin';
    return `
      <section class="card down-box gate-box">
        <div class="down-icon gate-icon" aria-hidden="true">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>
        </div>
        <h2>${adminOnly ? '관리자 페이지는 교육원 내부에서만 열 수 있습니다' : '교육원 내부에서만 접속할 수 있습니다'}</h2>
        <p>외부에서 접속하셨습니다. 담당 선생님(관리자)께 받은 <b>접근 코드</b>를 입력하세요.</p>
        <form id="gateForm" class="gate-form">
          <input class="input" id="gateCode" type="password" autocomplete="off" placeholder="접근 코드" aria-label="접근 코드" required />
          <button class="btn primary">확인</button>
        </form>
        <div id="gateMsg"></div>
        <p class="small muted" style="margin-top:14px">확인되면 이 브라우저에서는 ${a.days || 30}일 동안 다시 묻지 않습니다.${a.ip ? `<br>지금 접속한 IP: <code>${esc(a.ip)}</code>` : ''}</p>
        ${adminOnly ? '<p class="small"><a href="#/">← 프로젝트 목록으로</a></p>' : ''}
      </section>`;
  }
  function bindGate() {
    const f = $('#gateForm');
    if (!f) return;
    setTimeout(() => $('#gateCode') && $('#gateCode').focus(), 30);
    f.onsubmit = async (e) => {
      e.preventDefault();
      const btn = $('button', f);
      btn.disabled = true;
      try {
        const d = await api('/api/access/unlock', { method: 'POST', body: { code: $('#gateCode').value } });
        lsSet(LS_ACCESS, d.token);
        state.locked = null;
        toast('확인되었습니다.');
        await boot();
      } catch (err) {
        btn.disabled = false;
        if (err instanceof ServerDownError) return;
        $('#gateMsg').innerHTML = `<div class="alert error" style="margin-top:10px">${esc(err.message)}</div>`;
      }
    };
  }
  function applyAccess(a) {
    if (!a) return;
    state.access = a;
    const next = a.locked ? 'site' : a.adminLocked ? 'admin' : null;
    if (next !== state.locked) {
      state.locked = next;
      render();
    }
  }

  // ───────── PDF ─────────
  const fmtSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`);
  const PDF_MAX = 20 * 1024 * 1024;

  function bytesToB64(u8) {
    let s = '';
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function b64ToBytes(b64) {
    const s = atob(b64);
    const u = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
    return u;
  }
  function apiHeaders(admin) {
    const h = { 'X-Voter': voterId };
    const acc = lsGet(LS_ACCESS);
    if (acc) h['X-Access'] = acc;
    if (admin && state.adminToken) h.Authorization = `Bearer ${state.adminToken}`;
    return h;
  }

  // 파일을 1MB씩 나눠 올린다. onProgress(0~1)
  async function uploadPdf(projectId, file, { password, admin }, onProgress = () => {}) {
    if (!file) return null;
    if (file.size > PDF_MAX) throw new Error('PDF는 20MB 이하만 올릴 수 있습니다.');
    const head = new Uint8Array(await file.slice(0, 5).arrayBuffer());
    if (String.fromCharCode(...head) !== '%PDF-') throw new Error('PDF 파일이 아닙니다. (.pdf 파일만 올릴 수 있습니다)');
    const s = await api(`/api/projects/${projectId}/pdf`, { method: 'POST', admin, body: { password: password || '', name: file.name, size: file.size } });
    for (let i = 0; i < s.chunks; i++) {
      const part = new Uint8Array(await file.slice(i * s.chunkSize, (i + 1) * s.chunkSize).arrayBuffer());
      let res;
      for (let tryNo = 0; tryNo < 3; tryNo++) {
        try {
          res = await fetch(`${apiBase()}/api/pdf-uploads/${s.uploadId}/${i}`, { method: 'PUT', headers: { ...apiHeaders(false), 'Content-Type': 'text/plain' }, body: bytesToB64(part) });
          if (res.ok || res.status < 500) break;
        } catch (e) {
          if (tryNo === 2) throw new Error('업로드 중 연결이 끊겼습니다. 다시 시도하세요.');
        }
      }
      if (!res.ok) {
        let m = '';
        try { m = (await res.json()).error; } catch {}
        throw new Error(m || `업로드 실패 (${res.status})`);
      }
      onProgress((i + 1) / s.chunks);
    }
    const d = await api(`/api/pdf-uploads/${s.uploadId}/finish`, { method: 'POST', body: {} });
    return d.pdf;
  }

  // PDF 내려받기 → Uint8Array (조각을 받아 브라우저에서 합침)
  const pdfCache = new Map(); // projectId -> { meta, bytes }
  async function fetchPdf(id, onProgress = () => {}) {
    const d = await api(`/api/projects/${id}/pdf`);
    const meta = d.pdf;
    const hit = pdfCache.get(id);
    if (hit && hit.meta.uploadId === meta.uploadId) return hit;
    const out = new Uint8Array(meta.size);
    let pos = 0;
    for (let i = 0; i < meta.chunks; i++) {
      let res;
      try {
        res = await fetch(`${apiBase()}/api/pdf/${meta.uploadId}/${i}`, { headers: apiHeaders(false) });
      } catch {
        throw new Error('PDF를 받는 중 연결이 끊겼습니다.');
      }
      if (!res.ok) throw new Error(`PDF를 불러오지 못했습니다 (${res.status})`);
      const part = b64ToBytes(await res.text());
      out.set(part, pos);
      pos += part.length;
      onProgress((i + 1) / meta.chunks);
    }
    const r = { meta, bytes: out };
    pdfCache.clear();
    pdfCache.set(id, r);
    return r;
  }

  let pdfjsReady = null;
  function loadPdfJs() {
    if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib);
    if (!pdfjsReady) {
      pdfjsReady = new Promise((resolve, reject) => {
        const sc = document.createElement('script');
        sc.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
        sc.onload = () => {
          if (!window.pdfjsLib) return reject(new Error('pdf.js'));
          window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
          resolve(window.pdfjsLib);
        };
        sc.onerror = () => { pdfjsReady = null; reject(new Error('pdf.js')); };
        document.head.appendChild(sc);
      });
    }
    return pdfjsReady;
  }

  // 별도 화면: #/pdf/:id
  let pdfView = null;
  function closePdfView() {
    if (!pdfView) return;
    const v = pdfView;
    pdfView = null;
    if (v.task) try { v.task.cancel(); } catch {}
    if (v.url) URL.revokeObjectURL(v.url);
    if (v.doc) v.doc.destroy();
    window.removeEventListener('resize', v.onResize);
    document.removeEventListener('keydown', v.onKey);
    document.removeEventListener('fullscreenchange', v.onResize);
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    document.body.classList.remove('pdf-mode');
  }

  // 판서 팔레트
  const INK_COLORS = [['#111827', '검정'], ['#e11d48', '빨강'], ['#2563eb', '파랑'], ['#16a34a', '초록'], ['#f59e0b', '주황'], ['#ffffff', '흰색']];
  const HL_COLORS = [['#fde047', '노랑'], ['#86efac', '연두'], ['#7dd3fc', '하늘'], ['#f9a8d4', '분홍']];
  const INK_SIZES = [['s', '가늘게', 2], ['m', '보통', 4], ['l', '굵게', 8]];
  const ICON = {
    hand: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 11V6a2 2 0 0 0-4 0v5"/><path d="M14 10V4a2 2 0 0 0-4 0v6"/><path d="M10 10.5V6a2 2 0 0 0-4 0v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.9-5.9-2.3l-3.6-3.6a2 2 0 0 1 2.8-2.8L7 15"/></svg>',
    pen: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
    hl: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 11-6 6v3h9l3-3"/><path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4"/></svg>',
    eraser: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m7 21-4.3-4.3a1 1 0 0 1 0-1.4l9.6-9.6a1 1 0 0 1 1.4 0l5.6 5.6a1 1 0 0 1 0 1.4L13 21"/><path d="M22 21H7"/><path d="m5 11 9 9"/></svg>',
    undo: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>',
    trash: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>',
    image: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/></svg>',
    zoom: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/><path d="M11 8v6"/><path d="M8 11h6"/></svg>',
    full: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/></svg>',
  };

  // 별도 화면: #/pdf/:id  — 한 페이지씩 보기 + 판서
  async function renderPdf(app, id) {
    closePdfView();
    const view = {
      id, page: 1, fit: true, scale: 1, task: null,
      tool: 'hand', color: INK_COLORS[1][0], hlColor: HL_COLORS[0][0], size: 'm',
      ink: {}, hist: {}, // 페이지별 선 / 되돌리기 기록 (좌표는 PDF 단위)
    };
    pdfView = view;
    document.body.classList.add('pdf-mode');
    const p = state.projects.find((x) => x.id === id);
    const title = p ? p.title || p.repo || '프로젝트' : 'PDF';
    app.innerHTML = `
      <div class="pdf-view" id="pdfView">
        <div class="pdf-bar card">
          <div class="pdf-row">
            <button class="btn sm" id="pdfHome" title="프로젝트 목록으로">⌂ 홈</button>
            <div class="pdf-title">
              <strong>${esc(title)}</strong>
              <span class="small muted" id="pdfInfo">${p ? `${esc(p.name)} · ${cohortLabel(p.cohortYear, p.cohortTerm)}` : ''}</span>
            </div>
            <div class="pdf-nav" role="group" aria-label="페이지 이동">
              <button class="btn sm" id="pgFirst" title="처음 페이지 (Home)" aria-label="처음 페이지" disabled>⏮</button>
              <button class="btn sm" id="pgPrev" title="이전 페이지 (←)" disabled>◀ 이전</button>
              <span class="pg-box"><input class="input" id="pgNum" inputmode="numeric" value="1" aria-label="페이지 번호" disabled /> / <span id="pgTotal">-</span></span>
              <button class="btn sm" id="pgNext" title="다음 페이지 (→, Space)" disabled>다음 ▶</button>
              <button class="btn sm" id="pgLast" title="마지막 페이지 (End)" aria-label="마지막 페이지" disabled>⏭</button>
            </div>
            <div class="pdf-tools">
              <button class="btn sm" id="pdfOut" aria-label="축소" title="축소" disabled>−</button>
              <button class="btn sm pdf-zoom" id="pdfFit" title="한 페이지가 화면에 다 보이게" disabled>맞춤</button>
              <button class="btn sm" id="pdfIn" aria-label="확대" title="확대" disabled>＋</button>
              <button class="btn sm icon-btn" id="pdfFull" title="전체 화면 (F)" aria-label="전체 화면">${ICON.full}</button>
              <a class="btn sm" id="pdfOpen" target="_blank" rel="noopener" aria-disabled="true">새 창</a>
              <a class="btn sm primary" id="pdfDown" aria-disabled="true">다운로드</a>
            </div>
          </div>
          <div class="ink-bar" role="toolbar" aria-label="판서 도구">
            <div class="ink-group">
              <button class="ink-tool on" data-tool="hand" title="보기 (판서 끄기, 밀어서 페이지 넘김)" aria-pressed="true">${ICON.hand}<span>보기</span></button>
              <button class="ink-tool" data-tool="pen" title="펜 (P)" aria-pressed="false">${ICON.pen}<span>펜</span></button>
              <button class="ink-tool" data-tool="hl" title="형광펜 (H)" aria-pressed="false">${ICON.hl}<span>형광펜</span></button>
              <button class="ink-tool" data-tool="eraser" title="지우개 - 닿은 선을 지움 (E)" aria-pressed="false">${ICON.eraser}<span>지우개</span></button>
              <button class="ink-tool" data-tool="zoom" title="부분 확대 - 확대할 곳을 끌어서 고르거나 눌러서 확대 (Z)" aria-pressed="false">${ICON.zoom}<span>부분확대</span></button>
            </div>
            <div class="ink-group ink-colors" id="inkColors"></div>
            <div class="ink-group">
              ${INK_SIZES.map(([k, t, w]) => `<button class="ink-size ${k === view.size ? 'on' : ''}" data-size="${k}" title="${t}" aria-label="${t}"><i style="width:${w + 3}px;height:${w + 3}px"></i></button>`).join('')}
            </div>
            <div class="ink-group">
              <button class="ink-tool" id="inkUndo" title="되돌리기 (Ctrl+Z)">${ICON.undo}<span>되돌리기</span></button>
              <button class="ink-tool" id="inkClear" title="이 페이지 판서 모두 지우기">${ICON.trash}<span>지우기</span></button>
              <button class="ink-tool" id="inkSave" title="이 페이지를 판서와 함께 그림(PNG)으로 저장">${ICON.image}<span>그림 저장</span></button>
            </div>
          </div>
        </div>
        <div class="pdf-stage" id="pdfStage"><div class="empty"><span class="spinner"></span> <span id="pdfProg">PDF 불러오는 중…</span></div></div>
      </div>`;
    $('#pdfHome').onclick = () => { location.hash = '#/'; };

    // 팔레트 (PDF를 불러오는 동안에도 고를 수 있음)
    const drawColors = () => {
      const list = view.tool === 'hl' ? HL_COLORS : INK_COLORS;
      const cur = view.tool === 'hl' ? view.hlColor : view.color;
      $('#inkColors').innerHTML = list.map(([c, t]) => `<button class="ink-color ${c === cur ? 'on' : ''}" data-color="${c}" style="--c:${c}" title="${t}" aria-label="${t}" aria-pressed="${c === cur}"></button>`).join('');
      $$('[data-color]').forEach((b) => (b.onclick = () => {
        if (view.tool === 'hl') view.hlColor = b.dataset.color;
        else view.color = b.dataset.color;
        if (view.tool === 'hand' || view.tool === 'eraser' || view.tool === 'zoom') setTool('pen');
        else drawColors();
      }));
    };
    const setTool = (t) => {
      view.tool = t;
      $$('[data-tool]').forEach((b) => { const on = b.dataset.tool === t; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
      const stage = $('#pdfStage');
      if (stage) stage.dataset.tool = t;
      drawColors();
    };
    $$('[data-tool]').forEach((b) => (b.onclick = () => setTool(b.dataset.tool)));
    $$('[data-size]').forEach((b) => (b.onclick = () => {
      view.size = b.dataset.size;
      $$('[data-size]').forEach((x) => x.classList.toggle('on', x === b));
      if (view.tool === 'hand' || view.tool === 'eraser' || view.tool === 'zoom') setTool('pen');
    }));
    drawColors();
    $('#pdfFull').onclick = () => {
      const el = $('#pdfView');
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else if (el.requestFullscreen) el.requestFullscreen().catch(() => toast('이 브라우저는 전체 화면을 지원하지 않습니다.', true));
    };

    let file;
    try {
      [file] = await Promise.all([
        fetchPdf(id, (r) => { const el = $('#pdfProg'); if (el && pdfView === view) el.textContent = `PDF 불러오는 중… ${Math.round(r * 100)}%`; }),
        loadPdfJs().catch(() => null),
      ]);
    } catch (e) {
      if (pdfView !== view) return;
      if (e instanceof ServerDownError) return;
      $('#pdfStage').innerHTML = `<div class="card empty">${esc(e.message)}<br><br><a class="btn" href="#/">목록으로</a></div>`;
      return;
    }
    if (pdfView !== view) return;
    const { meta, bytes } = file;
    $('#pdfInfo').textContent = `${p ? `${p.name} · ${cohortLabel(p.cohortYear, p.cohortTerm)} · ` : ''}${meta.name} (${fmtSize(meta.size)})`;
    view.url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    const open = $('#pdfOpen');
    open.href = view.url;
    open.removeAttribute('aria-disabled');
    const down = $('#pdfDown');
    down.href = view.url;
    down.download = meta.name;
    down.removeAttribute('aria-disabled');

    const stage = $('#pdfStage');
    if (!window.pdfjsLib) {
      // pdf.js를 못 불러오면 브라우저 기본 PDF 보기 (판서·페이지 버튼 없이)
      $('.ink-bar').hidden = true;
      stage.innerHTML = `<iframe class="pdf-frame" src="${view.url}" title="${esc(meta.name)}"></iframe>`;
      return;
    }
    try {
      view.doc = await window.pdfjsLib.getDocument({ data: bytes.slice() }).promise;
    } catch {
      if (pdfView !== view) return;
      stage.innerHTML = `<div class="card empty">PDF를 열 수 없습니다. 파일이 손상되었을 수 있습니다.<br><br><a class="btn" href="${view.url}" download="${esc(meta.name)}">파일 내려받기</a></div>`;
      return;
    }
    if (pdfView !== view) return;

    // 판서는 이 브라우저에만 저장 (파일이 바뀌면 따로 저장)
    const INK_KEY = `proman.ink.${meta.uploadId}`;
    try { view.ink = JSON.parse(lsGet(INK_KEY) || '{}') || {}; } catch { view.ink = {}; }
    const saveInk = debounce(() => {
      const keep = Object.fromEntries(Object.entries(view.ink).filter(([, s]) => s.length));
      lsSet(INK_KEY, Object.keys(keep).length ? JSON.stringify(keep) : null);
    }, 400);

    const N = view.doc.numPages;
    $('#pgTotal').textContent = N;
    stage.dataset.tool = view.tool;
    stage.innerHTML = `
      <div class="pdf-sheet" id="pdfSheet">
        <canvas id="pdfCanvas"></canvas>
        <canvas id="inkCanvas" class="ink-layer"></canvas>
      </div>
      <button class="edge-nav prev" id="edgePrev" aria-label="이전 페이지" title="이전 페이지"><span aria-hidden="true">‹</span></button>
      <button class="edge-nav next" id="edgeNext" aria-label="다음 페이지" title="다음 페이지"><span aria-hidden="true">›</span></button>`;
    const sheet = $('#pdfSheet');
    const pc = $('#pdfCanvas');
    const ic = $('#inkCanvas');
    const dpr = () => Math.min(window.devicePixelRatio || 1, 2);
    let base = null; // 현재 페이지 크기 (scale 1)

    const availH = () => {
      const fs = document.fullscreenElement;
      const top = stage.getBoundingClientRect().top + (fs ? fs.scrollTop : window.scrollY);
      return Math.max(260, window.innerHeight - top - 14);
    };
    const fitScale = () => Math.max(0.2, Math.min((stage.clientWidth - 4) / base.width, availH() / base.height, 4));

    const strokes = (n) => (view.ink[n] = view.ink[n] || []);
    const hist = (n) => (view.hist[n] = view.hist[n] || []);
    const SIZE = Object.fromEntries(INK_SIZES.map(([k, , w]) => [k, w]));

    const drawStroke = (ctx, s) => {
      if (!s.pts.length) return;
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.w;
      if (s.tool === 'hl') { ctx.globalAlpha = 0.38; ctx.globalCompositeOperation = 'multiply'; }
      ctx.beginPath();
      ctx.moveTo(s.pts[0][0], s.pts[0][1]);
      if (s.pts.length === 1) ctx.lineTo(s.pts[0][0] + 0.01, s.pts[0][1]);
      for (let i = 1; i < s.pts.length - 1; i++) {
        const [x0, y0] = s.pts[i];
        const [x1, y1] = s.pts[i + 1];
        ctx.quadraticCurveTo(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
      }
      if (s.pts.length > 1) ctx.lineTo(...s.pts[s.pts.length - 1]);
      ctx.stroke();
      ctx.restore();
    };
    const redrawInk = (extra) => {
      const ctx = ic.getContext('2d');
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, ic.width, ic.height);
      const k = view.scale * dpr();
      ctx.setTransform(k, 0, 0, k, 0, 0);
      strokes(view.page).forEach((s) => drawStroke(ctx, s));
      if (extra) drawStroke(ctx, extra);
    };

    const updateNav = () => {
      $('#pgNum').value = view.page;
      $('#pgNext').disabled = $('#pgLast').disabled = $('#edgeNext').disabled = view.page >= N;
      $('#pgFirst').disabled = $('#pgPrev').disabled = $('#edgePrev').disabled = view.page <= 1;
      $('#pdfFit').textContent = view.fit ? '맞춤' : `${Math.round(view.scale * 100)}%`;
      $('#inkUndo').disabled = !hist(view.page).length;
      $('#inkClear').disabled = !strokes(view.page).length;
    };

    let renderNo = 0;
    const show = async (n) => {
      n = Math.min(N, Math.max(1, n | 0));
      const my = ++renderNo;
      view.page = n;
      updateNav();
      let page;
      try { page = await view.doc.getPage(n); } catch { return; }
      if (pdfView !== view || my !== renderNo) return;
      base = page.getViewport({ scale: 1 });
      if (view.fit) view.scale = fitScale();
      const vp = page.getViewport({ scale: view.scale });
      const d = dpr();
      const W = Math.floor(vp.width), H = Math.floor(vp.height);
      // 그리는 동안 깜빡임을 줄이려고 임시 캔버스에 그린 뒤 옮긴다
      const tmp = document.createElement('canvas');
      tmp.width = Math.floor(vp.width * d);
      tmp.height = Math.floor(vp.height * d);
      if (view.task) try { view.task.cancel(); } catch {}
      view.task = page.render({ canvasContext: tmp.getContext('2d'), viewport: vp, transform: d !== 1 ? [d, 0, 0, d, 0, 0] : null });
      try { await view.task.promise; } catch { return; }
      if (pdfView !== view || my !== renderNo) return;
      pc.width = ic.width = tmp.width;
      pc.height = ic.height = tmp.height;
      pc.getContext('2d').drawImage(tmp, 0, 0);
      [pc, ic].forEach((c) => { c.style.width = `${W}px`; c.style.height = `${H}px`; });
      sheet.style.width = `${W}px`;
      sheet.style.height = `${H}px`;
      redrawInk();
      updateNav();
    };
    const go = (n) => { if (view.zoomOpen) closeZoom(); if (n >= 1 && n <= N && n !== view.page) { show(n); stage.scrollLeft = 0; if (stage.getBoundingClientRect().top < 0) stage.scrollIntoView(); } };

    $('#pgFirst').onclick = () => go(1);
    $('#pgPrev').onclick = () => go(view.page - 1);
    $('#pgNext').onclick = () => go(view.page + 1);
    $('#pgLast').onclick = () => go(N);
    // 화면 오른쪽 끝을 누르면 다음, 왼쪽 끝은 이전 (보기 상태에서)
    $('#edgeNext').onclick = () => go(view.page + 1);
    $('#edgePrev').onclick = () => go(view.page - 1);
    const num = $('#pgNum');
    num.disabled = false;
    num.onchange = () => { const v = parseInt(num.value, 10); if (v >= 1 && v <= N) go(v); else num.value = view.page; };
    num.onkeydown = (e) => { if (e.key === 'Enter') { num.blur(); num.onchange(); } };
    num.onfocus = () => num.select();
    const zoom = (k) => {
      if (!base) return;
      view.fit = k === 'fit';
      view.scale = view.fit ? fitScale() : Math.min(4, Math.max(0.2, Math.round(view.scale * k * 100) / 100));
      show(view.page);
    };
    $('#pdfIn').onclick = () => zoom(1.25);
    $('#pdfOut').onclick = () => zoom(0.8);
    $('#pdfFit').onclick = () => zoom('fit');
    ['#pdfIn', '#pdfOut', '#pdfFit'].forEach((s) => ($(s).disabled = false));

    // 판서
    let cur = null; // 그리는 중인 선
    const pos = (e) => {
      const r = ic.getBoundingClientRect();
      return [Math.round(((e.clientX - r.left) / view.scale) * 10) / 10, Math.round(((e.clientY - r.top) / view.scale) * 10) / 10];
    };
    const eraseAt = (pt) => {
      const r = 8 / view.scale;
      const list = strokes(view.page);
      const hit = list.filter((s) => s.pts.some(([x, y]) => Math.hypot(x - pt[0], y - pt[1]) < r + s.w / 2));
      if (!hit.length) return;
      view.ink[view.page] = list.filter((s) => !hit.includes(s));
      hist(view.page).push({ type: 'erase', strokes: hit });
      redrawInk();
      saveInk();
      updateNav();
    };
    ic.addEventListener('pointerdown', (e) => {
      if (view.tool === 'hand' || (e.pointerType === 'mouse' && e.button !== 0)) return;
      e.preventDefault();
      ic.setPointerCapture(e.pointerId);
      const pt = pos(e);
      if (view.tool === 'zoom') {
        const sel = document.createElement('div');
        sel.className = 'zoom-sel';
        sheet.appendChild(sel);
        cur = { zoom: true, a: pt, b: pt, sel };
        return;
      }
      if (view.tool === 'eraser') { cur = { erasing: true }; eraseAt(pt); return; }
      const hl = view.tool === 'hl';
      cur = { tool: view.tool, color: hl ? view.hlColor : view.color, w: Math.round(((SIZE[view.size] * (hl ? 4 : 1)) / view.scale) * 10) / 10, pts: [pt] };
      redrawInk(cur);
    });
    ic.addEventListener('pointermove', (e) => {
      if (!cur) return;
      if (cur.zoom) {
        cur.b = pos(e);
        const [x, y, w, h] = zoomRect(cur.a, cur.b);
        Object.assign(cur.sel.style, { left: `${x * view.scale}px`, top: `${y * view.scale}px`, width: `${w * view.scale}px`, height: `${h * view.scale}px` });
        return;
      }
      const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
      if (cur.erasing) { evs.forEach((ev) => eraseAt(pos(ev))); return; }
      evs.forEach((ev) => {
        const pt = pos(ev);
        const last = cur.pts[cur.pts.length - 1];
        if (Math.hypot(pt[0] - last[0], pt[1] - last[1]) * view.scale >= 1.5) cur.pts.push(pt);
      });
      redrawInk(cur);
    });
    const endStroke = () => {
      if (!cur) return;
      if (cur.zoom) {
        const z = cur;
        cur = null;
        z.sel.remove();
        let [x, y, w, h] = zoomRect(z.a, z.b);
        if (w * view.scale < 16 || h * view.scale < 16) {
          // 누르기만 하면 그 지점을 중심으로 3배 확대
          w = base.width / 3;
          h = base.height / 3;
          x = Math.min(Math.max(0, z.a[0] - w / 2), base.width - w);
          y = Math.min(Math.max(0, z.a[1] - h / 2), base.height - h);
        }
        openZoom(x, y, w, h);
        return;
      }
      if (!cur.erasing) {
        strokes(view.page).push(cur);
        hist(view.page).push({ type: 'add', stroke: cur });
        saveInk();
      }
      cur = null;
      redrawInk();
      updateNav();
    };
    ic.addEventListener('pointerup', endStroke);
    ic.addEventListener('pointercancel', endStroke);

    // 부분 확대: 고른 영역만 높은 해상도로 다시 그려 화면 가득 보여 준다 (판서 포함)
    const zoomRect = (a, b) => {
      const x = Math.max(0, Math.min(a[0], b[0]));
      const y = Math.max(0, Math.min(a[1], b[1]));
      return [x, y, Math.min(base.width, Math.max(a[0], b[0])) - x, Math.min(base.height, Math.max(a[1], b[1])) - y];
    };
    const closeZoom = () => {
      const z = $('#zoomLayer');
      if (z) z.remove();
      view.zoomOpen = false;
    };
    const openZoom = async (x, y, w, h) => {
      closeZoom();
      view.zoomOpen = true;
      const host = $('#pdfView');
      host.insertAdjacentHTML('beforeend', `
        <div class="zoom-layer" id="zoomLayer" role="dialog" aria-label="부분 확대">
          <div class="zoom-top">
            <span class="small">부분 확대 · ${view.page}쪽</span>
            <button class="btn sm" id="zoomClose">✕ 닫기 <span class="muted small">(Esc)</span></button>
          </div>
          <div class="zoom-body" id="zoomBody"><span class="spinner"></span></div>
        </div>`);
      const layer = $('#zoomLayer');
      $('#zoomClose').onclick = closeZoom;
      layer.addEventListener('click', (e) => { if (!e.target.closest('.zoom-top')) closeZoom(); });
      const body = $('#zoomBody');
      const s = Math.min(12, Math.max(0.5, Math.min((body.clientWidth - 8) / w, (body.clientHeight - 8) / h)));
      const d = dpr();
      try {
        const page = await view.doc.getPage(view.page);
        if (!view.zoomOpen || !$('#zoomLayer')) return;
        const vp = page.getViewport({ scale: s, offsetX: -x * s, offsetY: -y * s });
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.floor(w * s * d));
        c.height = Math.max(1, Math.floor(h * s * d));
        c.style.width = `${Math.floor(w * s)}px`;
        c.style.height = `${Math.floor(h * s)}px`;
        const ctx = c.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, c.width, c.height);
        await page.render({ canvasContext: ctx, viewport: vp, transform: d !== 1 ? [d, 0, 0, d, 0, 0] : null }).promise;
        if (!view.zoomOpen || !$('#zoomLayer')) return;
        const k = s * d;
        ctx.setTransform(k, 0, 0, k, -x * k, -y * k);
        strokes(view.page).forEach((st) => drawStroke(ctx, st));
        body.innerHTML = '';
        body.appendChild(c);
      } catch {
        if ($('#zoomBody')) $('#zoomBody').innerHTML = '<span class="small">확대하지 못했습니다.</span>';
      }
    };

    const undo = () => {
      const a = hist(view.page).pop();
      if (!a) return;
      if (a.type === 'add') view.ink[view.page] = strokes(view.page).filter((s) => s !== a.stroke);
      else view.ink[view.page] = [...strokes(view.page), ...a.strokes];
      redrawInk();
      saveInk();
      updateNav();
    };
    $('#inkUndo').onclick = undo;
    $('#inkClear').onclick = () => {
      const list = strokes(view.page);
      if (!list.length) return;
      hist(view.page).push({ type: 'erase', strokes: list });
      view.ink[view.page] = [];
      redrawInk();
      saveInk();
      updateNav();
      toast('이 페이지의 판서를 지웠습니다. 되돌리기로 살릴 수 있습니다.');
    };
    $('#inkSave').onclick = () => {
      const c = document.createElement('canvas');
      c.width = pc.width;
      c.height = pc.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(pc, 0, 0);
      ctx.drawImage(ic, 0, 0);
      c.toBlob((b) => {
        if (!b) return toast('그림을 만들지 못했습니다.', true);
        const a = document.createElement('a');
        a.href = URL.createObjectURL(b);
        a.download = `${meta.name.replace(/\.pdf$/i, '')}-${view.page}쪽.png`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      }, 'image/png');
    };

    // 보기 모드에서는 옆으로 밀어서 페이지 넘김 (휴대폰·태블릿)
    let sw = null;
    stage.addEventListener('touchstart', (e) => { sw = view.tool === 'hand' && e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null; }, { passive: true });
    stage.addEventListener('touchend', (e) => {
      if (!sw) return;
      const t = e.changedTouches[0];
      const dx = t.clientX - sw.x, dy = t.clientY - sw.y;
      sw = null;
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && stage.scrollWidth <= stage.clientWidth + 2) go(view.page + (dx < 0 ? 1 : -1));
    }, { passive: true });

    view.onKey = (e) => {
      if (pdfView !== view || !$('#modal').hidden) return;
      if (e.target.closest && e.target.closest('input, textarea, select')) return;
      const k = e.key;
      if (view.zoomOpen && k === 'Escape') { e.preventDefault(); closeZoom(); return; }
      if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === 'z') { e.preventDefault(); undo(); return; }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (k === 'ArrowRight' || k === 'PageDown' || (k === ' ' && !e.shiftKey)) { e.preventDefault(); go(view.page + 1); }
      else if (k === 'ArrowLeft' || k === 'PageUp' || (k === ' ' && e.shiftKey)) { e.preventDefault(); go(view.page - 1); }
      else if (k === 'Home') { e.preventDefault(); go(1); }
      else if (k === 'End') { e.preventDefault(); go(N); }
      else if (k === 'p' || k === 'P') setTool('pen');
      else if (k === 'h' || k === 'H') setTool('hl');
      else if (k === 'e' || k === 'E') setTool('eraser');
      else if ((k === 'z' || k === 'Z') && !e.shiftKey) setTool('zoom');
      else if (k === 'v' || k === 'V' || k === 'Escape') setTool('hand');
      else if (k === 'f' || k === 'F') $('#pdfFull').click();
    };
    document.addEventListener('keydown', view.onKey);
    let rt;
    view.onResize = () => { clearTimeout(rt); rt = setTimeout(() => { if (pdfView === view && view.fit && base) zoom('fit'); }, 150); };
    window.addEventListener('resize', view.onResize);
    document.addEventListener('fullscreenchange', view.onResize);
    await show(1);
  }

  // ───────── 관리자: 접근 제한 · 접속 기록 ─────────
  const KIND = {
    visit: ['방문', ''],
    pdf: ['PDF 열람', ''],
    blocked: ['차단 (코드 필요)', 'warn'],
    'code-ok': ['접근 코드 확인', 'ok'],
    'code-fail': ['접근 코드 틀림', 'danger'],
    'admin-login': ['관리자 로그인', 'ok'],
    'admin-fail': ['관리자 로그인 실패', 'danger'],
  };
  function uaShort(ua) {
    if (!ua) return '-';
    const os = /Android/i.test(ua) ? 'Android' : /iPhone|iPad|iPod/i.test(ua) ? 'iOS' : /Windows/i.test(ua) ? 'Windows' : /Mac OS X/i.test(ua) ? 'macOS' : /Linux/i.test(ua) ? 'Linux' : '';
    const br = /Edg\//.test(ua) ? 'Edge' : /Whale\//.test(ua) ? 'Whale' : /SamsungBrowser/.test(ua) ? 'Samsung' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : /curl|bot|spider|crawl/i.test(ua) ? '봇/도구' : '기타';
    return os ? `${br} · ${os}` : br;
  }
  const fmtTime = (ms) => {
    const d = new Date(ms);
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  const whereBadge = (inside) => (inside ? '<span class="badge ok">내부</span>' : '<span class="badge">외부</span>');

  function accessPanelHtml(a) {
    const scopes = [['off', '제한 없음', '누구나 접속'], ['admin', '관리자 페이지만', '외부에서는 관리자 페이지에 코드 필요'], ['site', '사이트 전체', '외부에서는 사이트 전체에 코드 필요']];
    return `
      <section class="card panel" style="margin-bottom:14px" id="accessPanel">
        <h3>접근 제한 ${a.scope === 'off' ? '<span class="badge">꺼짐</span>' : `<span class="badge ok">${a.scope === 'site' ? '사이트 전체' : '관리자 페이지'} 보호 중</span>`}</h3>
        <p class="small muted" style="margin:0 0 12px">허용 IP 대역(교육원 내부)에서는 그대로 접속하고, 그 밖(외부)에서는 아래 <b>접근 코드</b>를 입력해야 들어올 수 있습니다. Claude 브리지는 토큰으로 따로 인증하므로 영향을 받지 않습니다.</p>
        <div class="scope-pick" role="radiogroup" aria-label="적용 범위">
          ${scopes.map(([v, t, d]) => `<label class="scope-opt ${a.scope === v ? 'on' : ''}"><input type="radio" name="accScope" value="${v}" ${a.scope === v ? 'checked' : ''}/><b>${t}</b><span class="small muted">${d}</span></label>`).join('')}
        </div>
        <div class="admin-grid" style="margin-top:14px">
          <div>
            <label class="field-label" for="accRanges">허용 IP 대역 <span class="small muted">(한 줄에 하나, # 뒤는 메모)</span></label>
            <textarea class="input mono" id="accRanges" rows="5" spellcheck="false" placeholder="203.0.113.0/24   # 교육원&#10;198.51.100.7">${esc(a.ranges)}</textarea>
            <div class="field-help">교육원 PC가 인터넷에 나갈 때 쓰는 <b>공인 IP</b>를 적습니다. 192.168.x.x 같은 내부망 주소가 아닙니다. 교육원 PC에서 이 페이지를 열어 <b>현재 IP 추가</b>를 누르거나, 아래 접속 기록에서 확인하세요. 예) <code>203.0.113.0/24</code>, <code>2001:db8::/48</code></div>
            <div class="inline" style="margin-top:8px">
              <span class="small">지금 접속한 IP: <code>${esc(a.ip)}</code> ${whereBadge(a.inside)}</span>
              <button type="button" class="btn sm" id="accAddMe">현재 IP 추가</button>
            </div>
          </div>
          <div>
            <label class="field-label" for="accCode">외부 접근 코드 ${a.hasCode ? '<span class="badge ok">설정됨</span>' : '<span class="badge warn">없음</span>'}</label>
            <input class="input" id="accCode" type="password" autocomplete="new-password" maxlength="64" placeholder="${a.hasCode ? '바꿀 때만 입력 (4자 이상)' : '새 접근 코드 (4자 이상)'}" />
            <div class="field-help">외부 학생에게 알려 줄 코드입니다. 한 번 확인된 브라우저는 ${a.days}일 동안 다시 묻지 않습니다. 코드를 바꾸면 기존에 코드로 들어온 브라우저는 모두 다시 입력해야 합니다.</div>
            <label class="switch" style="margin-top:8px"><input type="checkbox" id="accReset" /> 코드는 그대로 두고 기존 외부 승인만 모두 해제</label>
          </div>
        </div>
        <div id="accMsg"></div>
        <div class="form-actions" style="margin-top:10px"><button class="btn primary" id="accSave">접근 제한 저장</button></div>
      </section>`;
  }

  function bindAccessPanel(a, onSaved) {
    const panel = $('#accessPanel');
    const dirty = () => (state.adminDirty = true);
    $$('input, textarea', panel).forEach((el) => el.addEventListener('input', dirty));
    $$('input[name=accScope]', panel).forEach((r) => (r.onchange = () => {
      dirty();
      $$('.scope-opt', panel).forEach((l) => l.classList.toggle('on', $('input', l).checked));
    }));
    $('#accAddMe').onclick = () => {
      const ta = $('#accRanges');
      if (ta.value.split('\n').some((l) => l.replace(/#.*/, '').trim() === a.ip)) return toast('이미 목록에 있습니다.');
      ta.value = (ta.value.trim() ? ta.value.trim() + '\n' : '') + `${a.ip}   # ${fmtDate(new Date().toISOString())} 추가`;
      dirty();
      toast('추가했습니다. "접근 제한 저장"을 눌러야 적용됩니다.');
    };
    $('#accSave').onclick = async () => {
      const scope = ($('input[name=accScope]:checked', panel) || {}).value || 'off';
      const msg = (t, cls = 'error') => ($('#accMsg').innerHTML = t ? `<div class="alert ${cls}" style="margin-top:10px">${t}</div>` : '');
      const code = $('#accCode').value;
      if (code && code.length < 4) return msg('접근 코드는 4자 이상으로 정하세요.');
      if (scope !== 'off' && !code && !a.hasCode) return msg('외부 접속용 접근 코드를 먼저 정하세요.');
      try {
        const r = await api('/api/admin/access', { method: 'PUT', admin: true, body: { scope, ranges: $('#accRanges').value, code, resetTokens: $('#accReset').checked } });
        if (r.token) lsSet(LS_ACCESS, r.token);
        state.adminDirty = false;
        toast(scope === 'off' ? '접근 제한을 껐습니다.' : '접근 제한을 저장했습니다.');
        onSaved();
      } catch (err) {
        if (err instanceof ServerDownError) return;
        msg(esc(err.message));
      }
    };
  }

  const logState = { days: 7, view: 'ip', ip: '' };
  async function drawAccessLog() {
    const area = $('#logArea');
    if (!area) return;
    area.innerHTML = '<div class="empty small"><span class="spinner"></span> 불러오는 중…</div>';
    let d;
    try {
      d = await api(`/api/admin/access-log?days=${logState.days}${logState.ip ? `&ip=${encodeURIComponent(logState.ip)}` : ''}`, { admin: true });
    } catch (e) {
      if (e instanceof ServerDownError) return;
      area.innerHTML = `<div class="alert error">${esc(e.message)}</div>`;
      return;
    }
    if (!$('#logArea')) return;
    $$('[data-logview]').forEach((b) => b.classList.toggle('on', b.dataset.logview === (logState.ip ? 'all' : logState.view)));
    const filt = logState.ip ? `<div class="result-info" style="margin:0 0 8px"><span><b>${esc(logState.ip)}</b> 의 기록</span><button class="btn sm" id="logClearIp">✕ 전체 보기</button></div>` : '';
    if (!logState.ip && logState.view === 'ip') {
      const list = d.byIp;
      area.innerHTML = list.length ? `<table class="admin-table log-table">
        <thead><tr><th>IP</th><th>구분</th><th>방문</th><th>PDF</th><th>차단·코드</th><th>마지막 접속</th><th>처음</th><th></th></tr></thead>
        <tbody>${list.map((r) => `<tr>
          <td><button class="linklike mono" data-logip="${esc(r.ip)}" title="이 IP의 기록 보기">${esc(r.ip)}</button>${r.country ? ` <span class="small muted">${esc(r.country)}</span>` : ''}</td>
          <td>${whereBadge(r.inside)}</td>
          <td>${r.visits || 0}</td><td>${r.pdfs || 0}</td>
          <td>${r.blocked || r.codes ? `${r.blocked || 0} / ${r.codes || 0}` : '-'}</td>
          <td class="nowrap">${fmtTime(r.last)}</td><td class="nowrap small muted">${fmtTime(r.first)}</td>
          <td>${r.inside ? '' : `<button class="btn sm" data-allowip="${esc(r.ip)}" title="허용 IP 대역에 추가">허용 추가</button>`}</td>
        </tr>`).join('')}</tbody></table>` : '<div class="empty small">이 기간에 기록이 없습니다.</div>';
    } else {
      const list = d.rows;
      area.innerHTML = filt + (list.length ? `<table class="admin-table log-table">
        <thead><tr><th>시간</th><th>IP</th><th>구분</th><th>종류</th><th>브라우저</th></tr></thead>
        <tbody>${list.map((r) => {
          const k = KIND[r.kind] || [r.kind, ''];
          return `<tr>
            <td class="nowrap">${fmtTime(r.at)}</td>
            <td><button class="linklike mono" data-logip="${esc(r.ip)}">${esc(r.ip)}</button>${r.country ? ` <span class="small muted">${esc(r.country)}</span>` : ''}</td>
            <td>${whereBadge(r.inside)}</td>
            <td><span class="badge ${k[1]}">${esc(k[0])}</span>${r.kind === 'pdf' && r.path ? ` <a class="small" href="#${esc(r.path)}">${esc(r.path.replace('/p/', '#'))}</a>` : ''}</td>
            <td class="small" title="${esc(r.ua || '')}">${esc(uaShort(r.ua))}</td>
          </tr>`;
        }).join('')}</tbody></table>${list.length >= 500 ? '<p class="small muted">최근 500건까지만 표시합니다.</p>' : ''}` : '<div class="empty small">이 기간에 기록이 없습니다.</div>');
    }
    $$('[data-logip]', area).forEach((b) => (b.onclick = () => { logState.ip = b.dataset.logip; drawAccessLog(); }));
    if ($('#logClearIp')) $('#logClearIp').onclick = () => { logState.ip = ''; drawAccessLog(); };
    $$('[data-allowip]', area).forEach((b) => (b.onclick = () => {
      const ta = $('#accRanges');
      if (!ta) return;
      ta.value = (ta.value.trim() ? ta.value.trim() + '\n' : '') + b.dataset.allowip;
      state.adminDirty = true;
      ta.scrollIntoView({ behavior: 'smooth', block: 'center' });
      toast('허용 IP 대역에 넣었습니다. "접근 제한 저장"을 눌러야 적용됩니다.');
    }));
  }

  function logPanelHtml() {
    return `
      <section class="card panel" style="margin-top:14px">
        <h3>접속 기록 <span class="small muted">90일 보관 · 같은 IP의 방문은 10분에 한 번 기록</span></h3>
        <div class="log-tools">
          <select class="input" id="logDays" style="width:auto" aria-label="기간">
            ${[[1, '오늘·최근 24시간'], [7, '최근 7일'], [30, '최근 30일'], [90, '최근 90일']].map(([v, t]) => `<option value="${v}" ${logState.days === v ? 'selected' : ''}>${t}</option>`).join('')}
          </select>
          <div class="seg" role="group" aria-label="보기 방식">
            <button data-logview="ip" class="${logState.view === 'ip' && !logState.ip ? 'on' : ''}">IP별</button>
            <button data-logview="all" class="${logState.view === 'all' || logState.ip ? 'on' : ''}">전체 기록</button>
          </div>
          <button class="btn sm" id="logReload">새로고침</button>
          <button class="btn sm danger" id="logWipe" style="margin-left:auto">기록 비우기</button>
        </div>
        <div class="table-wrap" id="logArea"></div>
      </section>`;
  }
  function bindLogPanel() {
    $('#logDays').onchange = (e) => { logState.days = Number(e.target.value); drawAccessLog(); };
    $$('[data-logview]').forEach((b) => (b.onclick = () => { logState.view = b.dataset.logview; logState.ip = ''; drawAccessLog(); }));
    $('#logReload').onclick = drawAccessLog;
    $('#logWipe').onclick = async () => {
      if (!confirm('접속 기록을 모두 지울까요? 되돌릴 수 없습니다.')) return;
      try { await api('/api/admin/access-log', { method: 'DELETE', admin: true }); toast('접속 기록을 비웠습니다.'); drawAccessLog(); }
      catch (err) { toast(err.message, true); }
    };
    drawAccessLog();
  }

  // ───────── 서버 꺼짐 화면 ─────────
  function downView() {
    return `
      <section class="card down-box">
        <div class="down-icon" aria-hidden="true">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18.36 6.64A9 9 0 1 1 5.64 6.64"/><path d="M12 2v10"/></svg>
        </div>
        <h2>서버가 켜져 있지 않습니다</h2>
        <p>프로젝트 목록과 등록 기능은 서버가 실행 중일 때만 사용할 수 있습니다.</p>
        <p>담당 선생님(관리자)께 서버 실행을 요청하거나, 잠시 후 다시 시도하세요.</p>
        <p class="small">연결 시도 주소: <code>${esc(apiBaseLabel())}</code></p>
        <div class="down-actions">
          <button class="btn primary" id="retryBtn">다시 연결</button>
          <button class="btn" id="serverCfgBtn">서버 주소 설정</button>
        </div>
        <p class="small muted" style="margin-top:14px">10초마다 자동으로 다시 연결을 시도합니다.</p>
      </section>`;
  }
  function bindDown() {
    $('#retryBtn').onclick = async () => {
      $('#retryBtn').disabled = true;
      await checkHealth();
      if (state.server === 'down') {
        toast('아직 서버에 연결할 수 없습니다.', true);
        $('#retryBtn').disabled = false;
      }
    };
    $('#serverCfgBtn').onclick = openServerConfig;
  }

  function openServerConfig() {
    const cur = lsGet(LS_SERVER) || '';
    openModal(`
      <div class="pad">
        <h2 id="modalTitle" style="margin:0 0 6px;font-size:19px">서버 주소 설정</h2>
        <p class="muted small" style="margin:0 0 14px">현재 연결: <code>${esc(apiBaseLabel())}</code> · ${state.server === 'ok' ? '<span class="badge ok">연결됨</span>' : state.server === 'down' ? '<span class="badge danger">연결 안 됨</span>' : ''}</p>
        <label class="field-label" for="srvInput">서버 주소</label>
        <input class="input" id="srvInput" placeholder="${servedByServer ? '비워 두면 지금 접속한 서버 사용' : 'http://localhost:3000'}" value="${esc(cur)}" />
        <p class="field-help">보통은 비워 두면 됩니다(기본 서버: <code>${esc(String(CFG.apiBase || ''))}</code>).<br>
        직접 실행한 테스트 서버에 연결할 때만 입력하세요. 예) <code>http://localhost:8787</code></p>
        <div class="form-actions">
          <button class="btn" data-close>취소</button>
          <button class="btn" id="srvReset">기본값</button>
          <button class="btn primary" id="srvSave">저장 후 연결</button>
        </div>
      </div>`, true);
    $('#srvSave').onclick = async () => {
      const v = $('#srvInput').value.trim();
      if (v && !/^https?:\/\/[^\s]+$/i.test(v)) return toast('http:// 또는 https:// 로 시작하는 주소를 입력하세요.', true);
      lsSet(LS_SERVER, v || null);
      closeModal();
      state.server = 'unknown';
      await boot();
    };
    $('#srvReset').onclick = async () => {
      lsSet(LS_SERVER, null);
      closeModal();
      state.server = 'unknown';
      await boot();
    };
  }

  // ───────── 목록 ─────────
  async function loadProjects() {
    try {
      const d = await api('/api/projects');
      state.projects = d.projects || [];
      state.cohorts = d.cohorts || [];
      if (d.display && d.display.columns) state.columns = d.display.columns;
      if (d.dataVer) state.dataVer = d.dataVer;
      if (d.latestShares) state.latestShares = d.latestShares;
      state.loaded = true;
    } catch (e) {
      if (!(e instanceof ServerDownError)) toast(e.message, true);
    }
  }

  function cohortsOf(list) {
    const set = new Map();
    for (const c of state.cohorts) if (c.count > 0) set.set(`${c.year}-${c.term}`, { y: c.year, t: c.term });
    for (const p of list) set.set(`${p.cohortYear}-${p.cohortTerm}`, { y: p.cohortYear, t: p.cohortTerm });
    return [...set.values()].sort((a, b) => b.y - a.y || b.t - a.t);
  }
  function fieldsOf(list) {
    return [...new Set(list.map((p) => p.field))].sort((a, b) => a.localeCompare(b, 'ko'));
  }

  function filtered() {
    const { q, cohort, field, sort } = state.filter;
    const qq = q.trim().toLowerCase();
    let list = state.projects.filter((p) => {
      if (cohort && `${p.cohortYear}-${p.cohortTerm}` !== cohort) return false;
      if (field && p.field !== field) return false;
      if (qq) {
        const hay = [p.name, p.title, p.repo, p.owner, p.summary, p.field, p.aiOneliner, p.language, (p.topics || []).join(' ')]
          .join(' ')
          .toLowerCase();
        if (!qq.split(/\s+/).every((w) => hay.includes(w))) return false;
      }
      return true;
    });
    const byName = (a, b) => a.name.localeCompare(b.name, 'ko');
    const byCohort = (a, b) => b.cohortYear - a.cohortYear || b.cohortTerm - a.cohortTerm;
    const sorters = {
      new: (a, b) => b.id - a.id,
      likes: (a, b) => (b.likes || 0) - (a.likes || 0) || b.id - a.id,
      old: (a, b) => a.id - b.id,
      name: (a, b) => byName(a, b) || b.id - a.id,
      nameDesc: (a, b) => -byName(a, b) || b.id - a.id,
      field: (a, b) => a.field.localeCompare(b.field, 'ko') || byName(a, b),
      cohort: (a, b) => byCohort(a, b) || b.id - a.id,
    };
    if (sort === 'pick') {
      // 추천 먼저: 좋아요 상위(👍 추천 표시) 프로젝트를 좋아요 순으로 앞에, 나머지는 최근 등록순
      const top = topLiked();
      return list.sort((a, b) => (top.has(b.id) - top.has(a.id)) || (top.has(a.id) ? sorters.likes(a, b) : sorters.new(a, b)));
    }
    return list.sort(sorters[sort] || sorters.new);
  }

  function renderList(app) {
    const cohorts = cohortsOf(state.projects);
    const fields = fieldsOf(state.projects);
    const f = state.filter;
    app.innerHTML = `
      <div class="hero">
        <div>
          <h1 class="page-title">기수별 프로젝트</h1>
          <p class="page-sub" style="margin:0">선배·동기들의 프로젝트를 둘러보고 참고하세요. 항목을 누르면 README와 AI 요약을 볼 수 있습니다.</p>
        </div>
        <div class="stats">
          <div class="stat"><b>${state.projects.length}</b><span>전체 프로젝트</span></div>
          <div class="stat"><b>${cohorts.length}</b><span>기수</span></div>
          <div class="stat"><b>${fields.length}</b><span>분야</span></div>
        </div>
      </div>
      <div class="card toolbar" role="search">
        <div class="search">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
          <input class="input" id="q" type="search" placeholder="이름·별명, 프로젝트명, 기술로 검색" value="${esc(f.q)}" aria-label="검색" />
        </div>
        <select class="input" id="fCohort" aria-label="기수">
          <option value="">전체 기수</option>
          ${cohorts.map((c) => `<option value="${c.y}-${c.t}" ${f.cohort === `${c.y}-${c.t}` ? 'selected' : ''}>${cohortLabel(c.y, c.t)}</option>`).join('')}
        </select>
        <select class="input" id="fField" aria-label="분야">
          <option value="">전체 분야</option>
          ${fields.map((x) => `<option ${f.field === x ? 'selected' : ''}>${esc(x)}</option>`).join('')}
        </select>
        <select class="input" id="fSort" aria-label="정렬">
          ${[
            ['new', '최근 등록순'], ['pick', '추천 먼저'], ['likes', '좋아요 많은 순'], ['old', '오래된 등록순'], ['name', '이름순 (가나다)'], ['nameDesc', '이름 역순'],
            ['field', '분야순'], ['cohort', '기수순'],
          ].map(([v, t]) => `<option value="${v}" ${f.sort === v ? 'selected' : ''}>${t}</option>`).join('')}
        </select>
      </div>
      <div class="chips-bar">
        <div class="chips">
          ${cohorts.length > 1 ? `<button class="chip ${!f.cohort ? 'active' : ''}" data-cohort="">전체</button>
          ${cohorts.map((c) => `<button class="chip ${f.cohort === `${c.y}-${c.t}` ? 'active' : ''}" data-cohort="${c.y}-${c.t}">${cohortLabel(c.y, c.t)}</button>`).join('')}` : ''}
        </div>
        <div class="sort-seg" role="group" aria-label="빠른 정렬">
          <span class="sort-label">정렬</span>
          ${[['cohort', '기수'], ['likes', '좋아요'], ['pick', '추천']].map(([v, t]) =>
            `<button class="chip ${f.sort === v ? 'active' : ''}" data-qsort="${v}" aria-pressed="${f.sort === v}" title="${v === 'cohort' ? '기수별로 묶어서 보기' : v === 'likes' ? '좋아요 많은 순' : '👍 추천 프로젝트 먼저'}">${t}</button>`).join('')}
        </div>
      </div>
      <div class="list-layout cols-${state.columns} ${state.columns >= 3 ? 'rank-top' : 'rank-side'}">
        <div id="listArea"></div>
        <aside id="statsArea" aria-label="등록자별 통계"></aside>
      </div>`;

    $('#q').addEventListener('input', debounce((e) => { state.filter.q = e.target.value; drawRows(); }, 150));
    $('#fCohort').onchange = (e) => { state.filter.cohort = e.target.value; renderList(app); };
    $('#fField').onchange = (e) => { state.filter.field = e.target.value; drawRows(); };
    const setSort = (v) => {
      state.filter.sort = v;
      $('#fSort').value = v;
      $$('[data-qsort]').forEach((x) => {
        const on = x.dataset.qsort === v;
        x.classList.toggle('active', on);
        x.setAttribute('aria-pressed', String(on));
      });
      drawRows();
    };
    $('#fSort').onchange = (e) => setSort(e.target.value);
    // 오른쪽 빠른 정렬: 다시 누르면 기본(최근 등록순)으로
    $$('[data-qsort]').forEach((b) => (b.onclick = () => setSort(state.filter.sort === b.dataset.qsort ? 'new' : b.dataset.qsort)));
    $$('.chip[data-cohort]').forEach((b) => (b.onclick = () => {
      state.filter.cohort = b.dataset.cohort;
      if (!b.dataset.cohort) { state.filter.q = ''; state.filter.field = ''; } // '전체'는 검색·분야도 해제
      renderList(app);
    }));
    drawRows();
  }

  const likeBtn = (p, cls = 'sm') =>
    `<button class="btn ${cls} like-btn ${p.liked ? 'on' : ''}" data-stop data-like="${p.id}" aria-pressed="${!!p.liked}" title="${p.liked ? '좋아요 취소' : '좋아요 (추천)'}">` +
    `<span class="heart">${p.liked ? '♥' : '♡'}</span> <span class="like-n">${p.likes || 0}</span></button>`;

  // 좋아요가 가장 많은 상위 3개(1개 이상)에 '추천' 표시
  function topLiked() {
    return new Set([...state.projects].filter((p) => p.likes > 0)
      .sort((a, b) => b.likes - a.likes || b.id - a.id).slice(0, 3).map((p) => p.id));
  }

  async function toggleLike(id) {
    const p = state.projects.find((x) => x.id === id);
    const want = !(p ? p.liked : $(`[data-like="${id}"]`)?.getAttribute('aria-pressed') === 'true');
    try {
      const d = await api(`/api/projects/${id}/like`, { method: 'POST', body: { voter: voterId, like: want } });
      if (p) { p.likes = d.likes; p.liked = d.liked; }
      $$(`[data-like="${id}"]`).forEach((b) => {
        b.classList.toggle('on', d.liked);
        b.setAttribute('aria-pressed', String(d.liked));
        b.title = d.liked ? '좋아요 취소' : '좋아요 (추천)';
        $('.heart', b).textContent = d.liked ? '♥' : '♡';
        $('.like-n', b).textContent = d.likes;
      });
      if ((state.filter.sort === 'likes' || state.filter.sort === 'pick') && $('#listArea')) drawRows();
      else drawStats();
    } catch (e) {
      if (!(e instanceof ServerDownError)) toast(e.message, true);
    }
  }
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-like]');
    if (!b) return;
    e.preventDefault();
    e.stopPropagation();
    toggleLike(Number(b.dataset.like));
  });

  function rowHtml(p, top) {
    const st = STATUS[p.analysisStatus] || STATUS.none;
    return `
      <article class="card row" tabindex="0" data-id="${p.id}" aria-label="${esc(p.title || p.repo)} 상세 보기">
        <div class="row-cohort">
          ${top && top.has(p.id) ? '<span class="badge pick">👍 추천</span>' : ''}
          <span class="badge cohort">${cohortLabel(p.cohortYear, p.cohortTerm)}</span>
          <span class="badge field">${esc(p.field)}</span>
          ${p.language ? `<span class="badge">${esc(p.language)}</span>` : ''}
        </div>
        <div class="row-main">
          <div class="row-title"><strong>${esc(p.title || p.repo || '프로젝트')}</strong><span class="by">· ${esc(p.name)}</span></div>
          <div class="row-desc">${esc(p.summary)}</div>
          ${p.aiOneliner ? `<div class="row-ai"><span class="ai-tag">AI</span><span>${esc(p.aiOneliner)}</span></div>` : ''}
        </div>
        <div class="row-side">
          <div class="row-links">
            ${likeBtn(p)}
            ${p.repoUrl ? `<a class="btn sm" href="${esc(p.repoUrl)}" target="_blank" rel="noopener noreferrer" data-stop>GitHub</a>` : ''}
            ${p.pagesUrl ? `<a class="btn sm" href="${esc(p.pagesUrl)}" target="_blank" rel="noopener noreferrer" data-stop>웹페이지</a>` : ''}
            ${p.pdf ? `<a class="btn sm pdf-btn" href="#/pdf/${p.id}" data-stop title="PDF 보기 · ${esc(p.pdf.name)} (${fmtSize(p.pdf.size)})">PDF</a>` : ''}
          </div>
          <div class="row-meta">${p.analysisStatus === 'done' ? '' : `<span class="badge ${st.c}">${st.t}</span> `}${fmtDate(p.createdAt)}</div>
        </div>
      </article>`;
  }

  // 오른쪽: 랭킹 막대 그래프 (좋아요 순=프로젝트, 자료 올린 순=등록자) - 기수·분야 필터 기준 (검색어는 무시)
  function statsList() {
    const { cohort, field } = state.filter;
    return state.projects.filter((p) => (!cohort || `${p.cohortYear}-${p.cohortTerm}` === cohort) && (!field || p.field === field));
  }
  function drawStats() {
    const el = $('#statsArea');
    if (!el) return;
    const list = statsList();
    const by = state.statsBy || (list.some((p) => p.likes > 0) ? 'likes' : 'count');
    const TOP = 5;
    let items;
    if (by === 'likes') {
      // 좋아요 순: 프로젝트 기준
      items = list.filter((p) => p.likes > 0)
        .sort((x, y) => y.likes - x.likes || y.id - x.id)
        .map((p) => ({ kind: 'project', key: p.id, label: p.title || p.repo || '프로젝트', sub: p.name, val: p.likes,
          tip: `${p.title || p.repo || '프로젝트'} (${p.name}) · 좋아요 ${p.likes}개 - 누르면 상세 보기` }));
    } else {
      // 자료 올린 순: 등록자 기준
      const m = new Map();
      list.forEach((p) => {
        const k = String(p.name || '').trim() || '(이름 없음)';
        const o = m.get(k) || { name: k, count: 0, likes: 0 };
        o.count += 1;
        o.likes += p.likes || 0;
        m.set(k, o);
      });
      items = [...m.values()]
        .sort((x, y) => y.count - x.count || y.likes - x.likes || x.name.localeCompare(y.name, 'ko'))
        .map((o) => ({ kind: 'name', key: o.name, label: o.name, sub: '', val: o.count, unit: '개',
          tip: `${o.name}: 프로젝트 ${o.count}개 · 받은 좋아요 ${o.likes}개 - 누르면 이 사람의 프로젝트만 보기` }));
    }
    const shown = items.slice(0, TOP);
    const max = Math.max(1, ...shown.map((o) => o.val));
    const q = state.filter.q.trim();
    const scope = [state.filter.cohort && cohortLabel(...state.filter.cohort.split('-')), state.filter.field].filter(Boolean).join(' · ');
    el.innerHTML = `
      <div class="card stats-card">
        <div class="stats-head">
          <h3>랭킹 TOP ${TOP}</h3>
          <div class="seg" role="group" aria-label="랭킹 기준">
            <button class="${by === 'likes' ? 'on' : ''}" data-by="likes" aria-pressed="${by === 'likes'}">좋아요 순</button>
            <button class="${by === 'count' ? 'on' : ''}" data-by="count" aria-pressed="${by === 'count'}">자료 올린 순</button>
          </div>
        </div>
        <p class="stats-sub">${scope ? esc(scope) : '전체 기수'} · ${by === 'likes' ? '프로젝트별 좋아요 수' : '등록자별 프로젝트 수'}</p>
        ${shown.length ? `<ol class="bars">
          ${shown.map((o, i) => `<li><button class="bar-row ${o.kind === 'name' && q === o.key ? 'active' : ''}" data-kind="${o.kind}" data-key="${esc(o.key)}" title="${esc(o.tip)}">
            <span class="bar-rank r${i + 1}">${i + 1}</span>
            <span class="bar-body">
              <span class="bar-name">${esc(o.label)}${o.sub ? `<span class="bar-sub"> · ${esc(o.sub)}</span>` : ''}</span>
              <span class="bar-track"><span class="bar-fill" style="width:${Math.max(2, (o.val / max) * 100)}%"></span></span>
              <span class="bar-val">${by === 'likes' ? '♥ ' : ''}${o.val}${o.unit || ''}</span>
            </span>
          </button></li>`).join('')}
        </ol>
        <p class="stats-hint">${by === 'likes' ? '막대를 누르면 그 프로젝트를 엽니다.' : `막대를 누르면 그 사람의 프로젝트만 보여 줍니다.${q ? ' 다시 누르면 해제됩니다.' : ''}`}</p>`
        : `<p class="stats-empty">${by === 'likes' ? '아직 좋아요를 받은 프로젝트가 없습니다.' : '표시할 프로젝트가 없습니다.'}</p>`}
      </div>
      ${latestSharesHtml()}`;
    $$('[data-by]', el).forEach((b) => (b.onclick = () => { state.statsBy = b.dataset.by; drawStats(); }));
    $$('.bar-row', el).forEach((b) => (b.onclick = () => {
      if (b.dataset.kind === 'project') return openDetail(Number(b.dataset.key));
      const name = b.dataset.key;
      state.filter.q = state.filter.q.trim() === name ? '' : name;
      const qi = $('#q');
      if (qi) qi.value = state.filter.q;
      drawRows();
    }));
  }

  // ───────── 기술·링크 공유 ─────────
  const dayStr = (iso) => { const d = new Date(iso); return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`; };
  const isNew = (iso) => Date.now() - new Date(iso).getTime() < 3 * 86400000;

  // 대문 랭킹 아래: 새로 공개된 기술·링크 2개
  function latestSharesHtml() {
    const list = (state.latestShares || []).slice(0, 2);
    return `
      <div class="card share-mini">
        <div class="stats-head"><h3>새로 공유된 기술·링크</h3><a class="small" href="#/shares">전체 보기 →</a></div>
        ${list.length ? `<ul class="share-mini-list">${list.map((s) => `
          <li>
            <a class="share-mini-title" href="${s.url ? esc(s.url) : '#/shares'}" ${s.url ? 'target="_blank" rel="noopener noreferrer"' : ''}>${isNew(s.createdAt) ? '<span class="badge ok">NEW</span> ' : ''}${esc(s.title)}</a>
            ${s.body ? `<p class="share-mini-body">${esc(s.body)}</p>` : ''}
            <div class="share-mini-meta">${esc(s.name)} · ${dayStr(s.createdAt)}${s.url ? ` · ${esc(hostOf(s.url))}` : ''}</div>
          </li>`).join('')}</ul>`
        : `<p class="stats-empty">아직 공유된 글이 없습니다. <a href="#/shares">첫 글 올리기</a></p>`}
      </div>`;
  }

  async function renderShares(app) {
    app.innerHTML = `
      <div class="page-head">
        <div>
          <h1 class="page-title">기술·링크 공유</h1>
          <p class="page-sub">프로젝트를 하며 알게 된 기술, 도움이 된 자료·강의·도구 링크를 함께 나눠요.</p>
        </div>
        <button class="btn primary" id="shareNew">+ 공유하기</button>
      </div>
      <div class="card toolbar share-toolbar">
        <input class="input" id="shareQ" type="search" placeholder="제목·설명·태그·이름 검색" value="${esc(state.shareQ || '')}" />
      </div>
      <div id="shareTags" class="chips" style="margin:10px 0"></div>
      <div id="shareList"><div class="empty"><span class="spinner"></span> 불러오는 중…</div></div>`;
    $('#shareNew').onclick = () => shareForm();
    $('#shareQ').addEventListener('input', debounce((e) => { state.shareQ = e.target.value; drawShares(); }, 150));
    try {
      const d = await api('/api/shares');
      state.shares = d.shares || [];
      state.latestShares = state.shares.slice(0, 2);
    } catch (e) {
      if (!(e instanceof ServerDownError)) $('#shareList').innerHTML = `<div class="alert error">${esc(e.message)}</div>`;
      return;
    }
    if (route().path === 'shares') drawShares();
  }

  function drawShares() {
    const box = $('#shareList');
    if (!box) return;
    const all = state.shares || [];
    const tagCount = new Map();
    all.forEach((s) => s.tags.forEach((t) => tagCount.set(t, (tagCount.get(t) || 0) + 1)));
    const tags = [...tagCount.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ko')).slice(0, 20);
    const cur = state.shareTag || '';
    $('#shareTags').innerHTML = tags.length ? `<button class="chip ${!cur ? 'active' : ''}" data-stag="">전체</button>` +
      tags.map(([t, n]) => `<button class="chip ${cur === t ? 'active' : ''}" data-stag="${esc(t)}">#${esc(t)} <span class="muted">${n}</span></button>`).join('') : '';
    $$('[data-stag]').forEach((b) => (b.onclick = () => { state.shareTag = b.dataset.stag; drawShares(); }));
    const q = (state.shareQ || '').trim().toLowerCase();
    const list = all.filter((s) => (!cur || s.tags.includes(cur)) &&
      (!q || [s.title, s.body, s.name, s.url || '', ...s.tags].join(' ').toLowerCase().includes(q)));
    if (!all.length) {
      box.innerHTML = `<div class="card empty">아직 공유된 글이 없습니다.<br><br><button class="btn primary" id="shareFirst">첫 글 올리기</button></div>`;
      $('#shareFirst').onclick = () => shareForm();
      return;
    }
    box.innerHTML = list.length ? `<div class="share-grid">${list.map((s) => `
      <article class="card share-card">
        <div class="share-top">
          ${isNew(s.createdAt) ? '<span class="badge ok">NEW</span>' : ''}
          <h3 class="share-title">${s.url ? `<a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.title)}</a>` : esc(s.title)}</h3>
        </div>
        ${s.url ? `<a class="share-link" href="${esc(s.url)}" target="_blank" rel="noopener noreferrer" title="${esc(s.url)}">🔗 ${esc(hostOf(s.url))}</a>` : ''}
        ${s.body ? `<p class="share-body">${esc(s.body)}</p>` : ''}
        ${s.tags.length ? `<div class="share-tags">${s.tags.map((t) => `<button class="badge" data-stag2="${esc(t)}">#${esc(t)}</button>`).join('')}</div>` : ''}
        <div class="share-foot">
          <span class="muted small">${esc(s.name)} · ${dayStr(s.createdAt)}${s.updatedAt !== s.createdAt ? ' (수정됨)' : ''}</span>
          <span><button class="btn sm" data-sedit="${s.id}">수정</button><button class="btn sm" data-sdel="${s.id}">삭제</button></span>
        </div>
      </article>`).join('')}</div>` : `<div class="card empty">조건에 맞는 글이 없습니다.</div>`;
    $$('[data-stag2]', box).forEach((b) => (b.onclick = () => { state.shareTag = b.dataset.stag2; drawShares(); }));
    $$('[data-sedit]', box).forEach((b) => (b.onclick = () => shareForm(all.find((s) => s.id === Number(b.dataset.sedit)))));
    $$('[data-sdel]', box).forEach((b) => (b.onclick = () => shareDelete(all.find((s) => s.id === Number(b.dataset.sdel)))));
  }

  function shareForm(s) {
    const admin = !!state.adminToken;
    openModal(`
      <div class="detail-head"><button class="close" data-close aria-label="닫기">×</button><h2 style="margin:0">${s ? '공유 글 수정' : '기술·링크 공유하기'}</h2></div>
      <form id="shareForm" class="share-form">
        <div><label class="field-label" for="sTitle">제목</label>
          <input class="input" id="sTitle" maxlength="80" required value="${esc(s ? s.title : '')}" placeholder="예) React 상태관리 정리 / 무료 아이콘 사이트" /></div>
        <div><label class="field-label" for="sUrl">링크 (선택)</label>
          <input class="input" id="sUrl" type="url" inputmode="url" maxlength="500" value="${esc(s && s.url ? s.url : '')}" placeholder="https://..." /></div>
        <div><label class="field-label" for="sBody">설명 (링크가 없으면 필수)</label>
          <textarea class="input" id="sBody" rows="5" maxlength="2000" placeholder="어떤 기술·자료인지, 어디에 도움이 됐는지 적어 주세요.">${esc(s ? s.body : '')}</textarea></div>
        <div><label class="field-label" for="sTags">태그 (쉼표로 구분, 최대 5개)</label>
          <input class="input" id="sTags" maxlength="120" value="${esc(s ? s.tags.join(', ') : '')}" placeholder="예) React, 배포, 무료" /></div>
        <div class="two">
          <div><label class="field-label" for="sName">등록명</label>
            <input class="input" id="sName" maxlength="30" required value="${esc(s ? s.name : (lsGetName() || ''))}" placeholder="이름 또는 별명" /></div>
          <div><label class="field-label" for="sPw">${s ? '새 비밀번호 (바꿀 때만)' : '비밀번호 (수정·삭제용)'}</label>
            <input class="input" id="sPw" type="password" autocomplete="new-password" minlength="4" maxlength="64" ${s ? '' : 'required'} /></div>
        </div>
        ${s && !admin ? `<div><label class="field-label" for="sCur">현재 비밀번호</label><input class="input" id="sCur" type="password" autocomplete="current-password" required /></div>` : ''}
        <p class="small muted" style="margin:0">올린 글은 바로 모두에게 공개됩니다. 개인정보나 로그인이 필요한 주소는 올리지 마세요.</p>
        <div class="form-actions"><button type="button" class="btn" data-close>취소</button><button class="btn primary" id="sSave">${s ? '저장' : '공유하기'}</button></div>
      </form>`, true);
    $('#shareForm').onsubmit = async (e) => {
      e.preventDefault();
      const v = { title: $('#sTitle').value.trim(), url: $('#sUrl').value.trim(), body: $('#sBody').value.trim(), tags: $('#sTags').value, name: $('#sName').value.trim() };
      if (!v.url && !v.body) return toast('링크나 설명 중 하나는 입력하세요.', true);
      const pw = $('#sPw').value;
      $('#sSave').disabled = true;
      try {
        if (s) {
          await api(`/api/shares/${s.id}`, { method: 'PUT', admin, body: { ...v, newPassword: pw || undefined, currentPassword: $('#sCur') ? $('#sCur').value : undefined } });
          toast('수정했습니다.');
        } else {
          await api('/api/shares', { method: 'POST', body: { ...v, password: pw } });
          toast('공유했습니다. 모두에게 공개되었습니다.');
        }
        lsSetName(v.name);
        closeModal();
        if (route().path === 'shares') renderShares($('#app'));
        else location.hash = '#/shares';
      } catch (err) {
        toast(err.message, true);
        $('#sSave').disabled = false;
      }
    };
  }

  function shareDelete(s) {
    const admin = !!state.adminToken;
    openModal(`
      <div class="detail-head"><button class="close" data-close aria-label="닫기">×</button><h2 style="margin:0">글 삭제</h2></div>
      <form id="sDelForm" class="share-form">
        <p style="margin:0">"<b>${esc(s.title)}</b>" 글을 삭제합니다. 되돌릴 수 없습니다.</p>
        ${admin ? '<p class="small muted" style="margin:0">관리자로 로그인되어 있어 비밀번호 없이 삭제합니다.</p>' : '<div><label class="field-label" for="sDelPw">비밀번호</label><input class="input" id="sDelPw" type="password" autocomplete="current-password" required /></div>'}
        <div class="form-actions"><button type="button" class="btn" data-close>취소</button><button class="btn danger" id="sDelGo">삭제</button></div>
      </form>`, true);
    $('#sDelForm').onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api(`/api/shares/${s.id}`, { method: 'DELETE', admin, body: { password: $('#sDelPw') ? $('#sDelPw').value : '' } });
        toast('삭제했습니다.');
        closeModal();
        renderShares($('#app'));
      } catch (err) { toast(err.message, true); }
    };
  }
  function lsGetName() { try { return localStorage.getItem('proman.shareName') || ''; } catch { return ''; } }
  function lsSetName(n) { try { localStorage.setItem('proman.shareName', n); } catch {} }

  // 기수순 정렬: 기수마다 제목을 달아 묶어서 보여 줌
  function cohortGroups(list, top) {
    const groups = [];
    list.forEach((p) => {
      const k = `${p.cohortYear}-${p.cohortTerm}`;
      const g = groups[groups.length - 1];
      if (g && g.k === k) g.items.push(p);
      else groups.push({ k, y: p.cohortYear, t: p.cohortTerm, items: [p] });
    });
    return groups.map((g) => `
      <section class="cohort-group">
        <h2 class="group-title"><span class="badge cohort">${cohortLabel(g.y, g.t)}</span><span>${cohortFull(g.y, g.t)} 프로젝트</span><span class="group-count">${g.items.length}개</span></h2>
        <div class="rows">${g.items.map((p) => rowHtml(p, top)).join('')}</div>
      </section>`).join('');
  }

  function drawRows() {
    const area = $('#listArea');
    if (!area) return;
    if (!state.loaded) {
      area.innerHTML = `<div class="empty"><span class="spinner"></span> 불러오는 중…</div>`;
      return;
    }
    const list = filtered();
    const top = topLiked();
    drawStats();
    if (!state.projects.length) {
      area.innerHTML = `<div class="card empty">아직 등록된 프로젝트가 없습니다.<br><br><a class="btn primary" href="#/register">첫 프로젝트 등록하기</a></div>`;
      return;
    }
    // 검색어(랭킹에서 등록자 선택 포함)나 필터가 걸려 있으면 '전체 보기' 버튼으로 한 번에 해제
    const f = state.filter;
    const q = f.q.trim();
    const narrowed = q || f.cohort || f.field;
    const info = `<div class="result-info">
      <span>${q ? `<b>"${esc(q)}"</b> 검색 결과 · ` : ''}${list.length}개 프로젝트</span>
      ${narrowed ? `<button class="btn sm" id="clearFilter">✕ 전체 보기</button>` : ''}
    </div>`;
    if (!list.length) {
      area.innerHTML = `${info}<div class="card empty">조건에 맞는 프로젝트가 없습니다.</div>`;
    } else {
      area.innerHTML = info + (f.sort === 'cohort' ? cohortGroups(list, top) : `<div class="rows">${list.map((p) => rowHtml(p, top)).join('')}</div>`);
    }
    const cf = $('#clearFilter', area);
    if (cf) cf.onclick = () => {
      state.filter.q = '';
      state.filter.cohort = '';
      state.filter.field = '';
      renderList($('#app'));
    };
    if (!list.length) return;
    $$('.row', area).forEach((el) => {
      const open = (e) => {
        if (e.target.closest('[data-stop]')) return;
        location.hash = `#/p/${el.dataset.id}`;
      };
      el.addEventListener('click', open);
      el.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(e); });
    });
  }

  // ───────── 모달 ─────────
  function openModal(html, narrow = false) {
    const m = $('#modal');
    $('#modalBody').innerHTML = html;
    $('.modal-panel', m).classList.toggle('narrow', narrow);
    m.hidden = false;
    document.body.style.overflow = 'hidden';
    $$('[data-close]', m).forEach((b) => (b.onclick = closeModal));
    const first = $('input, button.primary, .close', $('#modalBody'));
    if (first) setTimeout(() => first.focus(), 30);
  }
  function closeModal() {
    const m = $('#modal');
    if (m.hidden) return;
    m.hidden = true;
    document.body.style.overflow = '';
    clearTimeout(state.detailTimer);
    if (route().path === 'p') history.replaceState(null, '', '#/');
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

  // 비밀번호 확인 모달 → Promise<string|null>
  function askPassword(title, desc) {
    return new Promise((resolve) => {
      openModal(`
        <form class="pad" id="pwForm">
          <h2 id="modalTitle" style="margin:0 0 6px;font-size:19px">${esc(title)}</h2>
          <p class="muted small" style="margin:0 0 14px">${esc(desc)}</p>
          <input class="input" id="pwInput" type="password" autocomplete="current-password" placeholder="비밀번호" required />
          <div id="pwErr"></div>
          <div class="form-actions"><button type="button" class="btn" id="pwCancel">취소</button><button class="btn primary">확인</button></div>
        </form>`, true);
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      $('#pwCancel').onclick = () => { closeModal(); finish(null); };
      $$('[data-close]', $('#modal')).forEach((b) => (b.onclick = () => { closeModal(); finish(null); }));
      $('#pwForm').onsubmit = (e) => { e.preventDefault(); finish($('#pwInput').value); };
    });
  }

  // ───────── 상세 ─────────
  async function openDetail(id, push = true) {
    if (owner && owner.id !== id) owner = null; // 다른 프로젝트를 열면 잠금
    if (push) location.hash = `#/p/${id}`;
    openModal(`<div class="pad empty"><span class="spinner"></span> 불러오는 중…</div>`);
    let d;
    try {
      d = await api(`/api/projects/${id}`);
    } catch (e) {
      if (e instanceof ServerDownError) return;
      $('#modalBody').innerHTML = `<div class="pad"><div class="alert error">${esc(e.message)}</div><div class="form-actions"><button class="btn" data-close>닫기</button></div></div>`;
      $$('[data-close]', $('#modal')).forEach((b) => (b.onclick = closeModal));
      return;
    }
    state.bridgeOnline = d.bridgeOnline;
    const lp = state.projects.find((x) => x.id === d.project.id);
    if (lp) { lp.likes = d.project.likes; lp.liked = d.project.liked; }
    drawDetail(d.project, 'ai', d.queuePosition);
  }

  function drawDetail(p, tab, queuePos) {
    const lp = state.projects.find((x) => x.id === p.id);
    if (lp) { p.likes = lp.likes; p.liked = lp.liked; }
    const hasPreview = !!p.pagesUrl;
    const isSite = p.urlType === 'site';
    const tabs = [['ai', 'AI 분석 요약'], ...(isSite ? [] : [['readme', 'README']]), ...(hasPreview ? [['web', '웹페이지 미리보기']] : [])];
    if (!tabs.find((t) => t[0] === tab)) tab = 'ai';
    $('#modalBody').innerHTML = `
      <div class="detail-head">
        <button class="close" data-close aria-label="닫기">×</button>
        <div class="detail-meta">
          <span class="badge cohort">${cohortLabel(p.cohortYear, p.cohortTerm)}</span>
          <span class="badge field">${esc(p.field)}</span>
          ${p.language ? `<span class="badge">${esc(p.language)}</span>` : ''}
          ${(p.topics || []).slice(0, 5).map((t) => `<span class="badge">#${esc(t)}</span>`).join('')}
        </div>
        <h2 id="modalTitle">${esc(p.title || p.repo || '프로젝트')}</h2>
        <div class="muted">등록: <b style="color:var(--text)">${esc(p.name)}</b> · ${fmtDate(p.createdAt)}${p.owner ? ` · ${esc(p.owner)}/${esc(p.repo)}` : isSite ? ` · ${esc(hostOf(p.url))}` : ''}</div>
        <p class="detail-summary">${esc(p.summary)}</p>
        ${p.repoDesc && p.repoDesc !== p.summary ? `<p class="muted small" style="margin:4px 0 0">${isSite ? '사이트 설명' : '저장소 설명'}: ${esc(p.repoDesc)}</p>` : ''}
        <div class="detail-links">
          ${likeBtn(p, '')}
          ${p.repoUrl ? `<a class="btn" href="${esc(p.repoUrl)}" target="_blank" rel="noopener noreferrer">GitHub 저장소 열기 ↗</a>` : ''}
          ${p.pagesUrl ? `<a class="btn primary" href="${esc(p.pagesUrl)}" target="_blank" rel="noopener noreferrer">${isSite ? '사이트 열기' : '웹페이지 열기'} ↗</a>` : ''}
          ${p.pdf ? `<a class="btn pdf-btn" href="#/pdf/${p.id}" title="${esc(p.pdf.name)}">PDF 보기 <span class="small">${fmtSize(p.pdf.size)}</span></a>` : ''}
        </div>
      </div>
      <div class="tabs" role="tablist">
        ${tabs.map(([k, t]) => `<button class="tab ${k === tab ? 'active' : ''}" data-tab="${k}" role="tab" aria-selected="${k === tab}">${t}</button>`).join('')}
      </div>
      <div class="tab-body" id="tabBody"></div>
      <div class="detail-foot">
        <span class="small muted">${p.fetchedAt ? `정보 수집: ${fmtDate(p.fetchedAt)}` : ''}${p.fetchError ? ` · <span title="${esc(p.fetchError)}">일부 정보를 가져오지 못함</span>` : ''}</span>
        <div class="inline">
          ${ownerOf(p) ? `<span class="badge ok">🔓 등록자 확인됨</span>
          <button class="btn sm" id="dRefresh">${isSite ? '웹페이지 다시 가져오기' : 'README 다시 가져오기'}</button>
          <button class="btn sm" id="dEdit">수정</button>
          <button class="btn sm danger" id="dDelete">삭제</button>
          <button class="btn sm" id="dLock">잠그기</button>`
          : `<button class="btn sm" id="dOwner">🔒 등록자 관리 (수정·삭제)</button>`}
        </div>
      </div>`;
    $$('[data-close]', $('#modal')).forEach((b) => (b.onclick = () => { owner = null; closeModal(); }));
    $$('.tab').forEach((b) => (b.onclick = async () => {
      if (b.dataset.tab === 'ai' && (p.analysisStatus === 'pending' || p.analysisStatus === 'running')) {
        try { const d = await api(`/api/projects/${p.id}`); p = d.project; queuePos = d.queuePosition; } catch {}
      }
      drawDetail(p, b.dataset.tab, queuePos);
    }));
    const body = $('#tabBody');

    if (tab === 'ai') {
      const st = STATUS[p.analysisStatus] || STATUS.none;
      if (p.analysisStatus === 'done' && p.analysis) {
        body.innerHTML = `<div class="ai-box">
          ${p.aiOneliner ? `<p class="ai-oneliner">${esc(p.aiOneliner)}</p>` : ''}
          <div class="md">${mdToHtml(p.analysis, null)}</div>
          <p class="small muted" style="margin:14px 0 0">Claude가 ${isSite ? '웹페이지 내용' : 'README·파일 구성·웹페이지'}를 바탕으로 자동 작성한 요약입니다 (${fmtDate(p.analyzedAt)}). 정확하지 않을 수 있으니 원문도 확인하세요.</p>
        </div>`;
      } else if (p.analysisStatus === 'pending' || p.analysisStatus === 'running') {
        const bridgeOn = state.bridgeOnline !== false;
        body.innerHTML = bridgeOn
          ? `<div class="empty"><span class="spinner"></span> ${st.t}…${queuePos > 0 ? ` (앞에 ${queuePos}개 대기)` : ''}<br><span class="small">Claude가 프로젝트를 분석하고 있습니다. 완료되면 자동으로 표시됩니다.</span></div>`
          : `<div class="empty">⏸ AI 분석 대기 중${queuePos > 0 ? ` (앞에 ${queuePos}개 대기)` : ''}<br><span class="small">지금은 관리자 PC의 Claude 브리지가 꺼져 있습니다. 관리자가 브리지를 실행하면 자동으로 분석되어 이곳에 표시됩니다.<br>README와 웹페이지는 위 탭에서 바로 볼 수 있습니다.</span></div>`;
        clearTimeout(state.detailTimer);
        state.detailTimer = setTimeout(async () => {
          if ($('#modal').hidden) return;
          try {
            const d = await api(`/api/projects/${p.id}`);
            state.bridgeOnline = d.bridgeOnline;
            const cur = $('.tab.active');
            if (!$('#modal').hidden && cur && cur.dataset.tab === 'ai') drawDetail(d.project, 'ai', d.queuePosition);
            if (d.project.analysisStatus === 'done') loadProjects().then(drawRows);
          } catch {}
        }, 4000);
      } else if (p.analysisStatus === 'failed') {
        body.innerHTML = `<div class="alert error">AI 분석에 실패했습니다. 관리자가 다시 분석할 수 있습니다.</div>`;
      } else {
        body.innerHTML = `<div class="empty">아직 AI 분석이 없습니다.<br><span class="small">관리자가 Claude 자동 분석을 켜면 요약이 표시됩니다.</span></div>`;
      }
    } else if (tab === 'readme') {
      body.innerHTML = p.readme
        ? `<div class="md">${mdToHtml(p.readme, p)}</div>`
        : `<div class="empty">README.md 파일을 찾지 못했습니다.${p.repoUrl ? `<br><br><a class="btn" href="${esc(p.repoUrl)}" target="_blank" rel="noopener noreferrer">GitHub에서 보기 ↗</a>` : ''}</div>`;
    } else if (tab === 'web') {
      body.innerHTML = `
        <p class="small muted" style="margin:0 0 10px">일부 사이트는 보안 설정 때문에 미리보기가 보이지 않을 수 있습니다. 그럴 때는 <a href="${esc(p.pagesUrl)}" target="_blank" rel="noopener noreferrer">새 창에서 열기 ↗</a></p>
        <iframe class="preview-frame" src="${esc(p.pagesUrl)}" loading="lazy" referrerpolicy="no-referrer"
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals" title="웹페이지 미리보기"></iframe>`;
    }

    if (ownerOf(p)) {
      $('#dEdit').onclick = () => startEdit(p);
      $('#dDelete').onclick = () => doDelete(p);
      $('#dRefresh').onclick = () => doRefresh(p);
      $('#dLock').onclick = () => { owner = null; drawDetail(p, tab, queuePos); };
    } else {
      $('#dOwner').onclick = () => unlockOwner(p, tab, queuePos);
    }
  }

  // 마크다운 → 안전한 HTML (README 상대 링크/이미지를 GitHub 주소로 변환)
  function mdToHtml(md, p) {
    let html;
    try {
      html = window.marked ? window.marked.parse(md, { gfm: true, breaks: false }) : `<pre>${esc(md)}</pre>`;
    } catch {
      html = `<pre>${esc(md)}</pre>`;
    }
    html = window.DOMPurify ? window.DOMPurify.sanitize(html) : `<pre>${esc(md)}</pre>`;
    const div = document.createElement('div');
    div.innerHTML = html;
    const isAbs = (u) => /^[a-z][a-z0-9+.-]*:/i.test(u) || u.startsWith('//');
    if (p && p.owner && p.repo) {
      const branch = p.readmeBranch || 'HEAD';
      const dir = p.readmePath && p.readmePath.includes('/') ? p.readmePath.replace(/[^/]*$/, '') : '';
      const resolve = (u) => {
        try { return new URL(u, `https://x.invalid/${dir}`).pathname.replace(/^\//, ''); } catch { return u; }
      };
      $$('img[src]', div).forEach((img) => {
        const s = img.getAttribute('src');
        if (!isAbs(s) && !s.startsWith('data:')) img.src = `https://raw.githubusercontent.com/${p.owner}/${p.repo}/${branch}/${resolve(s)}`;
        img.loading = 'lazy';
      });
      $$('a[href]', div).forEach((a) => {
        const h = a.getAttribute('href');
        if (h.startsWith('#')) return;
        if (!isAbs(h)) a.href = `https://github.com/${p.owner}/${p.repo}/blob/${branch}/${resolve(h)}`;
      });
    }
    $$('a[href]', div).forEach((a) => {
      if (a.getAttribute('href').startsWith('#')) { a.removeAttribute('href'); return; }
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    });
    return div.innerHTML;
  }

  // 등록자 확인: 상세 화면에서 비밀번호를 맞게 입력하면 그 프로젝트에 한해 수정·삭제 버튼이 열린다
  let owner = null; // { id, pw }
  const ownerOf = (p) => (owner && owner.id === p.id ? owner.pw : null);
  async function unlockOwner(p, tab, queuePos) {
    const pw = await askPassword('등록자 확인', `"${p.title || p.repo}" (${p.name}) 을(를) 등록할 때 정한 비밀번호를 입력하세요. 확인되면 수정·삭제할 수 있습니다.`);
    if (pw === null) return openDetail(p.id, false);
    try {
      await api(`/api/projects/${p.id}/verify`, { method: 'POST', body: { password: pw } });
      owner = { id: p.id, pw };
      toast('등록자로 확인되었습니다.');
    } catch (e) {
      if (e instanceof ServerDownError) return;
      toast(e.message, true);
    }
    openDetail(p.id, false);
  }

  async function doDelete(p) {
    const pw = ownerOf(p);
    if (!pw) return openDetail(p.id, false);
    if (!confirm(`"${p.title || p.repo}" (${p.name}) 을(를) 삭제할까요? 되돌릴 수 없습니다.`)) return;
    const back = () => openDetail(p.id, false);
    try {
      await api(`/api/projects/${p.id}`, { method: 'DELETE', body: { password: pw } });
      owner = null;
      closeModal();
      toast('삭제되었습니다.');
      await loadProjects();
      render();
    } catch (e) {
      if (e instanceof ServerDownError) return;
      toast(e.message, true);
      back();
    }
  }

  async function doRefresh(p) {
    const pw = ownerOf(p);
    if (!pw) return openDetail(p.id, false);
    openModal(`<div class="pad empty"><span class="spinner"></span> 최신 정보를 가져오는 중…</div>`);
    try {
      const d = await api(`/api/projects/${p.id}/refresh`, { method: 'POST', body: { password: pw } });
      toast('최신 정보로 갱신했습니다.');
      await loadProjects();
      drawRows();
      drawDetail(d.project, 'readme', 0);
    } catch (e) {
      if (e instanceof ServerDownError) return;
      toast(e.message, true);
      openDetail(p.id, false);
    }
  }

  let editing = null; // { project, password }
  async function startEdit(p) {
    const pw = ownerOf(p);
    if (!pw) return openDetail(p.id, false);
    owner = null;
    editing = { project: p, password: pw };
    closeModal();
    location.hash = '#/register';
  }

  // ───────── 등록 / 수정 폼 ─────────
  function renderRegister(app) {
    const ed = editing;
    const p = ed ? ed.project : null;
    const opts = state.cohorts.map((c) => ({ y: c.year, t: c.term }));
    if (p && !opts.some((c) => c.y === p.cohortYear && c.t === p.cohortTerm)) opts.push({ y: p.cohortYear, t: p.cohortTerm });
    opts.sort((a, b) => b.y - a.y || b.t - a.t);
    const sel = p ? `${p.cohortYear}-${p.cohortTerm}` : opts[0] ? `${opts[0].y}-${opts[0].t}` : '';

    app.innerHTML = `
      <h1 class="page-title">${p ? '프로젝트 수정' : '프로젝트 등록'}</h1>
      <p class="page-sub">${p ? '내용을 고친 뒤 저장하세요. 주소를 바꾸면 README를 다시 가져오고 AI 분석을 새로 합니다.' : '회원가입 없이 등록할 수 있습니다. 공개(Public) 깃허브 저장소, 깃허브 페이지, 또는 누구나 볼 수 있는 웹사이트 주소를 올려 주세요.'}</p>
      <form class="card form-card" id="regForm" novalidate>
        <div class="form-grid">
          <div>
            <span class="field-label"><span class="num">1</span>기수</span>
            ${opts.length ? `<select class="input" name="cohort" style="width:auto;min-width:160px" aria-label="기수">
                ${opts.map((c) => `<option value="${c.y}-${c.t}" ${`${c.y}-${c.t}` === sel ? 'selected' : ''}>${cohortLabel(c.y, c.t)} (${c.y}년)</option>`).join('')}
              </select>
            <div class="field-help">자신이 속한 기수를 고르세요. 목록에 없으면 담당 선생님(관리자)께 기수 추가를 요청하세요.</div>`
            : `<div class="alert warn" style="margin:0">아직 등록할 수 있는 기수가 없습니다. 담당 선생님(관리자)께 기수 추가를 요청하세요.</div>`}
          </div>
          <div>
            <label class="field-label" for="fName"><span class="num">2</span>등록명 (이름 또는 별명)</label>
            <input class="input" id="fName" name="name" maxlength="30" required value="${esc(p?.name || '')}" placeholder="예) 홍길동, 코딩왕" />
          </div>
          <div>
            <label class="field-label" for="fUrl"><span class="num">3</span>프로젝트 주소 (깃허브 · 깃허브 페이지 · 웹사이트)</label>
            <input class="input" id="fUrl" name="url" maxlength="300" required inputmode="url" value="${esc(p?.url || '')}" placeholder="https://github.com/아이디/저장소  ·  https://아이디.github.io/저장소  ·  https://내사이트.vercel.app" />
            <div class="field-help">깃허브 저장소는 공개(Public)여야 README를 가져올 수 있고, 깃허브 페이지는 저장소도 자동으로 찾아 연결합니다.<br>
            그 밖의 웹사이트(Vercel·Netlify·Notion·개인 도메인 등)는 웹페이지 내용을 읽어 간단히 분석합니다. 로그인해야 보이는 페이지는 분석할 수 없습니다.</div>
          </div>
          <div>
            <label class="field-label" for="fField"><span class="num">4</span>분야</label>
            <input class="input" id="fField" name="field" list="fieldList" maxlength="30" required value="${esc(p?.field || '')}" placeholder="목록에서 고르거나 직접 입력" />
            <datalist id="fieldList">${[...new Set([...FIELDS, ...fieldsOf(state.projects)])].map((x) => `<option value="${esc(x)}"></option>`).join('')}</datalist>
          </div>
          <div>
            <label class="field-label" for="fSummary"><span class="num">5</span>요약</label>
            <textarea class="input" id="fSummary" name="summary" maxlength="500" required placeholder="어떤 프로젝트인지 2~3문장으로 소개해 주세요.">${esc(p?.summary || '')}</textarea>
            <div class="field-help"><span id="sumCount">0</span>/500</div>
          </div>
          <div>
            <span class="field-label"><span class="num">6</span>${p ? '새 비밀번호 (바꿀 때만 입력)' : '비밀번호 (나중에 수정·삭제할 때 사용)'}</span>
            <div class="two">
              <input class="input" type="password" name="password" autocomplete="new-password" maxlength="64" placeholder="${p ? '변경하지 않으려면 비워 두세요' : '4자 이상'}" aria-label="비밀번호" />
              <input class="input" type="password" name="password2" autocomplete="new-password" maxlength="64" placeholder="비밀번호 확인" aria-label="비밀번호 확인" />
            </div>
            <div class="field-help">비밀번호는 암호화되어 저장되며, 잊어버리면 관리자에게 수정·삭제를 요청하세요.</div>
          </div>
          <div>
            <label class="field-label" for="fPdf"><span class="num">7</span>PDF 자료 (선택)</label>
            ${p && p.pdf ? `<div class="pdf-cur"><span class="pdf-ico" aria-hidden="true">PDF</span><span class="pdf-cur-name">${esc(p.pdf.name)} <span class="small muted">${fmtSize(p.pdf.size)}</span></span>
              <label class="switch small"><input type="checkbox" id="pdfDel" /> 삭제</label></div>` : ''}
            <input class="input" id="fPdf" type="file" accept="application/pdf,.pdf" />
            <div class="field-help">발표 자료·보고서 등을 PDF로 올리면 목록에 <b>[PDF]</b> 버튼이 생겨 바로 볼 수 있습니다. 20MB 이하.${p && p.pdf ? ' 새 파일을 고르면 기존 PDF를 바꿉니다.' : ''}</div>
          </div>
          <div id="formMsg"></div>
          <div class="form-actions">
            <a class="btn" href="#/" id="cancelBtn">취소</a>
            <button class="btn primary" id="saveBtn" type="submit">${p ? '수정 저장' : '저장'}</button>
          </div>
        </div>
      </form>`;

    const form = $('#regForm');
    const sum = $('#fSummary');
    const upd = () => ($('#sumCount').textContent = sum.value.length);
    sum.addEventListener('input', upd);
    upd();
    $('#cancelBtn').onclick = () => { editing = null; };

    form.onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const v = Object.fromEntries(fd.entries());
      const msg = (t, cls = 'error') => ($('#formMsg').innerHTML = t ? `<div class="alert ${cls}">${t}</div>` : '');
      if (!v.name.trim()) return msg('등록명을 입력하세요.');
      if (!v.url.trim()) return msg('프로젝트 주소를 입력하세요.');
      if (!/^(https?:\/\/)?[^\s/:]+\.[^\s/:]{2,}(:\d+)?(\/\S*)?$/i.test(v.url.trim())) return msg('https://로 시작하는 올바른 웹 주소를 입력하세요.');
      if (!v.field.trim()) return msg('분야를 입력하세요.');
      if (!v.summary.trim()) return msg('요약을 입력하세요.');
      if (!p || v.password) {
        if ((v.password || '').length < 4) return msg('비밀번호는 4자 이상 입력하세요.');
        if (v.password !== v.password2) return msg('비밀번호 확인이 일치하지 않습니다.');
      }
      if (!v.cohort) return msg('기수를 선택하세요.');
      const pdfFile = $('#fPdf').files[0] || null;
      if (pdfFile && pdfFile.size > PDF_MAX) return msg('PDF는 20MB 이하만 올릴 수 있습니다.');
      if (pdfFile && !/\.pdf$/i.test(pdfFile.name) && pdfFile.type !== 'application/pdf') return msg('PDF 파일(.pdf)만 올릴 수 있습니다.');
      const [cy, ct] = v.cohort.split('-').map(Number);
      const payload = {
        cohortYear: cy, cohortTerm: ct,
        name: v.name.trim(), url: v.url.trim(), field: v.field.trim(), summary: v.summary.trim(),
      };
      const btn = $('#saveBtn');
      btn.disabled = true;
      msg('<span class="spinner"></span> GitHub에서 정보를 확인하는 중…', 'info');
      try {
        let d;
        if (p) {
          d = await api(`/api/projects/${p.id}`, {
            method: 'PUT', admin: !!ed.viaAdmin,
            body: { ...payload, currentPassword: ed.password, newPassword: v.password || '' },
          });
        } else {
          d = await api('/api/projects', { method: 'POST', body: { ...payload, password: v.password } });
        }
        // PDF 올리기 / 삭제 (프로젝트 저장 후)
        const auth = p ? { password: ed.viaAdmin ? '' : v.password || ed.password, admin: !!ed.viaAdmin } : { password: v.password, admin: false };
        let pdfErr = null;
        if (pdfFile) {
          msg('<span class="spinner"></span> PDF 올리는 중… 0%', 'info');
          try {
            await uploadPdf(d.project.id, pdfFile, auth, (r) => msg(`<span class="spinner"></span> PDF 올리는 중… ${Math.round(r * 100)}%`, 'info'));
          } catch (e2) { pdfErr = e2.message; }
        } else if ($('#pdfDel') && $('#pdfDel').checked) {
          try { await api(`/api/projects/${d.project.id}/pdf`, { method: 'DELETE', admin: auth.admin, body: { password: auth.password } }); }
          catch (e2) { pdfErr = e2.message; }
        }
        editing = null;
        if (pdfErr) toast(`프로젝트는 저장했지만 PDF 처리에 실패했습니다: ${pdfErr}`, true);
        else toast(p ? '수정되었습니다.' : state.health?.bridge?.online ? '등록되었습니다! AI 분석이 곧 진행됩니다.' : '등록되었습니다! AI 분석은 관리자 브리지가 켜지면 진행됩니다.');
        await loadProjects();
        location.hash = `#/p/${d.project.id}`;
      } catch (err) {
        btn.disabled = false;
        if (err instanceof ServerDownError) return;
        msg(esc(err.message));
      }
    };
  }

  // ───────── 관리자 ─────────
  async function renderAdmin(app) {
    if (!state.adminToken) {
      app.innerHTML = `
        <h1 class="page-title">관리자</h1>
        <p class="page-sub">관리자 비밀번호를 입력하세요. (처음 기본값: 1234)</p>
        <form class="card form-card" id="loginForm" style="max-width:420px">
          <label class="field-label" for="adminPw">관리자 비밀번호</label>
          <input class="input" id="adminPw" type="password" autocomplete="current-password" required />
          <div id="loginMsg" style="margin-top:10px"></div>
          <div class="form-actions"><button class="btn primary">로그인</button></div>
        </form>`;
      $('#adminPw').focus();
      $('#loginForm').onsubmit = async (e) => {
        e.preventDefault();
        try {
          const d = await api('/api/admin/login', { method: 'POST', body: { password: $('#adminPw').value } });
          state.adminToken = d.token;
          ssSet('proman.admin', d.token);
          if (d.isDefaultPassword) toast('기본 비밀번호(1234)를 사용 중입니다. 변경을 권장합니다.');
          renderAdmin(app);
        } catch (err) {
          if (err instanceof ServerDownError) return;
          $('#loginMsg').innerHTML = `<div class="alert error">${esc(err.message)}</div>`;
        }
      };
      return;
    }

    app.innerHTML = `<div class="empty"><span class="spinner"></span> 관리자 정보 불러오는 중…</div>`;
    let s, acc;
    try {
      [s, acc] = await Promise.all([api('/api/admin/status', { admin: true }), api('/api/admin/access', { admin: true })]);
    } catch (e) {
      if (e instanceof ServerDownError) return;
      if (e.status === 401) return renderAdmin(app);
      app.innerHTML = `<div class="alert error">${esc(e.message)}</div>`;
      return;
    }
    if (route().path !== 'admin') return;
    state.adminStatus = s;
    const b = s.bridge || {};
    const counts = s.counts || {};
    const total = Object.values(counts).reduce((a, x) => a + x, 0);
    const cur = s.running;
    const server = s.serverUrl || location.origin;
    const tokenCmd = s.bridgeToken ? `node bridge/bridge.js --server ${server} --token ${s.bridgeToken}` : '';
    const t = s.test;

    app.innerHTML = `
      <div class="hero">
        <div><h1 class="page-title">관리자</h1><p class="page-sub" style="margin:0">Claude 브리지 연결 · 자동 분석 · 프로젝트 관리</p></div>
        <div class="inline"><button class="btn" id="admReload">새로고침</button><button class="btn" id="admLogout">로그아웃</button></div>
      </div>
      ${s.isDefaultPassword ? `<div class="alert warn" style="margin-bottom:14px">관리자 비밀번호가 기본값(1234)입니다. 아래에서 변경하세요.</div>` : ''}
      <section class="card panel" style="margin-bottom:14px">
        <h3>Claude 브리지 ${b.online ? (b.claudeAvailable ? '<span class="badge ok">연결됨 · 분석 가능</span>' : '<span class="badge warn">연결됨 · Claude CLI 없음</span>') : '<span class="badge danger">꺼져 있음</span>'}</h3>
        <p class="small muted" style="margin-top:0">서버는 Cloudflare에서 항상 실행되지만, AI 분석은 관리자 PC의 <b>Claude CLI</b>로 합니다.
          관리자 PC에서 <b>브리지</b>를 실행해 두면 서버에 자동으로 연결되어, 학생이 프로젝트를 등록할 때마다 분석해 결과를 올립니다.
          브리지가 꺼져 있는 동안 등록된 프로젝트는 대기열에 쌓였다가 브리지를 켜면 차례로 분석됩니다.</p>
        <div class="admin-grid">
          <dl class="kv">
            <dt>상태</dt><dd>${b.online ? '실행 중' : '꺼짐'}${b.lastSeen ? ` <span class="small muted">(마지막 접속 ${new Date(b.lastSeen).toLocaleString('ko-KR')})</span>` : ''}</dd>
            <dt>브리지 PC</dt><dd>${esc(b.host || '-')}</dd>
            <dt>Claude CLI</dt><dd>${b.claudeVersion ? esc(b.claudeVersion) : b.claudeError ? `<span style="color:var(--danger)">${esc(b.claudeError)}</span>` : '-'}</dd>
            <dt>지금 분석 중</dt><dd>${cur ? esc(cur.title || cur.repo) : '-'}</dd>
          </dl>
          <div>
            <div class="inline">
              <button class="btn sm primary" id="admTest" ${b.online ? '' : 'disabled'}>응답 테스트</button>
              <span class="small muted">${b.online ? '브리지를 통해 Claude에게 짧은 질문을 보냅니다.' : '브리지를 실행하면 테스트할 수 있습니다.'}</span>
            </div>
            <div id="testOut">${t ? `<div class="log">${t.status === 'done' ? `✅ 마지막 테스트 응답 (${((t.ms || 0) / 1000).toFixed(1)}초): ${esc(t.output)}` : t.status === 'failed' ? `❌ ${esc(t.error)}` : '<span class="spinner"></span> 테스트 대기 중… (브리지가 받아가면 처리됩니다)'}</div>` : ''}</div>
          </div>
        </div>
        <h4 style="margin:18px 0 6px">브리지 실행 방법 (관리자 PC)</h4>
        <ol class="small" style="margin:0;padding-left:1.3em;line-height:1.9">
          <li>이 저장소(<a href="https://github.com/samcho93/proMan" target="_blank" rel="noopener">github.com/samcho93/proMan</a>)를 내려받고, Node.js와 Claude CLI(<code>claude</code>)를 설치·로그인합니다.</li>
          <li>${s.bridgeToken ? '아래 <b>명령 복사</b>로 실행하거나, <code>start-bridge.bat</code>을 실행하고 서버 주소·토큰을 입력합니다(처음 한 번만).' : '먼저 <b>브리지 토큰 만들기</b>를 누르세요.'}</li>
          <li>브리지 창을 켜 두는 동안 자동으로 분석합니다. (끄려면 Ctrl+C)</li>
        </ol>
        <div style="margin-top:10px">
          <div class="field-label">서버 주소</div>
          <div class="inline"><code class="log" style="margin:0;flex:1">${esc(server)}</code><button class="btn sm" data-copy="${esc(server)}">복사</button></div>
          <div class="field-label" style="margin-top:10px">브리지 토큰 <span class="small muted">(외부에 공개하지 마세요)</span></div>
          <div class="inline">
            ${s.bridgeToken ? `<code class="log" style="margin:0;flex:1" id="tokBox">${esc(s.bridgeToken.slice(0, 8))}••••••••••••</code><button class="btn sm" id="tokShow">보기</button><button class="btn sm" data-copy="${esc(s.bridgeToken)}">복사</button>` : ''}
            <button class="btn sm ${s.bridgeToken ? 'danger' : 'primary'}" id="tokNew">${s.bridgeToken ? '토큰 다시 만들기' : '브리지 토큰 만들기'}</button>
          </div>
          ${tokenCmd ? `<div class="field-label" style="margin-top:10px">실행 명령 (프로젝트 폴더에서)</div>
          <div class="inline"><code class="log" style="margin:0;flex:1">node bridge/bridge.js --server ${esc(server)} --token ••••</code><button class="btn sm" data-copy="${esc(tokenCmd)}">명령 복사</button></div>` : ''}
        </div>
      </section>
      <section class="card panel" style="margin-bottom:14px" id="sitePanel">
        <h3>사이트 정보 <span class="small muted">기수 표기: ${isHalf() ? '반기 (예: 26년 상반기)' : '기수 (예: 26년 1기)'}</span></h3>
        <div class="site-grid">
          <div><label class="field-label" for="siteTitle">사이트 이름</label><input class="input" id="siteTitle" maxlength="40" value="${esc(s.settings.site ? s.settings.site.title : site.title)}" /></div>
          <div><label class="field-label" for="siteOrg">기관 이름</label><input class="input" id="siteOrg" maxlength="40" value="${esc(s.settings.site ? s.settings.site.org : site.org)}" placeholder="예) 분당융합기술교육원" /></div>
          <div><label class="field-label" for="siteCourse">과정 이름</label><input class="input" id="siteCourse" maxlength="40" value="${esc(s.settings.site ? s.settings.site.course : site.course)}" placeholder="예) AI응용소프트웨어과" /></div>
        </div>
        <p class="small muted" style="margin:8px 0 0">상단 제목·브라우저 탭·아래쪽 안내문에 쓰이고, Claude 분석 요청에도 "○○ ○○과정의 조교" 로 들어갑니다.</p>
        <div class="form-actions" style="margin-top:10px"><button class="btn sm primary" id="siteSave">사이트 정보 저장</button></div>
      </section>
      ${accessPanelHtml(acc)}
      <section class="card panel" style="margin-bottom:14px">
        <h3>대문 화면 구성</h3>
        <p class="small muted" style="margin:0 0 10px">프로젝트 목록 한 행에 몇 개씩 보일지 고릅니다. 1~2열은 랭킹이 오른쪽에, 3열 이상은 랭킹이 목록 위에 표시됩니다. (좁은 화면에서는 자동으로 열 수가 줄어듭니다)</p>
        <div class="col-picker" role="radiogroup" aria-label="한 행당 열 개수">
          ${[1, 2, 3, 4].map((n) => `<button class="col-opt ${s.settings.listColumns === n ? 'on' : ''}" data-cols="${n}" role="radio" aria-checked="${s.settings.listColumns === n}">
            <span class="col-prev ${n >= 3 ? 'top' : 'side'}">
              ${n >= 3 ? '<i class="rk"></i>' : ''}<span class="cp-grid" style="grid-template-columns:repeat(${n},1fr)">${'<i></i>'.repeat(n * 2)}</span>${n < 3 ? '<i class="rk"></i>' : ''}
            </span>
            <b>${n}열</b><span class="small muted">${n >= 3 ? '랭킹 위' : '랭킹 오른쪽'}</span>
          </button>`).join('')}
        </div>
      </section>
      <div class="admin-grid">
        <section class="card panel">
          <h3>자동 분석</h3>
          <label class="switch"><input type="checkbox" id="admAuto" ${s.settings.autoAnalyze ? 'checked' : ''}/> 등록 시 자동으로 Claude 분석</label>
          <dl class="kv" style="margin-top:14px">
            <dt>전체</dt><dd>${total}개</dd>
            <dt>분석 완료</dt><dd>${counts.done || 0}개</dd>
            <dt>대기 / 진행</dt><dd>${(counts.pending || 0)} / ${(counts.running || 0)}</dd>
            <dt>실패</dt><dd>${counts.failed || 0}개</dd>
            <dt>분석 안 함</dt><dd>${counts.none || 0}개</dd>
            <dt>README 대기</dt><dd>${s.fetchPending || 0}개 <span class="small muted">(GitHub 한도로 못 가져와 브리지가 대신 가져올 항목)</span></dd>
          </dl>
          <div class="inline" style="margin-top:12px">
            <button class="btn sm primary" id="admMissing">미분석·실패 항목 분석</button>
            <button class="btn sm" id="admAll">전체 다시 분석</button>
          </div>
          <div style="margin-top:16px">
            <label class="field-label" for="admModel">Claude 모델 (선택)</label>
            <div class="inline">
              <input class="input" id="admModel" style="flex:1;min-width:140px" placeholder="비우면 CLI 기본값 (예: sonnet, opus, haiku)" value="${esc(s.settings.claudeModel)}" />
              <button class="btn sm" id="admSaveCfg">저장</button>
            </div>
          </div>
        </section>

        <section class="card panel">
          <h3>관리자 비밀번호 변경</h3>
          <form id="pwChange" class="form-grid" style="gap:10px">
            <input class="input" type="password" name="cur" placeholder="현재 비밀번호" autocomplete="current-password" required />
            <div class="two">
              <input class="input" type="password" name="n1" placeholder="새 비밀번호 (4자 이상)" autocomplete="new-password" required />
              <input class="input" type="password" name="n2" placeholder="새 비밀번호 확인" autocomplete="new-password" required />
            </div>
            <div class="form-actions" style="margin:0"><button class="btn primary sm">변경</button></div>
          </form>
          <h3 style="margin-top:22px">서버 정보</h3>
          <dl class="kv">
            <dt>접속 주소</dt><dd><code>${esc(server)}</code></dd>
            <dt>GitHub 토큰</dt><dd>${s.githubToken ? '<span class="badge ok">사용 중</span>' : '<span class="badge">없음</span> <span class="small muted">(한도 초과 시 브리지가 대신 가져옴)</span>'}</dd>
          </dl>
        </section>
      </div>

      <section class="card panel" style="margin-top:14px">
        <h3>기수 관리 <span class="small muted">학생은 여기 있는 기수 중에서만 골라 등록할 수 있습니다</span></h3>
        <div class="chips" style="margin:0 0 12px">
          ${state.cohorts.length ? state.cohorts.map((c) => `<span class="chip cohort-item">${cohortLabel(c.year, c.term)} <span class="small muted">${c.year}년 · ${c.count}개</span>
            <button class="cohort-del" data-cdel="${c.year}-${c.term}" title="${c.count ? '프로젝트가 있어 삭제할 수 없습니다' : '이 기수 삭제'}" aria-label="${cohortLabel(c.year, c.term)} 삭제" ${c.count ? 'disabled' : ''}>×</button></span>`).join('')
            : '<span class="muted small">기수가 없습니다. 아래에서 추가하세요.</span>'}
        </div>
        <form id="cohortAdd" class="inline">
          <select class="input" name="year" style="width:auto" aria-label="년도">
            ${(() => { const y0 = new Date().getFullYear(); const ys = []; for (let y = y0 + 1; y >= y0 - 5; y--) ys.push(y); return ys.map((y) => `<option value="${y}" ${y === y0 ? 'selected' : ''}>${y}년</option>`).join(''); })()}
          </select>
          <select class="input" name="term" style="width:auto" aria-label="기수">
            ${(isHalf() ? [1, 2] : [1, 2, 3, 4]).map((t) => `<option value="${t}">${isHalf() ? halfName(t) : `${t}기`}</option>`).join('')}
          </select>
          <button class="btn sm primary">기수 추가</button>
        </form>
        <p class="small muted" style="margin:8px 0 0">프로젝트가 등록된 기수는 삭제할 수 없습니다. 먼저 프로젝트를 삭제하거나 수정에서 다른 기수로 옮기세요.</p>
      </section>

      <section class="card panel" style="margin-top:14px">
        <h3>등록된 프로젝트 <span class="small muted">관리자는 비밀번호 없이 수정·삭제할 수 있습니다</span></h3>
        <div class="table-wrap"><table class="admin-table">
          <thead><tr><th>기수</th><th>등록명</th><th>프로젝트</th><th>분야</th><th>AI 분석</th><th></th></tr></thead>
          <tbody>
            ${state.projects.length ? [...state.projects].sort((a, b) => b.id - a.id).map((p) => {
              const st = STATUS[p.analysisStatus] || STATUS.none;
              return `<tr>
                <td>${cohortLabel(p.cohortYear, p.cohortTerm)}</td>
                <td>${esc(p.name)}</td>
                <td><a href="#/p/${p.id}">${esc(p.title || p.repo)}</a>${p.pdf ? ` <a class="badge pdf-badge" href="#/pdf/${p.id}" title="${esc(p.pdf.name)}">PDF</a>` : ''}</td>
                <td>${esc(p.field)}</td>
                <td><span class="badge ${st.c}">${st.t}</span></td>
                <td><div class="btns">
                  <button class="btn sm" data-act="analyze" data-id="${p.id}">분석</button>
                  <button class="btn sm" data-act="edit" data-id="${p.id}">수정</button>
                  <button class="btn sm danger" data-act="del" data-id="${p.id}">삭제</button>
                </div></td></tr>`;
            }).join('') : `<tr><td colspan="6" class="muted">등록된 프로젝트가 없습니다.</td></tr>`}
          </tbody>
        </table></div>
      </section>
      ${logPanelHtml()}`;
    state.adminDirty = false;

    const reload = async () => { await loadProjects(); renderAdmin(app); };
    bindAccessPanel(acc, reload);
    $$('#sitePanel input').forEach((el) => el.addEventListener('input', () => (state.adminDirty = true)));
    $('#siteSave').onclick = async () => {
      const next = { title: $('#siteTitle').value.trim(), org: $('#siteOrg').value.trim(), course: $('#siteCourse').value.trim() };
      if (!next.title) return toast('사이트 이름을 입력하세요.', true);
      try {
        await api('/api/admin/settings', { method: 'PUT', admin: true, body: { site: next } });
        state.adminDirty = false;
        applySite(next);
        toast('사이트 정보를 저장했습니다.');
      } catch (err) { toast(err.message, true); }
    };
    bindLogPanel();
    $('#admReload').onclick = reload;
    $('#admLogout').onclick = async () => {
      try { await api('/api/admin/logout', { method: 'POST', admin: true }); } catch {}
      state.adminToken = null;
      ssSet('proman.admin', null);
      renderAdmin(app);
    };
    $$('[data-copy]').forEach((btn) => (btn.onclick = async () => {
      try { await navigator.clipboard.writeText(btn.dataset.copy); toast('복사했습니다.'); }
      catch { prompt('아래 내용을 복사하세요', btn.dataset.copy); }
    }));
    if ($('#tokShow')) $('#tokShow').onclick = () => { $('#tokBox').textContent = s.bridgeToken; };
    $('#tokNew').onclick = async () => {
      if (s.bridgeToken && !confirm('새 토큰을 만들면 기존 토큰으로 실행 중인 브리지는 연결이 끊깁니다. 계속할까요?')) return;
      try { await api('/api/admin/bridge/token', { method: 'POST', admin: true }); toast('브리지 토큰을 만들었습니다.'); reload(); }
      catch (err) { toast(err.message, true); }
    };
    $('#admTest').onclick = async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        await api('/api/admin/bridge/test', { method: 'POST', admin: true });
        $('#testOut').innerHTML = `<div class="log"><span class="spinner"></span> 브리지로 테스트를 보냈습니다. 응답을 기다리는 중…</div>`;
        const t0 = Date.now();
        const poll = async () => {
          if (route().path !== 'admin' || !$('#testOut')) return;
          let st;
          try { st = await api('/api/admin/status', { admin: true }); } catch { return; }
          const tt = st.test;
          if (tt && (tt.status === 'done' || tt.status === 'failed')) {
            $('#testOut').innerHTML = tt.status === 'done'
              ? `<div class="log">✅ 응답 (${(tt.ms / 1000).toFixed(1)}초): ${esc(tt.output)}</div>`
              : `<div class="log" style="color:var(--danger)">❌ ${esc(tt.error)}</div>`;
            btn.disabled = false;
          } else if (Date.now() - t0 > 150000) {
            $('#testOut').innerHTML = `<div class="log" style="color:var(--danger)">응답이 없습니다. 브리지 창의 메시지를 확인하세요.</div>`;
            btn.disabled = false;
          } else setTimeout(poll, 2500);
        };
        setTimeout(poll, 2500);
      } catch (err) {
        $('#testOut').innerHTML = `<div class="log" style="color:var(--danger)">${esc(err.message)}</div>`;
        btn.disabled = false;
      }
    };
    $$('[data-cols]').forEach((b) => (b.onclick = async () => {
      const n = Number(b.dataset.cols);
      try {
        await api('/api/admin/settings', { method: 'PUT', admin: true, body: { listColumns: n } });
        state.columns = n;
        $$('[data-cols]').forEach((x) => {
          const on = Number(x.dataset.cols) === n;
          x.classList.toggle('on', on);
          x.setAttribute('aria-checked', String(on));
        });
        toast(`대문 화면을 한 행당 ${n}열로 바꿨습니다.`);
      } catch (err) { toast(err.message, true); }
    }));
    $('#admAuto').onchange = async (e) => {
      try {
        await api('/api/admin/settings', { method: 'PUT', admin: true, body: { autoAnalyze: e.target.checked } });
        toast(e.target.checked ? '자동 분석을 켰습니다.' : '자동 분석을 껐습니다.');
      } catch (err) { toast(err.message, true); }
    };
    $('#admSaveCfg').onclick = async () => {
      try {
        await api('/api/admin/settings', { method: 'PUT', admin: true, body: { claudeModel: $('#admModel').value } });
        toast('저장했습니다.');
        reload();
      } catch (err) { toast(err.message, true); }
    };
    const queue = (mode) => async () => {
      if (mode === 'all' && !confirm('모든 프로젝트를 다시 분석할까요? 시간이 걸릴 수 있습니다.')) return;
      try {
        const r = await api('/api/admin/analyze-all', { method: 'POST', admin: true, body: { mode } });
        toast(`${r.queued}개를 분석 대기열에 넣었습니다.`);
        reload();
      } catch (err) { toast(err.message, true); }
    };
    $('#cohortAdd').onsubmit = async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target).entries());
      try {
        await api('/api/admin/cohorts', { method: 'POST', admin: true, body: { year: Number(f.year), term: Number(f.term) } });
        toast(`${cohortLabel(f.year, f.term)}를 추가했습니다.`);
        reload();
      } catch (err) { toast(err.message, true); }
    };
    $$('[data-cdel]').forEach((b) => (b.onclick = async () => {
      const [y, t] = b.dataset.cdel.split('-');
      if (!confirm(`${cohortLabel(y, t)}를 삭제할까요?`)) return;
      try {
        await api(`/api/admin/cohorts/${y}/${t}`, { method: 'DELETE', admin: true });
        toast(`${cohortLabel(y, t)}를 삭제했습니다.`);
        reload();
      } catch (err) { toast(err.message, true); }
    }));
    $('#admMissing').onclick = queue('missing');
    $('#admAll').onclick = queue('all');
    $('#pwChange').onsubmit = async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target).entries());
      if (f.n1.length < 4) return toast('새 비밀번호는 4자 이상이어야 합니다.', true);
      if (f.n1 !== f.n2) return toast('새 비밀번호 확인이 일치하지 않습니다.', true);
      try {
        const r = await api('/api/admin/password', { method: 'POST', admin: true, body: { currentPassword: f.cur, newPassword: f.n1 } });
        state.adminToken = r.token;
        ssSet('proman.admin', r.token);
        toast('관리자 비밀번호를 변경했습니다.');
        reload();
      } catch (err) { toast(err.message, true); }
    };
    $$('[data-act]').forEach((b) => (b.onclick = async () => {
      const id = Number(b.dataset.id);
      const p = state.projects.find((x) => x.id === id);
      if (b.dataset.act === 'analyze') {
        try { await api(`/api/admin/projects/${id}/analyze`, { method: 'POST', admin: true }); toast('분석 대기열에 넣었습니다.'); reload(); }
        catch (err) { toast(err.message, true); }
      } else if (b.dataset.act === 'edit') {
        editing = { project: p, password: '', viaAdmin: true };
        location.hash = '#/register';
      } else if (b.dataset.act === 'del') {
        if (!confirm(`"${p.title || p.repo}" (${p.name}) 을(를) 삭제할까요? 되돌릴 수 없습니다.`)) return;
        try { await api(`/api/projects/${id}`, { method: 'DELETE', admin: true, body: {} }); toast('삭제했습니다.'); reload(); }
        catch (err) { toast(err.message, true); }
      }
    }));

    // 분석 진행 중이면 자동 갱신
    if ((counts.pending || 0) + (counts.running || 0) > 0) {
      clearTimeout(state.adminTimer);
      state.adminTimer = setTimeout(() => { if (route().path === 'admin' && $('#modal').hidden && !state.adminDirty) reload(); }, 8000);
    }
  }

  // ───────── 시작 ─────────
  $('#serverPill').onclick = openServerConfig;
  window.addEventListener('hashchange', () => {
    state.cameFromApp = true;
    const r = route();
    if (r.path !== 'register') editing = null;
    if (r.path === 'p' && r.id && state.server !== 'down' && $('#app .rows, #app #listArea')) {
      openDetail(Number(r.id), false);
      return;
    }
    if (r.path !== 'p') closeModal();
    render();
  });

  async function boot() {
    render();
    await checkHealth();
    if (state.server === 'ok') await loadProjects();
    render();
  }

  // 주기적 상태 확인: 서버가 꺼지면 안내, 다시 켜지면 자동 복구.
  // 목록은 서버의 변경 표시(dataVer)가 바뀌었을 때만 다시 받는다 (Cloudflare D1 일일 읽기 한도 절약).
  // 30분 넘게 아무 조작이 없으면 확인 간격을 5분으로 늘린다 (켜 두기만 한 화면).
  let lastUse = Date.now();
  ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach((ev) => addEventListener(ev, () => (lastUse = Date.now()), { passive: true }));
  let lastTick = Date.now();
  setInterval(async () => {
    if (document.hidden) return;
    const idle = Date.now() - lastUse > 30 * 60_000;
    if (Date.now() - lastTick < (idle ? 5 * 60_000 : 30_000)) return;
    lastTick = Date.now();
    await checkHealth();
    const ver = state.health && state.health.dataVer;
    if (state.server === 'ok' && route().path === 'list' && $('#modal').hidden && ver && ver !== state.dataVer) {
      const before = JSON.stringify(state.projects);
      await loadProjects();
      state.dataVer = ver;
      if (JSON.stringify(state.projects) !== before) renderList($('#app'));
    }
  }, 5000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) lastUse = Date.now(); });

  boot();
})();
