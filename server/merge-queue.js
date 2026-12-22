// server/merge-queue.js — serial gate: validate student submission, merge to main, deploy.
// Queue jobs are persisted to data/queue.json so a restart resumes pending work and
// marks interrupted in-flight jobs as failed.
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG, toGitPath } from './config.js';
import { getState, mutate, addActivity, transitionTask, addHistory } from './state.js';
import { toast, broadcastState } from './events.js';
import {
  ensureQueueWorktree,
  getQueueDir,
  runCmd,
  runBuild,
  runTests,
  syntaxCheck,
  diffFiles,
  GATE_STEP_TIMEOUT_MS,
  noteGateJob,
  maybeRunGc,
} from './sandbox.js';
import { deploy } from './deploy.js';
import { reviewSubmission } from './agents/tester-agent.js';
import { logEvent } from './logger.js';

// Env for the server's own pushes to the bare repo. The pre-receive hook accepts
// updates to `main` only when this flag is present (HTTP pushes never carry it).
const GATE_PUSH_ENV = { VC_GATE_PUSH: '1' };

// Absolute wall-clock budget for one gate run. Every step timeout is additionally clamped
// to the remaining budget, so a gate job can never hang past this deadline.
const GATE_DEADLINE_MS = (() => {
  const n = Number(process.env.VC_GATE_DEADLINE_MS);
  return Number.isFinite(n) && n >= 1000 ? n : 150000;
})();
// Unexpected gate errors (not normal rejections) are retried with exponential backoff;
// after the last attempt the submission is rejected so the task is never left stuck.
const JOB_MAX_ATTEMPTS = (() => {
  const n = Number(process.env.VC_GATE_MAX_ATTEMPTS);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 3;
})();
const JOB_RETRY_BASE_MS = (() => {
  const n = Number(process.env.VC_GATE_RETRY_BASE_MS);
  return Number.isFinite(n) && n >= 0 ? n : 300;
})();

/** Exponential backoff (ms) before retry `attempt` (1-based), capped at 10s. */
export function gateRetryDelayMs(attempt, baseMs = JOB_RETRY_BASE_MS) {
  const base = Number.isFinite(Number(baseMs)) ? Math.max(0, Number(baseMs)) : 300;
  return Math.min(10000, base * 2 ** Math.max(0, (Number(attempt) || 1) - 1));
}

/**
 * Run one gate job attempt with exponential backoff retries.
 * Used by the pump so an unexpected (non-rejection) error is retried instead of
 * silently dropping the job; after the final attempt the error is returned so the
 * caller can reject the submission and never leave a task stuck in 'gating'.
 */
export async function runGateJobWithRetry(fn, opts = {}) {
  const max = Math.max(1, Math.floor(Number(opts.maxAttempts) || JOB_MAX_ATTEMPTS));
  const baseMs = Number.isFinite(Number(opts.baseMs)) ? Math.max(0, Number(opts.baseMs)) : JOB_RETRY_BASE_MS;
  const sleepFn = typeof opts.sleepFn === 'function' ? opts.sleepFn : sleep;
  let lastErr = null;
  for (let attempt = 1; attempt <= max; attempt++) {
    try { opts.onAttempt?.(attempt, max); } catch { /* ignore */ }
    try {
      await fn(attempt);
      return { ok: true, attempts: attempt, error: null };
    } catch (e) {
      lastErr = e;
      try { opts.onError?.(e, attempt, max); } catch { /* ignore */ }
      if (attempt < max) {
        const delay = gateRetryDelayMs(attempt, baseMs);
        try { opts.onRetry?.(attempt, max, delay, e); } catch { /* ignore */ }
        await sleepFn(delay);
      }
    }
  }
  return { ok: false, attempts: max, error: lastErr };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0)));

// Set while a gate job is running (queue is serial) so git() can clamp timeouts to the
// job's remaining deadline and rejectSubmission can record the total gate duration.
let activeDeadlineAt = 0;
let activeGateT0 = 0;

/** Collapse output/reason to one clean line (strips ANSI, newlines, tabs). */
export function oneLine(s, cap = 240) {
  const t = String(s == null ? '' : s)
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const lim = Math.max(20, Number(cap) || 240);
  return t.length > lim ? `${t.slice(0, lim - 1)}…` : t;
}

const MAX_FILES = 25;
const MAX_BYTES = 300 * 1024;
const FORBIDDEN_EXACT = new Set(['AGENTS.md', 'vibe.mjs', 'package.json', 'package-lock.json', 'index.html', 'src/main.js']);
const FORBIDDEN_PREFIXES = ['scripts/', '.git/', '.github/'];

// ---------- glob matching (* and **, path-safe) ----------
function globToRegExp(pattern) {
  const p = String(pattern || '').replace(/\\/g, '/').trim();
  let re = '^';
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === '*') {
      if (p[i + 1] === '*') {
        // `**/` matches zero or more directories; bare `**` matches anything.
        if (p[i + 2] === '/') {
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
  re += '$';
  return new RegExp(re);
}

const globCache = new Map();
export function globMatch(pattern, filePath) {
  const p = String(pattern || '').replace(/\\/g, '/').trim();
  const f = String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!p || !f) return false;
  let re = globCache.get(p);
  if (!re) {
    re = globToRegExp(p);
    globCache.set(p, re);
  }
  return re.test(f);
}

/** Normalize a repo-relative path from git output; returns '' when it is unsafe. */
export function normalizeGatePath(file) {
  let f = String(file == null ? '' : file).trim().replace(/\\/g, '/').replace(/^\.\//, '');
  while (f.startsWith('./')) f = f.slice(2);
  if (!f) return '';
  if (f.includes('\0')) return '';
  if (f.startsWith('/') || /^[A-Za-z]:/.test(f)) return ''; // absolute / drive path
  const segs = f.split('/');
  if (segs.some((s) => s === '..' || s === '.')) return '';
  if (segs[0] === '.git') return '';
  return f;
}

/** Any dotfile/dot-directory segment (.git, .github, .env, .gitignore, …) is never allowed. */
function hasDotSegment(file) {
  return String(file || '')
    .replace(/\\/g, '/')
    .split('/')
    .some((s) => s.length > 1 && s.startsWith('.') && s !== '..');
}

export function isForbidden(file, allowedFiles) {
  const raw = String(file || '').replace(/\\/g, '/');
  const f = normalizeGatePath(raw);
  if (!f) return true; // unsafe path: traversal, absolute, .git, NUL
  const base = path.posix.basename(f);
  // Dotfiles and dot-directories (.git, .github, .env, .env.*, .gitignore …) — never allowed,
  // even if a task glob would match them. Secrets never ship through the gate.
  if (hasDotSegment(raw)) return true;
  if (base === '.env' || base.startsWith('.env.') || /\.(pem|key|p12|pfx)$/i.test(base)) return true;
  if (FORBIDDEN_PREFIXES.some((p) => f.startsWith(p))) return !allowedFiles.some((g) => globMatch(g, f));
  const forbidden = FORBIDDEN_EXACT.has(f);
  if (!forbidden) return false;
  // Forbidden unless explicitly allowed by an allowedFiles glob.
  return !allowedFiles.some((g) => globMatch(g, f));
}

// ---------- queue (persistent, serial, FIFO, one pending job per student) ----------
let jobs = []; // [{ key, submission, status: 'pending'|'running', enqueuedAt }]
const queuedKeys = new Set();
const recentlyDone = new Map(); // `${sha}|${branch}|${submissionId}` -> ts (dedupes repeated notifications)
let activePump = null;

function queueFilePath() {
  return CONFIG.queueFile || path.join(CONFIG.dataDir, 'queue.json');
}

export function persistQueue() {
  const file = queueFilePath();
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ updatedAt: Date.now(), jobs }, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    // Never leave a queue.json.<pid>.tmp behind when the write or rename fails (item 179).
    try { fs.rmSync(tmp, { force: true }); } catch {}
    try { logEvent('warn', 'queue_persist_failed', { error: String(e?.message || e).slice(0, 200) }); } catch {}
  }
}

function readQueueFile() {
  let raw;
  try {
    raw = fs.readFileSync(queueFilePath(), 'utf8');
  } catch (e) {
    // Quiet when the queue file simply doesn't exist yet; anything else is worth a warn.
    if (e && e.code !== 'ENOENT') {
      try { logEvent('warn', 'queue_read_failed', { error: String(e?.message || e).slice(0, 200) }); } catch {}
    }
    return [];
  }
  try {
    const obj = JSON.parse(raw);
    const list = Array.isArray(obj) ? obj : Array.isArray(obj?.jobs) ? obj.jobs : [];
    return list.filter((j) => j && typeof j === 'object' && j.submission && j.submission.sha && j.submission.branch);
  } catch (e) {
    // A corrupt queue.json used to silently drop every pending gate job at boot.
    try { logEvent('warn', 'queue_read_failed', { error: String(e?.message || e).slice(0, 200) }); } catch {}
    return [];
  }
}

/** Mark a job that was running when the server died/restarted as failed. */
async function failInterruptedJob(sub) {
  try {
    await mutate((state) => {
      const t = (state.tasks || []).find((x) => x && x.submission && x.submission.sha === sub.sha);
      if (!t) return;
      if (!['submitted', 'gating'].includes(t.status)) return;
      if (t.submission && t.submission.verdict) return;
      t.submission.verdict = 'rejected';
      t.submission.reason = 'Gate restarted before finishing — push again to re-submit';
      t.submission.checks = Array.isArray(t.submission.checks) ? t.submission.checks : [];
      t.submission.checks.push({ name: 'gate', ok: false, ms: 0, detail: 'interrupted by server restart' });
      if (!transitionTask(t, 'rejected', { event: 'rejected', text: 'Gate restarted mid-check; push again' }).ok) {
        t.status = 'rejected';
        addHistory(t, { event: 'rejected', text: 'Gate restarted mid-check; push again' });
      }
      addActivity(state, {
        type: 'reject',
        text: `"${t.title}" was interrupted by a server restart — push again`,
        taskId: t.id,
        level: 'warn',
      });
    });
  } catch (e) {
    try { logEvent('warn', 'queue_interrupted_fail', { error: String(e?.message || e).slice(0, 200) }); } catch {}
  }
}

/** Final failure of an unexpected gate-job error: reject the submission so the task is not stuck. */
async function failErroredJob(sub, attempts, err) {
  const detail = oneLine(String(err?.message || err), 200);
  const reason = oneLine(`gate error after ${attempts} attempt(s): ${detail}`, 260);
  try {
    await mutate((state) => {
      const t = (state.tasks || []).find(
        (x) => x && x.submission && x.submission.sha === sub.sha && x.submission.branch === sub.branch,
      );
      if (!t) return;
      if (!['submitted', 'gating'].includes(t.status)) return;
      if (t.submission && t.submission.verdict) return;
      t.submission.verdict = 'rejected';
      t.submission.reason = reason;
      t.submission.failedCheck = 'gate';
      t.submission.checks = Array.isArray(t.submission.checks) ? t.submission.checks : [];
      t.submission.checks.push({ name: 'gate', ok: false, ms: 0, detail });
      if (!transitionTask(t, 'rejected', { event: 'rejected', text: reason }).ok) {
        t.status = 'rejected';
        addHistory(t, { event: 'rejected', text: reason });
      }
      addActivity(state, {
        type: 'reject',
        text: `"${t.title}" rejected — ${reason}`,
        taskId: t.id,
        level: 'warn',
      });
    });
  } catch (e) {
    try { logEvent('warn', 'gate_job_fail_state', { error: String(e?.message || e).slice(0, 200) }); } catch {}
  }
  try { broadcastState(); } catch {}
}

export async function initMergeQueue() {
  jobs = [];
  queuedKeys.clear();
  recentlyDone.clear();
  activePump = null;

  const saved = readQueueFile();
  for (const j of saved) {
    const key = String(j.key || `${j.submission.sha}|${j.submission.branch}`);
    if (queuedKeys.has(key)) continue;
    if (j.status === 'running') {
      // In-flight when the process went down: mark failed, don't resume.
      await failInterruptedJob(j.submission);
      try { logEvent('warn', 'queue_resume', { action: 'marked_interrupted_job_failed', sha: j.submission.sha }); } catch {}
      continue;
    }
    queuedKeys.add(key);
    jobs.push({
      key,
      submission: j.submission,
      status: 'pending',
      attempts: 0,
      enqueuedAt: Number(j.enqueuedAt) || Date.now(),
    });
  }
  persistQueue();
  if (jobs.length) {
    try { logEvent('info', 'queue_resume', { action: 'resumed_pending_jobs', count: jobs.length }); } catch {}
    kick();
  }
}

export function getQueueWorktree() {
  return getQueueDir();
}

export function getQueueJobs() {
  return jobs.map((j) => ({
    key: j.key,
    status: j.status,
    attempts: j.attempts || 0,
    enqueuedAt: j.enqueuedAt,
    lastAttemptAt: j.lastAttemptAt || null,
    sha: j.submission?.sha,
    branch: j.submission?.branch,
  }));
}

function dedupeKey(submission) {
  return `${submission.sha}|${submission.branch}|${submission.id ?? ''}`;
}

function pruneRecentlyDone(now = Date.now()) {
  for (const [k, t] of recentlyDone) {
    if (now - t > 5 * 60 * 1000) recentlyDone.delete(k);
  }
}

/**
 * Add a submission to the tail of the queue (FIFO).
 * - the same sha+branch is never queued twice (already pending/running);
 * - the same submission (sha+branch+id) is never processed twice within 5 minutes;
 * - a task that is already merged is ignored;
 * - fairness: a student has at most one pending job — a newer push replaces their older
 *   pending one (the old submission is superseded in state anyway).
 */
export function enqueue(submission) {
  if (!submission || !submission.sha || !submission.branch) return false;
  const key = `${submission.sha}|${submission.branch}`;
  if (queuedKeys.has(key)) return false;
  pruneRecentlyDone();
  if (recentlyDone.has(dedupeKey(submission))) return false;
  try {
    const st = getState();
    const task = (st.tasks || []).find((t) => t && t.branch === submission.branch);
    if (task && task.status === 'merged') return false;
  } catch { /* state not ready: let the gate decide */ }
  if (submission.studentId) {
    const idx = jobs.findIndex((j) => j.status === 'pending' && j.submission && j.submission.studentId === submission.studentId);
    if (idx >= 0) {
      const [old] = jobs.splice(idx, 1);
      queuedKeys.delete(old.key);
    }
  }
  queuedKeys.add(key);
  jobs.push({ key, submission: { ...submission }, status: 'pending', attempts: 0, enqueuedAt: Date.now() });
  persistQueue();
  kick();
  return true;
}

export function queueDepth() {
  return jobs.length;
}

/**
 * True while a gate job is running or waiting. The shared queue worktree may be in use, so
 * callers that reset it (e.g. the freeze-end health audit) must back off (item 162).
 */
export function isGateBusy() {
  return !!(activePump || jobs.length > 0);
}

async function pump() {
  while (jobs.length) {
    const job = jobs[0];
    try {
      // Unexpected gate errors are retried with exponential backoff (never silently drop
      // the job); after the last attempt the submission is rejected with the error.
      const res = await runGateJobWithRetry(() => processSubmission(job.submission), {
        maxAttempts: JOB_MAX_ATTEMPTS,
        baseMs: JOB_RETRY_BASE_MS,
        onAttempt: (attempt) => {
          job.attempts = attempt;
          job.status = 'running';
          job.lastAttemptAt = Date.now();
          persistQueue();
        },
        onError: (e, attempt, max) => {
          try {
            logEvent('warn', 'gate_job_error', {
              sha: job.submission?.sha,
              attempt,
              max,
              error: oneLine(String(e?.message || e), 240),
            });
          } catch { /* ignore */ }
        },
        onRetry: (attempt, max) => {
          try {
            toast(`Gate hiccup — retrying ${shortSha(job.submission?.sha)} (${attempt}/${max})`, 'warn');
          } catch { /* ignore */ }
        },
      });
      if (!res.ok) {
        try {
          logEvent('error', 'gate_job_failed', {
            sha: job.submission?.sha,
            attempts: res.attempts,
            error: oneLine(String(res.error?.message || res.error), 240),
          });
        } catch { /* ignore */ }
        await failErroredJob(job.submission, res.attempts, res.error);
      }
    } finally {
      activeDeadlineAt = 0;
      activeGateT0 = 0;
      recentlyDone.set(dedupeKey(job.submission), Date.now());
      pruneRecentlyDone();
      jobs.shift();
      queuedKeys.delete(job.key);
      persistQueue();
    }
    await cleanupWorktree();
    noteGateJob();
    // Periodic git gc on the bare repo (fire and forget; never blocks the gate).
    maybeRunGc().catch(() => {});
  }
}

function kick() {
  if (activePump) return activePump;
  activePump = pump()
    .catch(() => {})
    .finally(() => {
      activePump = null;
    });
  return activePump;
}

export async function drain() {
  // Await the current pump until nothing is waiting and nothing is running.
  for (let i = 0; i < 100000; i++) {
    const p = activePump;
    if (p) await p.catch(() => {});
    if (!activePump && jobs.length === 0) return;
  }
}

/** Leave the shared queue worktree clean at origin/main after every job (all exit paths). */
async function cleanupWorktree() {
  try {
    const dir = getQueueDir();
    if (!fs.existsSync(path.join(dir, '.git'))) return;
    await git(dir, ['merge', '--abort'], 15000);
    await git(dir, ['reset', '--hard', 'HEAD'], 20000);
    const fetch = await git(dir, ['fetch', 'origin', '--prune'], 30000);
    if (fetch.ok) await git(dir, ['reset', '--hard', 'origin/main'], 20000);
    // -x also drops ignored build output (dist/) so a stale build can never be deployed.
    await git(dir, ['clean', '-fdx'], 20000);
  } catch {}
}

// ---------- helpers ----------
function findStudent(state, studentId) {
  const students = state?.students || {};
  for (const token of Object.keys(students)) {
    const s = students[token];
    if (s && s.id === studentId) return s;
  }
  return null;
}

function findTask(state, taskId) {
  return (state?.tasks || []).find((t) => t.id === taskId) || null;
}

function shortSha(s) {
  return String(s || '').slice(0, 7);
}

async function git(dir, args, timeoutMs = GATE_STEP_TIMEOUT_MS, env) {
  let t = timeoutMs;
  if (activeDeadlineAt > 0) {
    const left = activeDeadlineAt - Date.now();
    if (left <= 0) {
      return { ok: false, code: -1, stdout: '', stderr: '[gate deadline exceeded]', ms: 0, timedOut: true };
    }
    t = Math.max(1000, Math.min(timeoutMs, left));
  }
  return runCmd('git', args, { cwd: dir, timeoutMs: t, env });
}

function outOf(r, cap = 300) {
  const t = [r.stderr, r.stdout].filter(Boolean).join('\n').trim();
  return t.length > cap ? t.slice(-cap) : t;
}

/** Move a task to `rejected` through the central state machine (with safe fallback). */
function markRejected(t, text) {
  const res = transitionTask(t, 'rejected');
  if (!res.ok) {
    t.status = 'rejected';
  }
  addHistory(t, { event: 'rejected', text: String(text || '').slice(0, 240) });
}

/** Move a task to `merged` through the central state machine (with safe fallback). */
function markMerged(t, text) {
  const res = transitionTask(t, 'merged');
  if (!res.ok) {
    t.status = 'merged';
  }
  addHistory(t, { event: 'merged', text: String(text || '').slice(0, 240) });
}

// ---------- rejection ----------
async function rejectSubmission(sub, checks, reason, extra = {}) {
  const st = getState();
  const curTask = findTask(st, sub.taskId);
  const studentName = findStudent(st, sub.studentId)?.name || extra.studentName || 'Student';
  const checkList = Array.isArray(checks) ? checks : [];
  const failedCheck = checkList.find((c) => c && c.ok === false);
  const checkName = extra.checkName || failedCheck?.name || 'gate';
  // One-line reason that always names the failing check (e.g. "tests failed: …").
  let cleanReason = oneLine(reason, 260);
  if (!cleanReason) cleanReason = `${checkName} failed`;
  if (checkName !== 'gate' && !cleanReason.toLowerCase().includes(String(checkName).toLowerCase())) {
    cleanReason = oneLine(`${checkName} failed: ${cleanReason}`, 260);
  }
  const gateMs = activeGateT0 > 0 ? Math.max(0, Date.now() - activeGateT0) : 0;

  await mutate((state) => {
    const t = findTask(state, sub.taskId);
    if (!t || !t.submission || t.submission.sha !== sub.sha) return;
    if (t.claimedBy !== sub.studentId) return;
    markRejected(t, cleanReason);
    t.submission.verdict = 'rejected';
    t.submission.reason = cleanReason;
    t.submission.failedCheck = checkName;
    t.submission.checks = checkList;
    if (gateMs) t.submission.gateMs = gateMs;
    if (extra.review) t.submission.review = extra.review;
    const name = findStudent(state, sub.studentId)?.name || studentName;
    addActivity(state, {
      type: 'reject',
      text: `${name}'s "${t.title}" rejected — ${cleanReason.slice(0, 140)}`,
      student: name,
      taskId: t.id,
      level: 'warn',
    });
  });

  try { toast(`Rejected — fix & push again: ${cleanReason.slice(0, 160)}`, 'warn', { taskId: sub.taskId, student: studentName, sha: sub.sha }); } catch { /* ignore */ }
  try { broadcastState(); } catch { /* ignore */ }
  void curTask;
}

// ---------- main processor ----------
async function processSubmission(sub) {
  const checks = [];
  const gateT0 = Date.now();
  const deadlineAt = gateT0 + GATE_DEADLINE_MS;
  activeDeadlineAt = deadlineAt;
  activeGateT0 = gateT0;
  let currentStep = 'init';
  const remainingMs = (cap) => Math.max(1000, Math.min(cap, deadlineAt - Date.now()));
  const deadlineHit = () => Date.now() > deadlineAt;
  const timed = async (name, fn, { deadline = true } = {}) => {
    currentStep = name;
    const t0 = Date.now();
    let r;
    try {
      if (deadline && deadlineHit()) {
        throw new Error(`gate deadline exceeded (${GATE_DEADLINE_MS}ms) at step ${name}`);
      }
      r = await fn();
      if (deadline && r?.ok && deadlineHit()) {
        // A step that finished past the budget cannot be trusted to continue the merge.
        r = { ok: false, detail: `gate deadline exceeded (${GATE_DEADLINE_MS}ms) during step ${name}` };
      }
    } catch (e) {
      r = { ok: false, detail: oneLine(String(e?.message || e), 400) };
    }
    const entry = { name, ok: !!r?.ok, ms: Date.now() - t0, detail: oneLine(String(r?.detail || ''), 400) };
    checks.push(entry);
    return { ...r, ok: !!r?.ok };
  };

  // ---- Step 1: guard — still valid? ----
  // The Submission object carries no taskId; resolve its task by id or by sha+branch match.
  const state = getState();
  let task = sub.taskId != null ? findTask(state, sub.taskId) : null;
  if (!task || !task.submission || task.submission.sha !== sub.sha || task.submission.branch !== sub.branch) {
    task = (state.tasks || []).find(
      (t) => t && t.submission && t.submission.sha === sub.sha && t.submission.branch === sub.branch,
    ) || null;
  }
  if (!task) return;
  const current = task.submission;
  const studentId = current.studentId || task.claimedBy || sub.studentId;
  const student = findStudent(state, studentId);
  if (!student) return;
  if (task.claimedBy !== studentId) return;
  if (task.status !== 'submitted' && task.status !== 'gating') return;
  if (current.verdict) return; // already decided
  // Normalize the job object so downstream steps always have taskId/branch/sha/studentId.
  sub = {
    ...sub,
    id: current.id ?? sub.id,
    taskId: task.id,
    sha: current.sha,
    branch: current.branch,
    studentId,
    attempt: current.attempt || sub.attempt || 1,
  };

  const allowedFiles = Array.isArray(task.allowedFiles) ? task.allowedFiles : [];
  const taskSnapshot = {
    id: task.id,
    title: task.title,
    description: task.description,
    acceptance: task.acceptance || [],
    allowedFiles,
    points: task.points,
    difficulty: task.difficulty,
  };
  const studentName = student.name || 'Student';

  // ---- Prepare worktree ----
  let worktreeDir;
  try {
    worktreeDir = await ensureQueueWorktree();
  } catch (e) {
    const c = [{ name: 'scope', ok: false, ms: 0, detail: String(e?.message || e).slice(0, 300) }];
    await rejectSubmission(sub, c, `sandbox unavailable: ${String(e?.message || e).slice(0, 160)}`, { studentName });
    return;
  }

  // ---- Step 2: fetch branch + verify base is current main + scope check ----
  let files = [];
  let diff = '';
  let diffStat = [];
  const scope = await timed('scope', async () => {
    const fetch = await git(worktreeDir, ['fetch', 'origin', '--prune'], 60000);
    if (!fetch.ok) return { ok: false, detail: `fetch failed: ${outOf(fetch)}` };

    // Verify our origin/main matches the real main in the bare repo (re-fetch if not).
    const remoteMain = await git(worktreeDir, ['ls-remote', toGitPath(CONFIG.repoDir), 'refs/heads/main'], 30000);
    const remoteSha = remoteMain.ok ? String(remoteMain.stdout || '').trim().split(/\s+/)[0] : '';
    let base = await git(worktreeDir, ['rev-parse', '--verify', 'origin/main']);
    if (!base.ok) return { ok: false, detail: 'origin/main missing' };
    if (remoteSha && base.stdout.trim() !== remoteSha) {
      const refetch = await git(worktreeDir, ['fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main'], 60000);
      if (!refetch.ok) return { ok: false, detail: `could not refresh main: ${outOf(refetch)}` };
      base = await git(worktreeDir, ['rev-parse', '--verify', 'origin/main']);
      if (!base.ok) return { ok: false, detail: 'origin/main missing after refresh' };
      if (base.stdout.trim() !== remoteSha) {
        return { ok: false, detail: 'main moved while gating — push again to re-submit' };
      }
    }
    const backToMain = await git(worktreeDir, ['reset', '--hard', 'origin/main']);
    if (!backToMain.ok) return { ok: false, detail: `reset failed: ${outOf(backToMain)}` };
    await git(worktreeDir, ['clean', '-fd']);

    const branchFetch = await git(worktreeDir, ['fetch', 'origin', `refs/heads/${sub.branch}`], 60000);
    if (!branchFetch.ok) {
      return { ok: false, detail: `branch ${sub.branch} not found: ${outOf(branchFetch)}` };
    }
    const fh = await git(worktreeDir, ['rev-parse', '--verify', 'FETCH_HEAD']);
    if (!fh.ok) return { ok: false, detail: 'FETCH_HEAD missing after fetch' };
    const fetchedSha = fh.stdout.trim();
    if (sub.sha && fetchedSha !== sub.sha && !fetchedSha.startsWith(sub.sha) && !sub.sha.startsWith(fetchedSha)) {
      // Branch moved on after submission; the newer push will queue its own submission.
      return { ok: false, detail: `branch head ${shortSha(fetchedSha)} no longer matches submission ${shortSha(sub.sha)}` };
    }

    const d = await diffFiles(worktreeDir, 'origin/main', 'FETCH_HEAD');
    files = d.files.map((f) => f.path);
    diff = d.diff;
    diffStat = d.files.map((f) => ({ path: f.path, added: f.added, deleted: f.deleted, status: f.status }));
    if (files.length === 0) return { ok: false, detail: 'no changes relative to main' };
    if (files.length > MAX_FILES) return { ok: false, detail: `too many files changed (${files.length} > max ${MAX_FILES})` };

    const violations = [];
    for (const f of files) {
      const norm = String(f).replace(/\\/g, '/');
      if (isForbidden(norm, allowedFiles)) {
        const safe = normalizeGatePath(norm);
        violations.push(safe ? `forbidden file: ${safe}` : `unsafe path: ${norm.slice(0, 80)}`);
        continue;
      }
      if (!allowedFiles.some((g) => globMatch(g, norm))) {
        violations.push(`outside allowed files: ${normalizeGatePath(norm)}`);
      }
    }
    if (violations.length) return { ok: false, detail: violations.slice(0, 6).join('; ') };

    // Binary + size check.
    const numstat = await git(worktreeDir, ['diff', '--numstat', 'origin/main...FETCH_HEAD']);
    if (numstat.ok) {
      const bins = [];
      for (const line of numstat.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const parts = line.split('\t');
        if (parts[0] === '-' || parts[1] === '-') bins.push(parts.slice(2).join('\t'));
      }
      if (bins.length) return { ok: false, detail: `binary files not allowed: ${bins.slice(0, 4).join(', ')}` };
    }

    const lsTree = await git(worktreeDir, ['ls-tree', '-r', '-l', 'FETCH_HEAD']);
    if (lsTree.ok) {
      const sizes = new Map();
      for (const line of lsTree.stdout.split(/\r?\n/)) {
        const m = line.match(/^\S+\s+\S+\s+\S+\s+(\d+)\t(.+)$/);
        if (m) sizes.set(m[2].replace(/\\/g, '/'), Number(m[1]) || 0);
      }
      let total = 0;
      for (const f of files) total += sizes.get(String(f).replace(/\\/g, '/')) || 0;
      if (total > MAX_BYTES) {
        return { ok: false, detail: `changes too large (${Math.round(total / 1024)}KB > ${Math.round(MAX_BYTES / 1024)}KB)` };
      }
    }

    return { ok: true, detail: `${files.length} file(s) in scope` };
  });

  if (!scope.ok) {
    await rejectSubmission(sub, checks, `scope check failed: ${oneLine(scope.detail, 240)}`, { studentName });
    return;
  }

  // ---- Step 3: verify base is current main, then merge branch into worktree ----
  let mergedSha = null;
  let prevMainSha = null;
  const mergeStep = await timed('merge', async () => {
    // Item 33: never merge onto a stale base — HEAD, origin/main and the bare repo's main
    // must all agree right before we merge.
    const [headRef, baseRef, remoteRef] = await Promise.all([
      git(worktreeDir, ['rev-parse', '--verify', 'HEAD']),
      git(worktreeDir, ['rev-parse', '--verify', 'origin/main']),
      git(worktreeDir, ['ls-remote', toGitPath(CONFIG.repoDir), 'refs/heads/main'], 30000),
    ]);
    const prev = baseRef.ok ? baseRef.stdout.trim() : '';
    prevMainSha = prev || null;
    const headSha = headRef.ok ? headRef.stdout.trim() : '';
    const remoteSha = remoteRef.ok ? String(remoteRef.stdout || '').trim().split(/\s+/)[0] : '';
    if (!prev || !headSha) return { ok: false, detail: 'worktree has no base commit — push again to re-submit' };
    if (headSha !== prev) return { ok: false, detail: 'worktree is not at origin/main before merge — push again to re-submit' };
    if (remoteSha && remoteSha !== prev) {
      return { ok: false, detail: `main moved while gating (worktree ${shortSha(prev)} vs main ${shortSha(remoteSha)}) — push again to re-submit` };
    }

    const m = await git(worktreeDir, ['merge', '--no-ff', '--no-edit', 'FETCH_HEAD'], 60000);
    const unmerged = await git(worktreeDir, ['ls-files', '-u']);
    const hasConflicts = !m.ok || (unmerged.ok && unmerged.stdout.trim().length > 0);
    if (hasConflicts) {
      await git(worktreeDir, ['merge', '--abort']);
      return {
        ok: false,
        detail: "merge conflict: rebase on origin/main (`git pull --rebase origin main`) and push again",
        conflict: true,
      };
    }
    const head = await git(worktreeDir, ['rev-parse', 'HEAD']);
    mergedSha = head.ok ? head.stdout.trim() : '';
    if (!mergedSha) return { ok: false, detail: 'could not resolve merged HEAD' };
    return { ok: true, detail: `merged ${shortSha(mergedSha)}` };
  });

  if (!mergeStep.ok) {
    await rejectSubmission(sub, checks, mergeStep.detail, { studentName, checkName: 'merge' });
    return;
  }

  // ---- Step 4a: syntax (parallel) ----
  const syntax = await timed('syntax', async () => {
    const r = await syntaxCheck(worktreeDir, files);
    return { ok: r.ok, detail: r.ok ? `checked ${files.filter((f) => /\.(js|mjs)$/i.test(f)).length} js file(s)` : r.out.slice(0, 300) };
  });
  if (!syntax.ok) {
    await rejectSubmission(sub, checks, `syntax check failed: ${oneLine(syntax.detail, 240)}`, { studentName });
    return;
  }

  // ---- Step 4b: build (30s timeout, clamped to the gate deadline) ----
  let buildOut = '';
  let buildTimeoutMs = GATE_STEP_TIMEOUT_MS;
  const build = await timed('build', async () => {
    buildTimeoutMs = remainingMs(GATE_STEP_TIMEOUT_MS);
    const r = await runBuild(worktreeDir, buildTimeoutMs);
    buildOut = r.out || '';
    const suffix = r.timedOut ? ` (timed out after ${Math.round(buildTimeoutMs / 1000)}s)` : '';
    return { ok: r.ok, detail: r.ok ? 'build ok' : `build failed${suffix}: ${(r.out || '').slice(-300)}` };
  });
  if (!build.ok) {
    await rejectSubmission(sub, checks, `build failed: ${oneLine(buildOut || build.detail, 240)}`, { studentName });
    return;
  }

  // ---- Step 4c: tests (30s timeout, clamped to the gate deadline) ----
  let testOut = '';
  let testsOk = false;
  let testsTimeoutMs = GATE_STEP_TIMEOUT_MS;
  const tests = await timed('tests', async () => {
    testsTimeoutMs = remainingMs(GATE_STEP_TIMEOUT_MS);
    const r = await runTests(worktreeDir, testsTimeoutMs);
    testOut = r.out || '';
    testsOk = !!r.ok;
    const suffix = r.timedOut ? ` (timed out after ${Math.round(testsTimeoutMs / 1000)}s)` : '';
    return { ok: r.ok, detail: r.ok ? 'tests passed' : `tests failed${suffix}: ${(r.out || '').slice(-300)}` };
  });
  if (!tests.ok) {
    await rejectSubmission(sub, checks, `tests failed: ${oneLine(testOut || tests.detail, 240)}`, { studentName });
    return;
  }

  // ---- Step 5: AI review (heuristic fallback inside reviewSubmission) ----
  let review = null;
  const aiReviewOn = !!getState()?.session?.sprint?.aiReview;
  if (aiReviewOn) {
    const ai = await timed('ai-review', async () => {
      try {
        review = await reviewSubmission({
          task: taskSnapshot,
          diff,
          changedFiles: files,
          diffStat,
          buildOut,
          testOut,
          testsOk,
          attempt: current.attempt || 1,
        });
      } catch (e) {
        review = {
          decision: 'approve',
          confidence: 0.5,
          summary: `auto-approved (heuristic: reviewer error — ${files.length} file(s) changed, tests passed)`,
          issues: [],
          suggestions: [],
          source: 'heuristic',
          provider: 'heuristic',
        };
        void e;
      }
      const blockers = (review.issues || []).filter((i) => i && i.severity === 'blocker');
      const blocking = review.decision === 'reject' && Number(review.confidence) >= 0.6 && blockers.length > 0;
      return {
        ok: !blocking,
        detail: `${review.decision} (${Math.round((Number(review.confidence) || 0) * 100)}%, ${review.source || 'llm'}${review.provider ? `/${review.provider}` : ''}) — ${String(review.summary || '').slice(0, 200)}`,
        blocking,
        blockers,
      };
    });
    if (!ai.ok) {
      const first = (ai.blockers && ai.blockers[0]?.message) || ai.detail;
      await rejectSubmission(sub, checks, `ai-review rejected: ${oneLine(String(review?.summary || first), 200)}`, {
        studentName,
        review,
      });
      return;
    }
  }

  // ---- Step 6: push merged HEAD to bare repo main (retry once after re-fetch) ----
  // Once we push, we must finish deploy/rollback even if the deadline expires; the
  // deadline is enforced before push and all git calls are already budget-clamped.
  const push = await (async () => {
    if (deadlineHit()) {
      return { ok: false, detail: `gate deadline exceeded (${GATE_DEADLINE_MS}ms) before pushing to main` };
    }
    const attemptPush = async () => git(worktreeDir, ['push', toGitPath(CONFIG.repoDir), 'HEAD:main'], 60000, GATE_PUSH_ENV);
    let p = await attemptPush();
    if (p.ok) return { ok: true, detail: 'pushed to main' };
    // Retry once: main moved underneath us — fetch the latest main, merge it into our
    // merge commit (same content tree, no new conflicts expected), and push again.
    await git(worktreeDir, ['fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main'], 60000);
    const again = await git(worktreeDir, ['merge', '--no-ff', '--no-edit', 'origin/main'], 60000);
    if (!again.ok) {
      await git(worktreeDir, ['merge', '--abort']);
      return { ok: false, detail: "main moved while gating and could not be merged cleanly: rebase on origin/main (`git pull --rebase origin main`) and push again" };
    }
    p = await attemptPush();
    if (p.ok) {
      const head = await git(worktreeDir, ['rev-parse', 'HEAD']);
      if (head.ok && head.stdout.trim()) mergedSha = head.stdout.trim();
      return { ok: true, detail: 'pushed to main (retry after refreshing main)' };
    }
    return { ok: false, detail: `push to main failed: ${outOf(p)}` };
  })();

  // Fold the push outcome into the merge check detail (keeps check names to contract).
  const mergeCheck = checks.find((c) => c.name === 'merge');
  if (mergeCheck) {
    mergeCheck.ok = push.ok;
    mergeCheck.detail = push.ok ? `merged ${shortSha(mergedSha)}; ${push.detail}` : push.detail;
  } else {
    checks.push({ name: 'merge', ok: push.ok, ms: 0, detail: push.detail });
  }
  if (!push.ok) {
    await rejectSubmission(sub, checks, push.detail, { studentName });
    return;
  }

  // ---- Step 7: deploy (rollback main on failure) ----
  // Never cut deploy short with the deadline: after the push to main, deploy or rollback
  // must complete so main and the live pointer cannot diverge.
  const deployStep = await timed('deploy', async () => {
    let d;
    try {
      d = await deploy(mergedSha, worktreeDir);
    } catch (e) {
      d = { ok: false, error: String(e?.message || e) };
    }
    if (d.ok) return { ok: true, detail: `deployed ${shortSha(mergedSha)}` };

    // Roll main back to the previous sha (server-side push: allowed by the hook via VC_GATE_PUSH).
    const rollbackMain = prevMainSha
      ? await git(worktreeDir, ['push', '--force', toGitPath(CONFIG.repoDir), `${prevMainSha}:main`], 60000, GATE_PUSH_ENV)
      : null;
    const rbNote = rollbackMain && !rollbackMain.ok ? ' (main rollback also failed)' : '';
    return { ok: false, detail: `deploy failed: ${oneLine(String(d.error || 'unknown error'), 200)}${rbNote}` };
  }, { deadline: false });
  if (!deployStep.ok) {
    await rejectSubmission(sub, checks, deployStep.detail, { studentName });
    return;
  }

  // ---- Step 8: commit state + celebrate ----
  let approvedTask = null;
  await mutate((state) => {
    const t = findTask(state, sub.taskId);
    if (!t || !t.submission || t.submission.sha !== sub.sha) return;
    if (t.claimedBy !== sub.studentId) return;
    markMerged(t, `Merged ${shortSha(mergedSha)} and deployed`);
    t.mergedSha = mergedSha;
    t.submission.verdict = 'approved';
    t.submission.reason = null;
    t.submission.failedCheck = null;
    t.submission.checks = checks;
    t.submission.gateMs = Math.max(0, Date.now() - gateT0);
    if (review) t.submission.review = review;

    const st = findStudent(state, sub.studentId);
    const name = st?.name || studentName;
    if (st) {
      st.points = (Number(st.points) || 0) + (Number(t.points) || 0);
      st.completed = (Number(st.completed) || 0) + 1;
    }
    addActivity(state, {
      type: 'merge',
      text: `${name} merged "${t.title}" (+${Number(t.points) || 0} pts)`,
      student: name,
      taskId: t.id,
      level: 'good',
    });
    approvedTask = { id: t.id, title: t.title, points: t.points };
  });

  try {
    toast(`🎉 Merged! ${approvedTask?.title || taskSnapshot.title} — ${studentName}`, 'fun', {
      taskId: taskSnapshot.id,
      student: studentName,
      sha: mergedSha,
      celebration: true,
    });
  } catch { /* ignore */ }
  try { broadcastState(); } catch { /* ignore */ }
}
