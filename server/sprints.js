// VibeClass — sprint phase machine (lobby → sprint → freeze → review → between).
import { getState, mutate, addActivity, slugify, makeTask, transitionTask, addHistory } from './state.js';
import { broadcastState, toast } from './events.js';

let ticker = null;
let transitioning = false;
let sessionEpoch = 0;
let reviewPromise = null;
let lastReviewFinishedAt = 0;
const managers = new Map();

const FREEZE_GRACE_MS = 20000;
// POST /api/teacher/review is refused while a review is this fresh (item 165).
const REVIEW_COOLDOWN_MS = 30000;

async function loadMod(name) {
  if (managers.has(name)) {
    const cached = managers.get(name);
    if (cached.ok) return cached.value;
    managers.delete(name);
  }
  try {
    const value = await import(name);
    managers.set(name, { ok: true, value });
    return value;
  } catch (err) {
    throw err;
  }
}

function withTimeout(promise, ms, label = 'timeout') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

function trunc(s, n = 2000) {
  const str = String(s == null ? '' : s);
  return str.length > n ? `${str.slice(0, n)}…` : str;
}

/**
 * A crash/restart during the `review` phase used to leave the class stuck forever:
 * tick() ignores `review`, startSprint() answers 409 for it, and the in-process review
 * promise is gone. Advance the sprint to `between` so the break/autoNext flow resumes.
 */
export function readResumedSprintState(state) {
  return !!(state && state.session && state.session.sprint && state.session.sprint.phase === 'review');
}

export function recoverInterruptedReview(state) {
  const sp = state && state.session && state.session.sprint;
  if (!sp || sp.phase !== 'review') return false;
  sp.phase = 'between';
  sp.startedAt = null;
  sp.remainingMs = null;
  // breakSec = 0 legitimately skips the break (same rule as onFreezeEnd).
  const rawBreak = Number(sp.breakSec);
  const brk = Math.max(0, Number.isFinite(rawBreak) ? rawBreak : 20) * 1000;
  sp.endsAt = sp.autoNext ? Date.now() + brk : null;
  addActivity(state, {
    type: 'sprint',
    text: `♻️ Recovered sprint ${sp.number} after an interrupted manager review`,
    level: 'warn',
  });
  return true;
}

export function initSprints() {
  if (ticker) return;
  try {
    if (readResumedSprintState(getState())) {
      mutate((state) => {
        recoverInterruptedReview(state);
      }).catch(() => {});
    }
  } catch { /* store not ready — nothing to recover */ }
  ticker = setInterval(() => {
    tick().catch(() => {});
  }, 250);
  if (ticker.unref) ticker.unref();
}

/** Stop the phase ticker (graceful shutdown). */
export function stopSprints() {
  try {
    if (ticker) clearInterval(ticker);
  } catch {}
  ticker = null;
}

/** autoNext may only start a sprint when there is work to do or people to do it (item 19). */
export function canAutoStart(state) {
  try {
    const students = Object.keys(state.students || {}).length;
    const backlog = (state.tasks || []).filter((t) => t && t.status === 'backlog').length;
    return students > 0 || backlog > 0;
  } catch {
    return false;
  }
}

async function tick() {
  if (transitioning) return;
  let sp;
  try {
    sp = getState().session.sprint;
  } catch {
    return;
  }
  const now = Date.now();
  if (sp.phase === 'sprint' && sp.endsAt && now >= sp.endsAt) {
    await onSprintTimeUp();
  } else if (sp.phase === 'freeze' && sp.endsAt && now >= sp.endsAt) {
    await onFreezeEnd();
  } else if (sp.phase === 'between' && sp.endsAt && now >= sp.endsAt) {
    if (sp.autoNext && canAutoStart(getState())) {
      const r = await startSprint({ by: 'auto' });
      if (!r.ok) {
        // Could not start (e.g. review in progress): stop retrying every tick.
        await mutate((state) => {
          const s = state.session.sprint;
          if (s.phase === 'between') s.endsAt = null;
        }).catch(() => {});
      }
    } else {
      await mutate((state) => {
        const s = state.session.sprint;
        if (s.phase === 'between') s.endsAt = null;
      }).catch(() => {});
    }
  }
}

async function onSprintTimeUp() {
  if (transitioning) return;
  transitioning = true;
  try {
    const did = await mutate((state) => {
      const sp = state.session.sprint;
      if (sp.phase !== 'sprint') return false;
      if (!sp.endsAt || Date.now() < sp.endsAt) return false;
      sp.phase = 'freeze';
      sp.endsAt = Date.now() + FREEZE_GRACE_MS;
      sp.remainingMs = null;
      addActivity(state, {
        type: 'sprint',
        text: `⏰ Freeze! Sprint ${sp.number} — push your work now (20s grace)`,
        level: 'warn',
      });
      return true;
    });
    if (did) {
      toast('⏰ Time! Freeze', 'warn', { sound: 'freeze', phase: 'freeze' });
      broadcastState();
    }
  } catch {
  } finally {
    transitioning = false;
  }
}

/**
 * Drain the gate queue with a bounded wait. `drained` is true only when drain() returned
 * before the timeout AND no gate job is still in flight (item 162).
 */
export async function drainGateQueue(timeoutMs = 90000) {
  let timedOut = false;
  try {
    const mq = await loadMod('./merge-queue.js');
    if (typeof mq.drain === 'function') {
      try {
        await withTimeout(mq.drain(), timeoutMs, 'drain timeout');
      } catch {
        timedOut = true;
      }
    }
    if (typeof mq.isGateBusy === 'function' && mq.isGateBusy()) return { drained: false, timedOut };
    return { drained: !timedOut, timedOut };
  } catch {
    // Queue module unavailable / drain threw: we cannot prove the worktree is idle.
    return { drained: false, timedOut };
  }
}

async function runHealthAudit() {
  try {
    const sandbox = await loadMod('./sandbox.js');
    const dir = await sandbox.ensureQueueWorktree();
    const build = await sandbox.runBuild(dir);
    const tests = await sandbox.runTests(dir);
    return {
      ok: !!(build && build.ok && tests && tests.ok),
      build: { ok: !!(build && build.ok), ms: Number(build && build.ms) || 0, out: trunc(build && build.out, 1500) },
      tests: { ok: !!(tests && tests.ok), ms: Number(tests && tests.ms) || 0, out: trunc(tests && tests.out, 1500) },
      at: Date.now(),
    };
  } catch (err) {
    return { ok: null, error: trunc(err && err.message ? err.message : err, 300), at: Date.now() };
  }
}

/**
 * Freeze-end task cleanup (exported for tests). Releases claimed/rejected tasks to backlog;
 * marks submitted/gating stragglers with no verdict as rejected — but only when the gate
 * queue has actually drained (item 167): a still-running gate job would otherwise mark the
 * same task `merged` afterwards, diverging from the backlog state set here.
 */
export function applyFreezeCleanup(state, drainInfo = { drained: true }) {
  const drained = !!drainInfo.drained;
  for (const task of state.tasks || []) {
    if (!task) continue;
    if (task.status === 'claimed' || task.status === 'rejected') {
      const wasRejected = task.status === 'rejected';
      if (!transitionTask(task, 'backlog').ok) {
        task.status = 'backlog';
        task.claimedBy = null;
        task.claimedAt = null;
      }
      // A carried-over task must not keep the previous student's submission (item 178):
      // the next claimer would otherwise inherit its sha/verdict/attempt count.
      task.submission = null;
      addHistory(task, {
        event: 'released',
        text: wasRejected
          ? 'Carried over to backlog at sprint freeze (was rejected, not merged)'
          : 'Released at freeze (not submitted)',
      });
    } else if (
      drained &&
      (task.status === 'submitted' || task.status === 'gating') &&
      task.submission &&
      task.submission.verdict == null
    ) {
      task.submission.verdict = 'rejected';
      task.submission.reason = 'submitted after sprint freeze — push again next sprint';
      if (!Array.isArray(task.submission.checks)) task.submission.checks = [];
      if (!transitionTask(task, 'backlog').ok) {
        task.status = 'backlog';
        task.claimedBy = null;
        task.claimedAt = null;
      }
      // Same as the carry-over branch above: the dropped submission is recorded in history,
      // but the task returns to the backlog clean (item 178).
      task.submission = null;
      addHistory(task, { event: 'rejected', text: 'Submission dropped at freeze' });
      addActivity(state, {
        type: 'reject',
        text: `⏱️ "${task.title}" submission dropped at freeze`,
        taskId: task.id,
        level: 'warn',
      });
    }
  }
}

async function onFreezeEnd() {
  if (transitioning) return;
  transitioning = true;
  const epoch = sessionEpoch;
  try {
    const entered = await mutate((state) => {
      const sp = state.session.sprint;
      if (sp.phase !== 'freeze') return false;
      sp.phase = 'review';
      sp.endsAt = null;
      sp.remainingMs = null;
      addActivity(state, {
        type: 'sprint',
        text: `🧑‍⚖️ Sprint ${sp.number} freeze ended — collecting the gate queue`,
        level: 'info',
      });
      return true;
    });
    if (!entered) return;
    toast('🧑‍⚖️ Managers reviewing…', 'info', { sound: 'review', phase: 'review' });
    broadcastState();

    // Drain the merge queue (bounded wait) before judging stragglers.
    const drainInfo = await drainGateQueue(90000);
    if (epoch !== sessionEpoch) return;

    // Reject stragglers still queued + release claimed-but-unsubmitted tasks.
    await mutate((state) => {
      if (state.session.sprint.phase !== 'review') return;
      applyFreezeCleanup(state, drainInfo);
    });
    if (epoch !== sessionEpoch) return;

    // Full test health audit on main — only when the gate queue is idle: the audit resets the
    // shared queue worktree, which would stomp files under a gate job still running (item 162).
    const health = drainInfo.drained
      ? await runHealthAudit()
      : { ok: null, skipped: true, reason: 'gate queue still busy — health audit skipped', at: Date.now() };
    if (epoch !== sessionEpoch) return;
    await mutate((state) => {
      if (state.session.sprint.phase !== 'review') return;
      state.session.sprint.health = health;
    }).catch(() => {});

    // Manager review (adds reviewSummary + new tasks).
    await runManagerReview().catch(() => {});
    if (epoch !== sessionEpoch) return;

    let breakMs = null;
    await mutate((state) => {
      const sp = state.session.sprint;
      if (sp.phase !== 'review') return;
      sp.phase = 'between';
      sp.startedAt = null;
      sp.remainingMs = null;
      // breakSec = 0 legitimately skips the break (Number(0) || 20 would wrongly force 20s).
      const rawBreak = Number(sp.breakSec);
      const brk = Math.max(0, Number.isFinite(rawBreak) ? rawBreak : 20) * 1000;
      sp.endsAt = sp.autoNext ? Date.now() + brk : null;
      breakMs = brk;
      addActivity(state, {
        type: 'sprint',
        text: sp.autoNext
          ? brk === 0
            ? `✅ Sprint ${sp.number} complete — next sprint starting now`
            : `✅ Sprint ${sp.number} complete — next sprint starts in ${Math.round(brk / 1000)}s`
          : `✅ Sprint ${sp.number} complete — waiting for teacher to start the next sprint`,
        level: 'good',
      });
    });
    toast(
      breakMs === 0 ? '▶️ Next sprint starting' : '☕ Between sprints',
      'info',
      { sound: breakMs === 0 ? 'go' : 'break', phase: 'between' }
    );
    broadcastState();
  } catch {
  } finally {
    transitioning = false;
  }
}

export async function startSprint({ by = 'teacher' } = {}) {
  try {
    const result = await mutate((state) => {
      const sp = state.session.sprint;
      if (sp.phase === 'sprint' || sp.phase === 'freeze') {
        return { ok: false, error: 'A sprint is already running' };
      }
      if (sp.phase === 'review') {
        return { ok: false, error: 'Manager review is in progress' };
      }
      if (by === 'auto' && !canAutoStart(state)) {
        return { ok: false, error: 'No students and no backlog tasks — auto-start skipped' };
      }
      const now = Date.now();
      const durationMs = Math.max(10, Number(sp.durationSec) || 600) * 1000;
      sp.number = (Number(sp.number) || 0) + 1;
      sp.phase = 'sprint';
      sp.startedAt = now;
      sp.endsAt = now + durationMs;
      sp.remainingMs = null;
      addActivity(state, {
        type: 'sprint',
        text: `🚀 Sprint ${sp.number} started (${Math.round(durationMs / 1000)}s)${by === 'auto' ? '' : ` by ${by}`}`,
        level: 'fun',
      });
      return { ok: true, number: sp.number };
    });
    if (result.ok) {
      toast(`🚀 Sprint ${result.number} started!`, 'good', { sound: 'go', phase: 'sprint' });
      broadcastState();
    }
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

/**
 * Pause the running countdown. Runs inside mutate() so the clock change serializes with
 * every other state write, and reports whether it actually applied (lobby/review → 409).
 */
export async function pauseSprint() {
  let out;
  try {
    out = await mutate((state) => {
      const sp = state.session.sprint;
      if (sp.remainingMs != null) return { ok: false, error: 'Sprint is already paused' };
      if (sp.phase !== 'sprint' && sp.phase !== 'freeze' && sp.phase !== 'between') {
        return { ok: false, error: `Nothing to pause in phase ${sp.phase}` };
      }
      if (!sp.endsAt) return { ok: false, error: 'Sprint has no running clock' };
      const remaining = Math.max(0, Number(sp.endsAt) - Date.now());
      sp.remainingMs = remaining;
      sp.endsAt = null;
      return { ok: true, phase: sp.phase, remainingMs: remaining };
    });
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
  if (out.ok) toast('⏸️ Sprint paused', 'warn', { sound: 'pause' });
  return out;
}

export async function resumeSprint() {
  let out;
  try {
    out = await mutate((state) => {
      const sp = state.session.sprint;
      if (sp.remainingMs == null) return { ok: false, error: 'Sprint is not paused' };
      const remaining = Math.max(0, Number(sp.remainingMs) || 0);
      sp.remainingMs = null;
      sp.endsAt = Date.now() + remaining;
      return { ok: true, phase: sp.phase, endsAt: sp.endsAt };
    });
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
  if (out.ok) toast('▶️ Sprint resumed', 'info', { sound: 'resume' });
  return out;
}

export async function extendSprint(sec) {
  const add = Math.round(Number(sec));
  if (!Number.isFinite(add) || add <= 0) return { ok: false, error: 'sec must be a positive number' };
  const clamped = Math.min(3600, add);
  let out;
  try {
    out = await mutate((state) => {
      const sp = state.session.sprint;
      if (sp.remainingMs != null) {
        sp.remainingMs = Math.max(0, Number(sp.remainingMs) || 0) + clamped * 1000;
        return { ok: true, phase: sp.phase, addedSec: clamped };
      }
      if ((sp.phase === 'sprint' || sp.phase === 'freeze' || sp.phase === 'between') && sp.endsAt) {
        sp.endsAt = Number(sp.endsAt) + clamped * 1000;
        return { ok: true, phase: sp.phase, addedSec: clamped };
      }
      return { ok: false, error: `Nothing to extend in phase ${sp.phase}` };
    });
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
  if (out.ok) toast(`⏱️ Added ${clamped}s`, 'info', { sound: 'extend' });
  return out;
}

export async function endSprintNow() {
  let out;
  try {
    out = await mutate((state) => {
      const sp = state.session.sprint;
      if (sp.phase !== 'sprint') {
        return { ok: false, error: `No sprint is running (phase: ${sp.phase})` };
      }
      sp.phase = 'freeze';
      sp.endsAt = Date.now() + FREEZE_GRACE_MS;
      sp.remainingMs = null;
      addActivity(state, {
        type: 'sprint',
        text: `⏰ Teacher ended sprint ${sp.number} — freeze (20s grace)`,
        level: 'warn',
      });
      return { ok: true, phase: sp.phase };
    });
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
  if (out.ok) {
    toast('⏰ Time! Freeze', 'warn', { sound: 'freeze', phase: 'freeze' });
    broadcastState();
  }
  return out;
}

function normalizeNewTask(t) {
  if (!t || typeof t !== 'object' || !String(t.title || '').trim()) return null;
  const slug = slugify(t.slug || t.title);
  return {
    title: String(t.title).trim().slice(0, 140),
    description: String(t.description || ''),
    acceptance: Array.isArray(t.acceptance) ? t.acceptance.map(String) : [],
    allowedFiles:
      Array.isArray(t.allowedFiles) && t.allowedFiles.length
        ? t.allowedFiles.map(String)
        : [`src/features/${slug}*.js`, `src/features/${slug}*.css`, `test/${slug}*.test.mjs`],
    points: Number.isFinite(Number(t.points)) ? Number(t.points) : undefined,
    difficulty: ['easy', 'medium', 'hard'].includes(t.difficulty) ? t.difficulty : 'medium',
    slug,
  };
}

function fmtDuration(ms) {
  const total = Math.max(0, Math.round(Number(ms) / 1000));
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return s ? `${m}m ${s}s` : `${m}m`;
}

/**
 * Heuristic kudos for the sprint recap (wave 2): always available, even with no LLM.
 * Built from real numbers so the recap card never looks empty when work was merged.
 */
export function synthesizeKudos(byStudent, merged, sprintNumber) {
  const out = [];
  const seen = new Set();
  const push = (name, reason) => {
    const n = String(name || '').trim();
    if (!n || seen.has(n) || out.length >= 3) return;
    seen.add(n);
    out.push({ student: n, reason: String(reason).slice(0, 220), source: 'heuristic' });
  };
  const ranked = [...byStudent.values()].sort(
    (a, b) => b.points - a.points || b.tasks - a.tasks || String(a.name).localeCompare(String(b.name))
  );
  if (ranked[0] && ranked[0].points > 0) {
    push(
      ranked[0].name,
      `Top scorer of sprint ${sprintNumber}: ${ranked[0].points} pts from ${ranked[0].tasks} merged task${ranked[0].tasks === 1 ? '' : 's'}`
    );
  }
  let fastest = null;
  for (const { t, mergedTs } of merged) {
    const claimedAt = Number(t.claimedAt) || 0;
    if (!(claimedAt > 0 && mergedTs > claimedAt)) continue;
    const ms = mergedTs - claimedAt;
    if (!fastest || ms < fastest.ms) fastest = { t, ms };
  }
  if (fastest && fastest.t.claimedBy) {
    const name = byStudent.get(fastest.t.claimedBy)?.name || fastest.t.claimedBy;
    push(name, `Fastest merge: "${fastest.t.title}" claimed → merged in ${fmtDuration(fastest.ms)}`);
  }
  const comeback = merged.find(({ t }) => t.submission && (Number(t.submission.attempt) || 0) >= 2);
  if (comeback && comeback.t.claimedBy) {
    const name = byStudent.get(comeback.t.claimedBy)?.name || comeback.t.claimedBy;
    push(name, `Bounce back: kept going after a rejection and merged "${comeback.t.title}" on attempt ${Number(comeback.t.submission.attempt)}`);
  }
  const helper = merged.find(({ t }) => byStudent.get(t.claimedBy) && (Number(byStudent.get(t.claimedBy).helpers) || 0) > 0);
  if (helper && helper.t.claimedBy) {
    const name = byStudent.get(helper.t.claimedBy)?.name || helper.t.claimedBy;
    push(name, `Paired up with the AI helper and shipped "${helper.t.title}"`);
  }
  return out;
}

/** Per-sprint recap: merged count, points awarded, podium, top student + kudos (item 45, wave 2). */
export function computeSprintRecap(state, sp, sprintNumber, summary) {
  const sprintStart = Number(sp.startedAt) || 0;
  const merged = [];
  for (const t of state.tasks || []) {
    if (!t || t.status !== 'merged') continue;
    const history = Array.isArray(t.history) ? t.history : [];
    let mergedTs = 0;
    for (const h of history) {
      if (h && h.event === 'merged') mergedTs = Math.max(mergedTs, Number(h.ts) || 0);
    }
    const belongs = sprintStart > 0 ? mergedTs >= sprintStart : Number(t.sprint) === sprintNumber;
    if (belongs) merged.push({ t, mergedTs });
  }
  let pointsAwarded = 0;
  const byStudent = new Map();
  for (const { t } of merged) {
    const pts = Number(t.points) || 0;
    pointsAwarded += pts;
    if (!t.claimedBy) continue;
    const cur = byStudent.get(t.claimedBy) || { id: t.claimedBy, name: t.claimedBy, points: 0, tasks: 0, helpers: 0 };
    cur.points += pts;
    cur.tasks += 1;
    byStudent.set(t.claimedBy, cur);
  }
  const students = Object.values(state.students || {});
  for (const entry of byStudent.values()) {
    const s = students.find((x) => x && x.id === entry.id);
    if (s && s.name) entry.name = s.name;
    entry.helpers = s ? Math.max(0, Number(s.helpers) || 0) : 0;
  }
  const ranked = [...byStudent.values()].sort(
    (a, b) => b.points - a.points || b.tasks - a.tasks || String(a.name).localeCompare(String(b.name))
  );
  const topStudent = ranked[0] || null;
  // Competition ranking (1,1,3) when points+tasks tie — same rule as the leaderboard (item 145).
  const podium = [];
  for (let i = 0; i < Math.min(3, ranked.length); i += 1) {
    const s = ranked[i];
    const prev = podium[i - 1];
    const rank = prev && prev.points === s.points && prev.tasks === s.tasks ? prev.rank : i + 1;
    podium.push({ rank, studentId: s.id, name: s.name, points: s.points, tasks: s.tasks });
  }
  const mergedTasks = merged.slice(-20).map(({ t, mergedTs }) => {
    const claimedAt = Number(t.claimedAt) || 0;
    const sub = t.submission && typeof t.submission === 'object' ? t.submission : null;
    return {
      id: t.id,
      title: t.title,
      points: Number(t.points) || 0,
      studentId: t.claimedBy || null,
      mergedAt: mergedTs || null,
      ms: claimedAt > 0 && mergedTs > claimedAt ? mergedTs - claimedAt : null,
      attempt: sub ? Number(sub.attempt) || null : null,
    };
  });
  return {
    sprint: sprintNumber,
    mergedCount: merged.length,
    pointsAwarded,
    topStudent,
    podium,
    mergedTasks,
    suggestedKudos: synthesizeKudos(byStudent, merged, sprintNumber),
    at: summary.at,
  };
}

export async function runManagerReview() {
  if (reviewPromise) return reviewPromise;
  const epoch = sessionEpoch;
  reviewPromise = (async () => {
    let st;
    try {
      st = getState();
    } catch {
      return { summary: '', kudos: [], tips: [], newTasks: [] };
    }
    const sprintNumber = Number(st.session.sprint.number) || 0;
    let result = null;
    try {
      const mgr = await loadMod('./agents/manager-agent.js');
      if (typeof mgr.endOfSprintReview === 'function') {
        let snapshot;
        try {
          snapshot = structuredClone(st);
        } catch {
          snapshot = JSON.parse(JSON.stringify(st));
        }
        result = await withTimeout(mgr.endOfSprintReview({ state: snapshot, sprintNumber }), 30000, 'manager review timeout');
      }
    } catch {}
    if (!result || typeof result !== 'object') {
      result = {
        summary: sprintNumber ? `Sprint ${sprintNumber} complete.` : 'Review complete.',
        kudos: [],
        tips: [],
        newTasks: [],
        source: 'fallback',
      };
    }
    if (epoch !== sessionEpoch) return result;

    const fallbackSummary = sprintNumber ? `Sprint ${sprintNumber} complete.` : 'Review complete.';
    const cleanKudos = (Array.isArray(result.kudos) ? result.kudos : [])
      .filter((k) => k && typeof k === 'object')
      .map((k) => ({ student: String(k.student ?? k.name ?? '').slice(0, 60), reason: String(k.reason ?? '').slice(0, 240) }))
      .filter((k) => k.student && k.reason)
      .slice(0, 8);
    const summary = {
      summary: String(result.summary || '').trim().slice(0, 2000) || fallbackSummary,
      kudos: cleanKudos,
      tips: (Array.isArray(result.tips) ? result.tips : []).map((t) => String(t).slice(0, 300)).filter(Boolean).slice(0, 6),
      source: result.source || 'heuristic',
      at: Date.now(),
      sprint: sprintNumber,
    };
    const candidateTasks = (Array.isArray(result.newTasks) ? result.newTasks : [])
      .map(normalizeNewTask)
      .filter(Boolean)
      .slice(0, 8);

    let mvpName = null;
    try {
      await mutate((state) => {
        if (epoch !== sessionEpoch) return;
        const sp = state.session.sprint;
        try {
          const recap = computeSprintRecap(state, sp, sprintNumber, summary);
          // No LLM kudos? Synthesize them from the real numbers so the recap card is never empty.
          if (!summary.kudos.length && Array.isArray(recap.suggestedKudos) && recap.suggestedKudos.length) {
            summary.kudos = recap.suggestedKudos;
            summary.kudosSource = 'heuristic';
          }
          delete recap.suggestedKudos;
          // Crown the sprint's top scorer with the Sprint MVP badge (once per sprint).
          if (recap.topStudent && recap.topStudent.points > 0) {
            const top = Object.values(state.students || {}).find((s) => s && s.id === recap.topStudent.id);
            if (top) {
              if (!Array.isArray(top.badges)) top.badges = [];
              const already = top.badges.some((b) => b && b.id === 'sprint_mvp' && Number(b.sprint) === sprintNumber);
              if (!already) {
                top.badges.push({ id: 'sprint_mvp', at: Date.now(), sprint: sprintNumber });
                mvpName = top.name;
                recap.mvp = { studentId: top.id, name: top.name, points: recap.topStudent.points };
                addActivity(state, {
                  type: 'review',
                  text: `🏆 ${top.name} is Sprint ${sprintNumber} MVP — ${recap.topStudent.points} pts`,
                  student: top.name,
                  level: 'fun',
                });
              }
            }
          }
          summary.recap = recap;
        } catch {}
        sp.reviewSummary = summary;
        state.session.lastReview = summary;
        const existingSlugs = new Set(state.tasks.map((t) => slugify(t.title)));
        for (const t of candidateTasks) {
          if (existingSlugs.has(t.slug)) continue;
          existingSlugs.add(t.slug);
          makeTask(state, {
            ...t,
            sprint: (Number(sp.number) || 0) + 1,
            createdBy: 'manager-agent',
            createdText: 'Planned by manager agent',
          });
        }
        addActivity(state, {
          type: 'review',
          text: `📝 Sprint ${sprintNumber} review is in`,
          level: 'good',
        });
      });
      if (mvpName) {
        toast(`🏆 ${mvpName} is Sprint ${sprintNumber} MVP!`, 'fun', { student: mvpName, badge: 'sprint_mvp', celebration: true });
      }
      toast(`📝 Sprint ${sprintNumber} review ready`, 'good', { sound: 'review' });
      broadcastState();
    } catch {}
    return summary;
  })().finally(() => {
    reviewPromise = null;
    lastReviewFinishedAt = Date.now();
  });
  return reviewPromise;
}

/** ms until a teacher-triggered review may run again (0 = ready) — item 165. */
export function reviewCooldownRemainingMs(now = Date.now()) {
  if (!lastReviewFinishedAt) return 0;
  const left = REVIEW_COOLDOWN_MS - (now - lastReviewFinishedAt);
  return left > 0 ? left : 0;
}

/**
 * Teacher-triggered manager review with a short cooldown so repeated clicks / retried POSTs
 * don't re-run the manager and append the same activity over and over (item 165).
 * Returns { ok:true, summary } or { ok:false, error, retryAfterSec }.
 */
export async function triggerManagerReview(now = Date.now()) {
  if (reviewPromise) return { ok: false, error: 'Manager review is already running', retryAfterSec: 1 };
  const wait = reviewCooldownRemainingMs(now);
  if (wait > 0) {
    const retryAfterSec = Math.max(1, Math.ceil(wait / 1000));
    return { ok: false, error: `Manager review just ran — try again in ${retryAfterSec}s`, retryAfterSec };
  }
  const summary = await runManagerReview();
  return { ok: true, summary };
}

export async function resetSession() {
  sessionEpoch += 1;
  lastReviewFinishedAt = 0;
  try {
    await mutate((state) => {
      state.tasks = [];
      state.activity = [];
      // Keep the student id counter across resets so ids are never recycled.
      const keepStudentCounter = Math.max(0, Number(state.counters && state.counters.student) || 0);
      state.counters = { task: 0, activity: 0, submission: 0, kudos: 0, student: keepStudentCounter };
      for (const st of Object.values(state.students || {})) {
        if (!st) continue;
        st.points = 0;
        st.completed = 0;
        st.helpers = 0;
        st.badges = []; // badges are tied to the run they were earned in
      }
      state.kudos = [];
      state.counters.kudos = 0;
      const sp = state.session.sprint;
      sp.number = 0;
      sp.phase = 'lobby';
      sp.startedAt = null;
      sp.endsAt = null;
      sp.remainingMs = null;
      sp.reviewSummary = null;
      sp.health = null;
      state.session.lastReview = null;
      addActivity(state, { type: 'system', text: '🔄 Session reset by teacher', level: 'info' });
    });
    toast('🔄 Session reset', 'info');
    broadcastState();
  } catch {}
}
