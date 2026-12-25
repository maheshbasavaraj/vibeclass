// VibeClass — Express routes: public API, teacher API, git, live preview, static web.
import express from 'express';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { CONFIG, toGitPath } from './config.js';
import {
  getState,
  mutate,
  addActivity,
  publicSnapshot,
  makeTask,
  slugify,
  transitionTask,
  addHistory,
  badgeSummary,
  TASK_STATUSES,
  getStateVersion,
} from './state.js';
import { toast, evictStudent } from './events.js';
import {
  createStudent,
  findStudentByToken,
  getTeacherToken,
  isTeacher,
  studentTokenFromReq,
  sanitizeName,
  NAME_MIN,
  NAME_MAX,
  MAX_STUDENTS,
} from './auth.js';
import { handleGit, setSubmissionHandler, notifyBranchPush } from './git-server.js';
import { createStaticMiddleware } from './gate/static.js';
import { takeToken, pruneExpired } from './ratelimit.js';
import { logRequest, safePath, logEvent } from './logger.js';
import {
  startSprint,
  pauseSprint,
  resumeSprint,
  extendSprint,
  endSprintNow,
  triggerManagerReview,
  resetSession,
} from './sprints.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const modCache = new Map();
function loadMod(spec) {
  const cached = modCache.get(spec);
  if (cached) return cached;
  const p = import(spec).then(
    (m) => m,
    (err) => {
      modCache.delete(spec);
      throw err;
    }
  );
  modCache.set(spec, p);
  return p;
}

function withTimeout(promise, ms, label = 'timeout') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  try {
    return crypto.timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}

function globToRegExp(glob) {
  const s = String(glob || '').replace(/\\/g, '/');
  let re = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '*') {
      if (s[i + 1] === '*') {
        if (s[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

function globMatch(glob, filePath) {
  try {
    return globToRegExp(glob).test(String(filePath).replace(/\\/g, '/'));
  } catch {
    return false;
  }
}

const FORBIDDEN_PATHS = [/^AGENTS\.md$/i, /^vibe\.mjs$/i, /^scripts\//i, /^package(-lock)?\.json$/i, /^index\.html$/i, /^src\/main\.js$/i];

function isForbiddenPath(p) {
  return FORBIDDEN_PATHS.some((re) => re.test(p));
}

function studentAuth(req) {
  const token = studentTokenFromReq(req);
  if (!token) return null;
  return findStudentByToken(token);
}

function requireTeacher(req, res) {
  if (isTeacher(req)) return true;
  res.status(401).json({ error: 'Teacher authentication required' });
  return false;
}

function taskIdParam(req) {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

// Accept only a plausible host[:port] (DNS name, dotted quad, or bracketed IPv6 literal).
const HOST_RE = /^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?::(\d{1,5}))?$/;

/**
 * Host + protocol for clone/web URLs. The Host header is fully client-controlled, so a
 * malformed or hostile value (spaces, quotes, CR/LF, slashes) must never land in a
 * copy-paste clone command — fall back to localhost:<port> (item 204).
 */
export function requestHost(req) {
  const raw = req && req.headers && typeof req.headers.host === 'string' ? req.headers.host : '';
  let host = `localhost:${CONFIG.port}`;
  if (raw && raw.length <= 255) {
    const m = HOST_RE.exec(raw);
    const port = m && m[1] !== undefined ? Number(m[1]) : null;
    if (m && (port === null || (port >= 1 && port <= 65535))) host = raw;
  }
  const proto = (req.protocol || 'http').replace(/[^a-z]/gi, '') || 'http';
  return { host, proto };
}

// ---------------------------------------------------------------------------
// Push → submission flow (registered with git-server)
// ---------------------------------------------------------------------------

async function handleBranchPush({ student, branch, sha }) {
  try {
    if (!student || !branch || !sha) return;
    const now = Date.now();
    let enqueueMe = null;
    let taskId = null;
    let taskTitle = '';
    let offSprint = false;

    await mutate((state) => {
      const task = state.tasks.find((t) => t.branch === branch);
      if (!task) return;
      const st = Object.values(state.students || {}).find((s) => s.id === student.id);
      if (!st) return;
      if (task.status === 'merged') return;
      if (task.claimedBy !== st.id) {
        addActivity(state, {
          type: 'push',
          text: `⚠️ ${st.name} pushed to ${branch} but doesn't own that task`,
          student: st.name,
          taskId: task.id,
          level: 'warn',
        });
        return;
      }
      // Same commit already submitted and waiting on the gate: idempotent no-op.
      if (task.submission && task.submission.sha === sha && ['submitted', 'gating'].includes(task.status)) return;
      const phase = state.session.sprint.phase;
      const shortSha = String(sha).slice(0, 7);
      if (phase !== 'sprint') {
        const attempt = task.submission ? (Number(task.submission.attempt) || 0) + 1 : 1;
        const sub = {
          id: ++state.counters.submission,
          sha,
          branch,
          taskId: task.id,
          studentId: st.id,
          at: now,
          attempt,
          verdict: 'rejected',
          reason: 'Sprint is frozen — push again next sprint',
          checks: [],
          review: null,
        };
        task.submission = sub;
        // Keep the task `claimed`: outside a running sprint there is no freeze-end cleanup
        // (lobby / between / review), so moving it to `rejected` would silently eat the
        // student's only active-task slot until they notice and release it. The rejected
        // submission is still recorded, and the next sprint's push overwrites it.
        addHistory(task, { event: 'rejected', text: `Push ${shortSha} rejected: sprint is not running` });
        offSprint = true;
        addActivity(state, {
          type: 'reject',
          text: `🧊 ${st.name}'s push for "${task.title}" rejected — sprint not running`,
          student: st.name,
          taskId: task.id,
          level: 'warn',
        });
        taskId = task.id;
        taskTitle = task.title;
        return;
      }
      const attempt = task.submission ? (Number(task.submission.attempt) || 0) + 1 : 1;
      const sub = {
        id: ++state.counters.submission,
        sha,
        branch,
        taskId: task.id,
        studentId: st.id,
        at: now,
        attempt,
        verdict: null,
        reason: null,
        checks: [],
        review: null,
      };
      task.submission = sub;
      // claimed/rejected → gating directly is not a legal single hop: bounce via submitted.
      if (!transitionTask(task, 'gating').ok) {
        if (task.status === 'claimed' || task.status === 'rejected') {
          transitionTask(task, 'submitted');
          transitionTask(task, 'gating');
        } else if (task.status !== 'gating') {
          task.status = 'gating';
        }
      }
      addHistory(task, { event: 'submitted', text: `Pushed ${shortSha} (attempt ${attempt})` });
      addActivity(state, {
        type: 'push',
        text: `⬆️ ${st.name} pushed ${shortSha} for "${task.title}"`,
        student: st.name,
        taskId: task.id,
        level: 'info',
      });
      enqueueMe = { ...sub };
      taskId = task.id;
      taskTitle = task.title;
    });

    if (enqueueMe) {
      toast(`📦 ${student.name} submitted "${taskTitle}" — gating…`, 'info', { student: student.name, taskId });
      try {
        const mq = await loadMod('./merge-queue.js');
        if (typeof mq.enqueue === 'function') mq.enqueue(enqueueMe);
      } catch {}
    } else if (offSprint) {
      toast('🧊 Push rejected — sprint is not running', 'warn', { student: student.name, taskId });
    }
  } catch {}
}

setSubmissionHandler(handleBranchPush);

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

const API_ROUTE_TABLE = [
  ['GET', '/health'],
  ['GET', '/state'],
  ['GET', '/tasks'],
  ['GET', '/leaderboard'],
  ['GET', '/students/:id'],
  ['GET', '/live/history'],
  ['POST', '/join'],
  ['GET', '/tasks/:id/brief'],
  ['POST', '/tasks/:id/claim'],
  ['POST', '/tasks/:id/release'],
  ['POST', '/tasks/:id/spawn-helper'],
  ['GET', '/me'],
  ['POST', '/teacher/login'],
  ['POST', '/teacher/goal'],
  ['POST', '/teacher/tasks'],
  ['DELETE', '/teacher/tasks/:id'],
  ['POST', '/teacher/tasks/:id/release'],
  ['POST', '/teacher/sprint/start'],
  ['POST', '/teacher/sprint/pause'],
  ['POST', '/teacher/sprint/resume'],
  ['POST', '/teacher/sprint/extend'],
  ['POST', '/teacher/sprint/end'],
  ['POST', '/teacher/config'],
  ['POST', '/teacher/review'],
  ['POST', '/teacher/rollback'],
  ['POST', '/teacher/reset'],
  ['GET', '/teacher/queue'],
  ['GET', '/teacher/export'],
  ['POST', '/teacher/students/:id/kick'],
  ['POST', '/teacher/students/:id/kudos'],
];

const API_ROUTES = API_ROUTE_TABLE.map(([method, pattern]) => {
  const re = new RegExp(
    `^${pattern
      .split('/')
      .map((seg) => (seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
      .join('/')}/?$`
  );
  return { method, re };
});

const MAX_API_BODY_BYTES = 256 * 1024;

function clientIp(req) {
  if (CONFIG.trustProxy) {
    const hdr = req.headers && req.headers['x-forwarded-for'];
    const raw = Array.isArray(hdr) ? hdr[0] : hdr;
    const first = String(raw || '').split(',')[0].trim();
    if (first && first.length <= 64) return first.replace(/^::ffff:/, '');
  }
  const addr = (req.socket && req.socket.remoteAddress) || (req.connection && req.connection.remoteAddress) || 'unknown';
  return String(addr).replace(/^::ffff:/, '');
}

/** Config-level LLM tier status (no network / CLI probe — safe to call from /health). */
function llmStatus() {
  const l = CONFIG.llm || {};
  const disabled = !!l.disabled;
  const main = !disabled && !!(l.baseUrl && l.model);
  const fast = !disabled && !!(l.fastModel && (l.fastBaseUrl || l.baseUrl));
  return {
    disabled,
    main,
    fast,
    mode: disabled ? 'disabled' : main || fast ? 'configured' : 'none',
  };
}

/** RFC-4180 CSV cell escaping + spreadsheet formula neutralisation (item 189). */
export function csvCell(v) {
  let s = v == null ? '' : String(v);
  // Student names / kudos reasons are user input: a cell starting with = + - @ (or a
  // control char) is executed as a formula by Excel/Sheets. Prefix a single quote.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Failure path for the /live mount: never swallow a serveLive failure silently (item 216).
 */
export function handleLiveFailure(err, res) {
  try {
    logEvent('warn', `live_route_failed ${err && err.message ? String(err.message).slice(0, 200) : 'unknown error'}`);
  } catch {}
  try {
    if (!res.headersSent) res.status(404).type('text/plain').send('Live preview is not available yet');
  } catch {}
}

export function createRoutes() {
  const router = express.Router();

  // Structured access log (item 24): method, path without query (no tokens), status, ms.
  router.use((req, res, next) => {
    const startedAt = process.hrtime.bigint();
    res.on('finish', () => {
      try {
        const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
        logRequest(req.method, req.originalUrl || req.url, res.statusCode, ms);
      } catch {}
    });
    next();
  });

  const api = express.Router();

  // Body-size + content-type guard for every mutating API call (item 6).
  api.use((req, res, next) => {
    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next();
    const lenRaw = req.headers && req.headers['content-length'];
    const len = Number(lenRaw);
    if (Number.isFinite(len) && len > MAX_API_BODY_BYTES) {
      try { res.set('Connection', 'close'); } catch {}
      return res.status(413).json({ error: 'Request body too large (max 256KB)' });
    }
    const ct = String((req.headers && req.headers['content-type']) || '').trim();
    const hasBody = (Number.isFinite(len) && len > 0) || !!(req.headers && req.headers['transfer-encoding']);
    if (ct) {
      if (!/^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(ct)) {
        return res.status(415).json({ error: 'Content-Type must be application/json' });
      }
    } else if (hasBody) {
      return res.status(415).json({ error: 'Content-Type must be application/json' });
    }
    return next();
  });

  api.use(express.json({ limit: '256kb' }));

  const h = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  const helperLastRun = new Map();

  /** Token-bucket rate limit (item 5). Returns true when the response was already sent. */
  function limited(res, key, opts) {
    const r = takeToken(key, opts);
    if (r.ok) return false;
    try { res.set('Retry-After', String(r.retryAfterSec)); } catch {}
    res.status(429).json({ error: `Too many requests — try again in ${r.retryAfterSec}s` });
    return true;
  }

  // ----- Public ------------------------------------------------------------

  api.get(
    '/health',
    h(async (req, res) => {
      const st = getState();
      const snap = publicSnapshot();
      const live = snap.live || { sha: null, deployedAt: 0, url: '/live/' };
      const mem = process.memoryUsage();
      const uptimeSec = process.uptime();
      res.json({
        ok: true,
        phase: st.session.sprint.phase,
        live,
        liveSha: live.sha || null,
        sprint: st.session.sprint.number,
        queue: Number(snap.queue) || 0,
        students: Array.isArray(snap.students) ? snap.students.length : 0,
        uptimeSec: Math.round(uptimeSec),
        uptimeMs: Math.round(uptimeSec * 1000),
        memoryMB: Math.round((mem.rss / 1048576) * 10) / 10,
        stateVersion: getStateVersion(),
        llm: llmStatus(),
        limits: { maxStudents: MAX_STUDENTS, maxBodyKB: Math.round(MAX_API_BODY_BYTES / 1024) },
        node: process.version,
        serverNow: Date.now(),
      });
    })
  );

  api.get(
    '/state',
    h(async (req, res) => {
      res.json(publicSnapshot());
    })
  );

  api.get(
    '/tasks',
    h(async (req, res) => {
      const snap = publicSnapshot();
      const statusQ = typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : '';
      const ownerQ = typeof req.query.owner === 'string' ? req.query.owner.trim() : '';
      if (statusQ && !TASK_STATUSES.includes(statusQ)) {
        return res.status(400).json({ error: `Unknown status filter "${statusQ}" (use one of: ${TASK_STATUSES.join(', ')})` });
      }
      const owner = ownerQ.slice(0, 40);
      let tasks = snap.tasks || [];
      if (statusQ) tasks = tasks.filter((t) => t && t.status === statusQ);
      if (owner) {
        // Match a student id (s1) or display name (case-insensitive) against claimedBy.
        const wanted = owner.toLowerCase();
        const ids = new Set(
          (snap.students || [])
            .filter((s) => s && (String(s.id).toLowerCase() === wanted || String(s.name || '').toLowerCase() === wanted))
            .map((s) => s.id)
        );
        // Departed students (item 173): resolve a display name through the raw task
        // history ("Claimed by <name>") so a kicked student's merged tasks stay filterable.
        const st = getState();
        for (const t of (st && Array.isArray(st.tasks) ? st.tasks : [])) {
          if (!t || !t.claimedBy) continue;
          if (String(t.claimedBy).toLowerCase() === wanted) { ids.add(t.claimedBy); continue; }
          const hist = Array.isArray(t.history) ? t.history : [];
          const claimedName = hist.some((e) => {
            if (!e || typeof e.text !== 'string') return false;
            const m = e.text.match(/^Claimed by (.+)$/i);
            return !!m && m[1].trim().toLowerCase() === wanted;
          });
          if (claimedName) ids.add(t.claimedBy);
        }
        tasks = tasks.filter((t) => t && t.claimedBy && ids.has(t.claimedBy));
      }
      res.json({
        tasks,
        count: tasks.length,
        total: (snap.tasks || []).length,
        filters: { status: statusQ || null, owner: owner || null },
        queue: snap.queue,
        serverNow: snap.serverNow,
      });
    })
  );

  api.get(
    '/leaderboard',
    h(async (req, res) => {
      const snap = publicSnapshot();
      const leaderboard = (snap.leaderboard || []).map((row, i) => ({
        ...row,
        rank: Number.isFinite(Number(row.rank)) && Number(row.rank) > 0 ? Number(row.rank) : i + 1,
      }));
      res.json({ leaderboard, updatedAt: snap.serverNow });
    })
  );

  // Public student profile (wave 2): rank, badges + progress, merged work, kudos.
  api.get(
    '/students/:id',
    h(async (req, res) => {
      const sid = String(req.params.id || '').trim().slice(0, 24);
      if (!sid) return res.status(400).json({ error: 'Invalid student id' });
      const st = getState();
      const snap = publicSnapshot();
      const entry = (snap.students || []).find((s) => s.id === sid);
      if (!entry) return res.status(404).json({ error: 'Student not found' });
      const raw = Object.values(st.students || {}).find((s) => s && s.id === sid) || null;
      const lbIdx = (snap.leaderboard || []).findIndex((r) => r.id === sid);
      const lbRow = lbIdx >= 0 ? snap.leaderboard[lbIdx] : null;
      const rank = lbRow && Number.isFinite(Number(lbRow.rank)) && Number(lbRow.rank) > 0 ? Number(lbRow.rank) : lbIdx + 1;

      const active = (snap.tasks || []).find(
        (t) => t && t.claimedBy === sid && ['claimed', 'submitted', 'gating', 'rejected'].includes(t.status)
      );
      const mergedTasks = [];
      for (const t of st.tasks || []) {
        if (!t || t.status !== 'merged' || t.claimedBy !== sid) continue;
        let mergedAt = 0;
        for (const hst of Array.isArray(t.history) ? t.history : []) {
          if (hst && hst.event === 'merged') mergedAt = Math.max(mergedAt, Number(hst.ts) || 0);
        }
        mergedTasks.push({
          id: t.id,
          title: t.title,
          points: Number(t.points) || 0,
          difficulty: t.difficulty,
          sprint: Number(t.sprint) || null,
          mergedSha: t.mergedSha || null,
          mergedAt: mergedAt || null,
          attempt: t.submission ? Number(t.submission.attempt) || null : null,
        });
      }
      mergedTasks.sort((a, b) => (b.mergedAt || 0) - (a.mergedAt || 0));

      const badges = raw ? badgeSummary(st, raw) : { badges: [], badgeProgress: [] };
      const kudos = (Array.isArray(st.kudos) ? st.kudos : [])
        .filter((k) => k && k.studentId === sid)
        .slice(-5)
        .reverse()
        .map((k) => ({ reason: k.reason, points: k.points, ts: k.ts, sprint: k.sprint }));

      return res.json({
        student: {
          id: entry.id,
          name: entry.name,
          color: entry.color,
          points: entry.points,
          completed: entry.completed,
          helpers: entry.helpers,
          online: !!entry.online,
          joinedAt: raw ? Number(raw.joinedAt) || null : null,
          badges: badges.badges,
          badgeCount: badges.badges.length,
        },
        rank: rank || null,
        totalStudents: (snap.students || []).length,
        activeTask: active
          ? { id: active.id, title: active.title, status: active.status, points: active.points, difficulty: active.difficulty }
          : null,
        mergedTasks,
        badgeProgress: badges.badgeProgress,
        badgeCatalog: snap.badgeCatalog || [],
        kudos,
        serverNow: snap.serverNow,
      });
    })
  );

  api.get(
    '/live/history',
    h(async (req, res) => {
      const deploy = await loadMod('./deploy.js');
      const out = typeof deploy.getLiveHistory === 'function' ? deploy.getLiveHistory() : null;
      if (out && typeof out === 'object' && !Array.isArray(out) && 'history' in out) return res.json(out);
      const live = typeof deploy.getLiveInfo === 'function' ? deploy.getLiveInfo() : null;
      res.json({ current: live, history: Array.isArray(out) ? out : [] });
    })
  );

  api.post(
    '/join',
    h(async (req, res) => {
      if (limited(res, `join:${clientIp(req)}`, { capacity: 10, refillPerSec: 0.5 })) return;
      const name = req.body && req.body.name;
      if (typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ error: 'name is required' });
      }
      const clean = sanitizeName(name);
      if (clean.length < NAME_MIN) {
        return res.status(400).json({ error: `name must be ${NAME_MIN}-${NAME_MAX} characters` });
      }
      const { student, token } = await createStudent(clean);
      await mutate((state) => {
        const st = state.students[token];
        addActivity(state, {
          type: 'join',
          text: `👋 ${st ? st.name : name} joined the class`,
          student: st ? st.name : undefined,
          level: 'fun',
        });
      });
      toast(`👋 ${student.name} joined!`, 'fun');
      const { host, proto } = requestHost(req);
      const base = `${proto}://${host}`;
      const cloneUrlSafe = `${base}/git/class.git`;
      return res.json({
        student: { id: student.id, name: student.name, color: student.color },
        token,
        cloneUrl: `${proto}://${student.id}:${token}@${host}/git/class.git`,
        cloneUrlSafe,
        // Copy-paste clone command. `-c credential.helper=` stops Windows Git Credential
        // Manager from popping its GUI selector and hanging non-interactive IDE agents.
        cloneCommand: `git -c credential.helper= clone ${proto}://${student.id}:${token}@${host}/git/class.git`,
        branchHint: 'task-<id>-<slug> — run: node vibe.mjs start --task <id>',
        webUrl: `${base}/`,
      });
    })
  );

  api.get(
    '/tasks/:id/brief',
    h(async (req, res) => {
      const id = taskIdParam(req);
      if (!id) return res.status(400).json({ error: 'Invalid task id' });
      const task = getState().tasks.find((t) => t.id === id);
      if (!task) return res.status(404).json({ error: 'Task not found' });
      const lines = [
        `Task #${task.id} — ${task.title}`,
        `Branch: ${task.branch}`,
        `Points: ${task.points}  |  Difficulty: ${task.difficulty}  |  Status: ${task.status}`,
        '',
        task.description || '(no description)',
        '',
        'Acceptance criteria:',
        ...(task.acceptance && task.acceptance.length
          ? task.acceptance.map((a) => `  - [ ] ${a}`)
          : ['  (none specified)']),
        '',
        'Allowed files:',
        ...(task.allowedFiles || []).map((f) => `  - ${f}`),
        '',
        'Workflow:',
        `  1) node vibe.mjs start --task ${task.id}`,
        '  2) edit the allowed files (keep exports: id, title, mount)',
        '  3) node scripts/build.mjs && node --test test/*.test.mjs',
        '  4) node vibe.mjs submit -m "describe your change"',
        '',
        'The gate runs: scope check → syntax → build → tests → AI review → merge → deploy.',
        '',
      ];
      res.set('Content-Type', 'text/plain; charset=utf-8');
      // Briefs are generated live from mutable state (description, allowedFiles, criteria):
      // a cached copy would go stale as soon as the teacher edits the task.
      res.set('Cache-Control', 'no-store');
      return res.send(lines.join('\n'));
    })
  );

  api.post(
    '/tasks/:id/claim',
    h(async (req, res) => {
      const auth = studentAuth(req);
      if (!auth) return res.status(401).json({ error: 'Student token required' });
      const id = taskIdParam(req);
      if (!id) return res.status(400).json({ error: 'Invalid task id' });
      if (limited(res, `claim:${auth.student.id}`, { capacity: 8, refillPerSec: 0.5 })) return;
      const token = auth.token;
      let outcome;
      try {
        outcome = await mutate((state) => {
          const task = state.tasks.find((t) => t.id === id);
          if (!task) return { status: 404, error: 'Task not found' };
          const st = state.students[token];
          if (!st) return { status: 401, error: 'Unknown student' };
          const phase = state.session.sprint.phase;
          if (phase !== 'sprint') {
            return { status: 409, error: 'Tasks can only be claimed during a sprint' };
          }
          if (task.status !== 'backlog') {
            return { status: 409, error: `Task is not available (status: ${task.status})` };
          }
          const active = state.tasks.find(
            (t) =>
              t.claimedBy === st.id &&
              ['claimed', 'submitted', 'gating', 'rejected'].includes(t.status)
          );
          if (active) {
            return { status: 409, error: `You already have an active task (#${active.id} ${active.title})` };
          }
          const now = Date.now();
          const moved = transitionTask(task, 'claimed', { event: 'claimed', text: `Claimed by ${st.name}` });
          if (!moved.ok) return { status: 409, error: `Task is not available (${moved.error})` };
          task.claimedBy = st.id;
          task.claimedAt = now;
          addActivity(state, {
            type: 'claim',
            text: `✋ ${st.name} claimed "${task.title}" (+${task.points} pts)`,
            student: st.name,
            taskId: task.id,
            level: 'info',
          });
          return { status: 200, task, branch: task.branch, studentName: st.name };
        });
      } catch (err) {
        return res.status(500).json({ error: 'Failed to claim task' });
      }
      if (outcome.status !== 200) return res.status(outcome.status).json({ error: outcome.error });
      toast(`✋ ${outcome.studentName} claimed "${outcome.task.title}"`, 'info', {
        student: outcome.studentName,
        taskId: outcome.task.id,
      });
      return res.json({ ok: true, task: outcome.task, branch: outcome.branch });
    })
  );

  api.post(
    '/tasks/:id/release',
    h(async (req, res) => {
      const auth = studentAuth(req);
      if (!auth) return res.status(401).json({ error: 'Student token required' });
      const id = taskIdParam(req);
      if (!id) return res.status(400).json({ error: 'Invalid task id' });
      if (limited(res, `release:${auth.student.id}`, { capacity: 10, refillPerSec: 0.5 })) return;
      const token = auth.token;
      let outcome;
      try {
        outcome = await mutate((state) => {
          const task = state.tasks.find((t) => t.id === id);
          if (!task) return { status: 404, error: 'Task not found' };
          const st = state.students[token];
          if (!st) return { status: 401, error: 'Unknown student' };
          if (task.claimedBy !== st.id) {
            return { status: 403, error: 'You can only release your own task' };
          }
          if (task.status === 'merged') return { status: 409, error: 'Merged tasks cannot be released' };
          if (task.status === 'submitted' || task.status === 'gating') {
            return { status: 409, error: 'Your submission is being gated — wait for the verdict' };
          }
          const now = Date.now();
          const moved = transitionTask(task, 'backlog', { event: 'released', text: `Released by ${st.name}` });
          if (!moved.ok) return { status: 409, error: `Task cannot be released (${moved.error})` };
          task.claimedBy = null;
          task.claimedAt = null;
          task.submission = null;
          addActivity(state, {
            type: 'release',
            text: `↩️ ${st.name} released "${task.title}"`,
            student: st.name,
            taskId: task.id,
            level: 'info',
          });
          return { status: 200 };
        });
      } catch {
        return res.status(500).json({ error: 'Failed to release task' });
      }
      if (outcome.status !== 200) return res.status(outcome.status).json({ error: outcome.error });
      return res.json({ ok: true });
    })
  );

  api.post(
    '/tasks/:id/spawn-helper',
    h(async (req, res) => {
      const auth = studentAuth(req);
      if (!auth) return res.status(401).json({ error: 'Student token required' });
      const student = auth.student;
      const id = taskIdParam(req);
      if (!id) return res.status(400).json({ error: 'Invalid task id' });
      if (limited(res, `helper:${student.id}`, { capacity: 6, refillPerSec: 0.05 })) return;
      const st0 = getState();
      const task = st0.tasks.find((t) => t.id === id);
      if (!task) return res.status(404).json({ error: 'Task not found' });
      if (st0.session.sprint.phase !== 'sprint') {
        return res.status(409).json({ error: 'AI helper is only available during a sprint' });
      }
      if (task.claimedBy !== student.id) {
        return res.status(403).json({ error: 'You can only use the AI helper on your own task' });
      }
      if (!['claimed', 'rejected'].includes(task.status)) {
        return res.status(409).json({ error: `AI helper needs a claimed or rejected task (status: ${task.status})` });
      }
      const now = Date.now();
      // Prune expired cooldown entries so long sessions don't retain every student id forever (item 155).
      pruneExpired(helperLastRun, now, 90000);
      const last = helperLastRun.get(student.id) || 0;
      if (now - last < 90000) {
        const wait = Math.ceil((90000 - (now - last)) / 1000);
        return res.status(429).json({ error: `AI helper is cooling down — try again in ${wait}s` });
      }
      helperLastRun.set(student.id, now);

      let workDir = null;
      let helperOk = false;
      try {
        const helper = await loadMod('./agents/helper-agent.js');
        if (typeof helper.draftFeature !== 'function') throw new Error('LLM_UNAVAILABLE');
        const sandbox = await loadMod('./sandbox.js');
        const queueDir = await sandbox.ensureQueueWorktree();
        const ls = await sandbox.runCmd('git', ['ls-files'], { cwd: queueDir, timeoutMs: 15000 });
        const repoTree = (ls && ls.ok ? String(ls.stdout || '') : '')
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        let existingFeatureSample = '';
        try {
          const samplePath = repoTree.find((f) => /^src\/features\/[^/]+\.js$/.test(f));
          if (samplePath) {
            existingFeatureSample = (await fsp.readFile(path.join(queueDir, samplePath), 'utf8')).slice(0, 4000);
          }
        } catch {}

        const draft = await withTimeout(
          helper.draftFeature({
            task: structuredClone(task),
            repoTree: repoTree.join('\n'),
            existingFeatureSample,
          }),
          150000,
          'helper timeout'
        );
        const files = draft && draft.files;
        if (!files || typeof files !== 'object' || Array.isArray(files)) {
          return res.status(502).json({ error: 'AI helper returned no files' });
        }
        const paths = Object.keys(files);
        if (!paths.length || paths.length > 15) {
          return res.status(422).json({ error: 'AI helper returned an invalid number of files' });
        }
        const allowed = Array.isArray(task.allowedFiles) ? task.allowedFiles : [];
        const clean = {};
        let total = 0;
        for (const rawPath of paths) {
          if (typeof files[rawPath] !== 'string') {
            return res.status(422).json({ error: `AI helper returned non-text content for ${rawPath}` });
          }
          const norm = rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
          if (!norm || norm.startsWith('/') || norm.includes('..') || /^[A-Za-z]:/.test(norm) || norm.includes('\0')) {
            return res.status(422).json({ error: `AI helper tried to write an unsafe path: ${rawPath}` });
          }
          const allowedMatch = allowed.some((g) => globMatch(g, norm));
          if (!allowedMatch) {
            return res.status(422).json({ error: `AI helper wrote outside allowed files: ${norm}` });
          }
          if (isForbiddenPath(norm)) {
            return res.status(422).json({ error: `AI helper tried to touch a protected file: ${norm}` });
          }
          total += Buffer.byteLength(files[rawPath], 'utf8');
          if (total > 300 * 1024) {
            return res.status(422).json({ error: 'AI helper output is too large' });
          }
          clean[norm] = files[rawPath];
        }

        // Prepare temp clone of the bare repo, on the student's task branch.
        const helperRoot = path.join(CONFIG.dataDir, 'work');
        await fsp.mkdir(helperRoot, { recursive: true });
        workDir = path.join(helperRoot, `helper-${task.id}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
        const repoPosix = toGitPath(CONFIG.repoDir);
        const clone = await sandbox.runCmd('git', ['clone', '--quiet', repoPosix, workDir], { timeoutMs: 60000 });
        if (!clone || !clone.ok) {
          throw new Error('Failed to prepare helper workspace');
        }
        const branch = task.branch;
        const fetch = await sandbox.runCmd('git', ['fetch', '--quiet', 'origin', branch], { cwd: workDir, timeoutMs: 30000 });
        const hasBranch = !!(fetch && fetch.ok);
        const co = hasBranch
          ? await sandbox.runCmd('git', ['checkout', '--quiet', '-B', branch, 'FETCH_HEAD'], { cwd: workDir, timeoutMs: 30000 })
          : await sandbox.runCmd('git', ['checkout', '--quiet', '-b', branch], { cwd: workDir, timeoutMs: 30000 });
        if (!co || !co.ok) throw new Error(`Failed to checkout branch ${branch}`);

        for (const p of Object.keys(clean)) {
          const full = path.join(workDir, p);
          await fsp.mkdir(path.dirname(full), { recursive: true });
          await fsp.writeFile(full, clean[p], 'utf8');
        }

        // Syntax-check generated JS before committing.
        for (const p of Object.keys(clean).filter((f) => /\.(m?js|cjs)$/.test(f))) {
          const chk = await sandbox.runCmd(process.execPath, ['--check', p], { cwd: workDir, timeoutMs: 15000 });
          if (!chk || !chk.ok) {
            const detail = String((chk && (chk.stderr || chk.stdout)) || '').slice(0, 500);
            return res.status(422).json({ error: `AI helper produced invalid JavaScript in ${p}`, detail });
          }
        }

        await sandbox.runCmd('git', ['add', '-A'], { cwd: workDir, timeoutMs: 30000 });
        const status = await sandbox.runCmd('git', ['status', '--porcelain'], { cwd: workDir, timeoutMs: 15000 });
        if (!status || !status.ok || !String(status.stdout || '').trim()) {
          return res.status(422).json({ error: 'AI helper produced no changes' });
        }
        const safeName = String(student.name || 'student').replace(/["<>]/g, '');
        const commit = await sandbox.runCmd(
          'git',
          [
            '-c', `user.name=${safeName}`,
            '-c', `user.email=${student.id}@vibeclass.local`,
            'commit', '--quiet', '-m', `AI helper: ${task.title}`,
          ],
          { cwd: workDir, timeoutMs: 30000 }
        );
        if (!commit || !commit.ok) throw new Error('Failed to commit helper changes');
        const rev = await sandbox.runCmd('git', ['rev-parse', 'HEAD'], { cwd: workDir, timeoutMs: 15000 });
        const sha = String((rev && rev.stdout) || '').trim();
        if (!sha) throw new Error('Failed to resolve commit sha');
        const push = await sandbox.runCmd(
          'git',
          ['push', '--quiet', '--force', repoPosix, `HEAD:refs/heads/${branch}`],
          { cwd: workDir, timeoutMs: 60000 }
        );
        if (!push || !push.ok) throw new Error('Failed to push helper commit');

        const fileList = Object.keys(clean);
        await mutate((state) => {
          const st = Object.values(state.students || {}).find((s) => s.id === student.id);
          if (st) st.helpers = (Number(st.helpers) || 0) + 1;
          addActivity(state, {
            type: 'push',
            text: `🤖 AI helper drafted ${fileList.length} file(s) for "${task.title}" (${student.name})`,
            student: student.name,
            taskId: task.id,
            level: 'fun',
          });
        });
        await notifyBranchPush(student, branch, sha);
        toast(`🤖 AI helper pushed a draft for "${task.title}"`, 'fun', {
          student: student.name,
          taskId: task.id,
        });
        helperOk = true;
        return res.json({
          ok: true,
          files: fileList,
          pushedSha: sha,
          branch,
          notes: (draft && draft.notes) || '',
          source: (draft && draft.source) || 'llm',
        });
      } catch (err) {
        const msg = String((err && err.message) || err);
        if (msg.includes('LLM_UNAVAILABLE')) {
          return res.status(503).json({
            error: 'AI helper is unavailable right now (no LLM configured). Keep coding — you got this!',
          });
        }
        if (/timeout/i.test(msg)) {
          return res.status(504).json({ error: 'AI helper timed out — try again' });
        }
        return res.status(500).json({ error: msg.slice(0, 300) || 'AI helper failed' });
      } finally {
        // Release the 90s cooldown unless the helper actually delivered a draft: an error, a
        // timeout or a 422/502 validation response must not lock the student out (item 163).
        if (!helperOk) helperLastRun.delete(student.id);
        if (workDir) {
          try {
            await fsp.rm(workDir, { recursive: true, force: true });
          } catch {}
        }
      }
    })
  );

  api.get(
    '/me',
    h(async (req, res) => {
      const auth = studentAuth(req);
      if (!auth) return res.status(401).json({ error: 'Student token required' });
      const st = auth.student;
      const task =
        getState().tasks.find(
          (t) => t.claimedBy === st.id && ['claimed', 'submitted', 'gating', 'rejected'].includes(t.status)
        ) || null;
      const badges = badgeSummary(getState(), st);
      return res.json({
        student: {
          id: st.id,
          name: st.name,
          color: st.color,
          points: Number(st.points) || 0,
          completed: Number(st.completed) || 0,
          helpers: Number(st.helpers) || 0,
          badges: badges.badges,
          badgeCount: badges.badges.length,
        },
        badgeProgress: badges.badgeProgress,
        badgeCatalog: badges.badgeCatalog,
        task,
      });
    })
  );

  // ----- Teacher -----------------------------------------------------------

  api.post(
    '/teacher/login',
    h(async (req, res) => {
      if (limited(res, `tlogin:${clientIp(req)}`, { capacity: 10, refillPerSec: 0.2 })) return;
      const pin = req.body && req.body.pin;
      const expected = String(getState().session.teacherPin || '');
      if (typeof pin === 'string' || typeof pin === 'number') {
        if (safeEqual(String(pin), expected)) {
          return res.json({ token: getTeacherToken() });
        }
      }
      return res.status(401).json({ error: 'Invalid PIN' });
    })
  );

  // Gate queue details for the teacher (wave 2): live jobs from merge-queue + tasks in flight.
  api.get(
    '/teacher/queue',
    h(async (req, res) => {
      if (!requireTeacher(req, res)) return;
      const st = getState();
      const now = Date.now();
      let rawJobs = [];
      try {
        const mq = await loadMod('./merge-queue.js');
        if (typeof mq.getQueueJobs === 'function') rawJobs = mq.getQueueJobs() || [];
      } catch {}
      const names = new Map();
      for (const s of Object.values(st.students || {})) {
        if (s && s.id) names.set(s.id, s.name);
      }
      const tasksByBranch = new Map();
      for (const t of st.tasks || []) {
        if (t && t.branch) tasksByBranch.set(t.branch, t);
      }
      const jobs = (Array.isArray(rawJobs) ? rawJobs : []).map((j, i) => {
        const t = j && j.branch ? tasksByBranch.get(j.branch) : null;
        const enq = Number(j && j.enqueuedAt) || now;
        return {
          position: i + 1,
          status: j && j.status === 'running' ? 'running' : 'pending',
          sha: j && j.sha ? String(j.sha).slice(0, 12) : null,
          branch: (j && j.branch) || null,
          taskId: t ? t.id : null,
          taskTitle: t ? t.title : null,
          studentId: t ? t.claimedBy || null : null,
          studentName: t && t.claimedBy ? names.get(t.claimedBy) || null : null,
          enqueuedAt: enq,
          waitMs: Math.max(0, now - enq),
        };
      });
      const running = jobs.filter((j) => j.status === 'running').length;
      const queuedBranches = new Set(jobs.map((j) => j.branch).filter(Boolean));
      const gating = [];
      for (const t of st.tasks || []) {
        if (!t || !['submitted', 'gating'].includes(t.status)) continue;
        const sub = t.submission && typeof t.submission === 'object' ? t.submission : null;
        gating.push({
          id: t.id,
          title: t.title,
          status: t.status,
          branch: t.branch || null,
          studentId: t.claimedBy || null,
          studentName: t.claimedBy ? names.get(t.claimedBy) || null : null,
          sha: sub && sub.sha ? String(sub.sha).slice(0, 12) : null,
          attempt: sub ? Number(sub.attempt) || null : null,
          submittedAt: sub ? Number(sub.at) || null : null,
          queued: !!(t.branch && queuedBranches.has(t.branch)),
        });
      }
      return res.json({
        depth: jobs.length,
        pending: Math.max(0, jobs.length - running),
        running,
        jobs,
        gating,
        updatedAt: now,
        serverNow: now,
      });
    })
  );

  api.post(
    '/teacher/goal',
    h(async (req, res) => {
      if (!requireTeacher(req, res)) return;
      const goal = req.body && typeof req.body.goal === 'string' ? req.body.goal.trim() : '';
      if (!goal) return res.status(400).json({ error: 'goal is required' });
      let main;
      try {
        main = await loadMod('./agents/main-agent.js');
        if (typeof main.decomposeGoal !== 'function') throw new Error('missing decomposeGoal');
      } catch {
        return res.status(503).json({ error: 'Main agent is unavailable' });
      }

      let repoFiles = [];
      let existingSample = '';
      try {
        const sandbox = await loadMod('./sandbox.js');
        const dir = await sandbox.ensureQueueWorktree();
        const ls = await sandbox.runCmd('git', ['ls-files'], { cwd: dir, timeoutMs: 15000 });
        if (ls && ls.ok) {
          repoFiles = String(ls.stdout || '')
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);
        }
        const samplePath = repoFiles.find((f) => /^src\/features\/[^/]+\.js$/.test(f));
        if (samplePath) existingSample = (await fsp.readFile(path.join(dir, samplePath), 'utf8')).slice(0, 3000);
      } catch {}

      const st = getState();
      const nextSprint = (Number(st.session.sprint.number) || 0) + 1;
      let result;
      try {
        result = await withTimeout(
          main.decomposeGoal({
            goal,
            studentCount: Object.keys(st.students || {}).length,
            existingTasks: structuredClone(st.tasks),
            sprintNumber: nextSprint,
            repoFiles,
            existingFeatureSample: existingSample,
          }),
          120000,
          'main agent timeout'
        );
      } catch (err) {
        return res.status(502).json({ error: `Main agent failed: ${String((err && err.message) || err).slice(0, 200)}` });
      }
      const raw = Array.isArray(result && result.tasks) ? result.tasks : [];

      let tasks;
      try {
        tasks = await mutate((state) => {
          state.session.goal = goal;
          const made = [];
          const existingTitles = new Set(state.tasks.map((t) => slugify(t.title)));
          for (const t of raw.slice(0, 12)) {
            if (!t || !String(t.title || '').trim()) continue;
            const slug = slugify(t.slug || t.title);
            if (existingTitles.has(slug)) continue;
            existingTitles.add(slug);
            made.push(
              makeTask(state, {
                ...t,
                sprint: (Number(state.session.sprint.number) || 0) + 1,
                createdBy: 'main-agent',
                createdText: 'Planned by main agent',
              })
            );
          }
          addActivity(state, {
            type: 'system',
            text: `🎯 Goal set: ${goal.slice(0, 120)} — ${made.length} task(s) planned`,
            level: 'fun',
          });
          return made;
        });
      } catch {
        return res.status(500).json({ error: 'Failed to save planned tasks' });
      }
      toast(`✨ Main agent planned ${tasks.length} task${tasks.length === 1 ? '' : 's'}`, 'good');
      return res.json({
        tasks,
        source: (result && result.source) || 'heuristic',
        note: (result && result.note) || '',
      });
    })
  );

  api.post(
    '/teacher/tasks',
    h(async (req, res) => {
      if (!requireTeacher(req, res)) return;
      const b = req.body || {};
      const title = typeof b.title === 'string' ? b.title.trim() : '';
      if (!title) return res.status(400).json({ error: 'title is required' });
      const task = await mutate((state) => {
        const t = makeTask(state, {
          title,
          description: typeof b.description === 'string' ? b.description : '',
          acceptance: Array.isArray(b.acceptance) ? b.acceptance.map(String) : undefined,
          allowedFiles: Array.isArray(b.allowedFiles) ? b.allowedFiles.map(String) : undefined,
          points: b.points,
          difficulty: b.difficulty,
          sprint: (Number(state.session.sprint.number) || 0) + 1,
          createdBy: 'teacher',
          createdText: 'Created by teacher',
        });
        addActivity(state, {
          type: 'system',
          text: `📌 Teacher added task "${t.title}" (+${t.points} pts)`,
          taskId: t.id,
          level: 'info',
        });
        return t;
      });
      return res.json({ task });
    })
  );

  api.delete(
    '/teacher/tasks/:id',
    h(async (req, res) => {
      if (!requireTeacher(req, res)) return;
      const id = taskIdParam(req);
      if (!id) return res.status(400).json({ error: 'Invalid task id' });
      const outcome = await mutate((state) => {
        const idx = state.tasks.findIndex((t) => t.id === id);
        if (idx < 0) return { status: 404, error: 'Task not found' };
        const task = state.tasks[idx];
        if (task.status !== 'backlog') {
          try {
            logEvent('warn', `task_delete_refused task=${task.id} status=${task.status}`);
          } catch {}
          return { status: 409, error: `Only backlog tasks can be deleted (task is ${task.status})` };
        }
        state.tasks.splice(idx, 1);
        addActivity(state, {
          type: 'system',
          text: `🗑️ Teacher removed task "${task.title}"`,
          level: 'info',
        });
        return { status: 200 };
      });
      if (outcome.status !== 200) return res.status(outcome.status).json({ error: outcome.error });
      return res.json({ ok: true });
    })
  );

  api.post(
    '/teacher/tasks/:id/release',
    h(async (req, res) => {
      if (!requireTeacher(req, res)) return;
      const id = taskIdParam(req);
      if (!id) return res.status(400).json({ error: 'Invalid task id' });
      const outcome = await mutate((state) => {
        const task = state.tasks.find((t) => t.id === id);
        if (!task) return { status: 404, error: 'Task not found' };
        if (task.status === 'merged') return { status: 409, error: 'Merged tasks cannot be released' };
        if (task.status === 'submitted' || task.status === 'gating') {
          return { status: 409, error: 'Submission is being gated — wait for the verdict before releasing' };
        }
        const moved = transitionTask(task, 'backlog', { event: 'released', text: 'Force-released by teacher' });
        if (!moved.ok) return { status: 409, error: `Task cannot be released (${moved.error})` };
        task.claimedBy = null;
        task.claimedAt = null;
        task.submission = null;
        addActivity(state, {
          type: 'release',
          text: `↩️ Teacher released "${task.title}"`,
          taskId: task.id,
          level: 'info',
        });
        return { status: 200, task };
      });
      if (outcome.status !== 200) return res.status(outcome.status).json({ error: outcome.error });
      toast(`↩️ "${outcome.task.title}" is back in the backlog`, 'info');
      return res.json({ ok: true, task: outcome.task });
    })
  );

  api.post(
    '/teacher/sprint/start',
    h(async (req, res) => {
      if (!requireTeacher(req, res)) return;
      const result = await startSprint({ by: 'teacher' });
      if (!result.ok) return res.status(409).json({ error: result.error || 'Cannot start sprint' });
      return res.json({ ok: true });
    })
  );

  api.post(
    '/teacher/sprint/pause',
    h(async (req, res) => {
      if (!requireTeacher(req, res)) return;
      const result = await pauseSprint();
      if (!result.ok) return res.status(409).json({ ok: false, error: result.error || 'Cannot pause sprint' });
      return res.json({ ok: true, paused: true, phase: result.phase, remainingMs: result.remainingMs });
    })
  );

  api.post(
    '/teacher/sprint/resume',
    h(async (req, res) => {
      if (!requireTeacher(req, res)) return;
      const result = await resumeSprint();
      if (!result.ok) return res.status(409).json({ ok: false, error: result.error || 'Sprint is not paused' });
      return res.json({ ok: true, resumed: true, phase: result.phase, endsAt: result.endsAt });
    })
  );

  api.post(
    '/teacher/sprint/extend',
    h(async (req, res) => {
      if (!requireTeacher(req, res)) return;
      const sec = Number(req.body && req.body.sec);
      if (!Number.isFinite(sec) || sec <= 0) return res.status(400).json({ error: 'sec must be a positive number' });
      const result = await extendSprint(sec);
      if (!result.ok) return res.status(409).json({ ok: false, error: result.error || 'Cannot extend sprint' });
      return res.json({ ok: true, extended: true, addedSec: result.addedSec, phase: result.phase });
    })
  );

  api.post(
    '/teacher/sprint/end',
    h(async (req, res) => {
      if (!requireTeacher(req, res)) return;
      const result = await endSprintNow();
      if (!result.ok) return res.status(409).json({ ok: false, error: result.error || 'No sprint is running' });
      return res.json({ ok: true });
    })
  );

  api.post(
    '/teacher/config',
    h(async (req, res) => {
      if (!requireTeacher(req, res)) return;
      const b = req.body || {};
      const out = await mutate((state) => {
        const sp = state.session.sprint;
        if (b.durationSec != null) {
          const d = Number(b.durationSec);
          if (Number.isFinite(d) && d >= 10 && d <= 7200) sp.durationSec = Math.round(d);
        }
        if (b.breakSec != null) {
          const d = Number(b.breakSec);
          if (Number.isFinite(d) && d >= 0 && d <= 600) sp.breakSec = Math.round(d);
        }
        if (typeof b.autoNext === 'boolean') sp.autoNext = b.autoNext;
        if (typeof b.aiReview === 'boolean') sp.aiReview = b.aiReview;
        return {
          durationSec: sp.durationSec,
          breakSec: sp.breakSec,
          autoNext: sp.autoNext,
          aiReview: sp.aiReview,
        };
      });
      return res.json({ ok: true, sprint: out });
    })
  );

  api.post(
    '/teacher/review',
    h(async (req, res) => {
      if (!requireTeacher(req, res)) return;
      const out = await triggerManagerReview();
      if (!out.ok) {
        res.setHeader('Retry-After', String(out.retryAfterSec || 1));
        return res.status(409).json({ error: out.error, retryAfterSec: out.retryAfterSec });
      }
      return res.json({ summary: out.summary });
    })
  );

  api.post(
    '/teacher/rollback',
    h(async (req, res) => {
      if (!requireTeacher(req, res)) return;
      const sha = req.body && typeof req.body.sha === 'string' ? req.body.sha.trim() : '';
      if (!sha) return res.status(400).json({ error: 'sha is required' });
      try {
        const deploy = await loadMod('./deploy.js');
        if (typeof deploy.rollback !== 'function') throw new Error('missing rollback');
        const result = await deploy.rollback(sha);
        const body = result && typeof result === 'object' ? result : { ok: false, error: 'rollback failed' };
        if (body.ok) return res.json(body);
        // Real HTTP status for failures (item 170): unknown deploy → 404, ambiguous /
        // health / live-verification failure → 409; body shape stays { ok:false, error }.
        const { code, ...rest } = body;
        return res.status(code === 'not_found' ? 404 : 409).json(rest);
      } catch {
        return res.status(503).json({ error: 'Deploy module unavailable' });
      }
    })
  );

  api.post(
    '/teacher/reset',
    h(async (req, res) => {
      if (!requireTeacher(req, res)) return;
      await resetSession();
      return res.json({ ok: true });
    })
  );

  // Teacher kudos (wave 2): shout-out (+ optional bonus points) for a student, with a toast.
  api.post(
    '/teacher/students/:id/kudos',
    h(async (req, res) => {
      if (!requireTeacher(req, res)) return;
      const sid = String(req.params.id || '').trim().slice(0, 24);
      if (!sid) return res.status(400).json({ error: 'Invalid student id' });
      const b = req.body || {};
      if (b.reason != null && typeof b.reason !== 'string') {
        return res.status(400).json({ error: 'reason must be a string' });
      }
      const reason =
        String(b.reason == null ? '' : b.reason)
          .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 140) || 'Great work!';
      const pointsRaw = Number(b.points);
      const points = Number.isFinite(pointsRaw) ? Math.min(50, Math.max(0, Math.round(pointsRaw))) : 0;
      const outcome = await mutate((state) => {
        const holder = Object.values(state.students || {}).find((s) => s && s.id === sid);
        if (!holder) return { status: 404, error: 'Student not found' };
        if (points > 0) holder.points = Math.max(0, Math.round(Number(holder.points) || 0)) + points;
        if (!state.counters) state.counters = { task: 0, activity: 0, submission: 0, kudos: 0 };
        const nextId = Math.max(0, Math.round(Number(state.counters.kudos) || 0)) + 1;
        state.counters.kudos = nextId;
        const kudos = {
          id: nextId,
          ts: Date.now(),
          studentId: holder.id,
          student: holder.name,
          reason,
          points,
          sprint: Math.max(0, Math.round(Number(state.session.sprint.number) || 0)),
        };
        if (!Array.isArray(state.kudos)) state.kudos = [];
        state.kudos.push(kudos);
        if (state.kudos.length > 100) state.kudos.splice(0, state.kudos.length - 100);
        addActivity(state, {
          type: 'review',
          text: `🌟 Kudos for ${holder.name}: ${reason}${points > 0 ? ` (+${points} pts)` : ''}`,
          student: holder.name,
          level: 'good',
        });
        return { status: 200, kudos, name: holder.name };
      });
      if (outcome.status !== 200) return res.status(outcome.status).json({ error: outcome.error });
      toast(`🌟 Kudos for ${outcome.name} — ${outcome.kudos.reason}`, 'fun', {
        student: outcome.name,
        kudos: true,
        celebration: true,
      });
      return res.json({ ok: true, kudos: outcome.kudos });
    })
  );

  // Teacher results export (item 141): JSON or CSV, token-free, for grading/archiving.
  api.get(
    '/teacher/export',
    h(async (req, res) => {
      if (!requireTeacher(req, res)) return;
      const format = String((req.query && req.query.format) || 'json').trim().toLowerCase();
      if (!['json', 'csv'].includes(format)) {
        return res.status(400).json({ error: 'format must be json or csv' });
      }
      const st = getState();
      const snap = publicSnapshot();
      const now = Date.now();
      const rawStudents = Object.values(st.students || {}).filter((s) => s && typeof s === 'object');
      const mergedByStudent = new Map();
      for (const t of st.tasks || []) {
        if (!t || t.status !== 'merged' || !t.claimedBy) continue;
        const row = mergedByStudent.get(t.claimedBy) || { count: 0, points: 0 };
        row.count += 1;
        row.points += Number(t.points) || 0;
        mergedByStudent.set(t.claimedBy, row);
      }
      const kudosByStudent = new Map();
      for (const k of Array.isArray(st.kudos) ? st.kudos : []) {
        if (!k || !k.studentId) continue;
        const row = kudosByStudent.get(k.studentId) || { count: 0, points: 0 };
        row.count += 1;
        row.points += Number(k.points) || 0;
        kudosByStudent.set(k.studentId, row);
      }
      const rows = rawStudents
        .map((s) => {
          const merged = mergedByStudent.get(s.id) || { count: 0, points: 0 };
          const kudos = kudosByStudent.get(s.id) || { count: 0, points: 0 };
          const active = (snap.tasks || []).find(
            (t) => t && t.claimedBy === s.id && ['claimed', 'submitted', 'gating', 'rejected'].includes(t.status)
          );
          return {
            studentId: s.id,
            name: s.name,
            points: Number(s.points) || 0,
            mergedTasks: merged.count,
            mergedPoints: merged.points,
            completed: Number(s.completed) || 0,
            helpers: Number(s.helpers) || 0,
            badges: Array.isArray(s.badges) ? s.badges.length : 0,
            activeTask: active ? active.title : '',
            kudos: kudos.count,
            kudosPoints: kudos.points,
            joinedAt: Number(s.joinedAt) || null,
          };
        })
        .sort(
          (a, b) =>
            b.points - a.points || b.mergedTasks - a.mergedTasks || String(a.name).localeCompare(String(b.name))
        );
      const totals = {
        students: rows.length,
        points: rows.reduce((n, r) => n + r.points, 0),
        mergedTasks: rows.reduce((n, r) => n + r.mergedTasks, 0),
      };
      if (format === 'csv') {
        const cols = [
          'studentId', 'name', 'points', 'mergedTasks', 'mergedPoints', 'completed',
          'helpers', 'badges', 'activeTask', 'kudos', 'kudosPoints', 'joinedAt',
        ];
        const lines = [cols.join(',')];
        for (const r of rows) lines.push(cols.map((c) => csvCell(r[c])).join(','));
        const stamp = new Date(now).toISOString().replace(/[:T]/g, '-').slice(0, 16);
        try {
          res.set('Content-Type', 'text/csv; charset=utf-8');
          res.set('Content-Disposition', `attachment; filename="vibeclass-results-${stamp}.csv"`);
        } catch {}
        return res.send(`${lines.join('\r\n')}\r\n`);
      }
      return res.json({
        exportedAt: now,
        session: {
          sprint: st.session.sprint.number,
          phase: st.session.sprint.phase,
          goal: st.session.goal || '',
        },
        totals,
        students: rows,
        kudos: (Array.isArray(st.kudos) ? st.kudos : []).slice(-40).map((k) => ({
          ts: k.ts,
          student: k.student || '',
          reason: k.reason,
          points: k.points,
          sprint: k.sprint,
        })),
      });
    })
  );

  api.post(
    '/teacher/students/:id/kick',
    h(async (req, res) => {
      if (!requireTeacher(req, res)) return;
      const sid = String(req.params.id || '');
      if (!sid) return res.status(400).json({ error: 'Invalid student id' });
      const outcome = await mutate((state) => {
        let token = null;
        for (const [tok, st] of Object.entries(state.students || {})) {
          if (st && st.id === sid) {
            token = tok;
            break;
          }
        }
        if (!token) return { status: 404, error: 'Student not found' };
        const st = state.students[token];
        const now = Date.now();
        const gatingTask = (state.tasks || []).find(
          (t) => t && t.claimedBy === sid && ['submitted', 'gating'].includes(t.status)
        );
        if (gatingTask) {
          return {
            status: 409,
            error: `Student has a submission in the gate (#${gatingTask.id} ${gatingTask.title}) — wait for the verdict before kicking`,
          };
        }
        for (const task of state.tasks) {
          if (task.claimedBy === sid && task.status !== 'merged') {
            if (!transitionTask(task, 'backlog').ok) {
              task.status = 'backlog';
              task.claimedBy = null;
              task.claimedAt = null;
            }
            task.submission = null;
            addHistory(task, { event: 'released', text: `Released (${st.name} left)` });
          }
        }
        delete state.students[token];
        addActivity(state, {
          type: 'system',
          text: `👋 ${st.name} was removed from the session`,
          level: 'warn',
        });
        return { status: 200, name: st.name };
      });
      if (outcome.status !== 200) return res.status(outcome.status).json({ error: outcome.error });
      // Drop the kicked student's live dashboard sockets so they stop being counted online.
      const evicted = evictStudent(sid);
      toast(`👋 ${outcome.name} was removed from the session`, 'warn', { student: outcome.name });
      return res.json({ ok: true, evicted });
    })
  );

  // Unknown /api/* paths → JSON 404; known path with the wrong method → JSON 405 (item 7).
  api.use((req, res) => {
    const p = req.path || '/';
    const allowed = new Set();
    for (const r of API_ROUTES) {
      if (r.re.test(p)) allowed.add(r.method);
    }
    // Express answers HEAD wherever GET is routed (item 193).
    if (allowed.has('GET')) allowed.add('HEAD');
    if (allowed.size) {
      const allowHeader = [...allowed, 'OPTIONS'].join(', ');
      try { res.set('Allow', allowHeader); } catch {}
      // CORS-style preflight on a known route: answer 204 with the Allow header (item 152).
      if (String(req.method || '').toUpperCase() === 'OPTIONS') return res.status(204).end();
      return res.status(405).json({ error: `Method ${String(req.method || '').toUpperCase()} not allowed for ${safePath(req.originalUrl || p)}` });
    }
    return res.status(404).json({ error: 'Not found' });
  });

  router.use('/api', api);

  // ----- Git smart HTTP ----------------------------------------------------

  router.use('/git', (req, res) => {
    try {
      // Throttle pushes (item 5: submit path) per client IP — generous burst for a classroom.
      const u = String(req.originalUrl || req.url || '');
      if (String(req.method || '').toUpperCase() === 'POST' && /git-receive-pack(?:\?|$|\/)/.test(u)) {
        const r = takeToken(`gitpush:${clientIp(req)}`, { capacity: 20, refillPerSec: 0.5 });
        if (!r.ok) {
          try {
            res.statusCode = 429;
            res.setHeader('Retry-After', String(r.retryAfterSec));
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store');
            res.end('Too many pushes — slow down and try again shortly.\n');
          } catch {}
          return;
        }
      }
      handleGit(req, res);
    } catch {
      try {
        if (!res.headersSent) res.status(500).send('git error');
        else res.end();
      } catch {}
    }
  });

  // ----- Live preview ------------------------------------------------------

  router.use('/live', (req, res) => {
    loadMod('./deploy.js')
      .then((deploy) => {
        if (typeof deploy.serveLive !== 'function') throw new Error('serveLive missing');
        deploy.serveLive(req, res);
      })
      .catch((err) => handleLiveFailure(err, res));
  });

  // ----- Static dashboard --------------------------------------------------

  // Gzip + ETag static middleware (items 89/90) — same asset cache as /live/.
  router.use(createStaticMiddleware(CONFIG.webDir, { cacheControl: 'no-cache' }));

  const webIndex = path.join(CONFIG.webDir, 'index.html');
  router.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path.startsWith('/api/')) return next();
    if (req.path.startsWith('/git/') || req.path.startsWith('/live/')) return next();
    // An unknown path that looks like a file (/main.jss, /favicon.ico) is a missing asset,
    // not a client-side route: answer 404 so the browser reports a failed script load
    // instead of parsing index.html as JavaScript (item 211).
    if (/\.[a-z0-9]{1,8}$/i.test(req.path) && !/\.html?$/i.test(req.path)) {
      return res.status(404).type('text/plain').send('Not found');
    }
    if (fs.existsSync(webIndex)) {
      return res.sendFile(webIndex, (err) => {
        if (err) next();
      });
    }
    return res.status(404).type('text/plain').send('VibeClass web dashboard not built yet');
  });

  // Final error handler — every failure becomes JSON (never crashes the server).
  router.use(apiErrorHandler);

  return router;
}

/**
 * Final API error handler (exported for tests). 4xx errors keep their message; 5xx errors
 * are logged server-side and answered with a generic message so internal paths/stack
 * details never leak to HTTP clients.
 */
export function apiErrorHandler(err, req, res, next) {
  // eslint-disable-next-line no-unused-vars
  void next;
  try {
    const status = Number(err && (err.status || err.statusCode)) || 500;
    const isParse = err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError);
    const isTooLarge = err && (err.type === 'entity.too.large' || status === 413);
    const isCharset = err && (err.type === 'charset.unsupported' || err.type === 'encoding.unsupported');
    let code = 500;
    let message = String((err && err.message) || 'Internal server error').slice(0, 300);
    if (isParse) {
      code = 400;
      message = 'Invalid JSON body';
    } else if (isTooLarge) {
      code = 413;
      message = 'Request body too large (max 256KB)';
    } else if (isCharset) {
      code = 415;
      message = 'Unsupported request encoding';
    } else if (status >= 400 && status < 600) {
      code = status;
    }
    if (code >= 500) {
      try {
        const detail = err && (err.stack || err.message) ? String(err.stack || err.message) : String(err);
        logEvent('error', `request_failed ${req && req.method} ${safePath(req && (req.originalUrl || req.url))} ${code}: ${detail.slice(0, 400)}`);
      } catch {}
      message = 'Internal server error';
    }
    if (!res.headersSent) {
      res.status(code).json({ error: message });
    } else {
      try {
        res.end();
      } catch {}
    }
  } catch {
    try {
      if (!res.headersSent) res.status(500).end();
    } catch {}
  }
}
