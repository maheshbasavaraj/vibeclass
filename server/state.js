// VibeClass — single source of truth (data/state.json), serialized mutations, public snapshot.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { CONFIG } from './config.js';
import { broadcastState, getOnlineIds } from './events.js';

let state = null;
let chain = Promise.resolve();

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

function defaultState() {
  return {
    session: {
      id: 'vibeclass',
      title: 'VibeClass',
      goal: '',
      teacherPin: CONFIG.teacherPin ? String(CONFIG.teacherPin) : '1234',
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
    if (!Array.isArray(t.history)) t.history = [];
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

async function persist() {
  if (!state) return;
  const tmp = `${CONFIG.stateFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const json = JSON.stringify(state, null, 2);
  await fsp.writeFile(tmp, json, 'utf8');
  await fsp.rename(tmp, CONFIG.stateFile);
}

export async function initStore() {
  await fsp.mkdir(CONFIG.dataDir, { recursive: true });
  await fsp.mkdir(path.join(CONFIG.dataDir, 'git'), { recursive: true });
  await fsp.mkdir(CONFIG.liveRoot, { recursive: true });
  await fsp.mkdir(CONFIG.workDir, { recursive: true });

  let loaded = null;
  try {
    const raw = await fsp.readFile(CONFIG.stateFile, 'utf8');
    loaded = JSON.parse(raw);
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      try {
        await fsp.rename(CONFIG.stateFile, `${CONFIG.stateFile}.bad.${Date.now()}`);
      } catch {}
    }
  }
  state = mergeState(defaultState(), loaded);
  if (CONFIG.teacherPin) state.session.teacherPin = String(CONFIG.teacherPin);
  await persist();
}

export function getState() {
  if (!state) throw new Error('Store not initialized — call initStore() first');
  return state;
}

export function mutate(fn) {
  const run = chain.then(async () => {
    if (!state) throw new Error('Store not initialized — call initStore() first');
    const result = await fn(state);
    await persist();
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

export function publicSnapshot() {
  const st = state;
  if (!st) {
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
  const now = Date.now();

  let session;
  try {
    session = structuredClone(st.session);
  } catch {
    session = JSON.parse(JSON.stringify(st.session));
  }
  delete session.teacherPin;
  delete session._teacherToken;

  const sp = session.sprint || {};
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

  // Active task per student (for leaderboard context)
  const activeByStudent = new Map();
  for (const t of st.tasks) {
    if (!t.claimedBy) continue;
    if (['claimed', 'submitted', 'gating', 'rejected'].includes(t.status)) {
      activeByStudent.set(t.claimedBy, t);
    }
  }

  const students = Object.values(st.students || {}).map((s) => ({
    id: s.id,
    name: s.name,
    color: s.color,
    points: Number(s.points) || 0,
    completed: Number(s.completed) || 0,
    helpers: Number(s.helpers) || 0,
    online: online.has(s.id),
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

  let queue = 0;
  try {
    queue = queueDepthFn ? Number(queueDepthFn()) || 0 : 0;
  } catch {}

  return {
    session,
    students,
    tasks,
    leaderboard,
    activity,
    serverNow: now,
    live: liveInfo(),
    queue,
  };
}
