// VibeClass — single source of truth (data/state.json), serialized mutations, public snapshot.
// The in-memory state is authoritative; every mutate() persists atomically (tmp + rename) and
// rotates 3 rolling backups (state.json.bak1..3) so a corrupt file can be recovered.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { CONFIG } from './config.js';
import { broadcastState, getOnlineIds } from './events.js';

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
    counters: { task: 0, activity: 0, submission: 0 },
  };
}

function isObj(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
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
  out.counters.submission = Number(out.counters.submission) || 0;

  const validPhases = new Set(['lobby', 'sprint', 'freeze', 'review', 'between']);
  if (!validPhases.has(out.session.sprint.phase)) out.session.sprint.phase = 'lobby';

  for (const t of out.tasks) {
    if (!t || typeof t !== 'object') continue;
    if (!Array.isArray(t.history)) t.history = [];
    if (t.history.length > MAX_HISTORY) t.history.splice(0, t.history.length - MAX_HISTORY);
    if (!Array.isArray(t.acceptance)) t.acceptance = [];
    if (!Array.isArray(t.allowedFiles)) t.allowedFiles = [];
  }
  for (const st of Object.values(out.students)) {
    if (!isObj(st)) continue;
    st.points = Number(st.points) || 0;
    st.completed = Number(st.completed) || 0;
    st.helpers = Number(st.helpers) || 0;
  }
  return out;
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
  await fsp.writeFile(tmp, json, 'utf8');
  if (backup) await rotateBackups();
  await fsp.rename(tmp, CONFIG.stateFile);
}

/** Read + parse a JSON state file: object on success, undefined when missing, null when corrupt. */
async function readStateFile(file) {
  let raw;
  try {
    raw = await fsp.readFile(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return undefined;
    return null;
  }
  try {
    const obj = JSON.parse(raw);
    if (!isObj(obj)) return null;
    return obj;
  } catch {
    return null;
  }
}

export async function initStore() {
  await fsp.mkdir(CONFIG.dataDir, { recursive: true });
  await fsp.mkdir(path.join(CONFIG.dataDir, 'git'), { recursive: true });
  await fsp.mkdir(CONFIG.liveRoot, { recursive: true });
  await fsp.mkdir(CONFIG.workDir, { recursive: true });

  let loaded = null;
  let recoveredFromBackup = false;
  const main = await readStateFile(CONFIG.stateFile);
  if (main && typeof main === 'object') {
    loaded = main;
  } else if (main === null) {
    // Corrupt state.json — quarantine it and try the rolling backups (newest first).
    try {
      await fsp.rename(CONFIG.stateFile, `${CONFIG.stateFile}.bad.${Date.now()}`);
    } catch {}
    for (let i = 1; i <= BACKUP_COUNT; i += 1) {
      const b = await readStateFile(`${CONFIG.stateFile}.bak${i}`);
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
    try {
      result = await fn(state);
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
    type,
    text: String(text == null ? '' : text),
    student: student == null ? null : String(student),
    taskId: taskId == null ? null : taskId,
    level,
  };
  st.activity.push(entry);
  if (st.activity.length > 300) st.activity.splice(0, st.activity.length - 300);
  return entry;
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
  const points = Number.isFinite(pts) && pts > 0 ? Math.round(pts) : difficulty === 'easy' ? 10 : difficulty === 'hard' ? 30 : 20;
  const allowedFiles =
    Array.isArray(fields.allowedFiles) && fields.allowedFiles.length
      ? fields.allowedFiles.map(String)
      : [`src/features/${slug}*.js`, `src/features/${slug}*.css`, `test/${slug}*.test.mjs`];
  const task = {
    id,
    sprint: Number.isFinite(Number(fields.sprint)) ? Number(fields.sprint) : st.session.sprint.number || 1,
    title: String(fields.title || `Task ${id}`).slice(0, 140),
    description: String(fields.description || ''),
    acceptance: Array.isArray(fields.acceptance) ? fields.acceptance.map(String) : [],
    allowedFiles,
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
    .map((s) => ({
      id: s.id,
      name: s.name,
      color: s.color,
      points: Number(s.points) || 0,
      completed: Number(s.completed) || 0,
      helpers: Number(s.helpers) || 0,
    }));

  const leaderboard = students
    .slice()
    .sort(
      (a, b) =>
        b.points - a.points ||
        b.completed - a.completed ||
        String(a.name).localeCompare(String(b.name))
    )
    .map((s) => {
      const t = activeByStudent.get(s.id) || null;
      return {
        id: s.id,
        name: s.name,
        color: s.color,
        points: s.points,
        completed: s.completed,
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

  return { session, students, leaderboard, tasks, activity };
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
  };
}
