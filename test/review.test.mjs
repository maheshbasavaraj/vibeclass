// Teacher review flow (wave 2): sprint → student ships a task → teacher ends the sprint →
// 20s freeze grace → gate queue drain + health audit + manager review → recap in /api/state
// (summary, kudos, tips, recap.merged/pointsAwarded/topStudent/mvp, sprint_mvp badge) →
// phase 'between' → teacher starts sprint 2 → the CLI sees the new sprint + backlog.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { api, startServer, git, runNode, waitFor, cloneUrlFor } from './_helpers.mjs';

const TIMEOUT = 300000;
const GOAL = 'Build a classroom app with a todo list, a quiz and a countdown timer';

let server;

before(async () => {
  server = await startServer();
});

after(async () => {
  if (server) await server.stop();
});

/** Write a minimal valid feature + passing test inside the task's allowedFiles. */
function writeFeature(dir, task) {
  const featureGlob = task.allowedFiles.find((f) => /^src\/features\/.*\.js$/.test(f));
  assert.ok(featureGlob, `task #${task.id} must allow a src/features/*.js file (got ${JSON.stringify(task.allowedFiles)})`);
  const testGlob = task.allowedFiles.find((f) => /^test\/.*\.test\.mjs$/.test(f)) || 'test/feature.test.mjs';
  const featureRel = featureGlob.replace(/\*/g, '');
  const testRel = testGlob.replace(/\*/g, '');
  const featureId = path.basename(featureRel, '.js').replace(/-+$/, '').replace(/[^a-z0-9-]/gi, '-').toLowerCase() || 'review-feature';

  const featureAbs = path.join(dir, featureRel);
  const testAbs = path.join(dir, testRel);
  fs.mkdirSync(path.dirname(featureAbs), { recursive: true });
  fs.mkdirSync(path.dirname(testAbs), { recursive: true });
  fs.writeFileSync(
    featureAbs,
    [
      `// Built by the review-flow e2e test for task #${task.id}.`,
      `export const id = ${JSON.stringify(featureId)};`,
      `export const title = ${JSON.stringify(task.title)};`,
      'export function clamp(n, lo, hi) {',
      '  return Math.min(hi, Math.max(lo, Number(n) || 0));',
      '}',
      'export function mount(root) {',
      "  const p = document.createElement('p');",
      "  p.textContent = 'review feature mounted';",
      '  root.append(p);',
      '}',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    testAbs,
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      `import { id, title, clamp, mount } from '../${featureRel}';`,
      '',
      "test('review feature exports the contract', () => {",
      `  assert.equal(id, ${JSON.stringify(featureId)});`,
      "  assert.equal(typeof title, 'string');",
      "  assert.equal(typeof mount, 'function');",
      '});',
      '',
      "test('clamp keeps numbers in range', () => {",
      '  assert.equal(clamp(5, 0, 10), 5);',
      '  assert.equal(clamp(-3, 0, 10), 0);',
      '  assert.equal(clamp(99, 0, 10), 10);',
      '});',
      '',
    ].join('\n'),
  );
  return { featureRel, testRel };
}

test('teacher review flow: merge → end sprint → freeze → review recap + MVP → next sprint', { timeout: TIMEOUT }, async () => {
  // ── 1. Join, login, goal, configure + start sprint 1 ───────────────────────
  const join = await api(server, 'POST', '/api/join', { body: { name: 'Review Student' } });
  assert.equal(join.status, 200, `join failed: ${join.text}`);
  const student = join.data.student;
  const token = join.data.token;

  const login = await api(server, 'POST', '/api/teacher/login', { body: { pin: '1234' } });
  assert.equal(login.status, 200, `teacher login failed: ${login.text}`);
  const teacher = login.data.token;

  const goal = await api(server, 'POST', '/api/teacher/goal', { teacher, body: { goal: GOAL } });
  assert.equal(goal.status, 200, `goal decomposition failed: ${goal.text}`);
  const tasksBefore = Array.isArray(goal.data.tasks) ? goal.data.tasks : [];
  assert.ok(tasksBefore.length >= 1, 'goal must plan at least one task');
  const task = tasksBefore.find((t) => Array.isArray(t.allowedFiles) && t.allowedFiles.some((f) => /^src\/features\/.*\.js$/.test(f))) || tasksBefore[0];

  // Long duration: the teacher ends the sprint explicitly, so the test never races the clock.
  const cfg = await api(server, 'POST', '/api/teacher/config', {
    teacher,
    body: { durationSec: 600, breakSec: 0, autoNext: false },
  });
  assert.equal(cfg.status, 200, `config failed: ${cfg.text}`);
  const start1 = await api(server, 'POST', '/api/teacher/sprint/start', { teacher });
  assert.equal(start1.status, 200, `sprint start failed: ${start1.text}`);
  const sprintNumber = (await api(server, 'GET', '/api/state')).data.session.sprint.number;
  assert.equal(sprintNumber, 1, 'first sprint must be number 1');

  // ── 2. Claim → clone → implement → submit → gate merges ─────────────────────
  const claim = await api(server, 'POST', `/api/tasks/${task.id}/claim`, { token, body: { token } });
  assert.equal(claim.status, 200, `claim failed: ${claim.text}`);
  const branch = claim.data.branch;

  const dir = path.join(server.tmpRoot, 'review-clone');
  const clone = git(server.tmpRoot, ['-c', 'core.autocrlf=false', 'clone', cloneUrlFor(server, student.id, token), dir], { allowFail: true });
  assert.equal(clone.ok, true, `clone failed:\n${clone.output}`);
  git(dir, ['config', 'user.name', 'Review Student']);
  git(dir, ['config', 'user.email', 'review@localhost']);

  const started = runNode(dir, ['vibe.mjs', 'start', '--task', String(task.id)]);
  assert.equal(started.ok, true, `vibe.mjs start failed:\n${started.output}`);
  assert.equal(git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout, branch);

  const { featureRel } = writeFeature(dir, task);
  const submit = runNode(dir, ['vibe.mjs', 'submit', '-m', 'feat: review flow widget']);
  assert.equal(submit.ok, true, `vibe.mjs submit failed:\n${submit.output}`);
  assert.match(submit.stdout, /pushed/i);

  let merged = null;
  await waitFor(
    async () => {
      const snap = await api(server, 'GET', '/api/state');
      const t = snap.data?.tasks?.find((x) => x.id === task.id);
      if (t?.status === 'merged') {
        merged = t;
        return true;
      }
      if (t?.status === 'rejected') {
        throw new Error(`gate rejected task #${task.id}: ${t.submission?.reason}\n--- server log ---\n${server.logs().slice(-2500)}`);
      }
      return false;
    },
    { timeoutMs: 180000, intervalMs: 400, label: `task #${task.id} to be merged` },
  );
  assert.equal(merged.submission?.verdict, 'approved');
  assert.ok(merged.mergedSha, 'merged task must record mergedSha');

  // ── 3. Teacher ends the sprint → freeze grace starts ────────────────────────
  const end = await api(server, 'POST', '/api/teacher/sprint/end', { teacher });
  assert.equal(end.status, 200, `sprint end failed: ${end.text}`);
  const frozen = (await api(server, 'GET', '/api/state')).data.session.sprint;
  assert.equal(frozen.phase, 'freeze', 'ending the sprint must enter the freeze grace phase');
  assert.ok(Number(frozen.endsAt) > Date.now() - 2000, 'freeze must have an endsAt timestamp');
  assert.ok(Number(frozen.remainingMs) > 0 && Number(frozen.remainingMs) <= 20000, `freeze grace must be ≤ 20s (got ${frozen.remainingMs})`);

  // Claims are refused during freeze (nothing new can enter the gate).
  const lateClaim = await api(server, 'POST', `/api/tasks/${task.id}/claim`, { token, body: { token } });
  assert.notEqual(lateClaim.status, 200, 'claiming must fail once the sprint is frozen');

  // Starting another sprint while frozen/reviewing must be refused.
  const earlyStart = await api(server, 'POST', '/api/teacher/sprint/start', { teacher });
  assert.equal(earlyStart.status, 409, 'a sprint cannot start during freeze/review');

  // ── 4. Freeze ends → drain + health audit + manager review → between ────────
  let snapAfter = null;
  await waitFor(
    async () => {
      const snap = await api(server, 'GET', '/api/state');
      const sp = snap.data?.session?.sprint;
      if (sp?.phase === 'between') {
        snapAfter = snap.data;
        return true;
      }
      return false;
    },
    { timeoutMs: 150000, intervalMs: 500, label: 'review phase to finish (phase between)' },
  );

  const spAfter = snapAfter.session.sprint;
  assert.equal(spAfter.phase, 'between', 'review must end in the between-sprints phase');
  assert.equal(spAfter.number, sprintNumber, 'review must not renumber the sprint');
  assert.equal(spAfter.endsAt ?? null, null, 'between phase without autoNext must not schedule a start');
  assert.equal(spAfter.autoNext, false);

  // Health audit on main (sandbox build + template tests).
  assert.ok(spAfter.health && typeof spAfter.health === 'object', 'review must record the health audit');
  assert.equal(spAfter.health.ok, true, `health audit must pass after a clean merge: ${JSON.stringify(spAfter.health).slice(0, 500)}`);
  assert.equal(spAfter.health.build?.ok, true);
  assert.equal(spAfter.health.tests?.ok, true);

  // Manager review: summary + kudos + tips + recap, exposed to students in /api/state.
  const review = snapAfter.session.lastReview;
  assert.ok(review && typeof review === 'object', 'review must be exposed as session.lastReview');
  assert.equal(review.sprint, sprintNumber);
  assert.ok(typeof review.at === 'number' && review.at > 0, 'review must carry a timestamp');
  assert.ok(typeof review.summary === 'string' && review.summary.trim().length > 0, 'review must include a summary');
  assert.ok(['heuristic', 'llm', 'fallback'].includes(review.source), `unexpected review source: ${review.source}`);
  assert.ok(Array.isArray(review.kudos) && review.kudos.length >= 1, 'review must include kudos for the sprint top scorer');
  for (const k of review.kudos) {
    assert.ok(k && typeof k.student === 'string' && k.student.length > 0, 'kudos entry must name a student');
    assert.ok(typeof k.reason === 'string' && k.reason.length > 0, 'kudos entry must explain why');
  }
  assert.ok(review.kudos.some((k) => k.student === 'Review Student'), 'kudos must include the student who merged work');
  assert.ok(Array.isArray(review.tips), 'review must include a tips array');
  for (const t of review.tips) assert.equal(typeof t, 'string');
  // The same object is mirrored on the sprint for the dashboard.
  assert.equal(spAfter.reviewSummary?.summary, review.summary, 'sprint.reviewSummary must mirror session.lastReview');

  // Recap numbers come from the real merge.
  const recap = review.recap;
  assert.ok(recap && typeof recap === 'object', 'review must include a recap');
  assert.equal(recap.sprint, sprintNumber);
  assert.ok(recap.mergedCount >= 1, `recap.mergedCount must count the merged task (got ${recap.mergedCount})`);
  assert.ok(recap.pointsAwarded >= Number(task.points || 0), `recap.pointsAwarded must include the task points (got ${recap.pointsAwarded})`);
  assert.equal(recap.topStudent?.id, student.id, 'recap.topStudent must be the student who merged');
  assert.equal(recap.topStudent?.name, 'Review Student');
  assert.ok(Array.isArray(recap.podium), 'recap must include a podium array');
  assert.equal(recap.podium[0]?.studentId, student.id, 'podium must be led by the top scorer');
  assert.equal(recap.podium[0]?.rank, 1);
  assert.ok(Array.isArray(recap.mergedTasks) && recap.mergedTasks.some((t) => t.id === task.id), 'recap.mergedTasks must list the merged task');
  assert.equal(recap.mergedTasks.find((t) => t.id === task.id)?.studentId, student.id);

  // MVP: crowned in the recap and recorded as a sprint_mvp badge on the student.
  assert.equal(recap.mvp?.studentId, student.id, 'recap.mvp must be the top scorer');
  const meRow = snapAfter.students.find((s) => s.id === student.id);
  assert.ok(meRow, 'student must be in the snapshot');
  assert.ok(
    (meRow.badges || []).some((b) => b.id === 'sprint_mvp' && Number(b.sprint) === sprintNumber),
    `student must earn the sprint_mvp badge: ${JSON.stringify(meRow.badges)}`,
  );

  // ── 5. The CLI still reports the approved submission after the review ────────
  const hist = runNode(dir, ['vibe.mjs', 'history', '--json']);
  assert.equal(hist.ok, true, `history --json failed after review:\n${hist.output}`);
  const hp = JSON.parse(hist.stdout);
  const row = hp.submissions.find((s) => s.taskId === task.id);
  assert.ok(row, 'history must still list the merged task after the review');
  assert.equal(row.verdict, 'approved');
  assert.match(String(row.sha), /^[0-9a-f]{7,40}$/i, 'history row must carry the gated commit sha');
  assert.deepEqual(row.failed, []);

  // ── 6. Teacher starts sprint 2 → students see the fresh board ───────────────
  const start2 = await api(server, 'POST', '/api/teacher/sprint/start', { teacher });
  assert.equal(start2.status, 200, `sprint 2 start failed: ${start2.text}`);

  const snap2 = (await api(server, 'GET', '/api/state')).data;
  assert.equal(snap2.session.sprint.phase, 'sprint');
  assert.equal(snap2.session.sprint.number, sprintNumber + 1, 'next sprint must increment the number');
  assert.ok(snap2.tasks.length >= tasksBefore.length, 'review must never drop tasks');
  // The merged task is done; at least one backlog task is claimable in sprint 2.
  assert.equal(snap2.tasks.find((t) => t.id === task.id)?.status, 'merged', 'merged task must stay merged across sprints');
  const backlog2 = snap2.tasks.filter((t) => t.status === 'backlog');
  assert.ok(backlog2.length >= 1, 'sprint 2 must have at least one claimable backlog task');

  const tasksCli = runNode(dir, ['vibe.mjs', 'tasks', '--json']);
  assert.equal(tasksCli.ok, true, `tasks --json failed in sprint 2:\n${tasksCli.output}`);
  const board = JSON.parse(tasksCli.stdout);
  assert.equal(board.phase, 'sprint');
  assert.equal(board.total, snap2.tasks.length);
  assert.ok(board.tasks.some((t) => t.status === 'backlog'), 'tasks --json must list the sprint-2 backlog');

  // Managed worktree state must be clean enough for a new claim (no leaked branch lock).
  const curBranch = git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout;
  assert.equal(curBranch, branch, 'the student clone keeps its task branch');
  assert.ok(featureRel.length > 0);
});
