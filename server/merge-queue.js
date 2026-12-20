// server/merge-queue.js — serial gate: validate student submission, merge to main, deploy.
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from './config.js';
import { getState, mutate, addActivity } from './state.js';
import { toast, broadcastState } from './events.js';
import {
  ensureQueueWorktree,
  getQueueDir,
  runCmd,
  runBuild,
  runTests,
  syntaxCheck,
  diffFiles,
} from './sandbox.js';
import { deploy } from './deploy.js';
import { reviewSubmission } from './agents/tester-agent.js';

const MAX_FILES = 25;
const MAX_BYTES = 300 * 1024;
const FORBIDDEN_EXACT = new Set(['AGENTS.md', 'vibe.mjs', 'package.json', 'index.html', 'src/main.js']);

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

function isForbidden(file, allowedFiles) {
  const f = file.replace(/^\.\//, '');
  if (f === '.git' || f.startsWith('.git/') || f.includes('/../') || f.startsWith('../')) return true;
  const forbidden = FORBIDDEN_EXACT.has(f) || f.startsWith('scripts/');
  if (!forbidden) return false;
  // Forbidden unless explicitly allowed by an allowedFiles glob.
  return !allowedFiles.some((g) => globMatch(g, f));
}

// ---------- queue ----------
let chain = Promise.resolve();
let waiting = 0;
let processing = false;
const queuedKeys = new Set();

export function initMergeQueue() {
  // Serial chain is module state; nothing persistent to set up.
  chain = Promise.resolve();
}

export function getQueueWorktree() {
  return getQueueDir();
}

export function enqueue(submission) {
  if (!submission || !submission.sha || !submission.branch) return;
  const key = `${submission.sha}|${submission.branch}`;
  if (queuedKeys.has(key)) return;
  queuedKeys.add(key);
  waiting += 1;

  chain = chain
    .then(async () => {
      waiting = Math.max(0, waiting - 1);
      processing = true;
      try {
        await processSubmission(submission);
      } catch (e) {
        // processSubmission never throws, but never let the chain die.
        try { console.error('[merge-queue] unexpected:', e?.message || e); } catch { /* ignore */ }
      } finally {
        processing = false;
        queuedKeys.delete(key);
      }
    })
    .catch(() => {});
}

export function queueDepth() {
  return waiting + (processing ? 1 : 0);
}

export async function drain() {
  // Await the current chain until nothing is waiting and nothing is processing.
  for (let i = 0; i < 100000; i++) {
    const snapshot = chain;
    await snapshot.catch(() => {});
    if (waiting === 0 && !processing) return;
  }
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

async function git(dir, args, timeoutMs = 30000) {
  return runCmd('git', args, { cwd: dir, timeoutMs });
}

function outOf(r, cap = 300) {
  const t = [r.stderr, r.stdout].filter(Boolean).join('\n').trim();
  return t.length > cap ? t.slice(-cap) : t;
}

// ---------- rejection ----------
async function rejectSubmission(sub, checks, reason, extra = {}) {
  const st = getState();
  const curTask = findTask(st, sub.taskId);
  const studentName = findStudent(st, sub.studentId)?.name || extra.studentName || 'Student';

  await mutate((state) => {
    const t = findTask(state, sub.taskId);
    if (!t || !t.submission || t.submission.sha !== sub.sha) return;
    if (t.claimedBy !== sub.studentId) return;
    t.status = 'rejected';
    t.submission.verdict = 'rejected';
    t.submission.reason = reason;
    t.submission.checks = checks;
    if (extra.review) t.submission.review = extra.review;
    t.history = Array.isArray(t.history) ? t.history : [];
    t.history.push({ ts: Date.now(), event: 'rejected', text: reason.slice(0, 240) });
    const name = findStudent(state, sub.studentId)?.name || studentName;
    addActivity(state, {
      type: 'reject',
      text: `${name}'s "${t.title}" rejected — ${reason.slice(0, 140)}`,
      student: name,
      taskId: t.id,
      level: 'warn',
    });
  });

  try { toast(`Rejected — fix & push again: ${reason.slice(0, 160)}`, 'warn', { taskId: sub.taskId, student: studentName, sha: sub.sha }); } catch { /* ignore */ }
  try { broadcastState(); } catch { /* ignore */ }
  void curTask;
}

// ---------- main processor ----------
async function processSubmission(sub) {
  const checks = [];
  const timed = async (name, fn) => {
    const t0 = Date.now();
    let r;
    try {
      r = await fn();
    } catch (e) {
      r = { ok: false, detail: String(e?.message || e).slice(0, 400) };
    }
    const entry = { name, ok: !!r?.ok, ms: Date.now() - t0, detail: String(r?.detail || '').slice(0, 400) };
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

  // ---- Step 2: fetch branch + scope check ----
  let files = [];
  let diff = '';
  const scope = await timed('scope', async () => {
    const fetch = await git(worktreeDir, ['fetch', 'origin', '--prune']);
    if (!fetch.ok) return { ok: false, detail: `fetch failed: ${outOf(fetch)}` };

    // Ensure base is origin/main even if a previous job left the worktree elsewhere.
    const base = await git(worktreeDir, ['rev-parse', '--verify', 'origin/main']);
    if (!base.ok) return { ok: false, detail: 'origin/main missing' };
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
    if (files.length === 0) return { ok: false, detail: 'no changes relative to main' };
    if (files.length > MAX_FILES) return { ok: false, detail: `too many files changed (${files.length} > max ${MAX_FILES})` };

    const violations = [];
    for (const f of files) {
      const norm = f.replace(/\\/g, '/');
      if (isForbidden(norm, allowedFiles)) {
        violations.push(`forbidden file: ${norm}`);
        continue;
      }
      if (!allowedFiles.some((g) => globMatch(g, norm))) {
        violations.push(`outside allowed files: ${norm}`);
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

    const lsTree = await git(worktreeDir, ['ls-tree', '-l', 'FETCH_HEAD']);
    if (lsTree.ok) {
      const sizes = new Map();
      for (const line of lsTree.stdout.split(/\r?\n/)) {
        const m = line.match(/^\S+\s+\S+\s+\S+\s+(\d+)\t(.+)$/);
        if (m) sizes.set(m[2].replace(/\\/g, '/'), Number(m[1]) || 0);
      }
      let total = 0;
      for (const f of files) total += sizes.get(f.replace(/\\/g, '/')) || 0;
      if (total > MAX_BYTES) {
        return { ok: false, detail: `changes too large (${Math.round(total / 1024)}KB > ${Math.round(MAX_BYTES / 1024)}KB)` };
      }
    }

    return { ok: true, detail: `${files.length} file(s) in scope` };
  });

  if (!scope.ok) {
    await rejectSubmission(sub, checks, `scope check failed: ${scope.detail}`, { studentName });
    return;
  }

  // ---- Step 3: merge branch into worktree at origin/main ----
  let mergedSha = null;
  let prevMainSha = null;
  const mergeStep = await timed('merge', async () => {
    const prev = await git(worktreeDir, ['rev-parse', 'origin/main']);
    prevMainSha = prev.ok ? prev.stdout.trim() : null;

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
    await rejectSubmission(sub, checks, mergeStep.detail, { studentName });
    return;
  }

  // ---- Step 4a: syntax ----
  const syntax = await timed('syntax', async () => {
    const r = await syntaxCheck(worktreeDir, files);
    return { ok: r.ok, detail: r.ok ? `checked ${files.filter((f) => /\.(js|mjs)$/i.test(f)).length} js file(s)` : r.out.slice(0, 300) };
  });
  if (!syntax.ok) {
    await rejectSubmission(sub, checks, `syntax check failed: ${syntax.detail}`, { studentName });
    return;
  }

  // ---- Step 4b: build ----
  let buildOut = '';
  const build = await timed('build', async () => {
    const r = await runBuild(worktreeDir);
    buildOut = r.out || '';
    return { ok: r.ok, detail: r.ok ? 'build ok' : `build failed: ${(r.out || '').slice(-300)}` };
  });
  if (!build.ok) {
    await rejectSubmission(sub, checks, `build failed: ${(buildOut || '').slice(-300)}`, { studentName });
    return;
  }

  // ---- Step 4c: tests ----
  let testOut = '';
  const tests = await timed('tests', async () => {
    const r = await runTests(worktreeDir);
    testOut = r.out || '';
    return { ok: r.ok, detail: r.ok ? 'tests passed' : `tests failed: ${(r.out || '').slice(-300)}` };
  });
  if (!tests.ok) {
    await rejectSubmission(sub, checks, `tests failed: ${(testOut || '').slice(-300)}`, { studentName });
    return;
  }

  // ---- Step 5: AI review ----
  let review = null;
  const aiReviewOn = !!getState()?.session?.sprint?.aiReview;
  if (aiReviewOn) {
    const ai = await timed('ai-review', async () => {
      try {
        review = await reviewSubmission({
          task: taskSnapshot,
          diff,
          changedFiles: files,
          buildOut,
          testOut,
          attempt: current.attempt || 1,
        });
      } catch (e) {
        review = {
          decision: 'approve',
          confidence: 0.5,
          summary: 'auto-approved (AI reviewer unavailable)',
          issues: [],
          suggestions: [],
          source: 'heuristic',
        };
        void e;
      }
      const blockers = (review.issues || []).filter((i) => i && i.severity === 'blocker');
      const blocking = review.decision === 'reject' && Number(review.confidence) >= 0.6 && blockers.length > 0;
      return {
        ok: !blocking,
        detail: `${review.decision} (${Math.round((Number(review.confidence) || 0) * 100)}%, ${review.source}) — ${String(review.summary || '').slice(0, 200)}`,
        blocking,
        blockers,
      };
    });
    if (!ai.ok) {
      const first = (ai.blockers && ai.blockers[0]?.message) || ai.detail;
      await rejectSubmission(sub, checks, `AI review rejected: ${String(review?.summary || first).slice(0, 200)}`, {
        studentName,
        review,
      });
      return;
    }
  }

  // ---- Step 6: push merged HEAD to bare repo main (retry once after re-fetch) ----
  const push = await (async () => {
    const attemptPush = async () => {
      const p = await git(worktreeDir, ['push', CONFIG.repoDir, 'HEAD:main'], 60000);
      return p;
    };
    let p = await attemptPush();
    if (p.ok) return { ok: true, detail: 'pushed to main' };
    // Retry once: re-fetch main, re-merge our branch (no-op if already based), push again.
    await git(worktreeDir, ['fetch', 'origin', '--prune'], 60000);
    const again = await git(worktreeDir, ['merge', '--no-ff', '--no-edit', 'FETCH_HEAD'], 60000);
    if (again.ok) p = await attemptPush();
    if (p.ok) return { ok: true, detail: 'pushed to main (retry)' };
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
    // Worktree now has the merge locally; reset so next job starts clean.
    await git(worktreeDir, ['reset', '--hard', 'origin/main']);
    await git(worktreeDir, ['clean', '-fd']);
    await rejectSubmission(sub, checks, push.detail, { studentName });
    return;
  }

  // ---- Step 7: deploy (rollback main on failure) ----
  const deployStep = await timed('deploy', async () => {
    let d;
    try {
      d = await deploy(mergedSha, worktreeDir);
    } catch (e) {
      d = { ok: false, error: String(e?.message || e) };
    }
    if (d.ok) return { ok: true, detail: `deployed ${shortSha(mergedSha)}` };

    // Roll main back to the previous sha.
    if (prevMainSha) {
      await git(worktreeDir, ['push', '--force', CONFIG.repoDir, `${prevMainSha}:main`], 60000);
    }
    // Clear the locally merged state.
    await git(worktreeDir, ['reset', '--hard', 'origin/main']);
    await git(worktreeDir, ['clean', '-fd']);
    return { ok: false, detail: `deploy failed: ${String(d.error || 'unknown error').slice(0, 200)}` };
  });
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
    t.status = 'merged';
    t.mergedSha = mergedSha;
    t.submission.verdict = 'approved';
    t.submission.reason = null;
    t.submission.checks = checks;
    if (review) t.submission.review = review;
    t.history = Array.isArray(t.history) ? t.history : [];
    t.history.push({ ts: Date.now(), event: 'merged', text: `Merged ${shortSha(mergedSha)} and deployed` });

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
