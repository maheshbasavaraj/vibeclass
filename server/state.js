// VibeClass — single source of truth (data/state.json), serialized mutations, public snapshot.
// The in-memory state is authoritative; every mutate() persists atomically (tmp + rename) and
// rotates 3 rolling backups (state.json.bak1..3) so a corrupt file can be recovered.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { CONFIG } from './config.js';
import { broadcastState, getOnlineIds, toast } from './events.js';

let state = null;
let chain = Promise.resolve();
let version = 0; // bumped on every mutate; invalidates the publicSnapshot cache
let snapCache = null; // { version, state, base }

const MAX_HISTORY = 50;
const BACKUP_COUNT = 3;

// Sibling modules (owned by other agents) are wired opportunistically so this
// module stays importable on its own.
let deployGetLive = null;
let queueDepthFn = null;
import('./deploy.js')
  .then((m) => {
    if (typeof m?.getLiveInfo === 'function') deployGetLive = m.getLiveInfo;
  })
  .catch(() => {});
import('./merge-queue.js')
  .then((m) => {
    if (typeof m?.queueDepth === 'function') queueDepthFn = m.queueDepth;
  })
  .catch(() => {});

// ---------------------------------------------------------------------------
// Task state machine (central validation)
//   backlog → claimed → submitted → gating → merged | rejected
//   rejected → gating (re-push) | backlog (carry over)
//   any non-merged → backlog (release)
// ---------------------------------------------------------------------------

export const TASK_STATUSES = Object.freeze(['backlog', 'claimed', 'submitted', 'gating', 'rejected', 'merged']);

const TASK_TRANSITIONS = Object.freeze({
  backlog: ['claimed'],
  claimed: ['submitted', 'gating', 'rejected', 'backlog'],
  submitted: ['gating', 'rejected', 'merged', 'backlog'],
  gating: ['merged', 'rejected', 'backlog'],
  rejected: ['gating', 'submitted', 'backlog'],
  merged: [],
});

export function canTransition(from, to) {
  const allowed = TASK_TRANSITIONS[from];
  return Array.isArray(allowed) && allowed.includes(to);
}

/** Append a history entry, keeping only the last 50 per task. */
export function addHistory(task, entry) {
  if (!task || typeof task !== 'object') return null;
  if (!Array.isArray(task.history)) task.history = [];
  const e = { ts: Date.now(), event: 'note', text: '', ...(entry || {}) };
  task.history.push(e);
  if (task.history.length > MAX_HISTORY) task.history.splice(0, task.history.length - MAX_HISTORY);
  return e;
}

/**
 * Validated status change on a task. Returns { ok, from, to } or { ok:false, error }.
 * When moving to `backlog` the claim is cleared (task is back in the pool).
 */
export function transitionTask(task, to, entry = null) {
  if (!task || typeof task !== 'object') return { ok: false, error: 'invalid task' };
  const from = task.status;
  if (!TASK_STATUSES.includes(to)) return { ok: false, error: `unknown task status: ${to}` };
  if (!canTransition(from, to)) return { ok: false, error: `invalid task transition: ${from} → ${to}` };
  task.status = to;
  if (to === 'backlog') {
    task.claimedBy = null;
    task.claimedAt = null;
  }
  if (entry) addHistory(task, entry);
  return { ok: true, from, to };
}

function defaultState() {
  return {
    session: {
      id: 'vibeclass',
      title: 'VibeClass',
      goal: '',
      teacherPin: null, // filled from TEACHER_PIN env, persisted state, or generated on first run
      createdAt: Date.now(),
      sprint: {
        number: 0,
        phase: 'lobby',
        durationSec: CONFIG.sprintDurationSec,
        startedAt: null,
        endsAt: null,
        remainingMs: null,
        autoNext: true,
        aiReview: true,
        breakSec: 20,
        reviewSummary: null,
      },
      lastReview: null,
    },
    students: {},
    tasks: [],
    activity: [],
    kudos: [], // teacher kudos: [{ id, ts, studentId, student, reason, points, sprint }]
    counters: { task: 0, activity: 0, submission: 0, kudos: 0, student: 0 },
  };
}

function isObj(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

// ---------------------------------------------------------------------------
// Clamping / validation helpers (wave 2): every externally-influenced value that
// lands in state or a snapshot is coerced into a sane range so a hand-edited
// state.json, a rogue LLM payload or a bad request can never poison the UI.
// ---------------------------------------------------------------------------

function clampInt(v, min, max, fallback = 0) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function clampStr(v, max, fallback = '') {
  if (typeof v !== 'string') return fallback;
  return v.length > max ? v.slice(0, max) : v;
}

function clampNumOrNull(v, min = -Infinity, max = Infinity) {
  if (v == null) return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.min(max, Math.max(min, n));
}

function clampBool(v, fallback = false) {
  return typeof v === 'boolean' ? v : fallback;
}

const ACTIVITY_LEVELS = new Set(['info', 'good', 'warn', 'bad', 'fun']);
const DIFFICULTIES = new Set(['easy', 'medium', 'hard']);
const MAX_POINTS = 100000;
const MAX_TASK_POINTS = 1000;
const MAX_KUDOS = 100;

/** Normalize a student's badge list: known ids only, deduped, newest last. */
function sanitizeBadges(raw) {
  const out = [];
  const seen = new Set();
  const list = Array.isArray(raw) ? raw : [];
  for (const item of list) {
    const id = typeof item === 'string' ? item : item && typeof item === 'object' ? item.id : null;
    if (typeof id !== 'string' || seen.has(id)) continue;
    if (!BADGES.some((b) => b.id === id)) continue;
    seen.add(id);
    const at = item && typeof item === 'object' ? clampInt(item.at, 0, 4102444800000, 0) : 0;
    const sprint = item && typeof item === 'object' ? clampInt(item.sprint, 0, 100000, 0) : 0;
    // sprint_mvp is earned once per sprint, so keep every distinct (id, sprint).
    if (id === 'sprint_mvp' && out.some((b) => b.id === id && b.sprint === sprint)) continue;
    out.push({ id, at, sprint });
  }
  if (out.length > 32) out.splice(0, out.length - 32);
  return out;
}

export function sanitizeState(st) {
  // --- session / sprint ---
  const session = st.session;
  session.title = clampStr(session.title, 80, 'VibeClass') || 'VibeClass';
  session.goal = clampStr(session.goal, 2000, '');
  session.createdAt = clampInt(session.createdAt, 0, 4102444800000, Date.now());
  const sp = session.sprint;
  sp.number = clampInt(sp.number, 0, 100000, 0);
  sp.durationSec = clampInt(sp.durationSec, 10, 7200, 600);
  sp.breakSec = clampInt(sp.breakSec, 0, 600, 20);
  sp.startedAt = clampNumOrNull(sp.startedAt, 0);
  sp.endsAt = clampNumOrNull(sp.endsAt, 0);
  sp.remainingMs = clampNumOrNull(sp.remainingMs, 0);
  sp.autoNext = clampBool(sp.autoNext, true);
  sp.aiReview = clampBool(sp.aiReview, true);
  const validPhases = new Set(['lobby', 'sprint', 'freeze', 'review', 'between']);
  if (!validPhases.has(sp.phase)) sp.phase = 'lobby';
  if (sp.reviewSummary != null && !isObj(sp.reviewSummary)) sp.reviewSummary = null;
  if (isObj(sp.reviewSummary)) {
    const rs = sp.reviewSummary;
    rs.summary = clampStr(rs.summary, 2000, '');
    rs.kudos = (Array.isArray(rs.kudos) ? rs.kudos : [])
      .filter((k) => k && typeof k === 'object')
      .slice(0, 12)
      .map((k) => ({ student: clampStr(k.student ?? k.name, 60, ''), reason: clampStr(k.reason, 240, ''), ...(k.source ? { source: clampStr(k.source, 20, '') } : {}) }));
    rs.tips = (Array.isArray(rs.tips) ? rs.tips : []).slice(0, 12).map((t) => clampStr(t, 300, '')).filter(Boolean);
    rs.at = clampInt(rs.at, 0, 4102444800000, 0);
    rs.sprint = clampInt(rs.sprint, 0, 100000, 0);
  }
  if (session.lastReview != null && !isObj(session.lastReview)) session.lastReview = null;

  // --- counters ---
  st.counters.task = clampInt(st.counters.task, 0, 1000000, 0);
  st.counters.activity = clampInt(st.counters.activity, 0, 100000000, 0);
  st.counters.submission = clampInt(st.counters.submission, 0, 100000000, 0);
  st.counters.kudos = clampInt(st.counters.kudos, 0, 1000000, 0);
  st.counters.student = clampInt(st.counters.student, 0, 1000000, 0);

  // --- students ---
  const validIds = new Set();
  const validColors = /^#[0-9a-fA-F]{3,8}$/;
  for (const [tok, s] of Object.entries(st.students)) {
    if (!isObj(s)) {
      delete st.students[tok];
      continue;
    }
    s.id = clampStr(s.id, 24, '').trim();
    if (!s.id) {
      delete st.students[tok];
      continue;
    }
    s.name = clampStr(s.name, 40, 'Student').trim() || 'Student';
    s.color = validColors.test(String(s.color || '')) ? String(s.color) : '#ff7a1a';
    s.joinedAt = clampInt(s.joinedAt, 0, 4102444800000, 0);
    s.points = clampInt(s.points, 0, MAX_POINTS, 0);
    s.completed = clampInt(s.completed, 0, 100000, 0);
    s.helpers = clampInt(s.helpers, 0, 100000, 0);
    s.badges = sanitizeBadges(s.badges);
    validIds.add(s.id);
  }

  // --- tasks ---
  const validStatuses = new Set(TASK_STATUSES);
  for (const t of st.tasks) {
    if (!isObj(t)) continue;
    if (!Array.isArray(t.history)) t.history = [];
    if (t.history.length > MAX_HISTORY) t.history.splice(0, t.history.length - MAX_HISTORY);
    if (!Array.isArray(t.acceptance)) t.acceptance = [];
    t.acceptance = t.acceptance.slice(0, 20).map((a) => clampStr(a, 240, '')).filter(Boolean);
    if (!Array.isArray(t.allowedFiles)) t.allowedFiles = [];
    t.allowedFiles = t.allowedFiles.slice(0, 24).map((f) => clampStr(f, 160, '')).filter(Boolean);
    t.title = clampStr(t.title, 140, `Task ${t.id || ''}`).trim() || `Task ${t.id || ''}`;
    if (typeof t.description !== 'string') t.description = '';
    if (t.description.length > 4000) t.description = t.description.slice(0, 4000);
    t.points = clampInt(t.points, 1, MAX_TASK_POINTS, 20);
    if (!DIFFICULTIES.has(t.difficulty)) t.difficulty = 'medium';
    if (!validStatuses.has(t.status)) t.status = 'backlog';
    if (t.claimedBy != null && typeof t.claimedBy === 'string' && !validIds.has(t.claimedBy)) {
      // Owner vanished (kicked/removed): return the task to the pool. Clear the
      // submission too (item 188) — otherwise the next claimer inherits the gone
      // student's sha/verdict exactly like the freeze-cleanup leak fixed in item 178.
      if (t.status !== 'merged') {
        t.status = 'backlog';
        t.claimedBy = null;
        t.claimedAt = null;
        if (t.submission != null) {
          t.submission = null;
          addHistory(t, { event: 'released', text: 'Released (owner no longer in session)' });
        }
      }
    }
    t.claimedAt = clampNumOrNull(t.claimedAt, 0);
  }

  // --- kudos ---
  const kudos = [];
  for (const k of Array.isArray(st.kudos) ? st.kudos : []) {
    if (!isObj(k)) continue;
    const studentId = clampStr(k.studentId, 24, '');
    if (!studentId) continue;
    kudos.push({
      id: clampInt(k.id, 0, 100000000, 0),
      ts: clampInt(k.ts, 0, 4102444800000, 0),
      studentId,
      student: clampStr(k.student, 40, ''),
      reason: clampStr(k.reason, 140, ''),
      points: clampInt(k.points, 0, 50, 0),
      sprint: clampInt(k.sprint, 0, 100000, 0),
    });
  }
  st.kudos = kudos.slice(-MAX_KUDOS);

  // --- activity: cap text, known level/type only, last 300 kept ---
  const activity = [];
  for (const a of Array.isArray(st.activity) ? st.activity : []) {
    if (!isObj(a)) continue;
    activity.push({
      id: clampInt(a.id, 0, 100000000, 0),
      ts: clampInt(a.ts, 0, 4102444800000, 0),
      type: clampStr(typeof a.type === 'string' ? a.type : 'system', 24, 'system') || 'system',
      text: clampStr(a.text, 500, ''),
      student: a.student == null ? null : clampStr(String(a.student), 40, ''),
      taskId: a.taskId == null ? null : clampInt(a.taskId, 0, 1000000, null),
      level: ACTIVITY_LEVELS.has(a.level) ? a.level : 'info',
    });
  }
  if (activity.length > 300) activity.splice(0, activity.length - 300);
  st.activity = activity;

  return st;
}

function mergeState(def, loaded) {
  const out = { ...def, ...(isObj(loaded) ? loaded : {}) };
  out.session = { ...def.session, ...(isObj(loaded?.session) ? loaded.session : {}) };
  out.session.sprint = {
    ...def.session.sprint,
    ...(isObj(loaded?.session?.sprint) ? loaded.session.sprint : {}),
  };
  if (out.session.lastReview === undefined) out.session.lastReview = null;
  out.counters = { ...def.counters, ...(isObj(loaded?.counters) ? loaded.counters : {}) };
  if (!isObj(out.students)) out.students = {};
  if (!Array.isArray(out.tasks)) out.tasks = [];
  if (!Array.isArray(out.activity)) out.activity = [];
  if (!Array.isArray(out.kudos)) out.kudos = [];
  // Drop null holes from hand-edited arrays.
  out.tasks = out.tasks.filter((t) => isObj(t));
  out.activity = out.activity.filter((a) => isObj(a));

  out.counters.task = Math.max(
    Number(out.counters.task) || 0,
    ...out.tasks.map((t) => Number(t?.id) || 0),
    0
  );
  out.counters.activity = Math.max(
    Number(out.counters.activity) || 0,
    ...out.activity.map((a) => Number(a?.id) || 0),
    0
  );
  out.counters.kudos = Math.max(Number(out.counters.kudos) || 0, ...out.kudos.map((k) => Number(k?.id) || 0), 0);
  out.counters.submission = Number(out.counters.submission) || 0;
  // Student ids must never be recycled: a kicked student's merged tasks keep their
  // claimedBy id, so a reused id would inherit that history on /api/students/:id and export.
  out.counters.student = Math.max(
    Number(out.counters.student) || 0,
    ...Object.values(out.students).map((s) => Number(String(s?.id || '').replace(/^s/i, '')) || 0),
    0
  );

  return sanitizeState(out);
}

// ---------------------------------------------------------------------------
// Persistence: atomic write + rolling backups
// ---------------------------------------------------------------------------

async function rotateBackups() {
  try {
    if (!fs.existsSync(CONFIG.stateFile)) return;
    const bak = (n) => `${CONFIG.stateFile}.bak${n}`;
    try {
      await fsp.rm(bak(BACKUP_COUNT), { force: true });
    } catch {}
    for (let i = BACKUP_COUNT - 1; i >= 1; i -= 1) {
      try {
        await fsp.rename(bak(i), bak(i + 1));
      } catch {}
    }
    try {
      await fsp.copyFile(CONFIG.stateFile, bak(1));
    } catch {}
  } catch {}
}

async function persist({ backup = true } = {}) {
  if (!state) return;
  const tmp = `${CONFIG.stateFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const json = JSON.stringify(state, null, 2);
  try {
    await fsp.writeFile(tmp, json, 'utf8');
    if (backup) await rotateBackups();
    await fsp.rename(tmp, CONFIG.stateFile);
  } catch (err) {
    // Drop the orphaned *.tmp when the rename (e.g. state.json locked by a backup tool) fails (item 169).
    try { await fsp.rm(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

/** Distinct result for a state file that exists but could not be read (locked/permission). */
export const STATE_READ_ERROR = Symbol('STATE_READ_ERROR');

/** Read + parse a JSON state file: object on success, undefined when missing, null when corrupt, STATE_READ_ERROR when unreadable. */
async function readStateFile(file) {
  let raw;
  try {
    raw = await fsp.readFile(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return undefined;
    return STATE_READ_ERROR;
  }
  try {
    const obj = JSON.parse(raw);
    if (!isObj(obj)) return null;
    return obj;
  } catch {
    return null;
  }
}

/** Worktree dirs created per helper run / repo seed, e.g. helper-3-<ts>-<hex> or seed-<pid>-<hex>. */
const WORK_TMP_RE = /^(?:helper|seed)-/;

/**
 * Delete stale helper-* / seed-* worktree directories left behind by crashed runs.
 * Only directories matching WORK_TMP_RE whose mtime is older than maxAgeMs are removed.
 * Never throws — a locked/vanished dir is simply left for the next boot.
 */
export async function pruneStaleWorkDirs({ dir = CONFIG.workDir, maxAgeMs = 60 * 60 * 1000, now = Date.now() } = {}) {
  const removed = [];
  let kept = 0;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return { removed, kept, scanned: 0 };
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !WORK_TMP_RE.test(entry.name)) continue;
    const full = path.join(dir, entry.name);
    try {
      const st = await fsp.stat(full);
      if (now - st.mtimeMs > maxAgeMs) {
        await fsp.rm(full, { recursive: true, force: true });
        removed.push(entry.name);
      } else {
        kept += 1;
      }
    } catch {
      // Raced with another cleanup or the dir is locked (e.g. git on Windows) — retry next boot.
    }
  }
  return { removed, kept, scanned: entries.length };
}

export async function initStore() {
  await fsp.mkdir(CONFIG.dataDir, { recursive: true });
  await fsp.mkdir(path.join(CONFIG.dataDir, 'git'), { recursive: true });
  await fsp.mkdir(CONFIG.liveRoot, { recursive: true });
  await fsp.mkdir(CONFIG.workDir, { recursive: true });
  // Reclaim disk from helper-* / seed-* worktrees leaked by crashed runs (item 144).
  try {
    const pruned = await pruneStaleWorkDirs();
    if (pruned.removed.length) {
      try { console.warn(`[state] pruned ${pruned.removed.length} stale work dir(s): ${pruned.removed.join(', ')}`); } catch {}
    }
  } catch {}

  let loaded = null;
  let recoveredFromBackup = false;
  let main = await readStateFile(CONFIG.stateFile);
  if (main === STATE_READ_ERROR) {
    // A transient lock/permission error is NOT corruption: retry instead of quarantining
    // a healthy state.json and restoring an older backup (item 213).
    for (let attempt = 0; attempt < 3 && main === STATE_READ_ERROR; attempt += 1) {
      await new Promise((r) => setTimeout(r, 100 * (attempt + 1)));
      main = await readStateFile(CONFIG.stateFile);
    }
    if (main === STATE_READ_ERROR) {
      try {
        console.error(`[state] state.json could not be read after retries — refusing to quarantine it (${CONFIG.stateFile})`);
      } catch {}
      const err = new Error('state.json is unreadable (locked or permission denied)');
      err.code = 'STATE_READ_FAILED';
      throw err;
    }
  }
  if (main && typeof main === 'object') {
    loaded = main;
  } else if (main === null) {
    // Corrupt state.json — quarantine it and try the rolling backups (newest first).
    try {
      await fsp.rename(CONFIG.stateFile, `${CONFIG.stateFile}.bad.${Date.now()}`);
    } catch {}
    for (let i = 1; i <= BACKUP_COUNT; i += 1) {
      const b = await readStateFile(`${CONFIG.stateFile}.bak${i}`);
      if (b === STATE_READ_ERROR) continue;
      if (b && typeof b === 'object') {
        loaded = b;
        recoveredFromBackup = true;
        try {
          console.warn(`[state] state.json was corrupt — recovered from backup .bak${i}`);
        } catch {}
        break;
      }
    }
    if (!loaded) {
      try {
        console.warn('[state] state.json was corrupt and no usable backup exists — starting with a fresh state');
      } catch {}
    }
  }

  state = mergeState(defaultState(), loaded);

  // --- Teacher PIN: env override > persisted value > random 6-digit generated on first run.
  const envPin = CONFIG.teacherPin ? String(CONFIG.teacherPin).trim() : '';
  if (envPin) {
    state.session.teacherPin = envPin;
    state.session._pinSource = 'env';
    delete state.session._pinGenerated;
  } else if (!state.session.teacherPin || typeof state.session.teacherPin !== 'string') {
    const pin = String(crypto.randomInt(100000, 1000000));
    state.session.teacherPin = pin;
    state.session._pinGenerated = true;
    state.session._pinSource = 'generated';
    try {
      await fsp.writeFile(path.join(CONFIG.dataDir, 'pin.txt'), `${pin}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {}
  } else {
    state.session._pinSource = 'state';
    delete state.session._pinGenerated;
  }

  version += 1;
  snapCache = null;
  try {
    await persist({ backup: !recoveredFromBackup && main !== null });
  } catch (err) {
    try {
      console.error('[state] initial persist failed:', err && err.message ? err.message : err);
    } catch {}
  }
}

export function getState() {
  if (!state) throw new Error('Store not initialized — call initStore() first');
  return state;
}

export function getStateVersion() {
  return version;
}

/**
 * Invalidate the cached public snapshot after a synchronous mutation of the live
 * state object (e.g. pause/resume/extend adjust sprint fields before the queued
 * mutate() persists them). Callers still call mutate(() => {}) to persist.
 */
export function invalidateSnapshot() {
  version += 1;
  snapCache = null;
}

/** Enforce collection caps regardless of which module pushed the entries. */
function trimCollections(st) {
  if (!st) return;
  if (Array.isArray(st.activity) && st.activity.length > 300) {
    st.activity.splice(0, st.activity.length - 300);
  }
  if (Array.isArray(st.tasks)) {
    for (const t of st.tasks) {
      if (t && Array.isArray(t.history) && t.history.length > MAX_HISTORY) {
        t.history.splice(0, t.history.length - MAX_HISTORY);
      }
    }
  }
}

export function mutate(fn) {
  const run = chain.then(async () => {
    if (!state) throw new Error('Store not initialized — call initStore() first');
    let result;
    let awarded = [];
    try {
      result = await fn(state);
      // Achievement engine (wave 2): every successful mutation reconciles badges so a
      // merge, a helper summon, a teacher kudos or a retry-merges all award instantly.
      try {
        awarded = reconcileBadges(state);
      } catch {}
    } finally {
      // Invalidate the snapshot cache even if fn threw mid-mutation.
      try {
        trimCollections(state);
      } catch {}
      version += 1;
      snapCache = null;
    }
    try {
      await persist();
    } catch (err) {
      try {
        console.error('[state] persist failed:', err && err.message ? err.message : err);
      } catch {}
    }
    try {
      if (awarded && awarded.length) announceBadges(awarded);
    } catch {}
    try {
      broadcastState();
    } catch {}
    return result;
  });
  chain = run.then(
    () => {},
    () => {}
  );
  return run;
}

/** Wait for pending mutations and write the latest state (used on graceful shutdown). */
export async function flushState() {
  try {
    await chain.catch(() => {});
  } catch {}
  try {
    if (state) await persist({ backup: false });
  } catch {}
}

export function addActivity(stateArg, { type = 'system', text = '', student = null, taskId = null, level = 'info' } = {}) {
  const st = stateArg || state;
  if (!st) throw new Error('Store not initialized');
  if (!st.counters) st.counters = { task: 0, activity: 0, submission: 0 };
  const entry = {
    id: ++st.counters.activity,
    ts: Date.now(),
    type: clampStr(typeof type === 'string' ? type : 'system', 24, 'system') || 'system',
    text: clampStr(String(text == null ? '' : text), 500, ''),
    student: student == null ? null : clampStr(String(student), 40, ''),
    taskId: taskId == null ? null : taskId,
    level: ACTIVITY_LEVELS.has(level) ? level : 'info',
  };
  st.activity.push(entry);
  if (st.activity.length > 300) st.activity.splice(0, st.activity.length - 300);
  return entry;
}

// ---------------------------------------------------------------------------
// Achievement badges (wave 2)
//   - computed from real work (merged tasks, gate attempts, helpers, points)
//   - stored on the student record: student.badges = [{ id, at, sprint }]
//   - awarded inside mutate() so merges/kudos/helpers award immediately + toast
//   - exposed in publicSnapshot() (students, leaderboard, badgeCatalog)
// ---------------------------------------------------------------------------

export const BADGES = Object.freeze([
  { id: 'first_merge', label: 'First Merge', emoji: '🚀', description: 'Merge your first task into the class app' },
  { id: 'hat_trick', label: 'Hat Trick', emoji: '🎩', description: 'Merge 3 tasks' },
  { id: 'centurion', label: 'Centurion', emoji: '💯', description: 'Reach 100 points' },
  { id: 'speed_demon', label: 'Speed Demon', emoji: '⚡', description: 'Claim a task and get it merged within 5 minutes' },
  { id: 'clean_gate', label: 'Clean Gate', emoji: '✨', description: 'Pass the gate on the first try with every check green' },
  { id: 'bounce_back', label: 'Bounce Back', emoji: '💪', description: 'Get a task merged after a rejection' },
  { id: 'streak', label: 'On Fire', emoji: '🔥', description: 'Merge 2 tasks in the same sprint' },
  { id: 'helper_squad', label: 'Helper Squad', emoji: '🤖', description: 'Summon the AI helper twice' },
  { id: 'sprint_mvp', label: 'Sprint MVP', emoji: '🏆', description: 'Top scorer of a sprint' },
]);

const BADGE_CATALOG = BADGES.map((b) => ({ id: b.id, label: b.label, emoji: b.emoji, description: b.description }));
const SPEED_DEMON_MS = 5 * 60 * 1000;

export function badgeById(id) {
  return BADGES.find((b) => b.id === id) || null;
}

/** Merged tasks owned by a student, each with the ts of its last `merged` history entry. */
function mergedTasksOf(stateArg, studentId) {
  const out = [];
  for (const t of stateArg.tasks || []) {
    if (!t || t.status !== 'merged' || t.claimedBy !== studentId) continue;
    let mergedTs = 0;
    for (const h of Array.isArray(t.history) ? t.history : []) {
      if (h && h.event === 'merged') mergedTs = Math.max(mergedTs, Number(h.ts) || 0);
    }
    out.push({ task: t, mergedTs });
  }
  return out;
}

/** Badge ids a student has genuinely earned right now (pure, no side effects). */
export function evaluateBadges(stateArg, st) {
  const earned = new Set();
  if (!stateArg || !isObj(st)) return earned;
  const merged = mergedTasksOf(stateArg, st.id);
  const points = Math.max(0, Math.round(Number(st.points) || 0));
  const helpers = Math.max(0, Math.round(Number(st.helpers) || 0));
  if (merged.length >= 1) earned.add('first_merge');
  if (merged.length >= 3) earned.add('hat_trick');
  if (points >= 100) earned.add('centurion');
  if (helpers >= 2) earned.add('helper_squad');
  const sp = stateArg.session?.sprint || {};
  const sprintStart = Number(sp.startedAt) || 0;
  let mergesThisSprint = 0;
  for (const { task, mergedTs } of merged) {
    if (sprintStart && mergedTs >= sprintStart) mergesThisSprint += 1;
    const claimedAt = Number(task.claimedAt) || 0;
    if (claimedAt > 0 && mergedTs > 0 && mergedTs - claimedAt <= SPEED_DEMON_MS) earned.add('speed_demon');
    const sub = isObj(task.submission) ? task.submission : null;
    if (!sub) continue;
    const checks = Array.isArray(sub.checks) ? sub.checks : [];
    const allOk = checks.length > 0 && checks.every((c) => c && c.ok === true);
    const reviewRejected = isObj(sub.review) && String(sub.review.decision || '').toLowerCase() === 'reject';
    if (Number(sub.attempt) === 1 && allOk && !reviewRejected) earned.add('clean_gate');
    if ((Number(sub.attempt) || 0) >= 2) earned.add('bounce_back');
  }
  if (mergesThisSprint >= 2) earned.add('streak');
  return earned;
}

/** Unearned badges with numeric progress, nearest first (for /api/me + profile). */
export function badgeProgress(stateArg, st) {
  let earned = new Set();
  try {
    earned = evaluateBadges(stateArg, st);
  } catch {}
  const merged = mergedTasksOf(stateArg, st.id);
  const sp = stateArg?.session?.sprint || {};
  const sprintStart = Number(sp.startedAt) || 0;
  const mergesThisSprint = sprintStart ? merged.filter((m) => m.mergedTs >= sprintStart).length : 0;
  const metrics = {
    first_merge: [merged.length, 1],
    hat_trick: [merged.length, 3],
    centurion: [Math.max(0, Math.round(Number(st.points) || 0)), 100],
    helper_squad: [Math.max(0, Math.round(Number(st.helpers) || 0)), 2],
    streak: [mergesThisSprint, 2],
  };
  const out = [];
  for (const b of BADGES) {
    if (earned.has(b.id)) continue;
    const m = metrics[b.id];
    if (!m) continue;
    const current = Math.max(0, Math.min(m[1], m[0]));
    out.push({
      id: b.id,
      label: b.label,
      emoji: b.emoji,
      description: b.description,
      current,
      target: m[1],
      ratio: current / m[1],
    });
  }
  out.sort((a, b) => b.ratio - a.ratio || a.id.localeCompare(b.id));
  return out;
}

/**
 * Award any newly-earned badges to every student. Runs inside mutate() right after
 * the mutation so it persists in the same write. Returns the awards for toasting.
 */
function reconcileBadges(stateArg) {
  const awarded = [];
  if (!stateArg || !isObj(stateArg.students)) return awarded;
  const now = Date.now();
  const sprintNumber = clampInt(stateArg.session?.sprint?.number, 0, 100000, 0);
  for (const s of Object.values(stateArg.students)) {
    if (!isObj(s)) continue;
    if (!Array.isArray(s.badges)) s.badges = [];
    const have = new Set(s.badges.map((b) => (isObj(b) ? b.id : b)).filter((id) => typeof id === 'string'));
    let earned;
    try {
      earned = evaluateBadges(stateArg, s);
    } catch {
      continue;
    }
    for (const b of BADGES) {
      if (!earned.has(b.id) || have.has(b.id)) continue;
      s.badges.push({ id: b.id, at: now, sprint: sprintNumber });
      have.add(b.id);
      awarded.push({ studentId: s.id, studentName: s.name, badge: b });
      addActivity(stateArg, {
        type: 'system',
        text: `${b.emoji} ${s.name} earned the "${b.label}" badge — ${b.description}`,
        student: s.name,
        level: 'fun',
      });
    }
    if (s.badges.length > 32) s.badges.splice(0, s.badges.length - 32);
  }
  return awarded;
}

/** Broadcast a celebratory toast per new badge (capped so a big sweep never spams). */
function announceBadges(awarded) {
  for (const a of awarded.slice(0, 6)) {
    toast(`${a.badge.emoji} ${a.studentName} earned "${a.badge.label}"! ${a.badge.description}`, 'fun', {
      student: a.studentName,
      badge: a.badge.id,
      celebration: true,
    });
  }
}

/** Public read of the badge catalog + a student's badges/progress (routes helpers). */
export function badgeSummary(stateArg, st) {
  let earned = [];
  let progress = [];
  try {
    earned = (Array.isArray(st.badges) ? st.badges : []).map((b) => (isObj(b) ? { id: b.id, at: Number(b.at) || 0, sprint: Number(b.sprint) || 0 } : { id: String(b), at: 0, sprint: 0 })).filter((b) => badgeById(b.id));
    progress = badgeProgress(stateArg, st);
  } catch {}
  return { badges: earned, badgeProgress: progress, badgeCatalog: BADGE_CATALOG };
}

export function slugify(text) {
  const s = String(text == null ? '' : text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');
  return s || 'task';
}

export function makeTask(stateArg, fields = {}) {
  const st = stateArg || state;
  if (!st) throw new Error('Store not initialized');
  const id = ++st.counters.task;
  const slug = slugify(fields.slug || fields.title || `task-${id}`);
  const branchStems = new Set(st.tasks.map((t) => String(t.branch || '')));
  let branch = `task-${id}-${slug}`;
  let n = 2;
  while (branchStems.has(branch)) {
    branch = `task-${id}-${slug}-${n}`;
    n += 1;
  }
  const difficulty = ['easy', 'medium', 'hard'].includes(fields.difficulty) ? fields.difficulty : 'medium';
  const pts = Number(fields.points);
  const rawPoints = Number.isFinite(pts) && pts > 0 ? Math.round(pts) : difficulty === 'easy' ? 10 : difficulty === 'hard' ? 30 : 20;
  const points = clampInt(rawPoints, 1, MAX_TASK_POINTS, 20);
  const allowedFiles =
    Array.isArray(fields.allowedFiles) && fields.allowedFiles.length
      ? fields.allowedFiles.slice(0, 24).map((f) => clampStr(f, 160, '')).filter(Boolean)
      : [`src/features/${slug}*.js`, `src/features/${slug}*.css`, `test/${slug}*.test.mjs`];
  const acceptance = Array.isArray(fields.acceptance)
    ? fields.acceptance.slice(0, 20).map((a) => clampStr(a, 240, '')).filter(Boolean)
    : [];
  const task = {
    id,
    sprint: Number.isFinite(Number(fields.sprint)) ? Math.max(0, Math.round(Number(fields.sprint))) : st.session.sprint.number || 1,
    title: clampStr(String(fields.title || `Task ${id}`), 140) || `Task ${id}`,
    description: clampStr(String(fields.description || ''), 4000, ''),
    acceptance,
    allowedFiles: allowedFiles.length ? allowedFiles : [`src/features/${slug}*.js`, `test/${slug}*.test.mjs`],
    points,
    difficulty,
    status: 'backlog',
    claimedBy: null,
    claimedAt: null,
    branch,
    submission: null,
    mergedSha: null,
    createdBy: fields.createdBy || 'teacher',
    history: [
      {
        ts: Date.now(),
        event: 'created',
        text: String(fields.createdText || `Created by ${fields.createdBy || 'teacher'}`),
      },
    ],
  };
  st.tasks.push(task);
  return task;
}

function readLiveFallback() {
  try {
    const raw = fs.readFileSync(path.join(CONFIG.liveRoot, 'current.json'), 'utf8');
    const p = JSON.parse(raw);
    if (p && p.sha) return { sha: p.sha, deployedAt: Number(p.deployedAt) || 0, url: `/live/?v=${p.sha}` };
  } catch {}
  return { sha: null, deployedAt: 0, url: '/live/' };
}

function liveInfo() {
  try {
    if (deployGetLive) {
      const info = deployGetLive();
      if (info && typeof info === 'object') {
        if (!info.url) info.url = info.sha ? `/live/?v=${info.sha}` : '/live/';
        return info;
      }
    }
  } catch {}
  return readLiveFallback();
}

function emptySnapshot() {
  return {
    session: defaultState().session,
    students: [],
    tasks: [],
    leaderboard: [],
    activity: [],
    serverNow: Date.now(),
    live: { sha: null, deployedAt: 0, url: '/live/' },
    queue: 0,
    kudos: [],
    badgeCatalog: BADGE_CATALOG,
  };
}

/** Expensive part of the snapshot (deep clones), cached per mutate version. */
function buildSnapshotBase(st) {
  let session;
  try {
    session = structuredClone(st.session);
  } catch {
    session = JSON.parse(JSON.stringify(st.session));
  }
  // Never expose secrets in public snapshots.
  delete session.teacherPin;
  delete session._teacherToken;
  delete session._pinGenerated;
  delete session._pinSource;
  if (!isObj(session.sprint)) session.sprint = {};

  const activeByStudent = new Map();
  for (const t of st.tasks) {
    if (!t || !t.claimedBy) continue;
    if (['claimed', 'submitted', 'gating', 'rejected'].includes(t.status)) {
      activeByStudent.set(t.claimedBy, t);
    }
  }

  const students = Object.values(st.students || {})
    .filter((s) => isObj(s))
    .map((s) => {
      const badges = (Array.isArray(s.badges) ? s.badges : [])
        .filter((b) => isObj(b) && typeof b.id === 'string')
        .map((b) => ({ id: b.id, at: clampInt(b.at, 0, 4102444800000, 0), sprint: clampInt(b.sprint, 0, 100000, 0) }));
      return {
        id: String(s.id),
        name: clampStr(s.name, 40, 'Student'),
        color: clampStr(s.color, 16, '#ff7a1a'),
        points: clampInt(s.points, 0, MAX_POINTS, 0),
        completed: clampInt(s.completed, 0, 100000, 0),
        helpers: clampInt(s.helpers, 0, 100000, 0),
        badges,
        badgeCount: badges.length,
      };
    });

  // Tie-aware competition ranking (item 145): equal points AND equal completed share a rank
  // (1, 1, 3, …). Name order still breaks ties for display order only.
  let prevRankKey = null;
  let prevRank = 0;
  const leaderboard = students
    .slice()
    .sort(
      (a, b) =>
        b.points - a.points ||
        b.completed - a.completed ||
        String(a.name).localeCompare(String(b.name))
    )
    .map((s, i) => {
      const t = activeByStudent.get(s.id) || null;
      const rankKey = `${s.points}:${s.completed}`;
      const rank = rankKey === prevRankKey ? prevRank : i + 1;
      prevRankKey = rankKey;
      prevRank = rank;
      return {
        rank,
        id: s.id,
        name: s.name,
        color: s.color,
        points: s.points,
        completed: s.completed,
        badges: s.badges,
        badgeCount: s.badgeCount,
        taskId: t ? t.id : null,
        taskTitle: t ? t.title : null,
      };
    });

  let tasks;
  let activity;
  try {
    tasks = structuredClone(st.tasks);
    activity = structuredClone(st.activity.slice(-80));
  } catch {
    tasks = JSON.parse(JSON.stringify(st.tasks));
    activity = JSON.parse(JSON.stringify(st.activity.slice(-80)));
  }

  // Keep broadcasts compact: per-task history stays server-side (item 92).
  for (const t of tasks) {
    if (t && typeof t === 'object' && 'history' in t) delete t.history;
  }

  let kudos = [];
  try {
    kudos = structuredClone((Array.isArray(st.kudos) ? st.kudos : []).slice(-12));
  } catch {
    kudos = JSON.parse(JSON.stringify((Array.isArray(st.kudos) ? st.kudos : []).slice(-12)));
  }

  return { session, students, leaderboard, tasks, activity, kudos };
}

export function publicSnapshot() {
  const st = state;
  if (!st) return emptySnapshot();
  const now = Date.now();

  let base = snapCache && snapCache.version === version && snapCache.state === st ? snapCache.base : null;
  if (!base) {
    base = buildSnapshotBase(st);
    snapCache = { version, state: st, base };
  }

  const session = { ...base.session, sprint: { ...base.session.sprint } };
  const sp = session.sprint;
  if (sp.remainingMs != null && Number.isFinite(Number(sp.remainingMs))) {
    sp.remainingMs = Math.max(0, Number(sp.remainingMs)); // paused: stored remaining
  } else if ((sp.phase === 'sprint' || sp.phase === 'freeze' || sp.phase === 'between') && sp.endsAt) {
    sp.remainingMs = Math.max(0, Number(sp.endsAt) - now);
  } else {
    sp.remainingMs = null;
  }
  session.sprint = sp;

  let online = new Set();
  try {
    online = getOnlineIds() || new Set();
  } catch {}

  const students = base.students.map((s) => ({ ...s, online: online.has(s.id) }));

  let queue = 0;
  try {
    queue = queueDepthFn ? Number(queueDepthFn()) || 0 : 0;
  } catch {}

  return {
    session,
    students,
    tasks: base.tasks,
    leaderboard: base.leaderboard,
    activity: base.activity,
    serverNow: now,
    live: liveInfo(),
    queue,
    kudos: base.kudos || [],
    badgeCatalog: BADGE_CATALOG,
  };
}
