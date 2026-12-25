/* ==========================================================================
   VibeClass — Mission Control dashboard
   Vanilla ES module. No build step. No dependencies. No innerHTML with user data.
   Talks to REST /api/* + WebSocket /ws?token=<student|teacher token>.
   ========================================================================== */

// ---------------------------------------------------------------------------
// Constants & tiny helpers
// ---------------------------------------------------------------------------

const CIRC = 2 * Math.PI * 52; // #timer-ring r=52
const ACTIVE_STATUSES = ['claimed', 'submitted', 'gating', 'rejected'];
const LEVELS = ['info', 'good', 'warn', 'bad', 'fun'];
const LS = {
  token: 'vc_token',
  student: 'vc_student',
  join: 'vc_join',
  teacher: 'vc_teacher',
  sound: 'vc_sound',
  spectate: 'vc_spectate',
};

const PHASE_LABEL = {
  lobby: 'Lobby',
  sprint: 'Sprint',
  freeze: 'Freeze',
  review: 'Review',
  between: 'Break',
  break: 'Break',
};

const STATUS_META = {
  backlog: { label: 'Backlog', cls: 'backlog' },
  claimed: { label: 'Claimed', cls: 'claimed' },
  submitted: { label: 'Submitted', cls: 'submitted' },
  gating: { label: 'Gating', cls: 'gating' },
  rejected: { label: 'Rejected', cls: 'rejected' },
  merged: { label: 'Merged', cls: 'merged' },
};

// One column per task status: backlog / claimed / submitted / gating / merged / rejected.
const COLUMNS = [
  {
    key: 'backlog',
    title: 'Backlog',
    icon: '📋',
    match: (t) => t.status === 'backlog' || !STATUS_META[t.status],
    sort: (a, b) => (Number(a.points) || 0) - (Number(b.points) || 0) || a.id - b.id,
    empty: 'All tasks are taken.',
  },
  {
    key: 'claimed',
    title: 'Claimed',
    icon: '✋',
    match: (t) => t.status === 'claimed',
    sort: (a, b) => (Number(a.claimedAt) || 0) - (Number(b.claimedAt) || 0) || a.id - b.id,
    empty: 'No one is building right now.',
  },
  {
    key: 'submitted',
    title: 'Submitted',
    icon: '📤',
    match: (t) => t.status === 'submitted',
    sort: (a, b) => subTime(b) - subTime(a),
    empty: 'Nothing submitted yet.',
  },
  {
    key: 'gating',
    title: 'Gating',
    icon: '⚖️',
    match: (t) => t.status === 'gating',
    sort: (a, b) => subTime(b) - subTime(a),
    empty: 'Gate is quiet.',
  },
  {
    key: 'merged',
    title: 'Merged',
    icon: '🚀',
    match: (t) => t.status === 'merged',
    sort: (a, b) => mergedTime(b) - mergedTime(a),
    empty: 'Nothing shipped yet — be the first!',
  },
  {
    key: 'rejected',
    title: 'Rejected',
    icon: '⚠️',
    match: (t) => t.status === 'rejected',
    sort: (a, b) => subTime(b) - subTime(a),
    empty: 'No rejections — clean run.',
  },
];

const $ = (id) => document.getElementById(id);
const cam = (id) => id.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

const IDS = [
  'bg-fx', 'fx-layer', 'confetti', 'toasts', 'reconnect-banner', 'reconnect-text',
  'timer-wrap', 'timer-ring', 'timer-num', 'timer-sub', 'sprint-no', 'phase-pill', 'phase-label',
  'phase-note', 'queue-chip', 'queue-text', 'conn', 'conn-text', 'sound-btn', 'shortcuts-btn', 'identity',
  'teacher-panel', 'teacher-logout', 'goal-input', 'goal-decompose', 'goal-note', 'manual-add',
  'mt-title', 'mt-desc', 'mt-accept', 'mt-files', 'mt-points', 'mt-diff', 'mt-add',
  'cfg-duration', 'cfg-duration-apply', 'cfg-ai', 'cfg-autonext',
  'act-start', 'act-pause', 'act-resume', 'act-extend', 'act-end', 'act-review', 'act-rollback', 'act-reset',
  'sprint-note', 'repo-url', 'copy-repo-url', 'repo-note', 'teacher-students',
  'board-count', 'board-hint', 'board-cols', 'board-filter', 'board-filter-clear',
  'live-badge', 'live-sha', 'live-time', 'live-open', 'preview-frame', 'preview-empty', 'live-frame',
  'preview-flash', 'health-badge', 'health-grid', 'health-audit',
  'history-count', 'history-hint', 'deploy-list', 'deploy-empty',
  'leader-count', 'leader-list', 'leader-empty', 'recap-panel', 'recap-when', 'recap-body', 'activity-list',
  'join-overlay', 'join-peek', 'join-form', 'join-name', 'join-btn', 'join-error', 'open-teacher',
  'spectate-btn', 'teacher-modal', 'teacher-form', 'teacher-pin', 'teacher-btn', 'teacher-error',
  'cmd-modal', 'cmd-title', 'cmd-task-id', 'cmd-sub', 'cmd-list', 'cmd-note', 'cmd-copy-all',
  'keys-modal', 'keys-list',
];

const dom = {};

/** Tiny DOM builder. Text always goes through textContent / text nodes. */
function h(tag, props, ...kids) {
  const node = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') node.className = String(v);
      else if (k === 'text') node.textContent = String(v);
      else if (k === 'style' && typeof v === 'object') {
        for (const [sk, sv] of Object.entries(v)) {
          if (sk.startsWith('--')) node.style.setProperty(sk, String(sv));
          else node.style[sk] = sv;
        }
      } else if (k === 'dataset' && typeof v === 'object') {
        for (const [dk, dv] of Object.entries(v)) node.dataset[dk] = String(dv);
      } else if (k === 'hidden') node.hidden = true;
      else if (k === 'disabled') node.disabled = true;
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
      else node.setAttribute(k, String(v));
    }
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    node.append(kid && kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return node;
}

function safeColor(c, fallback = '#ffb347') {
  const s = String(c == null ? '' : c).trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(s)) return s;
  if (/^rgba?\([\d.,\s%]+\)$/.test(s)) return s;
  return fallback;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function fmtMMSS(ms) {
  const total = Math.max(0, Math.ceil(Number(ms) / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${pad2(m)}:${pad2(s)}`;
}

function fmtClock(ts) {
  const t = Number(ts);
  if (!Number.isFinite(t) || t <= 0) return '';
  try {
    const d = new Date(t);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  } catch {
    return '';
  }
}

function fmtAgo(ts) {
  const t = Number(ts);
  if (!Number.isFinite(t) || t <= 0) return '';
  const diff = serverNow() - t;
  if (diff < 5000) return 'just now';
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  try {
    return new Date(t).toLocaleDateString();
  } catch {
    return `${h}h ago`;
  }
}

function normalizeLevel(level) {
  return LEVELS.includes(level) ? level : 'info';
}

function subTime(t) {
  return (t && t.submission && Number(t.submission.at)) || 0;
}

function mergedTime(t) {
  if (!t) return 0;
  if (Number(t.mergedAt)) return Number(t.mergedAt);
  const hist = Array.isArray(t.history) ? t.history : [];
  for (let i = hist.length - 1; i >= 0; i -= 1) {
    const e = hist[i];
    if (e && e.event === 'merged' && Number(e.ts)) return Number(e.ts);
  }
  return subTime(t);
}

// ---------------------------------------------------------------------------
// App state
// ---------------------------------------------------------------------------

let state = null; // latest publicSnapshot
let serverOffset = 0; // serverNow - Date.now()
let healthLive = null; // fallback live info from /api/health
let me = null; // { id, name, color, token, joinedAt? }
let joinInfo = null; // { cloneUrl, cloneUrlSafe, cloneCommand, branchHint, webUrl }
let teacherToken = '';
let spectating = false;
let soundOn = false;
let reduceMotion = false;

let ws = null;
let reconnectTimer = null;
let reconnectAttempt = 0;

let lastBoardSig = '';
let boardFilter = ''; // live task-board text filter (title / owner / status), kept across re-renders
let lastStuSig = '';
let lastLiveSha = '';
let liveInitialized = false;
let lastTitle = '';
let lastSecond = -1;
let missingMeCount = 0;
let goalDirty = false;
let cmdSeq = 0;

// Deploy history (GET /api/live/history): { current, history: [{sha, deployedAt, dir?}] }
let deployHistory = null;
let historyLoading = false;
let historySig = '';
let historySeenSha = null; // last live sha we fetched history for

// Sprint countdown warnings: one 60s + one 30s toast per sprint clock.
let countdown = { key: '', warned60: false, warned30: false };

// Previous task statuses (detects "my task just merged" for the personal celebration).
let prevTaskStatus = new Map();
const celebratedMerges = new Set();

const briefCache = new Map();
const recentToasts = new Map();
const audio = { ctx: null };

function serverNow() {
  return Date.now() + serverOffset;
}

function currentRepoUrl() {
  if (joinInfo && joinInfo.cloneUrlSafe) return joinInfo.cloneUrlSafe;
  return `${location.origin}/git/class.git`;
}

function findStudent(id) {
  const list = state && Array.isArray(state.students) ? state.students : [];
  return list.find((s) => s && s.id === id) || null;
}

function myActiveTask(tasks) {
  if (!me || !me.id) return null;
  const list = Array.isArray(tasks) ? tasks : [];
  return list.find((t) => t && t.claimedBy === me.id && ACTIVE_STATUSES.includes(t.status)) || null;
}

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

function loadCreds() {
  try {
    const tok = localStorage.getItem(LS.token);
    let stu = null;
    try { stu = JSON.parse(localStorage.getItem(LS.student) || 'null'); } catch { stu = null; }
    if (tok) {
      me = {
        id: stu && stu.id ? stu.id : null,
        name: stu && stu.name ? String(stu.name) : 'You',
        color: stu && stu.color ? stu.color : '#ff7a1a',
        token: tok,
      };
    }
    try { joinInfo = JSON.parse(localStorage.getItem(LS.join) || 'null'); } catch { joinInfo = null; }
    if (joinInfo && typeof joinInfo !== 'object') joinInfo = null;
    teacherToken = localStorage.getItem(LS.teacher) || '';
  } catch { /* private mode etc. */ }
  try { soundOn = localStorage.getItem(LS.sound) === '1'; } catch { soundOn = false; }
  try { spectating = sessionStorage.getItem(LS.spectate) === '1'; } catch { spectating = false; }
}

function persistStudent() {
  if (!me) return;
  try {
    localStorage.setItem(LS.token, me.token);
    localStorage.setItem(LS.student, JSON.stringify({ id: me.id, name: me.name, color: me.color }));
  } catch { /* ignore */ }
}

function persistJoin() {
  if (!joinInfo) return;
  try { localStorage.setItem(LS.join, JSON.stringify(joinInfo)); } catch { /* ignore */ }
}

function clearStudent() {
  me = null;
  joinInfo = null;
  try {
    localStorage.removeItem(LS.token);
    localStorage.removeItem(LS.student);
    localStorage.removeItem(LS.join);
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Networking
// ---------------------------------------------------------------------------

async function api(path, { method = 'GET', body, teacher = true, student = true, timeoutMs = 20000 } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const st = student && me && me.token ? me.token : '';
  if (st) headers['x-student-token'] = st;
  const tt = teacher && teacherToken ? teacherToken : '';
  if (tt) headers['x-teacher-token'] = tt;

  // A half-open connection must not leave a spinner waiting forever: abort the request
  // after `timeoutMs` (default 20 s) and reject with a clear timeout error (item 206).
  const limitMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : 20000;
  const limitLabel = limitMs >= 1000 ? `${Math.round(limitMs / 1000)}s` : `${limitMs}ms`;
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), limitMs) : null;
  const timedOut = () => {
    const e = new Error(`Request timed out after ${limitLabel} — is the server reachable?`);
    e.timeout = true;
    e.network = true;
    return e;
  };

  let res;
  let data = null;
  try {
    try {
      res = await fetch(path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        cache: 'no-store',
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
    } catch {
      if (ctrl && ctrl.signal.aborted) throw timedOut();
      const e = new Error('Network error — is the server reachable?');
      e.network = true;
      throw e;
    }

    const ct = res.headers.get('content-type') || '';
    try {
      data = ct.includes('json') ? await res.json() : await res.text();
    } catch {
      if (ctrl && ctrl.signal.aborted) throw timedOut();
      data = null;
    }
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!res.ok) {
    let msg = `Request failed (${res.status})`;
    if (data && typeof data === 'object' && data.error) msg = String(data.error);
    else if (typeof data === 'string' && data.trim() && !data.trim().startsWith('<')) msg = data.trim().slice(0, 200);
    const err = new Error(msg);
    err.status = res.status;
    // A 401 only means "teacher token expired" when teacher auth was actually what failed:
    // no student token was attached, or the server blamed the teacher token. Otherwise a
    // stale student token (e.g. a kicked student) would wipe the teacher session.
    if (res.status === 401 && tt && (!st || /teacher/i.test(msg))) teacherExpired();
    throw err;
  }
  return data;
}

// Request sequencing for /api/state: WS-open, manual refresh and teacher actions fire
// overlapping fetches, and without this an older slow response would overwrite a newer
// snapshot (state visibly jumping backwards, e.g. a just-merged task reverting).
const stateFetch = { issued: 0, applied: 0 };

async function refreshState() {
  const seq = ++stateFetch.issued;
  const data = await api('/api/state');
  // A newer response already landed while this one was in flight — drop the stale copy.
  if (seq < stateFetch.applied) return data;
  if (data && typeof data === 'object') {
    stateFetch.applied = seq;
    applyState(data);
  }
  return data;
}

// ----- WebSocket ------------------------------------------------------------

function setConn(stateName, text) {
  if (dom.conn) dom.conn.dataset.state = stateName;
  if (dom.connText) dom.connText.textContent = text;
}

function showReconnectBanner(on, text) {
  if (dom.reconnectBanner) dom.reconnectBanner.hidden = !on;
  if (on && text && dom.reconnectText) dom.reconnectText.textContent = text;
  document.body.classList.toggle('ws-down', !!on);
}

function connectWS() {
  const token = (me && me.token) || teacherToken || '';
  const url = new URL('/ws', location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  if (token) url.searchParams.set('token', token);

  if (ws) {
    try { ws._intentional = true; ws.close(); } catch { /* ignore */ }
    ws = null;
  }

  let sock;
  try {
    sock = new WebSocket(url.toString());
  } catch {
    setConn('reconnect', 'Offline');
    scheduleReconnect();
    return;
  }
  ws = sock;
  sock._intentional = false;
  setConn('wait', 'Connecting…');

  sock.onopen = () => {
    if (ws !== sock) return;
    reconnectAttempt = 0;
    setConn('live', 'Live');
    showReconnectBanner(false);
    refreshState().catch(() => {});
  };
  sock.onmessage = (ev) => {
    if (ws !== sock) return;
    let msg = null;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg && typeof msg === 'object') handleWsMessage(msg);
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    if (!sock._intentional) scheduleReconnect();
  };
  sock.onerror = () => {
    try { sock.close(); } catch { /* ignore */ }
  };
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = Math.min(10000, 500 * Math.pow(2, Math.min(reconnectAttempt, 5))) + Math.floor(Math.random() * 250);
  reconnectAttempt += 1;
  setConn('reconnect', reconnectAttempt > 2 ? 'Offline — retrying…' : 'Reconnecting…');
  showReconnectBanner(true, reconnectAttempt > 2
    ? 'Still offline — retrying to reach mission control…'
    : 'Connection lost — reconnecting to mission control…');
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWS();
  }, delay);
}

function handleWsMessage(msg) {
  const data = msg.data;
  switch (msg.type) {
    case 'state':
      applyState(data);
      break;
    case 'toast':
      onWsToast(data);
      break;
    case 'activity':
      onWsActivity(data);
      break;
    case 'merge':
      onWsMerge(data);
      break;
    case 'deploy':
      onWsDeploy(data);
      break;
    case 'sprint':
      onWsSprint(data);
      break;
    default:
      break;
  }
}

function onWsToast(d) {
  if (!d || typeof d !== 'object') return;
  const text = String(d.text == null ? '' : d.text);
  if (!text) return;
  const level = normalizeLevel(d.level);
  showToast(text, level, { ws: true });
  const celebrate = /merged|🎉|deployed|live now/i.test(text) && (level === 'good' || level === 'fun');
  if (celebrate) {
    blip('merge');
    confettiBurst();
    fxBurst(['🎉', '🚀', '⭐', '✨'], 10);
  } else {
    blipForLevel(level);
    if (level === 'fun') fxBurst(['✨', '🎉', '👏', '🚀'], 8);
    if (/joined/i.test(text)) fxBurst(['👋', '🎈', '✨'], 7);
  }
}

function onWsActivity(d) {
  if (!d || typeof d !== 'object' || !d.text) return;
  if (state && Array.isArray(state.activity)) {
    const dup = d.id != null && state.activity.some((a) => a && a.id === d.id);
    if (!dup) {
      state.activity.push(d);
      if (state.activity.length > 80) state.activity.splice(0, state.activity.length - 80);
      renderActivity();
    }
  }
  if (/🎉|merged/i.test(String(d.text))) confettiBurst();
}

function onWsMerge(d) {
  const data = d && typeof d === 'object' ? d : {};
  confettiBurst();
  fxBurst(['🎉', '🚀', '⭐', '🔥'], 10);
  blip('merge');
  if (data.sha && state && state.live && state.live.sha !== data.sha) {
    refreshState().catch(() => {});
  }
}

function onWsDeploy(d) {
  const data = d && typeof d === 'object' ? d : {};
  flashPreview();
  blip('good');
  loadDeployHistory();
  if (data.sha && state && state.live && state.live.sha !== data.sha) {
    refreshState().catch(() => {});
  }
}

function onWsSprint(d) {
  const data = d && typeof d === 'object' ? d : {};
  const phase = data.phase || '';
  if (phase === 'sprint') fxBurst(['🚀', '⚡', '🔥'], 8);
  else if (phase === 'freeze') blip('warn');
  else if (phase === 'review') fxBurst(['🧑‍⚖️', '📝'], 5);
  else if (phase === 'between' || phase === 'break') fxBurst(['☕', '✨'], 5);
}

// ---------------------------------------------------------------------------
// Sound (WebAudio blips — no assets)
// ---------------------------------------------------------------------------

const BLIPS = {
  info: [[660, 0, 0.09, 'sine', 0.05]],
  good: [[660, 0, 0.09, 'triangle', 0.06], [990, 0.09, 0.14, 'triangle', 0.06]],
  fun: [[523, 0, 0.08, 'square', 0.03], [659, 0.07, 0.08, 'square', 0.03], [784, 0.14, 0.16, 'square', 0.035]],
  warn: [[330, 0, 0.12, 'sawtooth', 0.045], [262, 0.12, 0.18, 'sawtooth', 0.045]],
  bad: [[220, 0, 0.18, 'sawtooth', 0.055], [165, 0.16, 0.28, 'sawtooth', 0.055]],
  merge: [[523, 0, 0.1, 'triangle', 0.06], [659, 0.1, 0.1, 'triangle', 0.06], [784, 0.2, 0.1, 'triangle', 0.06], [1047, 0.3, 0.32, 'triangle', 0.07]],
};

function ensureAudio() {
  if (!audio.ctx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try { audio.ctx = new AC(); } catch { return null; }
  }
  if (audio.ctx.state === 'suspended') {
    try { audio.ctx.resume().catch(() => {}); } catch { /* ignore */ }
  }
  return audio.ctx;
}

function blip(kind) {
  if (!soundOn) return;
  const ctx = ensureAudio();
  if (!ctx) return;
  const notes = BLIPS[kind] || BLIPS.info;
  try {
    const base = ctx.currentTime + 0.01;
    for (const [freq, start, dur, type, gain] of notes) {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, base + start);
      g.gain.setValueAtTime(0.0001, base + start);
      g.gain.exponentialRampToValueAtTime(gain, base + start + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, base + start + dur);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(base + start);
      osc.stop(base + start + dur + 0.03);
    }
  } catch { /* audio is best-effort */ }
}

function blipForLevel(level) {
  blip(level === 'good' ? 'good' : level === 'fun' ? 'fun' : level === 'warn' ? 'warn' : level === 'bad' ? 'bad' : 'info');
}

function renderSoundBtn() {
  if (!dom.soundBtn) return;
  dom.soundBtn.textContent = soundOn ? '🔊' : '🔇';
  dom.soundBtn.setAttribute('aria-pressed', soundOn ? 'true' : 'false');
  dom.soundBtn.title = soundOn ? 'Sound on — click to mute blips' : 'Sound off — click to enable blips';
  dom.soundBtn.classList.toggle('on', soundOn);
}

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------

function dismissToast(el) {
  if (!el || !el.isConnected || el.dataset.out === '1') return;
  el.dataset.out = '1';
  el.classList.add('out');
  setTimeout(() => { try { el.remove(); } catch { /* ignore */ } }, 280);
}

function showToast(text, level = 'info', opts = {}) {
  const msg = String(text == null ? '' : text).trim();
  if (!msg || !dom.toasts) return;
  const lvl = normalizeLevel(level);
  const key = `${lvl}|${msg}`;
  const now = Date.now();
  if (opts.dedupe !== false && now - (recentToasts.get(key) || 0) < 1200) return;
  recentToasts.set(key, now);
  if (recentToasts.size > 60) {
    for (const [k, t] of recentToasts) if (now - t > 30000) recentToasts.delete(k);
  }

  const el = h('div', { class: `toast toast-${lvl}`, role: 'status' },
    h('span', { class: 'toast-text', text: msg }),
    h('button', {
      type: 'button', class: 'toast-x', 'aria-label': 'Dismiss notification', title: 'Dismiss',
      onClick: () => dismissToast(el),
    }, '✕')
  );
  dom.toasts.append(el);
  while (dom.toasts.children.length > 5) {
    try { dom.toasts.firstElementChild.remove(); } catch { break; }
  }
  const ttl = lvl === 'bad' ? 7000 : lvl === 'good' || lvl === 'fun' ? 5200 : 4200;
  let remaining = ttl;
  let start = Date.now();
  let timer = setTimeout(() => dismissToast(el), ttl);
  el.addEventListener('mouseenter', () => {
    clearTimeout(timer);
    remaining -= Date.now() - start;
  });
  el.addEventListener('mouseleave', () => {
    // Re-arming without clearing would leave the previous dismiss timer running, so a
    // leave→leave (or leave during the exit animation) sequence dismisses at the wrong
    // time and leaks a timer past removal.
    clearTimeout(timer);
    start = Date.now();
    timer = setTimeout(() => dismissToast(el), Math.max(800, remaining));
  });
}

/** Local feedback toast (errors, confirmations). Never triggers confetti. */
function toast(text, level = 'info') {
  showToast(text, level, { local: true });
  blipForLevel(normalizeLevel(level));
}

// ---------------------------------------------------------------------------
// Confetti + emoji FX
// ---------------------------------------------------------------------------

let confettiCtx = null;
let confettiParts = [];
let confettiRaf = 0;
let confettiDpr = 1;
let confettiW = 0;
let confettiH = 0;
let confettiLast = 0;

function resizeConfetti() {
  const canvas = dom.confetti;
  if (!canvas || !confettiCtx) return;
  confettiDpr = Math.min(2, window.devicePixelRatio || 1);
  confettiW = window.innerWidth;
  confettiH = window.innerHeight;
  canvas.width = Math.max(1, Math.floor(confettiW * confettiDpr));
  canvas.height = Math.max(1, Math.floor(confettiH * confettiDpr));
  confettiCtx.setTransform(confettiDpr, 0, 0, confettiDpr, 0, 0);
}

function initConfetti() {
  const canvas = dom.confetti;
  if (!canvas) return;
  try { confettiCtx = canvas.getContext('2d'); } catch { confettiCtx = null; }
  if (!confettiCtx) return;
  resizeConfetti();
  window.addEventListener('resize', resizeConfetti);
}

function confettiBurst(opts = {}) {
  if (reduceMotion || !confettiCtx) return;
  const now = Date.now();
  if (now - confettiLast < 650) return;
  confettiLast = now;
  const colors = ['#ff7a1a', '#ffc233', '#ff4d6d', '#ffd60a', '#fb923c', '#a3e635'];
  const w = confettiW || window.innerWidth;
  const h = confettiH || window.innerHeight;
  const count = opts.count || 64;
  const origins = opts.x != null
    ? [{ x: opts.x, y: opts.y, angle: -90 }]
    : [
      { x: w * 0.5, y: h * 0.26, angle: -90 },
      { x: w * 0.06, y: h * 0.58, angle: -65 },
      { x: w * 0.94, y: h * 0.58, angle: -115 },
    ];
  for (const o of origins) {
    for (let i = 0; i < count; i += 1) {
      const angle = (o.angle * Math.PI) / 180 + (Math.random() - 0.5) * 0.95;
      const speed = 6 + Math.random() * 11;
      confettiParts.push({
        x: o.x,
        y: o.y,
        vx: Math.cos(angle) * speed * (0.65 + Math.random() * 0.6),
        vy: Math.sin(angle) * speed,
        w: 5 + Math.random() * 6,
        h: 8 + Math.random() * 8,
        color: colors[Math.floor(Math.random() * colors.length)],
        rot: Math.random() * Math.PI,
        vr: (Math.random() - 0.5) * 0.36,
        life: 0,
        ttl: 85 + Math.random() * 60,
        shape: Math.random() < 0.25 ? 'circle' : 'rect',
      });
    }
  }
  if (confettiParts.length > 520) confettiParts.splice(0, confettiParts.length - 520);
  if (!confettiRaf) confettiRaf = requestAnimationFrame(stepConfetti);
}

function stepConfetti() {
  confettiRaf = 0;
  if (!confettiCtx) return;
  const w = confettiW || window.innerWidth;
  const h = confettiH || window.innerHeight;
  confettiCtx.clearRect(0, 0, w, h);
  const parts = confettiParts;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const p = parts[i];
    p.life += 1;
    p.vy += 0.3;
    p.vx *= 0.99;
    p.vy *= 0.995;
    p.x += p.vx;
    p.y += p.vy;
    p.rot += p.vr;
    if (p.life > p.ttl || p.y > h + 50) {
      parts.splice(i, 1);
      continue;
    }
    const alpha = Math.min(1, (p.ttl - p.life) / 24);
    confettiCtx.save();
    confettiCtx.globalAlpha = alpha;
    confettiCtx.translate(p.x, p.y);
    confettiCtx.rotate(p.rot);
    confettiCtx.fillStyle = p.color;
    if (p.shape === 'circle') {
      confettiCtx.beginPath();
      confettiCtx.arc(0, 0, p.w / 2, 0, Math.PI * 2);
      confettiCtx.fill();
    } else {
      confettiCtx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
    }
    confettiCtx.restore();
  }
  if (parts.length) confettiRaf = requestAnimationFrame(stepConfetti);
  else confettiCtx.clearRect(0, 0, w, h);
}

function fxBurst(emojis = ['✨', '🎉'], count = 8) {
  if (reduceMotion || !dom.fxLayer) return;
  const layer = dom.fxLayer;
  if (layer.childElementCount > 26) return;
  const list = Array.isArray(emojis) && emojis.length ? emojis : ['✨'];
  for (let i = 0; i < count; i += 1) {
    const emoji = list[Math.floor(Math.random() * list.length)];
    const span = h('span', {
      class: 'fx-emoji',
      text: emoji,
      'aria-hidden': 'true',
      style: {
        left: `${8 + Math.random() * 84}%`,
        fontSize: `${18 + Math.random() * 22}px`,
        animationDelay: `${(Math.random() * 0.2).toFixed(2)}s`,
        '--drift': `${Math.round((Math.random() - 0.5) * 140)}px`,
        '--rot': `${Math.round((Math.random() - 0.5) * 70)}deg`,
      },
    });
    layer.append(span);
    setTimeout(() => { try { span.remove(); } catch { /* ignore */ } }, 1900);
  }
}

// ---------------------------------------------------------------------------
// Modals / overlays (focus trap, Escape, backdrop click)
// ---------------------------------------------------------------------------

function trapKey(ev, el) {
  if (ev.key !== 'Tab') return;
  const focusables = Array.from(el.querySelectorAll(
    'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
  )).filter((n) => n.offsetParent !== null || n === document.activeElement);
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (ev.shiftKey && document.activeElement === first) {
    ev.preventDefault();
    last.focus();
  } else if (!ev.shiftKey && document.activeElement === last) {
    ev.preventDefault();
    first.focus();
  }
}

function openModal(id, focusSel) {
  const el = $(id);
  if (!el) return;
  if (el.hidden) el._lastFocus = document.activeElement;
  el.hidden = false;
  document.body.classList.add('modal-open');
  if (!el._trap) {
    el._trap = (ev) => trapKey(ev, el);
    el.addEventListener('keydown', el._trap);
    el.addEventListener('mousedown', (ev) => {
      if (ev.target === el && el.dataset.static !== '1') closeModal(id);
    });
  }
  const target = (focusSel && el.querySelector(focusSel)) || el.querySelector('input:not([type="hidden"]), button, textarea, select, a[href]');
  setTimeout(() => {
    try { if (target && !el.hidden) target.focus(); } catch { /* ignore */ }
  }, 30);
}

function closeModal(id) {
  const el = $(id);
  if (!el || el.hidden) return;
  el.hidden = true;
  if (!document.querySelector('.overlay:not([hidden])')) document.body.classList.remove('modal-open');
  const lf = el._lastFocus;
  if (lf && lf.focus && document.contains(lf)) {
    try { lf.focus(); } catch { /* ignore */ }
  }
}

function topOpenOverlay() {
  const open = Array.from(document.querySelectorAll('.overlay:not([hidden])'));
  return open.length ? open[open.length - 1] : null;
}

// ---------------------------------------------------------------------------
// Clipboard
// ---------------------------------------------------------------------------

async function copyText(text, btn) {
  const str = String(text == null ? '' : text);
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(str);
      ok = true;
    }
  } catch { ok = false; }
  if (!ok) {
    try {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-2000px';
      ta.style.opacity = '0';
      document.body.append(ta);
      ta.select();
      ok = document.execCommand('copy');
      ta.remove();
    } catch { ok = false; }
  }
  if (btn) {
    const orig = btn.textContent;
    btn.textContent = ok ? '✓ Copied' : 'Select & press Ctrl+C';
    btn.classList.toggle('copied', ok);
    btn.classList.toggle('copy-fail', !ok);
    setTimeout(() => {
      btn.textContent = orig;
      btn.classList.remove('copied', 'copy-fail');
    }, 1400);
  }
  return ok;
}

// ---------------------------------------------------------------------------
// State → DOM
// ---------------------------------------------------------------------------

function applyState(data) {
  if (!data || typeof data !== 'object') return;
  if (Number.isFinite(Number(data.serverNow))) serverOffset = Number(data.serverNow) - Date.now();

  state = data;
  if (!Array.isArray(state.tasks)) state.tasks = [];
  if (!Array.isArray(state.students)) state.students = [];
  if (!Array.isArray(state.activity)) state.activity = [];
  if (!Array.isArray(state.leaderboard)) state.leaderboard = [];
  if (!state.session || typeof state.session !== 'object') state.session = {};
  if (!state.session.sprint || typeof state.session.sprint !== 'object') state.session.sprint = {};

  checkIdentityAgainstState();
  detectMyMerge(state.tasks);

  const sp = state.session.sprint;
  const num = Number(sp.number) || 0;
  if (dom.sprintNo) dom.sprintNo.textContent = `Sprint ${pad2(num)}`;

  renderQueue();
  renderBoard();
  renderLeaderboard();
  renderRecap();
  renderActivity();
  renderHealth();
  renderLive();
  renderDeployHistory();
  renderIdentity();
  renderPeek();
  renderTeacher();
  updateTimer();

  // Live build changed (merge, deploy or rollback) → pull the deploy history again.
  const liveSha = state.live && state.live.sha ? String(state.live.sha) : '';
  if (historySeenSha === null) historySeenSha = liveSha;
  else if (liveSha !== historySeenSha) {
    historySeenSha = liveSha;
    loadDeployHistory();
  }
}

/** Celebrate when a task claimed by me flips to merged while I am watching. */
function detectMyMerge(tasks) {
  const prev = prevTaskStatus;
  const next = new Map();
  for (const t of tasks || []) {
    if (t && t.id != null) next.set(t.id, String(t.status || ''));
  }
  prevTaskStatus = next;
  // Forget tasks that no longer exist (session reset) so reused ids can celebrate again.
  for (const id of celebratedMerges) {
    if (!next.has(id)) celebratedMerges.delete(id);
  }
  if (!me || !me.id || !prev.size) return;
  for (const t of tasks || []) {
    if (!t || t.claimedBy !== me.id || t.status !== 'merged') continue;
    const before = prev.get(t.id);
    if (!before || before === 'merged') continue;
    if (celebratedMerges.has(t.id)) continue;
    celebratedMerges.add(t.id);
    const pts = Number(t.points) || 0;
    const label = t.title ? `"${t.title}"` : `#${t.id}`;
    showToast(`🎉 Your task ${label} is merged and live!${pts ? ` +${pts} pts` : ''}`, 'good', { dedupe: false });
    blip('merge');
    confettiBurst();
    fxBurst(['🎉', '🚀', '⭐', '🏆'], 12);
  }
}

function checkIdentityAgainstState() {
  if (!me || !me.id) { missingMeCount = 0; return; }
  const found = (state.students || []).some((s) => s && s.id === me.id);
  if (found) { missingMeCount = 0; return; }
  // Tolerate a snapshot that raced our join request.
  if (me.joinedAt && Date.now() - me.joinedAt < 2500) return;
  missingMeCount += 1;
  if (missingMeCount >= 2) {
    missingMeCount = 0;
    handleKickedSelf(me.name);
  }
}

function handleKickedSelf(name) {
  clearStudent();
  spectating = false;
  try { sessionStorage.removeItem(LS.spectate); } catch { /* ignore */ }
  showJoinOverlay(`You were removed from the session (${name || 'your name'}). Join again to keep playing.`);
  renderIdentity();
  renderBoard();
  renderLeaderboard();
  connectWS();
  showToast('👋 You were removed from the session — join again', 'warn');
}

// ----- Phase / timer --------------------------------------------------------

let timerCache = { num: '', sub: '', label: '', note: '' };

/**
 * The server snapshot always includes a computed `remainingMs` (even while the
 * clock is running). A sprint is only genuinely paused when `endsAt` is null
 * and a stored `remainingMs` exists. While running, tick locally from `endsAt`
 * against the serverNow offset.
 */
function isPaused(sp) {
  const s = sp || {};
  return s.endsAt == null && s.remainingMs != null && Number.isFinite(Number(s.remainingMs));
}

function timerInfo(sp) {
  const s = sp || {};
  const phase = s.phase || 'lobby';
  const now = serverNow();
  const dur = Math.max(1, Number(s.durationSec) || 600) * 1000;
  const brk = Math.max(1, Number(s.breakSec) || 20) * 1000;
  const total = phase === 'freeze' ? 20000 : phase === 'between' || phase === 'break' ? brk : dur;
  const hasEnds = s.endsAt != null && Number.isFinite(Number(s.endsAt));
  const hasStored = s.remainingMs != null && Number.isFinite(Number(s.remainingMs));
  let remaining = null;
  let paused = false;
  if (hasEnds) {
    remaining = Math.max(0, Number(s.endsAt) - now);
  } else if (hasStored) {
    remaining = Math.max(0, Number(s.remainingMs));
    paused = phase === 'sprint' || phase === 'freeze' || phase === 'between' || phase === 'break';
  }
  return { phase, remaining, total, paused };
}

function phaseNoteText(info, sp) {
  switch (info.phase) {
    case 'sprint':
      return info.paused
        ? 'Sprint paused — the clock is frozen. Stretch, then resume.'
        : 'Claim a task, build it, push early. The gate merges it live.';
    case 'freeze':
      return 'Time! No new claims — the gate is draining its queue.';
    case 'review':
      return 'Managers are reviewing the sprint — recap incoming.';
    case 'between':
    case 'break':
      if (sp && sp.endsAt && info.remaining != null) return `Break — next sprint starts in ${fmtMMSS(info.remaining)}.`;
      return 'Break — waiting for the teacher to start the next sprint.';
    case 'lobby':
    default:
      return 'Waiting for the teacher to kick off the sprint — join in and scout the board.';
  }
}

function updateTimer() {
  if (!state) return;
  const sp = state.session.sprint || {};
  const info = timerInfo(sp);
  const phase = info.phase;
  if (document.body.dataset.phase !== phase) document.body.dataset.phase = phase;

  if (dom.timerRing) {
    const frac = info.remaining != null && info.total > 0 ? Math.max(0, Math.min(1, info.remaining / info.total)) : 0;
    dom.timerRing.style.strokeDashoffset = String(CIRC * (1 - frac));
  }

  let num;
  if (info.remaining != null) num = fmtMMSS(info.remaining);
  else if (phase === 'review') num = '…';
  else num = '--:--';
  if (timerCache.num !== num && dom.timerNum) {
    timerCache.num = num;
    dom.timerNum.textContent = num;
  }

  let sub;
  if (info.paused) sub = 'paused';
  else if (info.remaining != null) sub = phase === 'freeze' ? 'freeze' : phase === 'between' || phase === 'break' ? 'break' : phase === 'sprint' ? 'remaining' : phase;
  else sub = phase === 'review' ? 'reviewing' : phase === 'lobby' ? 'lobby' : 'standby';
  if (timerCache.sub !== sub && dom.timerSub) {
    timerCache.sub = sub;
    dom.timerSub.textContent = sub;
  }

  const wrap = dom.timerWrap;
  if (wrap) {
    wrap.classList.toggle('paused', !!info.paused);
    wrap.classList.toggle('warn', info.remaining != null && !info.paused && info.remaining <= 60000 && info.remaining > 20000 && phase === 'sprint');
    wrap.classList.toggle('danger', info.remaining != null && info.remaining <= 20000 && (phase === 'sprint' || phase === 'freeze'));
  }

  const label = PHASE_LABEL[phase] || (phase ? phase[0].toUpperCase() + phase.slice(1) : 'Lobby');
  if (timerCache.label !== label && dom.phaseLabel) {
    timerCache.label = label;
    dom.phaseLabel.textContent = label;
  }

  checkCountdown(info, sp);

  const note = phaseNoteText(info, sp);
  if (timerCache.note !== note && dom.phaseNote) {
    timerCache.note = note;
    dom.phaseNote.textContent = note;
  }

  const title = info.remaining != null ? `${num} · ${label} — VibeClass` : 'VibeClass — Mission Control';
  if (title !== lastTitle) {
    lastTitle = title;
    document.title = title;
  }
}

/** Toast + blip once at 60s and once at 30s left in a live sprint clock. */
function checkCountdown(info, sp) {
  if (info.phase !== 'sprint' || info.paused || info.remaining == null) {
    if (info.phase !== 'sprint') countdown = { key: '', warned60: false, warned30: false };
    return;
  }
  // A new sprint number or a moved clock (resume / extend) re-arms both warnings.
  const key = `${(sp && Number(sp.number)) || 0}|${sp && sp.endsAt != null ? sp.endsAt : 'x'}`;
  if (key !== countdown.key) countdown = { key, warned60: false, warned30: false };
  if (info.remaining <= 30000 && info.remaining > 0) {
    if (!countdown.warned30) {
      countdown.warned30 = true;
      countdown.warned60 = true;
      toast('⏰ 30 seconds left — push your branch now!', 'warn');
      fxBurst(['⏰', '⚡', '🔥'], 5);
    }
  } else if (info.remaining <= 60000 && info.remaining > 30000) {
    if (!countdown.warned60) {
      countdown.warned60 = true;
      toast('⏳ Under a minute left — wrap up and push.', 'warn');
    }
  }
}

function tick() {
  updateTimer();
  const sec = Math.floor(Date.now() / 1000);
  if (sec === lastSecond) return;
  lastSecond = sec;
  if (!state) return;
  const live = state.live || healthLive || {};
  if (live && live.deployedAt && dom.liveTime) dom.liveTime.textContent = `deployed ${fmtAgo(live.deployedAt)}`;
  if (dom.recapPanel && !dom.recapPanel.hidden) {
    const sp = state.session.sprint || {};
    const recap = sp.reviewSummary || state.session.lastReview;
    if (recap && recap.at) {
      const parts = [];
      if (recap.sprint != null) parts.push(`Sprint ${recap.sprint}`);
      parts.push(fmtAgo(recap.at));
      const txt = parts.join(' · ');
      if (dom.recapWhen.textContent !== txt) dom.recapWhen.textContent = txt;
    }
  }
}

function renderQueue() {
  const q = Math.max(0, Number(state && state.queue) || 0);
  if (dom.queueText) dom.queueText.textContent = q > 0 ? `Gate: ${q} in queue` : 'Gate clear';
  if (dom.queueChip) dom.queueChip.classList.toggle('busy', q > 0);
}

// ----- Board ----------------------------------------------------------------

function boardSig() {
  const sp = (state && state.session && state.session.sprint) || {};
  const t = (state && state.tasks ? state.tasks : []).map((x) => {
    const sub = x.submission && typeof x.submission === 'object' ? x.submission : null;
    const checks = sub && Array.isArray(sub.checks)
      ? sub.checks.map((c) => `${c && c.name}:${c && c.ok ? 1 : 0}:${String((c && c.detail) || '').slice(0, 160)}:${Number(c && c.ms) || 0}`).join(',')
      : '';
    const rev = sub && sub.review && typeof sub.review === 'object' ? sub.review : null;
    const issues = rev && Array.isArray(rev.issues)
      ? rev.issues.map((i) => `${i && i.severity}:${i && i.file || ''}:${i && i.message || ''}`).join(';')
      : '';
    const reviewSum = rev && rev.summary ? String(rev.summary).slice(0, 120) : '';
    const subSig = sub ? `${sub.verdict}:${sub.reason || ''}:${sub.attempt || 0}:${sub.sha || ''}:${checks}:${issues}:${reviewSum}` : '';
    return [x.id, x.status, x.claimedBy || '', x.claimedAt || '', x.points, x.difficulty, x.title, x.branch, Array.isArray(x.allowedFiles) ? x.allowedFiles.length : 0, subSig, x.mergedSha || ''].join('~');
  });
  return [sp.phase || '', me && me.id ? me.id : '', teacherToken ? 'T' : '', boardFilter.trim().toLowerCase(), t.join('|')].join('||');
}

/** True when every whitespace-separated token matches the task's id, title, owner or status (item 143). */
function taskMatchesFilter(task, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  const owner = task.claimedBy ? findStudent(task.claimedBy) : null;
  const status = STATUS_META[task.status] ? task.status : 'backlog';
  const meta = STATUS_META[status] || { label: status };
  const hay = [
    `#${task.id}`,
    String(task.id),
    task.title || '',
    task.branch || '',
    status,
    meta.label || '',
    task.claimedBy || '',
    owner && owner.name ? owner.name : '',
  ].join(' ').toLowerCase();
  return q.split(/\s+/).every((tok) => hay.includes(tok));
}

function updateBoardHeader() {
  const tasks = state.tasks || [];
  const sp = state.session.sprint || {};
  const phase = sp.phase || 'lobby';
  const open = tasks.filter((t) => t.status === 'backlog').length;
  const merged = tasks.filter((t) => t.status === 'merged').length;
  const filter = boardFilter.trim();
  const shown = filter ? tasks.filter((t) => taskMatchesFilter(t, filter)).length : tasks.length;
  if (dom.boardCount) {
    dom.boardCount.textContent = filter
      ? `${shown} of ${tasks.length} task${tasks.length === 1 ? '' : 's'}`
      : `${tasks.length} task${tasks.length === 1 ? '' : 's'}`;
  }
  const hints = {
    sprint: `Claim one → build → push. ${open} open · ${merged} shipped`,
    freeze: `Claims locked — gate draining. ${open} open · ${merged} shipped`,
    review: `Managers reviewing… ${merged} shipped`,
    between: `Break — ${open} open task${open === 1 ? '' : 's'} for next round`,
    break: `Break — ${open} open task${open === 1 ? '' : 's'} for next round`,
    lobby: `${open} open · ${merged} shipped`,
  };
  const my = myActiveTask(tasks);
  if (dom.boardHint) {
    dom.boardHint.textContent = my
      ? `Your mission: #${my.id} ${my.title || ''} · ${STATUS_META[my.status] ? STATUS_META[my.status].label : my.status}${my.status === 'rejected' ? ' — fix & push again' : ''}`
      : hints[phase] || hints.lobby;
  }
}

function renderBoard() {
  if (!state || !dom.boardCols) return;
  const sig = boardSig();
  if (sig === lastBoardSig) { updateBoardHeader(); return; }
  lastBoardSig = sig;

  const tasks = state.tasks || [];
  const sp = state.session.sprint || {};
  const phase = sp.phase || 'lobby';
  updateBoardHeader();

  const filter = boardFilter.trim();
  const visible = filter ? tasks.filter((t) => taskMatchesFilter(t, filter)) : tasks;
  dom.boardCols.classList.toggle('is-filtered', !!filter);

  if (!tasks.length) {
    dom.boardCols.replaceChildren(h('div', { class: 'board-empty' },
      h('div', { class: 'board-empty-icon', text: '🗺️' }),
      h('div', { class: 'board-empty-title', text: phase === 'lobby' ? 'No missions planned yet' : 'The board is empty' }),
      h('div', {
        class: 'board-empty-sub',
        text: teacherToken
          ? 'Open the Teacher Control Deck above, write a mission brief and hit “Decompose with Main Agent” — or add a task by hand.'
          : 'The teacher is planning the mission. Hang tight — tasks land here the moment they exist.',
      })
    ));
    return;
  }

  if (!visible.length) {
    dom.boardCols.replaceChildren(h('div', { class: 'board-empty' },
      h('div', { class: 'board-empty-icon', text: '🔎' }),
      h('div', { class: 'board-empty-title', text: `No tasks match “${filter}”` }),
      h('div', { class: 'board-empty-sub', text: 'Search matches a task title, owner name, status or #id. Try a shorter word, or clear the filter.' }),
      h('button', { class: 'btn sm', type: 'button', onclick: clearBoardFilter, text: 'Clear filter' })
    ));
    return;
  }

  const active = myActiveTask(tasks);
  const cols = [];
  for (const col of COLUMNS) {
    const list = visible.filter(col.match).sort(col.sort);
    // While filtering, empty columns are dropped to reclaim vertical space (item 143).
    if (filter && !list.length) continue;
    cols.push(h('div', { class: `board-col col-${col.key}`, dataset: { col: col.key } },
      h('div', { class: 'col-head' },
        h('span', { class: 'col-icon', text: col.icon, 'aria-hidden': 'true' }),
        h('span', { class: 'col-title', text: col.title }),
        h('span', { class: 'col-count', text: String(list.length) })
      ),
      list.length
        ? h('div', { class: 'col-cards' }, list.map((t) => taskCard(t, active, phase)))
        : h('div', { class: 'col-empty', text: col.empty || 'Empty.' })
    ));
  }
  dom.boardCols.replaceChildren(...cols);
}

/** Reset the task-board filter and re-render without touching the input's own DOM node. */
function clearBoardFilter() {
  boardFilter = '';
  if (dom.boardFilter) dom.boardFilter.value = '';
  if (dom.boardFilterClear) dom.boardFilterClear.hidden = true;
  if (dom.boardFilter) dom.boardFilter.focus();
  if (state) renderBoard();
}

function taskCard(task, myActive, phase) {
  const status = STATUS_META[task.status] ? task.status : 'backlog';
  const meta = STATUS_META[status];
  const owner = task.claimedBy ? findStudent(task.claimedBy) : null;
  const isMine = !!(me && me.id && task.claimedBy && task.claimedBy === me.id);
  const isTeacher = !!teacherToken;
  const sub = task.submission && typeof task.submission === 'object' ? task.submission : null;
  const pts = Number(task.points) || 0;
  const diff = ['easy', 'medium', 'hard'].includes(task.difficulty) ? task.difficulty : 'medium';
  const children = [];

  children.push(h('div', { class: 'task-head' },
    h('span', { class: 'task-id mono', text: `#${task.id}` }),
    h('span', { class: `status-pill status-${meta.cls}`, text: meta.label }),
    h('span', { class: 'spacer' }),
    h('span', { class: `diff-pill diff-${diff}`, text: diff }),
    h('span', { class: 'pts-pill', text: `+${pts}` })
  ));

  children.push(h('button', {
    type: 'button', class: 'task-title', title: 'Open the task brief',
    text: task.title || `Task ${task.id}`, onClick: () => openCmdModal(task, 'brief'),
  }));

  if (task.description) children.push(h('p', { class: 'task-desc', text: String(task.description) }));

  if (owner) {
    children.push(h('div', { class: 'task-owner' },
      h('span', { class: `owner-chip${isMine ? ' me' : ''}`, title: `Claimed by ${owner.name || 'student'}` },
        h('i', { class: 'owner-dot', style: { background: safeColor(owner.color) }, 'aria-hidden': 'true' }),
        h('span', { class: 'owner-name', text: owner.name || 'Student' }),
        isMine ? h('span', { class: 'you-tag', text: 'you' }) : null
      )
    ));
  }

  if (status === 'rejected') {
    const reason = (sub && sub.reason) || 'Rejected by the gate — fix and push again.';
    const meta = [
      sub && sub.attempt ? `attempt ${sub.attempt}` : '',
      sub && sub.sha ? `sha ${String(sub.sha).slice(0, 7)}` : '',
      sub && sub.at ? fmtAgo(sub.at) : '',
    ].filter(Boolean).join(' · ');
    children.push(h('div', { class: 'reject-box' },
      h('span', { class: 'reject-icon', text: '⚠️', 'aria-hidden': 'true' }),
      h('div', { class: 'reject-body' },
        h('span', { class: 'reject-text', text: String(reason) }),
        meta ? h('span', { class: 'reject-meta mono', text: meta }) : null
      )
    ));
    const issues = sub && sub.review && Array.isArray(sub.review.issues)
      ? sub.review.issues.filter((i) => i && i.severity === 'blocker' && i.message).slice(0, 3)
      : [];
    if (issues.length) {
      children.push(h('ul', { class: 'reject-issues', 'aria-label': 'Blocking review issues' },
        issues.map((i) => h('li', { text: `${i.file ? `${i.file}: ` : ''}${String(i.message)}` }))));
    }
    const reviewSum = sub && sub.review && sub.review.summary ? String(sub.review.summary).trim() : '';
    if (reviewSum) children.push(h('div', { class: 'reject-review', text: `🧑‍⚖️ ${reviewSum.slice(0, 240)}` }));
  }

  const checks = sub && Array.isArray(sub.checks) ? sub.checks.filter((c) => c && typeof c === 'object') : [];
  // Failed gate checks: show the detail inline (not only in a hover tooltip) so the
  // student can read the reason on the card and fix it.
  const failedChecks = checks.filter((c) => !c.ok);
  if (failedChecks.length) {
    children.push(h('ul', { class: 'gate-fails', 'aria-label': 'Failed gate checks' }, failedChecks.slice(0, 4).map((c) => {
      const detail = String(c.detail || '').replace(/[ \t]+/g, ' ').trim();
      const ms = Number(c.ms) > 0 ? ` · ${Math.round(Number(c.ms))} ms` : '';
      return h('li', { class: 'gate-fail' },
        h('span', { class: 'gate-fail-name', text: `✕ ${c.name || 'check'}${ms}` }),
        detail ? h('span', { class: 'gate-fail-detail', text: detail.slice(0, 320) }) : null
      );
    })));
  }

  if (checks.length) {
    children.push(h('div', { class: 'checks' }, checks.map((c) => {
      const name = c.name || 'check';
      const ok = !!c.ok;
      const detail = c.detail ? ` — ${c.detail}` : '';
      const ms = Number.isFinite(Number(c.ms)) ? ` (${c.ms} ms)` : '';
      return h('span', {
        class: `check ${ok ? 'ok' : 'fail'}`,
        title: `${name}${detail}${ms}`,
        text: `${ok ? '✓' : '✕'} ${name}`,
      });
    })));
  }

  const allowed = Array.isArray(task.allowedFiles) ? task.allowedFiles.filter(Boolean) : [];
  if (allowed.length) {
    children.push(h('div', { class: 'task-files' }, allowed.map((f) => h('code', { class: 'file-chip', text: String(f), title: `Allowed file: ${f}` }))));
  }

  const actions = [];
  actions.push(h('button', {
    type: 'button', class: 'btn sm ghost', title: 'Open the task brief & acceptance criteria', text: '📋 Brief',
    onClick: () => openCmdModal(task, 'brief'),
  }));
  if (status !== 'merged') {
    actions.push(h('button', {
      type: 'button', class: 'btn sm', title: 'Git + vibe.mjs setup commands', text: '🚀 Commands',
      onClick: () => openCmdModal(task, 'cmds'),
    }));
  }
  if (status === 'backlog') {
    let dis = false;
    let why = '';
    if (!me) { dis = true; why = 'Join as a student to claim tasks'; }
    else if (phase !== 'sprint') { dis = true; why = phase === 'freeze' ? 'Claims are locked during freeze' : 'Tasks can be claimed once the sprint starts'; }
    else if (myActive) { dis = true; why = `Finish "${myActive.title}" first — one active task at a time`; }
    actions.push(h('button', {
      type: 'button', class: 'btn sm primary', disabled: dis,
      title: dis ? why : `Claim task #${task.id}`,
      text: '✋ Claim',
      onClick: (ev) => claimTask(task, ev.currentTarget),
    }));
  }
  if (isMine && (status === 'claimed' || status === 'rejected')) {
    if (status === 'rejected') {
      actions.push(h('button', {
        type: 'button', class: 'btn sm primary', title: 'Copy the rejection reason, failed checks and reviewer notes to paste into your AI agent',
        text: '📋 Copy feedback', onClick: (ev) => copyFeedback(task, ev.currentTarget),
      }));
    }
    actions.push(h('button', {
      type: 'button', class: 'btn sm ghost', title: 'Give this task back to the backlog',
      text: '↩ Release', onClick: (ev) => releaseTask(task, ev.currentTarget, false),
    }));
    if (phase === 'sprint') {
      actions.push(h('button', {
        type: 'button', class: 'btn sm fun', title: 'Let the AI helper draft a first version on your branch',
        text: '🤖 AI helper', onClick: (ev) => spawnHelper(task, ev.currentTarget),
      }));
    }
  }
  if (isTeacher) {
    if (status !== 'merged' && status !== 'backlog' && task.claimedBy) {
      actions.push(h('button', {
        type: 'button', class: 'btn sm warn', title: 'Teacher: force-release this task to the backlog',
        text: '↩ Force release', onClick: (ev) => releaseTask(task, ev.currentTarget, true),
      }));
    }
    if (status === 'backlog') {
      actions.push(h('button', {
        type: 'button', class: 'btn sm danger', title: 'Teacher: delete this backlog task', 'aria-label': `Delete task ${task.id}`,
        text: '🗑', onClick: (ev) => deleteTask(task, ev.currentTarget),
      }));
    }
  }

  children.push(h('div', { class: 'card-actions' }, actions));

  return h('article', {
    class: `task-card status-${meta.cls}${isMine ? ' mine' : ''}`,
    dataset: { taskId: String(task.id), status },
  }, children);
}

// ----- Leaderboard ----------------------------------------------------------

function deriveLeaderboard() {
  const students = (state.students || []).slice();
  const activeBy = new Map();
  for (const t of state.tasks || []) {
    if (t && t.claimedBy && ACTIVE_STATUSES.includes(t.status)) activeBy.set(t.claimedBy, t);
  }
  const rows = students
    .sort((a, b) => (Number(b.points) || 0) - (Number(a.points) || 0) || (Number(b.completed) || 0) - (Number(a.completed) || 0) || String(a.name || '').localeCompare(String(b.name || '')));
  // Tie-aware competition ranking: equal points AND equal completed share a rank (item 145).
  let prevKey = null;
  let prevRank = 0;
  return rows.map((s, i) => {
    const t = activeBy.get(s.id) || null;
    const points = Number(s.points) || 0;
    const completed = Number(s.completed) || 0;
    const key = `${points}:${completed}`;
    const rank = key === prevKey ? prevRank : i + 1;
    prevKey = key;
    prevRank = rank;
    return { rank, id: s.id, name: s.name, color: s.color, points, completed, taskId: t ? t.id : null, taskTitle: t ? t.title : null };
  });
}

function renderLeaderboard() {
  if (!state || !dom.leaderList) return;
  const list = Array.isArray(state.leaderboard) && state.leaderboard.length ? state.leaderboard.slice() : deriveLeaderboard();
  const online = new Map((state.students || []).map((s) => [s && s.id, !!(s && s.online)]));

  if (!list.length) {
    dom.leaderList.replaceChildren();
    dom.leaderList.hidden = true;
    if (dom.leaderEmpty) dom.leaderEmpty.hidden = false;
    if (dom.leaderCount) dom.leaderCount.textContent = '';
    return;
  }
  dom.leaderList.hidden = false;
  if (dom.leaderEmpty) dom.leaderEmpty.hidden = true;
  if (dom.leaderCount) dom.leaderCount.textContent = `${list.length} builder${list.length === 1 ? '' : 's'}`;

  const rows = list.map((s, i) => {
    const rank = Number.isFinite(Number(s.rank)) && Number(s.rank) > 0 ? Number(s.rank) : i + 1;
    const isMe = !!(me && me.id && s.id === me.id);
    const medal = rank === 1 ? '🥇' : rank === 2 ? '🥈' : rank === 3 ? '🥉' : String(rank);
    const taskLine = s.taskTitle ? `#${s.taskId || '?'} ${s.taskTitle}` : (Number(s.completed) ? `${Number(s.completed) || 0} shipped` : 'ready for a task');
    return h('li', { class: `leader-row${isMe ? ' me' : ''}`, dataset: { id: s.id }, title: `${s.name || 'Student'} · ${Number(s.points) || 0} pts` },
      h('span', { class: `leader-rank${rank <= 3 ? ' medal' : ''}`, text: medal }),
      h('span', { class: 'leader-dot', style: { background: safeColor(s.color) }, 'aria-hidden': 'true' }),
      h('div', { class: 'leader-info' },
        h('div', { class: 'leader-name' },
          h('span', { class: 'leader-name-text', text: s.name || 'Student' }),
          isMe ? h('span', { class: 'you-tag', text: 'you' }) : null,
          online.get(s.id) ? h('span', { class: 'online-dot', title: 'Online now', 'aria-hidden': 'true' }) : null
        ),
        h('div', { class: 'leader-task', text: taskLine })
      ),
      h('div', { class: 'leader-stats' },
        h('span', { class: 'leader-pts', text: `${Number(s.points) || 0} pts` }),
        h('span', { class: 'leader-merged', text: `◆ ${Number(s.completed) || 0} merged` })
      )
    );
  });
  dom.leaderList.replaceChildren(...rows);
}

// ----- Recap ----------------------------------------------------------------

function renderRecap() {
  if (!state || !dom.recapPanel) return;
  const sp = state.session.sprint || {};
  const recap = sp.reviewSummary || state.session.lastReview || null;
  if (!recap || typeof recap !== 'object') {
    dom.recapPanel.hidden = true;
    dom.recapWhen.textContent = '';
    dom.recapBody.replaceChildren();
    return;
  }
  dom.recapPanel.hidden = false;
  const when = [];
  if (recap.sprint != null) when.push(`Sprint ${recap.sprint}`);
  if (recap.at) when.push(fmtAgo(recap.at));
  dom.recapWhen.textContent = when.join(' · ');

  const parts = [];
  if (recap.summary) parts.push(h('p', { class: 'recap-summary', text: String(recap.summary) }));

  const kudos = Array.isArray(recap.kudos) ? recap.kudos.filter((k) => k && (k.student || k.name || k.reason)) : [];
  if (kudos.length) {
    parts.push(h('div', { class: 'recap-block-title', text: 'Kudos' }));
    parts.push(h('ul', { class: 'recap-kudos' }, kudos.slice(0, 6).map((k) => {
      const who = k.student || k.name || 'Someone';
      return h('li', { class: 'recap-kudo' },
        h('span', { class: 'recap-kudo-icon', text: '👏', 'aria-hidden': 'true' }),
        h('strong', { class: 'kudo-name', text: String(who) }),
        k.reason ? ` — ${k.reason}` : ''
      );
    })));
  }

  const tips = Array.isArray(recap.tips) ? recap.tips.filter(Boolean) : [];
  if (tips.length) {
    parts.push(h('div', { class: 'recap-block-title', text: 'Tips for next sprint' }));
    parts.push(h('ul', { class: 'recap-tips' }, tips.slice(0, 5).map((t) => h('li', { class: 'recap-tip', text: String(t) }))));
  }

  if (!parts.length) parts.push(h('p', { class: 'recap-summary', text: 'Sprint review complete.' }));
  dom.recapBody.replaceChildren(...parts);
}

// ----- Activity -------------------------------------------------------------

function renderActivity() {
  if (!dom.activityList) return;
  const all = state && Array.isArray(state.activity) ? state.activity : [];
  const items = all.filter((a) => a && typeof a === 'object').slice(-40).reverse();
  if (!items.length) {
    dom.activityList.replaceChildren(h('div', { class: 'act-empty', text: 'No activity yet — the first move is yours.' }));
    return;
  }
  const rows = items.map((a) => {
    const level = normalizeLevel(a.level);
    const ts = Number(a.ts) || 0;
    let full = '';
    try { full = ts ? new Date(ts).toLocaleString() : ''; } catch { full = ''; }
    return h('div', { class: `act-item act-${level}`, dataset: { type: String(a.type || 'system') }, title: full },
      h('span', { class: 'act-time mono', text: ts ? fmtClock(ts) : '' }),
      h('span', { class: 'act-text', text: String(a.text == null ? '' : a.text) })
    );
  });
  dom.activityList.replaceChildren(...rows);
}

// ----- Live preview ---------------------------------------------------------

function flashPreview() {
  const f = dom.previewFlash;
  if (!f) return;
  f.classList.remove('go');
  void f.offsetWidth;
  f.classList.add('go');
  setTimeout(() => { try { f.classList.remove('go'); } catch { /* ignore */ } }, 850);
}

function renderLive() {
  if (!state || !dom.liveFrame) return;
  const live = state.live || healthLive || {};
  const sha = live && live.sha ? String(live.sha) : '';

  if (!sha) {
    dom.previewEmpty.hidden = false;
    dom.liveFrame.hidden = true;
    if (dom.liveFrame.getAttribute('src')) dom.liveFrame.removeAttribute('src');
    dom.liveSha.hidden = true;
    dom.liveSha.textContent = '';
    dom.liveOpen.hidden = true;
    dom.liveBadge.classList.add('off');
    dom.liveBadge.classList.remove('on');
    dom.liveTime.textContent = '';
    lastLiveSha = '';
    return;
  }

  const url = live.url || `/live/?v=${encodeURIComponent(sha)}`;
  dom.previewEmpty.hidden = true;
  dom.liveFrame.hidden = false;
  dom.liveSha.hidden = false;
  const short = sha.slice(0, 7);
  if (dom.liveSha.textContent !== short) dom.liveSha.textContent = short;
  dom.liveSha.title = `Deployed commit ${sha}`;
  dom.liveOpen.hidden = false;
  dom.liveOpen.href = url;
  dom.liveBadge.classList.remove('off');
  dom.liveBadge.classList.add('on');
  dom.liveTime.textContent = live.deployedAt ? `deployed ${fmtAgo(live.deployedAt)}` : '';

  if (sha !== lastLiveSha) {
    const changed = liveInitialized;
    lastLiveSha = sha;
    dom.liveFrame.src = `${url}${url.includes('?') ? '&' : '?'}t=${Date.now()}`;
    if (changed) flashPreview();
  }
  liveInitialized = true;
}

// ----- Deploy history -------------------------------------------------------
// GET /api/live/history → { current: {sha, deployedAt, url}, history: [{sha, deployedAt, dir?}] }
// Everyone sees the timeline; only a signed-in teacher gets a rollback button per entry.

function taskForSha(sha) {
  const key = String(sha || '');
  if (!key) return null;
  const tasks = (state && state.tasks) || [];
  return tasks.find((t) => t && (t.mergedSha === key || (t.submission && t.submission.sha === key))) || null;
}

async function loadDeployHistory(force = false) {
  if (historyLoading && !force) return;
  historyLoading = true;
  try {
    const data = await api('/api/live/history', { student: false, teacher: false });
    if (data && typeof data === 'object') {
      deployHistory = {
        current: data.current && typeof data.current === 'object' ? data.current : null,
        history: Array.isArray(data.history) ? data.history.filter((e) => e && typeof e === 'object' && e.sha) : [],
      };
    }
  } catch { /* keep the last known history; the panel still falls back to state.live */ }
  historyLoading = false;
  renderDeployHistory(true);
  syncTeacherButtons();
}

function historyEntries() {
  const liveSha = (state && state.live && state.live.sha) ? String(state.live.sha) : '';
  const cur = deployHistory && deployHistory.current ? deployHistory.current : null;
  const activeSha = liveSha || (cur && cur.sha ? String(cur.sha) : '');
  const hist = deployHistory && Array.isArray(deployHistory.history) ? deployHistory.history : [];
  const out = [];
  const seen = new Set();
  for (const e of hist) {
    const sha = String((e && e.sha) || '');
    if (!sha || seen.has(sha)) continue;
    seen.add(sha);
    out.push({ sha, deployedAt: Number(e.deployedAt) || 0, current: !!activeSha && sha === activeSha });
  }
  if (activeSha && !seen.has(activeSha)) {
    const live = (state && state.live) || {};
    out.unshift({ sha: activeSha, deployedAt: Number(live.deployedAt) || Number(cur && cur.deployedAt) || 0, current: true });
  }
  return out;
}

function renderDeployHistory(force = false) {
  if (!dom.deployList) return;
  const all = historyEntries();
  const entries = all.slice(0, 8);
  const sig = [
    teacherToken ? 'T' : 'S',
    entries.map((e) => `${e.sha.slice(0, 12)}:${e.deployedAt}:${e.current ? 1 : 0}:${taskForSha(e.sha) ? taskForSha(e.sha).id : ''}`).join('|'),
  ].join('~');
  if (dom.historyCount) dom.historyCount.textContent = `${all.length} deploy${all.length === 1 ? '' : 's'}`;
  if (dom.historyHint) dom.historyHint.textContent = teacherToken && entries.some((e) => !e.current) ? 'Roll back to any earlier build' : '';
  if (!force && sig === historySig) return;
  historySig = sig;

  if (!entries.length) {
    dom.deployList.replaceChildren();
    dom.deployList.hidden = true;
    if (dom.deployEmpty) dom.deployEmpty.hidden = false;
    return;
  }
  dom.deployList.hidden = false;
  if (dom.deployEmpty) dom.deployEmpty.hidden = true;

  const rows = entries.map((e) => {
    const short = e.sha.slice(0, 7);
    const task = taskForSha(e.sha);
    const when = e.deployedAt ? fmtAgo(e.deployedAt) : '';
    const kids = [
      h('span', { class: 'deploy-dot', 'aria-hidden': 'true' }),
      h('code', { class: 'deploy-sha mono', text: short, title: e.sha }),
      h('span', { class: 'deploy-when', text: when }),
      h('span', { class: 'deploy-task', text: task ? `#${task.id} ${task.title || ''}` : '' }),
    ];
    if (e.current) kids.push(h('span', { class: 'deploy-live-tag', text: 'LIVE' }));
    if (teacherToken && !e.current) {
      kids.push(h('button', {
        type: 'button', class: 'btn sm ghost deploy-rollback',
        title: `Roll the live app back to ${short}`,
        'aria-label': `Roll the live app back to ${short}`,
        text: '↩ Roll back',
        onClick: (ev) => rollbackToDeploy(e.sha, task ? (task.title || `task #${task.id}`) : short, ev.currentTarget),
      }));
    }
    return h('li', { class: `deploy-row${e.current ? ' current' : ''}`, dataset: { sha: e.sha } }, kids);
  });
  dom.deployList.replaceChildren(...rows);
}

async function rollbackToDeploy(sha, label, btn) {
  if (!teacherToken) { toast('Teacher sign-in is required to roll back deploys', 'warn'); return; }
  if (!sha) return;
  const short = String(sha).slice(0, 7);
  if (!confirm(`Roll the live app back to ${short}${label ? ` ("${label}")` : ''}?\n\nEvery screen reloads to that build.`)) return;
  await runAction(btn, async () => {
    const res = await api('/api/teacher/rollback', { method: 'POST', body: { sha: String(sha) }, student: false });
    if (res && res.ok === false) throw new Error(res.error || 'Rollback failed');
    toast(`↩ Rolled back to ${short}`, 'info');
    try { await refreshState(); } catch { /* history reload below still runs */ }
    await loadDeployHistory(true);
  }, 'Rolling back…');
}

// ----- Health ---------------------------------------------------------------

function testCounts(t) {
  const out = t && t.out ? String(t.out) : '';
  const pm = out.match(/(?:ℹ|#)\s*pass\s+(\d+)/i);
  const fm = out.match(/(?:ℹ|#)\s*fail\s+(\d+)/i);
  if (pm || fm) return { pass: pm ? Number(pm[1]) : 0, fail: fm ? Number(fm[1]) : 0 };
  const pass = (out.match(/^\s*(?:✔|ok\s+\d+)/gm) || []).length;
  const fail = (out.match(/^\s*(?:✖|not ok)/gm) || []).length;
  return { pass, fail };
}

function auditLines(hdata, t, counts) {
  if (hdata.error) return [`⚠ audit error: ${String(hdata.error).slice(0, 240)}`];
  if (hdata.skipped) {
    const why = hdata.reason ? String(hdata.reason).slice(0, 240) : 'gate queue busy — health audit skipped';
    return [`⏭ ${why}`];
  }
  const out = (t && t.out ? String(t.out) : '') || (hdata.build && hdata.build.out ? String(hdata.build.out) : '');
  const lines = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!lines.length) return [];
  const failing = lines.filter((l) => /^(✖|not ok|FAIL|Error:|AssertionError)/i.test(l));
  if ((t && t.ok === false) || (hdata.build && hdata.build.ok === false) || failing.length) {
    const pick = failing.length ? Array.from(new Set(failing)) : lines.slice(-6);
    return pick.slice(0, 8).map((l) => l.slice(0, 220));
  }
  const tail = lines.slice(-4).map((l) => l.slice(0, 170));
  return [`✓ ${counts.pass} test${counts.pass === 1 ? '' : 's'} passed · build ok`, ...tail];
}

function renderHealth() {
  if (!state || !dom.healthGrid) return;
  const sp = state.session.sprint || {};
  const hdata = sp.health;
  const badge = dom.healthBadge;
  if (!hdata || typeof hdata !== 'object') {
    badge.className = 'badge';
    badge.textContent = 'idle';
    dom.healthGrid.replaceChildren(h('div', { class: 'h-empty', text: 'No audit yet — the full build + test audit runs when a sprint freezes.' }));
    dom.healthAudit.replaceChildren();
    dom.healthAudit.hidden = true;
    return;
  }
  const ok = hdata.ok;
  const skipped = hdata.skipped === true;
  badge.className = `badge ${ok === true ? 'good' : ok === false ? 'bad' : 'warn'}`;
  badge.textContent = skipped ? 'skipped' : ok === true ? 'healthy' : ok === false ? 'failing' : 'error';

  const b = hdata.build && typeof hdata.build === 'object' ? hdata.build : null;
  const t = hdata.tests && typeof hdata.tests === 'object' ? hdata.tests : null;
  const counts = testCounts(t);
  const tiles = [
    h('div', { class: `h-tile ${b ? (b.ok ? 'good' : 'bad') : 'na'}` },
      h('div', { class: 'h-name', text: 'Build' }),
      h('div', { class: 'h-val', text: b ? (b.ok ? 'pass' : 'fail') : '—' }),
      h('div', { class: 'h-sub mono', text: b ? `${Number(b.ms) || 0} ms` : 'not run' })
    ),
    h('div', { class: `h-tile ${t ? (t.ok ? 'good' : 'bad') : 'na'}` },
      h('div', { class: 'h-name', text: 'Tests' }),
      h('div', { class: 'h-val', text: t ? (t.ok ? 'pass' : 'fail') : '—' }),
      h('div', { class: 'h-sub mono', text: t ? `${counts.pass} passed${counts.fail ? ` · ${counts.fail} failed` : ''}${t.ms != null ? ` · ${Number(t.ms) || 0} ms` : ''}` : 'not run' })
    ),
    h('div', { class: 'h-tile na' },
      h('div', { class: 'h-name', text: 'Audited' }),
      h('div', { class: 'h-val', text: hdata.at ? fmtClock(hdata.at) : '—' }),
      h('div', { class: 'h-sub mono', text: hdata.at ? fmtAgo(hdata.at) : '' })
    ),
  ];
  dom.healthGrid.replaceChildren(...tiles);

  const lines = auditLines(hdata, t, counts);
  dom.healthAudit.hidden = lines.length === 0;
  dom.healthAudit.replaceChildren(lines.length ? h('pre', { class: 'audit-log', text: lines.join('\n') }) : '');
}

// ----- Identity / join peek / spectators -----------------------------------

function renderIdentity() {
  if (!dom.identity) return;
  const kids = [];
  if (me && me.token) {
    const stu = me.id ? findStudent(me.id) : null;
    const color = safeColor((stu && stu.color) || me.color);
    const pts = stu ? Number(stu.points) || 0 : null;
    kids.push(h('span', { class: 'id-chip', title: me.id ? `Student id ${me.id}` : 'Student', dataset: { sid: me.id || '' } },
      h('i', { class: 'id-dot', style: { background: color }, 'aria-hidden': 'true' }),
      h('span', { class: 'id-name', text: me.name || 'Student' }),
      me.id ? h('span', { class: 'id-id mono', text: me.id }) : null,
      pts != null ? h('span', { class: 'id-pts', text: `${pts} pts` }) : null
    ));
  }
  if (teacherToken) kids.push(h('span', { class: 'badge badge-teacher', text: '🎓 Teacher' }));
  if (!me && !teacherToken) {
    kids.push(h('button', {
      type: 'button', class: 'id-chip spectate', title: 'Join the class to claim tasks',
      onClick: () => showJoinOverlay(),
    },
      h('span', { class: 'id-name', text: '👀 Spectating' }),
      h('span', { class: 'id-id', text: 'join →' })
    ));
  } else if (!me && teacherToken) {
    kids.push(h('button', {
      type: 'button', class: 'btn sm ghost', title: 'Join as a student too (keeps teacher mode)',
      text: 'Join as student', onClick: () => showJoinOverlay(),
    }));
  }
  dom.identity.replaceChildren(...kids);
}

function renderPeek() {
  if (!dom.joinPeek) return;
  if (!state) { dom.joinPeek.textContent = 'Connecting to the classroom…'; return; }
  const sp = state.session.sprint || {};
  const students = state.students || [];
  const tasks = state.tasks || [];
  const open = tasks.filter((t) => t.status === 'backlog').length;
  const label = PHASE_LABEL[sp.phase] || 'Lobby';
  dom.joinPeek.textContent = `Sprint ${Number(sp.number) || 0} · ${label} · ${students.length} builder${students.length === 1 ? '' : 's'} in the room · ${open} open task${open === 1 ? '' : 's'}`;
}

// ----- Teacher deck ---------------------------------------------------------

function setToggle(btn, on) {
  if (!btn) return;
  btn.classList.toggle('on', !!on);
  btn.setAttribute('aria-checked', on ? 'true' : 'false');
}

function setDis(btn, on) {
  if (!btn) return;
  const busy = btn.dataset && btn.dataset.busy === '1';
  btn.disabled = !!on || busy;
}

function rollbackTarget() {
  if (!state) return null;
  const liveSha = state.live && state.live.sha ? String(state.live.sha) : '';
  // Prefer the real deploy history (GET /api/live/history): the previous entry there
  // is guaranteed to be a deployed dir the server can actually switch back to.
  if (deployHistory) {
    if (!liveSha) return null;
    const hist = Array.isArray(deployHistory.history) ? deployHistory.history : [];
    const prev = hist.find((e) => e && e.sha && String(e.sha) !== liveSha);
    if (!prev) return null;
    const t = taskForSha(prev.sha);
    return { sha: String(prev.sha), title: t ? (t.title || `task #${t.id}`) : `deploy ${String(prev.sha).slice(0, 7)}` };
  }
  // Fallback before the history request returns: newest merged task that is not live.
  const merged = (state.tasks || [])
    .filter((t) => t && t.status === 'merged' && t.mergedSha && t.mergedSha !== liveSha)
    .sort((a, b) => mergedTime(b) - mergedTime(a));
  const prevTask = merged[0];
  return prevTask ? { sha: prevTask.mergedSha, title: prevTask.title || `task #${prevTask.id}` } : null;
}

function sprintNoteText(sp) {
  const parts = [
    `phase=${sp.phase || 'lobby'}`,
    sp.remainingMs != null && sp.endsAt == null ? 'paused' : null,
    `duration=${Number(sp.durationSec) || 0}s`,
    `break=${Number(sp.breakSec) || 0}s`,
    `aiReview=${sp.aiReview !== false ? 'on' : 'off'}`,
    `autoNext=${sp.autoNext !== false ? 'on' : 'off'}`,
  ].filter(Boolean);
  if (state && Number(state.queue) > 0) parts.push(`queue=${Number(state.queue)}`);
  return parts.join(' · ');
}

function syncTeacherButtons() {
  const sp = (state && state.session && state.session.sprint) || {};
  const phase = sp.phase || 'lobby';
  const paused = isPaused(sp);
  setDis(dom.actStart, phase === 'sprint' || phase === 'freeze' || phase === 'review');
  setDis(dom.actPause, paused || !(phase === 'sprint' || phase === 'freeze' || phase === 'between'));
  setDis(dom.actResume, !paused);
  setDis(dom.actExtend, !(sp.endsAt || paused));
  setDis(dom.actEnd, phase !== 'sprint');
  setDis(dom.actReview, phase === 'review');
  setDis(dom.actRollback, !rollbackTarget());
  const goalEmpty = !String(dom.goalInput ? dom.goalInput.value : '').trim();
  setDis(dom.goalDecompose, goalEmpty);
}

function renderTeacher() {
  if (!dom.teacherPanel) return;
  const isT = !!teacherToken;
  dom.teacherPanel.hidden = !isT;
  if (!isT) return;
  if (!state) { syncTeacherButtons(); return; }

  const sp = state.session.sprint || {};
  if (document.activeElement !== dom.goalInput && !goalDirty) {
    const g = state.session.goal || '';
    if (dom.goalInput.value !== g) dom.goalInput.value = g;
  }
  if (document.activeElement !== dom.cfgDuration) {
    const d = String(Number(sp.durationSec) || 600);
    if (dom.cfgDuration.value !== d) dom.cfgDuration.value = d;
  }
  setToggle(dom.cfgAi, sp.aiReview !== false);
  setToggle(dom.cfgAutoNext, sp.autoNext !== false);

  const students = state.students || [];
  dom.teacherStudents.textContent = `${students.length} joined`;
  renderStudentList(students);
  dom.repoUrl.textContent = currentRepoUrl();
  syncTeacherButtons();
  dom.sprintNote.textContent = sprintNoteText(sp);
}

function renderStudentList(students) {
  if (!dom.studentList) return;
  const sig = students.map((s) => `${s.id}:${s.name}:${Number(s.points) || 0}:${s.online ? 1 : 0}`).join('|');
  if (sig === lastStuSig) return;
  lastStuSig = sig;
  if (!students.length) {
    dom.studentList.replaceChildren(h('div', { class: 'stu-empty', text: 'No students yet — share the class URL.' }));
    return;
  }
  const rows = students.slice()
    .sort((a, b) => (Number(b.points) || 0) - (Number(a.points) || 0) || String(a.name || '').localeCompare(String(b.name || '')))
    .map((s) => {
      const isMeStu = !!(me && me.id && s.id === me.id);
      const nm = s.name || 'Student';
      return h('div', { class: `stu-row${isMeStu ? ' me' : ''}` },
        h('i', { class: `stu-dot${s.online ? ' online' : ''}`, style: { background: safeColor(s.color) }, 'aria-hidden': 'true' }),
        h('span', { class: 'stu-name', text: nm }),
        h('span', { class: 'stu-meta mono', text: `${Number(s.points) || 0}p · ${Number(s.completed) || 0}m`, title: `${Number(s.points) || 0} points · ${Number(s.completed) || 0} merged` }),
        h('button', {
          type: 'button', class: 'stu-kick', title: `Remove ${nm} from the session`, 'aria-label': `Remove ${nm} from the session`,
          text: '✕', onClick: (ev) => kickStudent(s, ev.currentTarget),
        })
      );
    });
  dom.studentList.replaceChildren(...rows);
}

function setTeacherToken(tok) {
  teacherToken = tok || '';
  try {
    if (tok) localStorage.setItem(LS.teacher, tok);
    else localStorage.removeItem(LS.teacher);
  } catch { /* ignore */ }
  document.body.classList.toggle('teacher-on', !!teacherToken);
  lastBoardSig = '';
  lastStuSig = '';
  historySig = '';
  renderTeacher();
  renderIdentity();
  renderDeployHistory(true);
  if (state) renderBoard();
  connectWS();
}

function teacherExpired() {
  if (!teacherToken) return;
  teacherToken = '';
  try { localStorage.removeItem(LS.teacher); } catch { /* ignore */ }
  document.body.classList.remove('teacher-on');
  if (dom.teacherPanel) dom.teacherPanel.hidden = true;
  lastBoardSig = '';
  lastStuSig = '';
  historySig = '';
  if (state) { renderBoard(); renderIdentity(); renderDeployHistory(true); }
  showToast('🎓 Teacher session expired — enter the PIN again', 'warn');
  openTeacherModal();
}

function openTeacherModal() {
  if (dom.teacherError) { dom.teacherError.hidden = true; dom.teacherError.textContent = ''; }
  if (dom.teacherPin) dom.teacherPin.value = '';
  openModal('teacher-modal', '#teacher-pin');
}

// ---------------------------------------------------------------------------
// Async actions
// ---------------------------------------------------------------------------

async function runAction(btn, fn, busyText) {
  if (btn && btn.dataset.busy === '1') return;
  const orig = busyText && btn ? btn.textContent : null;
  if (btn) {
    btn.dataset.busy = '1';
    btn.disabled = true;
    if (busyText) btn.textContent = busyText;
  }
  try {
    await fn();
  } catch (err) {
    if (err && err.status === 401 && /teacher/i.test(String(err.message))) {
      // teacherExpired() already handled the prompt
    } else {
      toast((err && err.message) || 'Something went wrong', 'bad');
    }
  } finally {
    if (btn) {
      delete btn.dataset.busy;
      if (orig != null) btn.textContent = orig;
      btn.disabled = false;
    }
    syncTeacherButtons();
  }
}

async function claimTask(task, btn) {
  if (!me || !me.token) { toast('Join as a student first to claim tasks', 'warn'); return; }
  await runAction(btn, async () => {
    const res = await api(`/api/tasks/${Number(task.id)}/claim`, { method: 'POST', body: { token: me.token } });
    const claimed = res && res.task ? res.task : task;
    blip('good');
    try { await refreshState(); } catch { /* WS will catch up */ }
    openCmdModal(claimed, 'cmds');
  }, 'Claiming…');
}

async function releaseTask(task, btn, force) {
  if (force) {
    if (!confirm(`Force-release "${task.title || `task #${task.id}`}" back to the backlog?`)) return;
    await runAction(btn, async () => {
      await api(`/api/teacher/tasks/${Number(task.id)}/release`, { method: 'POST', body: {} });
      toast(`↩ "${task.title || `task #${task.id}`}" is back in the backlog`, 'info');
    }, 'Releasing…');
    return;
  }
  if (!me || !me.token) return;
  await runAction(btn, async () => {
    await api(`/api/tasks/${Number(task.id)}/release`, { method: 'POST', body: { token: me.token } });
    toast(`↩ Released "${task.title || `task #${task.id}`}"`, 'info');
  }, 'Releasing…');
}

async function deleteTask(task, btn) {
  if (!confirm(`Delete task #${task.id} "${task.title || ''}"? This cannot be undone.`)) return;
  await runAction(btn, async () => {
    await api(`/api/teacher/tasks/${Number(task.id)}`, { method: 'DELETE' });
    toast(`🗑 Deleted task #${task.id}`, 'info');
  });
}

async function spawnHelper(task, btn) {
  if (!me || !me.token) { toast('Join as a student first', 'warn'); return; }
  await runAction(btn, async () => {
    const res = await api(`/api/tasks/${Number(task.id)}/spawn-helper`, { method: 'POST', body: { token: me.token } });
    const n = res && Array.isArray(res.files) ? res.files.length : 0;
    toast(`🤖 AI helper pushed ${n} file${n === 1 ? '' : 's'} to ${(res && res.branch) || task.branch || 'your branch'} — the gate is on it`, 'fun');
  }, '🤖 Drafting…');
}

async function kickStudent(s, btn) {
  if (btn && btn.dataset.busy === '1') return;
  if (!confirm(`Remove ${s.name || 'this student'} from the session? Their claimed task goes back to the backlog.`)) return;
  if (btn) { btn.dataset.busy = '1'; btn.disabled = true; btn.textContent = '…'; }
  try {
    await api(`/api/teacher/students/${encodeURIComponent(s.id)}/kick`, { method: 'POST', body: {} });
    toast(`👋 ${s.name || 'Student'} removed`, 'warn');
  } catch (err) {
    if (!(err && err.status === 401 && /teacher/i.test(String(err.message)))) toast((err && err.message) || 'Could not remove student', 'bad');
  } finally {
    if (btn) { delete btn.dataset.busy; btn.disabled = false; btn.textContent = '✕'; }
    syncTeacherButtons();
  }
}

async function copyFeedback(task, btn) {
  const sub = task && task.submission && typeof task.submission === 'object' ? task.submission : null;
  const lines = [
    `Task #${task.id} — ${task.title || ''}`,
    `Branch: ${task.branch || ''}`,
    `Attempt: ${sub && sub.attempt ? sub.attempt : 1}${sub && sub.sha ? ` · sha ${sub.sha}` : ''}`,
    `Verdict: ${(sub && sub.verdict) || 'rejected'}`,
    `Reason: ${(sub && sub.reason) || 'Rejected by the gate — fix and push again.'}`,
    '',
  ];
  const checks = sub && Array.isArray(sub.checks) ? sub.checks.filter((c) => c && typeof c === 'object') : [];
  if (checks.length) {
    lines.push('Gate checks:');
    for (const c of checks) {
      const detail = String(c.detail || '').replace(/\s+/g, ' ').trim().slice(0, 400);
      lines.push(`  ${c.ok ? '[pass]' : '[FAIL]'} ${c.name || 'check'}${detail ? ` — ${detail}` : ''}`);
    }
    lines.push('');
  }
  const issues = sub && sub.review && Array.isArray(sub.review.issues) ? sub.review.issues : [];
  if (issues.length) {
    lines.push('Reviewer issues:');
    for (const i of issues) {
      if (!i) continue;
      lines.push(`  - ${i.severity ? `[${i.severity}] ` : ''}${i.file ? `${i.file}: ` : ''}${i.message || ''}`);
    }
    lines.push('');
  }
  const summary = sub && sub.review && sub.review.summary ? String(sub.review.summary).trim() : '';
  if (summary) lines.push(`Reviewer summary: ${summary}`, '');
  lines.push('Fix the above, then run: node scripts/build.mjs && node --test test/ && node vibe.mjs submit -m "fix"');
  const ok = await copyText(lines.join('\n'), btn);
  if (ok) toast('📋 Rejection feedback copied — paste it into your AI agent', 'info');
}

// ---------------------------------------------------------------------------
// Keyboard shortcuts (? help, m sound, j join, t teacher, l live, r refresh)
// ---------------------------------------------------------------------------

function toggleSound(notify = false) {
  soundOn = !soundOn;
  try { localStorage.setItem(LS.sound, soundOn ? '1' : '0'); } catch { /* ignore */ }
  renderSoundBtn();
  if (soundOn) { ensureAudio(); blip('good'); }
  if (notify) toast(soundOn ? '🔊 Sound on' : '🔇 Sound off', 'info');
}

function openKeysModal() {
  openModal('keys-modal', '.modal-x');
}

function isTypingTarget(el) {
  if (!el || typeof el.closest !== 'function') return false;
  if (el.isContentEditable) return true;
  return !!el.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]');
}

async function manualRefresh() {
  try {
    await refreshState();
    await loadDeployHistory(true);
    toast('↻ State refreshed', 'info');
  } catch {
    toast('Could not reach the server — retrying in the background', 'bad');
  }
}

function handleShortcutKey(ev) {
  if (ev.defaultPrevented || ev.repeat || ev.ctrlKey || ev.metaKey || ev.altKey) return;
  if (isTypingTarget(ev.target)) return;
  const key = ev.key;
  const top = topOpenOverlay();

  // '?' toggles the shortcut list (also from the first-visit join overlay).
  if (key === '?') {
    ev.preventDefault();
    if (top && top.id === 'keys-modal') closeModal('keys-modal');
    else if (!top || top.id === 'join-overlay') openKeysModal();
    return;
  }
  // Any other dialog owns the keyboard until it is closed.
  if (top) return;

  const k = key.length === 1 ? key.toLowerCase() : key;
  switch (k) {
    case 'm':
      ev.preventDefault();
      toggleSound(true);
      break;
    case 'j':
      if (!me) { ev.preventDefault(); showJoinOverlay(); }
      break;
    case 't':
      if (!teacherToken) { ev.preventDefault(); openTeacherModal(); }
      break;
    case 'l': {
      const live = (state && state.live) || healthLive || {};
      if (live && live.sha) {
        ev.preventDefault();
        const url = live.url || `/live/?v=${encodeURIComponent(live.sha)}`;
        window.open(url, '_blank', 'noopener');
      }
      break;
    }
    case 'r':
      ev.preventDefault();
      manualRefresh();
      break;
    default:
      break;
  }
}

async function doTeacherLogin(ev) {
  ev.preventDefault();
  const pin = String(dom.teacherPin.value || '').trim();
  if (!pin) { setTeacherErr('Enter the teacher PIN.'); dom.teacherPin.focus(); return; }
  if (dom.teacherBtn.dataset.busy === '1') return;
  const orig = dom.teacherBtn.textContent;
  dom.teacherBtn.dataset.busy = '1';
  dom.teacherBtn.disabled = true;
  dom.teacherBtn.textContent = 'Unlocking…';
  setTeacherErr('');
  try {
    const res = await api('/api/teacher/login', { method: 'POST', body: { pin }, teacher: false });
    if (!res || !res.token) throw new Error('Invalid PIN');
    dom.teacherPin.value = '';
    closeModal('teacher-modal');
    if (!me && dom.joinOverlay && !dom.joinOverlay.hidden) closeModal('join-overlay');
    setTeacherToken(res.token);
    toast('🎓 Teacher deck unlocked', 'good');
    fxBurst(['🎓', '✨'], 5);
  } catch (err) {
    setTeacherErr(err && err.status === 401 ? 'Wrong PIN — try again.' : ((err && err.message) || 'Could not sign in.'));
    dom.teacherPin.classList.remove('shake');
    void dom.teacherPin.offsetWidth;
    dom.teacherPin.classList.add('shake');
    try { dom.teacherPin.select(); } catch { /* ignore */ }
  } finally {
    delete dom.teacherBtn.dataset.busy;
    dom.teacherBtn.disabled = false;
    dom.teacherBtn.textContent = orig;
  }
}

function setTeacherErr(msg) {
  if (!dom.teacherError) return;
  if (!msg) { dom.teacherError.hidden = true; dom.teacherError.textContent = ''; return; }
  dom.teacherError.hidden = false;
  dom.teacherError.textContent = msg;
}

// ---------------------------------------------------------------------------
// Command / brief modal
// ---------------------------------------------------------------------------

function setupSteps(task) {
  const join = joinInfo || {};
  const fallbackClone = `git -c credential.helper= clone ${join.cloneUrl || `${location.origin}/git/class.git`}`;
  const cloneCmd = join.cloneCommand || fallbackClone;
  const id = task ? task.id : '<id>';
  const title = String(task && task.title ? task.title : 'my task').replace(/"/g, "'").slice(0, 60);
  return [
    { label: '1 · Clone the classroom repo (first time only)', cmd: cloneCmd },
    { label: `2 · Start task #${id} on its own branch`, cmd: `node vibe.mjs start --task ${id}` },
    { label: '3 · Build + run the tests locally (same checks as the gate)', cmd: 'node scripts/build.mjs && node --test test/' },
    { label: '4 · Submit — push and let the gate merge it', cmd: `node vibe.mjs submit -m "feat: ${title}"` },
  ];
}

async function fetchBriefText(id, timeoutMs = 8000) {
  // A half-open connection must not leave the brief modal spinning forever (item 217);
  // the caller falls back to the locally composed brief when this throws.
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(`/api/tasks/${encodeURIComponent(id)}/brief`, { cache: 'no-store', signal: ctl.signal });
    if (!res.ok) throw new Error(`brief ${res.status}`);
    const text = await res.text();
    if (!text || !text.trim()) throw new Error('empty brief');
    return text.trimEnd();
  } finally {
    clearTimeout(timer);
  }
}

function composeBrief(task) {
  const acc = Array.isArray(task.acceptance) && task.acceptance.length ? task.acceptance.map((a) => `  - [ ] ${a}`) : ['  (none specified)'];
  const files = (Array.isArray(task.allowedFiles) ? task.allowedFiles : []).map((f) => `  - ${f}`);
  return [
    `Task #${task.id} — ${task.title || ''}`,
    `Branch: ${task.branch || ''}`,
    `Points: ${Number(task.points) || 0}  |  Difficulty: ${task.difficulty || 'medium'}  |  Status: ${task.status || 'backlog'}`,
    '',
    task.description || '(no description)',
    '',
    'Acceptance criteria:',
    ...acc,
    '',
    'Allowed files:',
    ...(files.length ? files : ['  (none specified)']),
    '',
    'Workflow:',
    `  1) node vibe.mjs start --task ${task.id}`,
    '  2) edit the allowed files (keep exports: id, title, mount)',
    '  3) node scripts/build.mjs && node --test test/',
    '  4) node vibe.mjs submit -m "describe your change"',
    '',
    'The gate runs: scope check → syntax → build → tests → AI review → merge → deploy.',
    '',
  ].join('\n');
}

async function openCmdModal(task, mode) {
  if (!dom.cmdModal) return;
  const seq = ++cmdSeq;
  const isBrief = mode === 'brief' && !!task;
  const badge = dom.cmdTaskId;
  const join = joinInfo || {};

  badge.textContent = task ? `#${task.id}` : 'your workspace';
  const prefix = isBrief ? '📋 Brief ' : '🚀 Set up ';
  dom.cmdTitle.replaceChildren(document.createTextNode(prefix), badge);
  dom.cmdList.replaceChildren();
  dom.cmdCopyAll._text = '';

  if (isBrief) {
    dom.cmdSub.textContent = `${task.title || 'Task'} · ${Number(task.points) || 0} pts · ${task.difficulty || 'medium'} · status: ${task.status || 'backlog'}`;
    const pre = h('pre', { class: 'cmd-brief', text: 'Loading brief…' });
    dom.cmdList.append(pre);
    dom.cmdNote.textContent = `Branch: ${task.branch || '—'}`;
    dom.cmdCopyAll.textContent = '📋 Copy brief';
    openModal('cmd-modal', '#cmd-copy-all');
    let text = briefCache.get(task.id);
    if (!text) {
      try { text = await fetchBriefText(task.id); } catch { text = composeBrief(task); }
      briefCache.set(task.id, text);
    }
    if (seq !== cmdSeq) return; // a newer modal render superseded this one
    pre.textContent = text;
    dom.cmdCopyAll._text = text;
    return;
  }

  const steps = setupSteps(task);
  dom.cmdSub.textContent = task
    ? `${task.title || 'Task'} · ${Number(task.points) || 0} pts · ${task.difficulty || 'medium'} · branch ${task.branch || '—'}`
    : 'Four terminal commands take you from zero to a merged feature. Run them inside your project folder.';
  for (const step of steps) {
    const copyBtn = h('button', { type: 'button', class: 'btn sm ghost cmd-copy', title: 'Copy this command', text: '📋 Copy' });
    copyBtn.addEventListener('click', () => copyText(step.cmd, copyBtn));
    dom.cmdList.append(h('div', { class: 'cmd-step' },
      h('div', { class: 'cmd-label', text: step.label }),
      h('div', { class: 'cmd-row' },
        h('code', { class: 'cmd-code mono', text: step.cmd }),
        copyBtn
      )
    ));
  }
  dom.cmdCopyAll._text = steps.map((s) => s.cmd).join('\n');
  dom.cmdCopyAll.textContent = '📋 Copy all commands';

  const notes = [];
  if (!me) notes.push('Join as a student first — your personal clone command carries your git token.');
  else if (!join.cloneCommand) notes.push(`Clone URL: ${currentRepoUrl()}`);
  notes.push(`Branch hint: ${join.branchHint || 'task-<id>-<slug> — node vibe.mjs start --task <id>'}`);
  dom.cmdNote.textContent = notes.join(' · ');
  openModal('cmd-modal', '#cmd-copy-all');
}

// ---------------------------------------------------------------------------
// Join / spectator flows
// ---------------------------------------------------------------------------

function setJoinError(msg) {
  if (!dom.joinError) return;
  if (!msg) { dom.joinError.hidden = true; dom.joinError.textContent = ''; return; }
  dom.joinError.hidden = false;
  dom.joinError.textContent = msg;
}

function showJoinOverlay(msg) {
  if (!dom.joinOverlay) return;
  if (msg) setJoinError(msg); else setJoinError('');
  openModal('join-overlay', '#join-name');
}

function hideJoinOverlay() {
  closeModal('join-overlay');
}

async function doJoin(ev) {
  ev.preventDefault();
  const raw = String(dom.joinName.value || '');
  const name = raw.trim().replace(/\s+/g, ' ');
  if (!name) { setJoinError('Type your name to enter.'); dom.joinName.focus(); return; }
  if (name.length > 24) { setJoinError('Keep it under 24 characters.'); return; }
  if (dom.joinBtn.dataset.busy === '1') return;

  const orig = dom.joinBtn.textContent;
  dom.joinBtn.dataset.busy = '1';
  dom.joinBtn.disabled = true;
  dom.joinBtn.textContent = 'Joining…';
  setJoinError('');
  try {
    const res = await api('/api/join', { method: 'POST', body: { name }, teacher: false, student: false });
    if (!res || !res.token || !res.student) throw new Error('Unexpected response from the server');
    me = {
      id: res.student.id,
      name: res.student.name,
      color: res.student.color || '#ff7a1a',
      token: res.token,
      joinedAt: Date.now(),
    };
    joinInfo = {
      cloneUrl: res.cloneUrl || '',
      cloneUrlSafe: res.cloneUrlSafe || '',
      cloneCommand: res.cloneCommand || '',
      branchHint: res.branchHint || '',
      webUrl: res.webUrl || '',
      studentId: res.student.id,
    };
    persistStudent();
    persistJoin();
    spectating = false;
    try { sessionStorage.removeItem(LS.spectate); } catch { /* ignore */ }
    hideJoinOverlay();
    renderIdentity();
    connectWS();
    blip('good');
    fxBurst(['🎉', '👋', '🚀'], 9);
    refreshState().catch(() => {});
    openCmdModal(null, 'cmds');
  } catch (err) {
    setJoinError((err && err.message) || 'Could not join — try again.');
    dom.joinName.classList.remove('shake');
    void dom.joinName.offsetWidth;
    dom.joinName.classList.add('shake');
  } finally {
    delete dom.joinBtn.dataset.busy;
    dom.joinBtn.disabled = false;
    dom.joinBtn.textContent = orig;
  }
}

function doSpectate() {
  spectating = true;
  try { sessionStorage.setItem(LS.spectate, '1'); } catch { /* ignore */ }
  hideJoinOverlay();
  renderIdentity();
  connectWS();
  refreshState().catch(() => {});
  showToast('👀 Spectating — browse tasks and watch the live preview. Join anytime to claim work.', 'info');
}

function decideOverlay() {
  const shouldJoin = !me && !teacherToken && !spectating;
  if (shouldJoin) showJoinOverlay();
  else hideJoinOverlay();
}

async function verifyMe() {
  if (!me || !me.token) return;
  try {
    const res = await api('/api/me', { teacher: false });
    if (res && res.student) {
      me = { ...me, id: res.student.id, name: res.student.name, color: res.student.color || me.color };
      persistStudent();
    }
  } catch (err) {
    if (err && err.status === 401) {
      const wasName = me.name;
      clearStudent();
      lastBoardSig = '';
      renderIdentity();
      if (state) renderBoard();
      decideOverlay();
      if (!dom.joinOverlay.hidden) setJoinError(`Your saved session (${wasName || 'student'}) expired — join again.`);
    }
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

function wireEvents() {
  // Task-board filter (item 143): only the board columns re-render, so typing is never stomped.
  if (dom.boardFilter) {
    dom.boardFilter.addEventListener('input', () => {
      boardFilter = dom.boardFilter.value || '';
      if (dom.boardFilterClear) dom.boardFilterClear.hidden = !boardFilter.trim();
      if (state) renderBoard();
    });
    dom.boardFilter.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && boardFilter) {
        ev.preventDefault();
        ev.stopPropagation();
        clearBoardFilter();
      }
    });
  }
  if (dom.boardFilterClear) dom.boardFilterClear.addEventListener('click', clearBoardFilter);
  dom.joinForm.addEventListener('submit', doJoin);
  dom.joinName.addEventListener('input', () => { if (!dom.joinError.hidden) setJoinError(''); });
  dom.spectateBtn.addEventListener('click', doSpectate);
  dom.openTeacher.addEventListener('click', openTeacherModal);
  dom.teacherForm.addEventListener('submit', doTeacherLogin);
  dom.teacherPin.addEventListener('input', () => { if (!dom.teacherError.hidden) setTeacherErr(''); });
  dom.teacherLogout.addEventListener('click', () => {
    if (!teacherToken) return;
    setTeacherToken('');
    toast('🎓 Teacher deck locked', 'info');
  });

  dom.soundBtn.addEventListener('click', () => toggleSound(false));
  if (dom.shortcutsBtn) dom.shortcutsBtn.addEventListener('click', () => openKeysModal());

  // Goal decompose
  dom.goalInput.addEventListener('input', () => {
    goalDirty = dom.goalInput.value.trim() !== String((state && state.session && state.session.goal) || '').trim();
    if (dom.goalNote.classList.contains('err')) { dom.goalNote.classList.remove('err'); dom.goalNote.textContent = ''; }
    syncTeacherButtons();
  });
  dom.goalDecompose.addEventListener('click', () => {
    const goal = dom.goalInput.value.trim();
    if (!goal) { dom.goalInput.focus(); return; }
    runAction(dom.goalDecompose, async () => {
      dom.goalNote.classList.remove('err');
      dom.goalNote.textContent = 'Main agent is planning the mission…';
      try {
        const res = await api('/api/teacher/goal', { method: 'POST', body: { goal }, student: false });
        const n = res && Array.isArray(res.tasks) ? res.tasks.length : 0;
        goalDirty = false;
        const bits = [`${n} task${n === 1 ? '' : 's'} planned`];
        if (res && res.source) bits.push(`source: ${res.source}`);
        if (res && res.note) bits.push(String(res.note).slice(0, 120));
        dom.goalNote.textContent = bits.join(' · ');
        blip('good');
        fxBurst(['✨', '🧠', '📋'], 6);
      } catch (err) {
        dom.goalNote.classList.add('err');
        dom.goalNote.textContent = (err && err.message) || 'Could not decompose the goal';
        throw err;
      }
    }, '✨ Planning…');
  });

  // Manual task add
  dom.mtAdd.addEventListener('click', () => {
    runAction(dom.mtAdd, async () => {
      const title = String(dom.mtTitle.value || '').trim();
      if (!title) { toast('A task needs a title', 'warn'); dom.mtTitle.focus(); throw new Error('A task needs a title'); }
      const acceptance = String(dom.mtAccept.value || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const allowedFiles = String(dom.mtFiles.value || '').split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
      const points = Math.max(1, Math.min(500, Math.round(Number(dom.mtPoints.value) || 10)));
      const difficulty = ['easy', 'medium', 'hard'].includes(dom.mtDiff.value) ? dom.mtDiff.value : 'medium';
      const res = await api('/api/teacher/tasks', {
        method: 'POST',
        body: {
          title,
          description: String(dom.mtDesc.value || '').trim(),
          acceptance,
          allowedFiles,
          points,
          difficulty,
        },
        student: false,
      });
      const id = res && res.task ? res.task.id : '?';
      dom.mtTitle.value = '';
      dom.mtDesc.value = '';
      dom.mtAccept.value = '';
      dom.mtFiles.value = '';
      dom.mtPoints.value = '10';
      dom.mtDiff.value = 'medium';
      if (dom.manualAdd) dom.manualAdd.open = false;
      toast(`📌 Task #${id} added to the backlog`, 'good');
    }, '＋ Adding…');
  });

  // Config
  dom.cfgDurationApply.addEventListener('click', () => {
    runAction(dom.cfgDurationApply, async () => {
      const val = Number(dom.cfgDuration.value);
      if (!Number.isFinite(val) || val < 30 || val > 7200) throw new Error('Duration must be between 30 and 7200 seconds');
      await api('/api/teacher/config', { method: 'POST', body: { durationSec: Math.round(val) }, student: false });
      toast(`⏱️ Sprint duration set to ${Math.round(val)}s`, 'info');
    }, '…');
  });
  dom.cfgAi.addEventListener('click', () => {
    runAction(dom.cfgAi, async () => {
      const cur = !!(state && state.session && state.session.sprint && state.session.sprint.aiReview !== false);
      await api('/api/teacher/config', { method: 'POST', body: { aiReview: !cur }, student: false });
      toast(`🧑‍⚖️ AI review ${!cur ? 'on' : 'off'}`, 'info');
    });
  });
  dom.cfgAutoNext.addEventListener('click', () => {
    runAction(dom.cfgAutoNext, async () => {
      const cur = !!(state && state.session && state.session.sprint && state.session.sprint.autoNext !== false);
      await api('/api/teacher/config', { method: 'POST', body: { autoNext: !cur }, student: false });
      toast(`⏭️ Auto-next ${!cur ? 'on' : 'off'}`, 'info');
    });
  });

  // Sprint controls
  dom.actStart.addEventListener('click', () => {
    runAction(dom.actStart, async () => {
      await api('/api/teacher/sprint/start', { method: 'POST', body: {}, student: false });
    }, '▶ Starting…');
  });
  dom.actPause.addEventListener('click', () => {
    runAction(dom.actPause, async () => {
      await api('/api/teacher/sprint/pause', { method: 'POST', body: {}, student: false });
    });
  });
  dom.actResume.addEventListener('click', () => {
    runAction(dom.actResume, async () => {
      await api('/api/teacher/sprint/resume', { method: 'POST', body: {}, student: false });
    });
  });
  dom.actExtend.addEventListener('click', () => {
    runAction(dom.actExtend, async () => {
      await api('/api/teacher/sprint/extend', { method: 'POST', body: { sec: 60 }, student: false });
    });
  });
  dom.actEnd.addEventListener('click', () => {
    if (!confirm('End the sprint now and start the freeze?')) return;
    runAction(dom.actEnd, async () => {
      await api('/api/teacher/sprint/end', { method: 'POST', body: {}, student: false });
    }, '⏹ Ending…');
  });
  dom.actReview.addEventListener('click', () => {
    runAction(dom.actReview, async () => {
      const res = await api('/api/teacher/review', { method: 'POST', body: {}, student: false });
      const s = res && res.summary;
      if (s && s.summary) dom.sprintNote.textContent = `review: ${String(s.summary).slice(0, 180)}`;
      toast('📝 Sprint review ready', 'good');
    }, '🧑‍⚖️ Reviewing…');
  });
  dom.actRollback.addEventListener('click', () => {
    const target = rollbackTarget();
    if (!target) { toast('No earlier deploy to roll back to', 'warn'); return; }
    rollbackToDeploy(target.sha, target.title, dom.actRollback);
  });
  dom.actReset.addEventListener('click', () => {
    if (!confirm('Reset the session?\n\nThis clears all tasks, activity and points. Students stay joined.')) return;
    runAction(dom.actReset, async () => {
      await api('/api/teacher/reset', { method: 'POST', body: {}, student: false });
      goalDirty = false;
      briefCache.clear();
      dom.goalNote.textContent = '';
      dom.goalNote.classList.remove('err');
      toast('♻️ Session reset', 'info');
    }, '♻️ Resetting…');
  });

  // Classroom
  dom.copyRepoUrl.addEventListener('click', async () => {
    const ok = await copyText(currentRepoUrl(), dom.copyRepoUrl);
    if (dom.repoNote) {
      dom.repoNote.textContent = ok ? 'Copied!' : 'Copy failed — select the URL above';
      setTimeout(() => { if (dom.repoNote) dom.repoNote.textContent = ''; }, 1600);
    }
  });
  dom.cmdCopyAll.addEventListener('click', () => copyText(dom.cmdCopyAll._text || '', dom.cmdCopyAll));

  // Global: [data-close] buttons, Escape, backdrop
  document.addEventListener('click', (ev) => {
    const t = ev.target && ev.target.closest ? ev.target.closest('[data-close]') : null;
    if (t) {
      ev.preventDefault();
      closeModal(t.dataset.close);
    }
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    const top = topOpenOverlay();
    if (top && top.dataset.static !== '1') {
      ev.preventDefault();
      closeModal(top.id);
    }
  });
  document.addEventListener('keydown', handleShortcutKey);

  window.addEventListener('online', () => {
    refreshState().catch(() => {});
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      connectWS();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      refreshState().catch(() => {});
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        connectWS();
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

function cacheDom() {
  for (const id of IDS) dom[cam(id)] = $(id);
  dom.cfgAutoNext = dom.cfgAutonext; // 'cfg-autonext' camel-cases to cfgAutonext
  if (dom.joinOverlay) dom.joinOverlay.dataset.static = '1';
  // Extra element for the teacher's student list (inserted after the "Students" row).
  if (dom.teacherStudents && dom.teacherStudents.parentElement && dom.teacherStudents.parentElement.parentElement) {
    dom.studentList = h('div', { class: 'student-list', 'aria-label': 'Students in the session' });
    const kv = dom.teacherStudents.parentElement;
    kv.parentElement.insertBefore(dom.studentList, kv.nextSibling);
  }
}

function setupReducedMotion() {
  try {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    reduceMotion = !!mq.matches;
    const onChange = (e) => { reduceMotion = !!e.matches; };
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else if (mq.addListener) mq.addListener(onChange);
  } catch { reduceMotion = false; }
}

async function boot() {
  const [stRes, hRes] = await Promise.allSettled([api('/api/state'), api('/api/health')]);
  if (hRes.status === 'fulfilled' && hRes.value && hRes.value.live) healthLive = hRes.value.live;
  if (stRes.status === 'fulfilled' && stRes.value) applyState(stRes.value);
  if (me) await verifyMe();
  decideOverlay();
  renderIdentity();
  connectWS();
  loadDeployHistory();
  setInterval(tick, 250);
}

function init() {
  cacheDom();
  loadCreds();
  setupReducedMotion();
  renderSoundBtn();
  initConfetti();
  if (dom.timerRing) {
    dom.timerRing.style.strokeDasharray = String(CIRC);
    dom.timerRing.style.strokeDashoffset = String(CIRC);
  }
  document.body.classList.toggle('teacher-on', !!teacherToken);
  wireEvents();
  renderIdentity();
  renderTeacher();
  updateTimer();
  boot().catch(() => {
    setConn('reconnect', 'Connecting…');
    scheduleReconnect();
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
else init();
