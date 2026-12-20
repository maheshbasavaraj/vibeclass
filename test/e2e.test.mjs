// Full end-to-end flow (item 85):
// spawn server (temp data dir, free port, LLM disabled) → join → teacher login →
// goal → start sprint → claim → clone → `vibe.mjs start` → edit allowed feature file →
// local checks → `vibe.mjs submit` (push) → gate merges + deploys → /api/health live sha
// + GET /live/ 200. Also exercises the student CLI extras (whoami/status --json,
// submit --dry-run + scope pre-check, release) and the merged feature on /live/.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  api,
  startServer,
  git,
  runNode,
  waitFor,
  cloneUrlFor,
} from './_helpers.mjs';

const TIMEOUT = 240000;
let server;
let student;
let token;
let teacherToken;
let tasks;
let task;
let cloneDir;

before(async () => {
  server = await startServer();
});

after(async () => {
  if (server) await server.stop();
});

test('join → teacher login → goal → sprint start → claim → push → gate → deploy → live', { timeout: TIMEOUT }, async () => {
  // ── 1. Student joins ────────────────────────────────────────────────────────
  const join = await api(server, 'POST', '/api/join', { body: { name: 'E2E Student' } });
  assert.equal(join.status, 200, `join failed: ${join.text}`);
  student = join.data.student;
  token = join.data.token;
  assert.ok(student?.id, 'join must return a student id');
  assert.match(token, /^[0-9a-f]{16,}$/i, 'join must return a student token');
  assert.ok(join.data.cloneUrlSafe, 'join must return cloneUrlSafe');

  // ── 2. Teacher login ────────────────────────────────────────────────────────
  const badLogin = await api(server, 'POST', '/api/teacher/login', { body: { pin: '9999' } });
  assert.equal(badLogin.status, 401, 'wrong PIN must be rejected');

  const login = await api(server, 'POST', '/api/teacher/login', { body: { pin: '1234' } });
  assert.equal(login.status, 200, `teacher login failed: ${login.text}`);
  teacherToken = login.data.token;
  assert.ok(teacherToken, 'teacher login must return a token');

  // A teacher endpoint must reject a missing teacher token.
  const noAuth = await api(server, 'POST', '/api/teacher/sprint/start', {});
  assert.equal(noAuth.status, 401);

  // ── 3. Goal decomposition (LLM disabled → heuristic, must still plan tasks) ──
  const goal = await api(server, 'POST', '/api/teacher/goal', {
    teacher: teacherToken,
    body: { goal: 'Build a classroom app with a todo list, a quiz and a countdown timer' },
  });
  assert.equal(goal.status, 200, `goal decomposition failed: ${goal.text}`);
  tasks = Array.isArray(goal.data.tasks) ? goal.data.tasks : [];
  assert.ok(tasks.length >= 1, 'goal must plan at least one task without an LLM');
  assert.ok(['llm', 'heuristic'].includes(goal.data.source), 'goal must report its source');

  task = tasks.find((t) => Array.isArray(t.allowedFiles) && t.allowedFiles.some((f) => /^src\/features\/.*\.js$/.test(f))) || tasks[0];
  assert.equal(task.status, 'backlog');
  assert.ok(task.branch && /^task-\d+-/.test(task.branch), `unexpected branch: ${task.branch}`);
  assert.ok(task.allowedFiles?.length, 'planned task must list allowedFiles');

  // ── 4. Configure + start sprint ─────────────────────────────────────────────
  const cfg = await api(server, 'POST', '/api/teacher/config', {
    teacher: teacherToken,
    body: { durationSec: 900, autoNext: false },
  });
  assert.equal(cfg.status, 200, `config failed: ${cfg.text}`);

  const start = await api(server, 'POST', '/api/teacher/sprint/start', { teacher: teacherToken });
  assert.equal(start.status, 200, `sprint start failed: ${start.text}`);

  const health0 = await api(server, 'GET', '/api/health');
  assert.equal(health0.status, 200);
  assert.equal(health0.data.phase, 'sprint');
  assert.equal(health0.data.ok, true);

  // ── 5. Claim the task (API) ─────────────────────────────────────────────────
  const claim = await api(server, 'POST', `/api/tasks/${task.id}/claim`, {
    token,
    body: { token },
  });
  assert.equal(claim.status, 200, `claim failed: ${claim.text}`);
  assert.equal(claim.data.ok, true);
  const branch = claim.data.branch;
  assert.equal(branch, task.branch);

  // Claiming a second task must fail (one active task per student).
  if (tasks.length > 1) {
    const other = tasks.find((t) => t.id !== task.id);
    const dup = await api(server, 'POST', `/api/tasks/${other.id}/claim`, { token, body: { token } });
    assert.equal(dup.status, 409, 'a student must not hold two active tasks');
  }

  // ── 6. Clone with credentials + `vibe.mjs start --task N` ───────────────────
  const cloneUrl = cloneUrlFor(server, student.id, token);
  cloneDir = path.join(server.tmpRoot, 'student-clone');
  // Clone with autocrlf disabled so the working tree matches the LF blobs in the repo
  // (toggling core.autocrlf after checkout would make every tracked file look modified).
  const clone = git(server.tmpRoot, ['-c', 'core.autocrlf=false', 'clone', cloneUrl, cloneDir], { allowFail: true });
  assert.equal(clone.ok, true, `clone failed:\n${clone.output}`);

  // Commit identity for the student's local commits (vibe.mjs uses plain git commit).
  git(cloneDir, ['config', 'user.name', 'E2E Student']);
  git(cloneDir, ['config', 'user.email', 'e2e@localhost']);

  const started = runNode(cloneDir, ['vibe.mjs', 'start', '--task', String(task.id)]);
  assert.equal(started.ok, true, `vibe.mjs start failed:\n${started.output}`);
  assert.match(started.stdout, /TASK\.md written/i);

  const curBranch = git(cloneDir, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout;
  assert.equal(curBranch, branch, 'vibe.mjs start must check out the task branch');

  const taskMd = path.join(cloneDir, 'TASK.md');
  assert.equal(fs.existsSync(taskMd), true, 'vibe.mjs start must write TASK.md');
  const taskMdText = fs.readFileSync(taskMd, 'utf8');
  assert.ok(taskMdText.includes(task.title), 'TASK.md must include the task title');
  for (const allowed of task.allowedFiles) {
    assert.ok(taskMdText.includes(allowed), `TASK.md must list allowed file glob ${allowed}`);
  }
  assert.match(taskMdText, /## Never edit/, 'TASK.md must list the protected paths');
  assert.match(taskMdText, /src\/main\.js/, 'TASK.md must warn about src/main.js');
  assert.match(taskMdText, /scope check/i, 'TASK.md must explain the scope rule');

  // ── 7. CLI status / whoami / brief / tasks ──────────────────────────────────
  const whoami = runNode(cloneDir, ['vibe.mjs', 'whoami', '--json']);
  assert.equal(whoami.ok, true, `whoami --json failed:\n${whoami.output}`);
  const who = JSON.parse(whoami.stdout);
  assert.equal(who.student.id, student.id);
  assert.equal(who.task?.id, task.id, 'whoami must show the active task');

  const statusJson = runNode(cloneDir, ['vibe.mjs', 'status', '--json']);
  assert.equal(statusJson.ok, true, `status --json failed:\n${statusJson.output}`);
  const st = JSON.parse(statusJson.stdout);
  assert.equal(st.student.id, student.id);
  assert.equal(st.task.id, task.id);
  assert.equal(st.task.status, 'claimed');
  assert.equal(st.verdict, null);
  assert.equal(st.phase, 'sprint');
  assert.deepEqual(st.failedChecks, [], 'a claimed task has no failed checks');
  assert.deepEqual(st.hints, [], 'a claimed task has no failure hints');

  const brief = runNode(cloneDir, ['vibe.mjs', 'brief']);
  assert.equal(brief.ok, true);
  assert.ok(brief.stdout.includes(task.title));

  // `vibe.mjs tasks` lists the claimable backlog plus my own task; --all shows the whole board.
  const tasksJson = runNode(cloneDir, ['vibe.mjs', 'tasks', '--json']);
  assert.equal(tasksJson.ok, true, `tasks --json failed:\n${tasksJson.output}`);
  const board = JSON.parse(tasksJson.stdout);
  assert.equal(board.phase, 'sprint');
  assert.equal(board.total, tasks.length, 'tasks --json total must match the board');
  const mineRow = board.tasks.find((t) => t.id === task.id);
  assert.ok(mineRow, 'tasks --json must include my claimed task');
  assert.equal(mineRow.mine, true);
  assert.equal(mineRow.status, 'claimed');
  for (const t of board.tasks) assert.ok(t.status === 'backlog' || t.id === task.id, `default task list must only show backlog + my task (got #${t.id} ${t.status})`);
  const allBoard = JSON.parse(runNode(cloneDir, ['vibe.mjs', 'tasks', '--all', '--json']).stdout);
  assert.equal(allBoard.count, tasks.length);
  assert.equal(allBoard.tasks.length, tasks.length);
  const tasksHuman = runNode(cloneDir, ['vibe.mjs', 'tasks']);
  assert.equal(tasksHuman.ok, true, `vibe.mjs tasks failed:\n${tasksHuman.output}`);
  assert.ok(tasksHuman.stdout.includes(`#${task.id}`), 'tasks output must list my task id');
  assert.match(tasksHuman.stdout, /yours/);

  // ── 8. Scope pre-check: an out-of-scope file fails `submit --dry-run` ───────
  const strayRel = 'src/not-allowed-e2e.js';
  fs.writeFileSync(path.join(cloneDir, strayRel), 'export const nope = true;\n');
  const badDry = runNode(cloneDir, ['vibe.mjs', 'submit', '--dry-run']);
  assert.equal(badDry.ok, false, 'dry-run must fail when a changed file is outside allowedFiles');
  assert.match(badDry.output, /scope check failed/i);
  assert.ok(badDry.output.includes(strayRel), 'scope failure must name the offending file');
  assert.match(badDry.output, /hint:/i, 'scope failure must print a hint');

  // Same failure with --json: structured error payload, exit code 1, nothing pushed.
  const badDryJson = runNode(cloneDir, ['vibe.mjs', 'submit', '--dry-run', '--json']);
  assert.equal(badDryJson.ok, false, 'submit --dry-run --json must exit non-zero when scope fails');
  const badPayload = JSON.parse(badDryJson.stdout);
  assert.equal(badPayload.ok, false);
  assert.equal(badPayload.dryRun, true);
  assert.equal(badPayload.scope.ok, false);
  assert.ok(badPayload.scope.violations.some((v) => v.file === strayRel), 'scope violations must name the offending file');
  assert.ok(badPayload.hints.some((h) => h.check === 'scope'), 'failed scope must carry a scope hint');
  assert.equal(badPayload.pushed, null);
  assert.equal(badPayload.committed, null);
  fs.rmSync(path.join(cloneDir, strayRel), { force: true });

  // ── 9. Implement the feature inside allowedFiles ────────────────────────────
  const featureGlob = task.allowedFiles.find((f) => /^src\/features\/.*\.js$/.test(f));
  const testGlob = task.allowedFiles.find((f) => /^test\/.*\.test\.mjs$/.test(f)) || 'test/feature.test.mjs';
  const rel = (glob) => glob.replace(/\*/g, '');
  const featureRel = rel(featureGlob);
  const testRel = rel(testGlob);
  const featureId = path.basename(featureRel, '.js').replace(/-+$/, '').replace(/[^a-z0-9-]/gi, '-').toLowerCase() || 'e2e-feature';
  const featureAbs = path.join(cloneDir, featureRel);
  const testAbs = path.join(cloneDir, testRel);
  fs.mkdirSync(path.dirname(featureAbs), { recursive: true });
  fs.mkdirSync(path.dirname(testAbs), { recursive: true });

  fs.writeFileSync(
    featureAbs,
    [
      `// Built by the e2e test for task #${task.id}.`,
      `export const id = ${JSON.stringify(featureId)};`,
      `export const title = ${JSON.stringify(task.title)};`,
      '',
      'export function addItem(list, item) {',
      '  const text = String(item ?? \'\').trim();',
      '  if (!text) return list;',
      '  return [...list, text];',
      '}',
      '',
      'export function mount(root) {',
      '  const p = document.createElement(\'p\');',
      '  p.textContent = \'e2e feature mounted\';',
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
      `import { id, title, addItem, mount } from '../${featureRel.replace(/\.js$/, '.js')}';`,
      '',
      "test('e2e feature exports the contract', () => {",
      `  assert.equal(id, ${JSON.stringify(featureId)});`,
      '  assert.equal(typeof title, \'string\');',
      '  assert.equal(typeof mount, \'function\');',
      '});',
      '',
      "test('addItem trims and ignores empty input', () => {",
      "  assert.deepEqual(addItem([], '  milk  '), ['milk']);",
      '  assert.deepEqual(addItem([\'a\'], \'   \'), [\'a\']);',
      '});',
      '',
    ].join('\n'),
  );

  // ── 10. Dry run passes: scope + build + tests ───────────────────────────────
  const dry = runNode(cloneDir, ['vibe.mjs', 'submit', '--dry-run']);
  assert.equal(dry.ok, true, `submit --dry-run failed:\n${dry.output}`);
  assert.match(dry.stdout, /scope:/i);
  assert.match(dry.stdout, /build passed/i);
  assert.match(dry.stdout, /tests passed/i);
  assert.match(dry.stdout, /dry run passed/i);
  // Nothing was committed or pushed by the dry run.
  assert.equal(git(cloneDir, ['status', '--porcelain']).stdout.includes(featureRel), true, 'files remain uncommitted after dry run');

  // `submit --dry-run --json` returns the same checks as one parseable object.
  const dryJson = runNode(cloneDir, ['vibe.mjs', 'submit', '--dry-run', '--json']);
  assert.equal(dryJson.ok, true, `submit --dry-run --json failed:\n${dryJson.output}`);
  const dryPayload = JSON.parse(dryJson.stdout);
  assert.equal(dryPayload.ok, true);
  assert.equal(dryPayload.dryRun, true);
  assert.equal(dryPayload.branch, branch);
  assert.equal(dryPayload.taskId, task.id);
  assert.equal(dryPayload.scope.ok, true);
  assert.equal(dryPayload.scope.skipped, false);
  assert.equal(dryPayload.scope.changed, 2, 'feature + test file changed');
  assert.deepEqual(dryPayload.scope.allowed, task.allowedFiles);
  assert.deepEqual(dryPayload.scope.violations, []);
  assert.equal(dryPayload.build.ok, true);
  assert.equal(dryPayload.tests.ok, true);
  assert.equal(dryPayload.committed, null, 'dry run must not commit');
  assert.equal(dryPayload.pushed, null, 'dry run must not push');
  assert.equal(dryPayload.error, null);
  assert.deepEqual(dryPayload.hints, []);
  assert.equal(git(cloneDir, ['status', '--porcelain']).stdout.includes(featureRel), true, 'files remain uncommitted after json dry run');

  // ── 11. Submit: local checks → commit → push → gate ─────────────────────────
  const submit = runNode(cloneDir, ['vibe.mjs', 'submit', '-m', 'feat: e2e widget']);
  assert.equal(submit.ok, true, `vibe.mjs submit failed:\n${submit.output}`);
  assert.match(submit.stdout, /pushed/i);
  assert.match(submit.stdout, /gate is running/i);

  const headSha = git(cloneDir, ['rev-parse', 'HEAD']).stdout;
  const commitMsg = git(cloneDir, ['log', '-1', '--format=%s']).stdout;
  assert.match(commitMsg, new RegExp(`feat: e2e widget \\[task-${task.id}\\]`));

  // ── 12. Poll until the gate merges (or rejects with a clear failure) ────────
  let mergedTask = null;
  await waitFor(
    async () => {
      const snap = await api(server, 'GET', '/api/state');
      const t = snap.data?.tasks?.find((x) => x.id === task.id);
      if (!t) return false;
      if (t.status === 'merged') {
        mergedTask = t;
        return true;
      }
      if (t.status === 'rejected') {
        const checks = (t.submission?.checks || [])
          .map((c) => `  - ${c.name}: ok=${c.ok} ${String(c.detail || '').slice(0, 300)}`)
          .join('\n');
        throw new Error(`gate rejected task #${task.id}: ${t.submission?.reason}\n${checks}\n--- server log ---\n${server.logs().slice(-3000)}`);
      }
      return false;
    },
    { timeoutMs: 180000, intervalMs: 400, label: `task #${task.id} to be merged` },
  );

  assert.ok(mergedTask, 'task must be merged');
  assert.equal(mergedTask.submission?.verdict, 'approved');
  assert.equal(mergedTask.submission?.sha, headSha, 'gate must have gated the pushed commit');
  assert.ok(mergedTask.mergedSha && /^[0-9a-f]{40}$/i.test(mergedTask.mergedSha), 'merged task must record mergedSha');
  assert.notEqual(mergedTask.mergedSha, headSha, 'merge should create a merge commit (--no-ff)');
  assert.equal(mergedTask.submission?.reason ?? null, null);

  const checkNames = (mergedTask.submission?.checks || []).map((c) => c.name);
  for (const expected of ['scope', 'syntax', 'build', 'tests']) {
    assert.ok(checkNames.includes(expected), `gate checks should include ${expected} (got ${checkNames.join(', ')})`);
  }
  for (const chk of mergedTask.submission.checks) {
    assert.equal(chk.ok, true, `check ${chk.name} should have passed: ${chk.detail}`);
  }

  // Student got the points + completion credit.
  const me = await api(server, 'GET', '/api/me', { token });
  assert.equal(me.status, 200);
  assert.equal(me.data.student.points, Number(task.points) || 0);
  assert.equal(me.data.student.completed, 1);

  // ── 13. Deployed: health live sha + /live/ 200 + new feature served ─────────
  const health = await api(server, 'GET', '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.ok, true);
  assert.ok(health.data.live?.sha, 'health.live.sha must be non-null after deploy');
  assert.equal(health.data.live.sha, mergedTask.mergedSha, 'health.live.sha must match the merged sha');

  const snap = await api(server, 'GET', '/api/state');
  assert.equal(snap.data.live?.sha, mergedTask.mergedSha, 'state snapshot live sha must match');
  assert.ok(snap.data.live?.url, 'state snapshot must expose the live url');

  const liveRoot = await fetch(`${server.base}/live/`, { signal: AbortSignal.timeout(15000) });
  assert.equal(liveRoot.status, 200, 'GET /live/ must return 200');
  const liveHtml = await liveRoot.text();
  assert.match(liveHtml, /<div id="app"/);
  assert.match(liveHtml, /main\.js/);

  const liveVersioned = await fetch(`${server.base}${snap.data.live.url}`, { signal: AbortSignal.timeout(15000) });
  assert.equal(liveVersioned.status, 200, 'versioned live url must return 200');

  const manifestRes = await fetch(`${server.base}/live/manifest.js`, { signal: AbortSignal.timeout(15000) });
  assert.equal(manifestRes.status, 200, 'built manifest.js must be served from /live/');
  const manifestText = await manifestRes.text();
  assert.ok(manifestText.includes(`${path.basename(featureRel)}`), `live manifest must include ${path.basename(featureRel)}`);

  const featureRes = await fetch(`${server.base}/live/features/${path.basename(featureRel)}`, { signal: AbortSignal.timeout(15000) });
  assert.equal(featureRes.status, 200, 'merged feature module must be deployed to /live/features/');
  const featureText = await featureRes.text();
  assert.ok(featureText.includes(`export const id = ${JSON.stringify(featureId)}`));

  // CLI status now reports the approved submission.
  const statusAfter = runNode(cloneDir, ['vibe.mjs', 'status', '--json']);
  assert.equal(statusAfter.ok, true, `status --json after merge failed:\n${statusAfter.output}`);
  const stAfter = JSON.parse(statusAfter.stdout);
  assert.equal(stAfter.task.status, 'merged');
  assert.equal(stAfter.verdict, 'approved');
  assert.equal(stAfter.student.completed, 1);
  assert.deepEqual(stAfter.failedChecks, []);
  assert.deepEqual(stAfter.hints, []);

  // `vibe.mjs history` shows my latest gate result per task (approved, with the passing checks).
  const histJson = runNode(cloneDir, ['vibe.mjs', 'history', '--json']);
  assert.equal(histJson.ok, true, `history --json failed:\n${histJson.output}`);
  const hp = JSON.parse(histJson.stdout);
  assert.equal(hp.student.id, student.id);
  const histRow = hp.submissions.find((s) => s.taskId === task.id);
  assert.ok(histRow, 'history must include my merged submission');
  assert.equal(histRow.verdict, 'approved');
  assert.equal(histRow.attempt, 1);
  assert.equal(histRow.sha, headSha);
  assert.deepEqual(histRow.failed, []);
  assert.deepEqual(histRow.hints, []);
  assert.ok(histRow.checks.some((c) => c.name === 'tests' && c.ok === true), 'history must list the passing gate checks');
  assert.ok(Array.isArray(hp.events), 'history --json must include an events array');
  const histHuman = runNode(cloneDir, ['vibe.mjs', 'history']);
  assert.equal(histHuman.ok, true, `vibe.mjs history failed:\n${histHuman.output}`);
  assert.ok(histHuman.stdout.includes(`#${task.id}`), 'history output must name my task');
  assert.match(histHuman.stdout, /approved/i);

  // ── 14. CLI release: claim another task, then give it back ──────────────────
  if (tasks.length > 1) {
    const second = tasks.find((t) => t.id !== task.id);
    const start2 = runNode(cloneDir, ['vibe.mjs', 'start', '--task', String(second.id)]);
    assert.equal(start2.ok, true, `second vibe.mjs start failed:\n${start2.output}`);
    assert.equal(git(cloneDir, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout, second.branch);

    const rel = runNode(cloneDir, ['vibe.mjs', 'release', '--json']);
    assert.equal(rel.ok, true, `vibe.mjs release --json failed:\n${rel.output}`);
    const relPayload = JSON.parse(rel.stdout);
    assert.equal(relPayload.ok, true);
    assert.equal(relPayload.taskId, second.id);
    assert.equal(relPayload.status, 'backlog');

    const after = await api(server, 'GET', '/api/state');
    const t2 = after.data.tasks.find((t) => t.id === second.id);
    assert.equal(t2.status, 'backlog', 'released task must return to backlog');
    assert.equal(t2.claimedBy, null, 'released task must have no owner');

    const who2 = runNode(cloneDir, ['vibe.mjs', 'whoami', '--json']);
    assert.equal(who2.ok, true);
    assert.equal(JSON.parse(who2.stdout).task, null, 'whoami must show no active task after release');
  }
});

test('rejected submission reports failed checks via vibe.mjs status (gate sanity)', { timeout: TIMEOUT }, async () => {
  // Uses the same server from before(): the sprint is still running. Claim a fresh task,
  // push a feature whose tests fail, and make sure the gate rejects it and the CLI shows why.
  if (!tasks || tasks.length < 2) return; // goal planned a single task; covered by main flow
  const other = tasks.find((t) => t.id !== task.id);
  const claim = await api(server, 'POST', `/api/tasks/${other.id}/claim`, { token, body: { token } });
  assert.equal(claim.status, 200, `claim second task failed: ${claim.text}`);
  const branch = claim.data.branch;

  // Fresh clone on the next task branch.
  const dir = path.join(server.tmpRoot, 'reject-clone');
  const cl = git(server.tmpRoot, ['-c', 'core.autocrlf=false', 'clone', cloneUrlFor(server, student.id, token), dir], { allowFail: true });
  assert.equal(cl.ok, true, `clone failed:\n${cl.output}`);
  git(dir, ['config', 'user.name', 'E2E Student']);
  git(dir, ['config', 'user.email', 'e2e@localhost']);

  const started = runNode(dir, ['vibe.mjs', 'start', '--task', String(other.id)]);
  assert.equal(started.ok, true, `vibe.mjs start failed:\n${started.output}`);
  assert.equal(git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout, branch);

  const featureGlob = other.allowedFiles.find((f) => /^src\/features\/.*\.js$/.test(f));
  const testGlob = other.allowedFiles.find((f) => /^test\/.*\.test\.mjs$/.test(f));
  const featureRel = featureGlob.replace(/\*/g, '');
  const testRel = (testGlob || `test/${path.basename(featureRel, '.js')}.test.mjs`).replace(/\*/g, '');
  const featureId = path.basename(featureRel, '.js').replace(/-+$/, '') || 'bad-feature';

  fs.mkdirSync(path.dirname(path.join(dir, featureRel)), { recursive: true });
  fs.mkdirSync(path.dirname(path.join(dir, testRel)), { recursive: true });
  fs.writeFileSync(
    path.join(dir, featureRel),
    `export const id = ${JSON.stringify(featureId)};\nexport const title = 'Broken Feature';\nexport function mount(root) { root.textContent = 'broken'; }\n`,
  );
  fs.writeFileSync(
    path.join(dir, testRel),
    `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { id } from '../${featureRel}';\n\ntest('intentionally failing check', () => {\n  assert.equal(id, 'definitely-not-the-id');\n});\n`,
  );

  // Push with --force to skip the local test check; the gate must reject it.
  const submit = runNode(dir, ['vibe.mjs', 'submit', '--force', '-m', 'test: failing feature']);
  assert.equal(submit.ok, true, `forced push failed:\n${submit.output}`);

  let rejected = null;
  let lastSeen = null;
  try {
    await waitFor(
      async () => {
        const snap = await api(server, 'GET', '/api/state');
        const t = snap.data?.tasks?.find((x) => x.id === other.id);
        lastSeen = t ? { status: t.status, verdict: t.submission?.verdict ?? null, reason: t.submission?.reason ?? null, sha: t.submission?.sha ?? null, branch: t.branch, files: t.submission?.files ?? null, checks: (t.submission?.checks || []).map((c) => `${c.name}:${c.ok}:${String(c.detail ?? '').slice(0, 200)}`) } : null;
        if (t?.status === 'rejected' && t.submission?.verdict === 'rejected') {
          rejected = t;
          return true;
        }
        return false;
      },
      { timeoutMs: 60000, intervalMs: 400, label: `task #${other.id} to be rejected` },
    );
  } catch (err) {
    throw new Error(`${err.message}\nlast task state: ${JSON.stringify(lastSeen)}\nlocal HEAD: ${git(dir, ['show', '--stat', '--oneline', 'HEAD']).stdout}\n--- server log tail ---\n${server.logs().slice(-3000)}`);
  }
  assert.ok(rejected.submission.reason, 'rejected submission must include a reason');
  const failed = (rejected.submission.checks || []).filter((c) => c.ok === false);
  assert.ok(failed.length >= 1, 'rejected submission must record the failed check(s)');
  assert.ok(failed.some((c) => c.name === 'tests' || c.name === 'build'), `expected tests/build failure, got ${failed.map((c) => c.name).join(', ')}`);

  const status = runNode(dir, ['vibe.mjs', 'status']);
  assert.equal(status.ok, true, `vibe.mjs status failed:\n${status.output}`);
  assert.match(status.stdout, /REJECTED|rejected/);
  assert.match(status.stdout, /reason:/);
  assert.match(status.stdout, /What to do next/, 'rejected status must print actionable hints');
  assert.match(status.stdout, /node --test test\/|node scripts\/build\.mjs/, 'hint must say how to re-run the failing check locally');

  const statusRejectedJson = runNode(dir, ['vibe.mjs', 'status', '--json']);
  assert.equal(statusRejectedJson.ok, true, `status --json failed:\n${statusRejectedJson.output}`);
  const sr = JSON.parse(statusRejectedJson.stdout);
  assert.equal(sr.verdict, 'rejected');
  assert.ok(sr.failedChecks.length >= 1, 'status --json must name the failed checks');
  assert.ok(sr.hints.length >= 1, 'status --json must include a hint per failed check');
  assert.deepEqual(sr.hints.map((h) => h.check), sr.failedChecks, 'one hint per failed check, same order');
  const failedCheckName = sr.failedChecks[0];
  assert.ok(failedCheckName === 'tests' || failedCheckName === 'build', `expected tests/build in failedChecks, got ${sr.failedChecks.join(', ')}`);
  assert.match(sr.hints[0].hint, /node --test test\/|node scripts\/build\.mjs/);

  // `vibe.mjs history` shows the rejected attempt with its failed check + hint.
  const hist = runNode(dir, ['vibe.mjs', 'history', '--json']);
  assert.equal(hist.ok, true, `history --json failed:\n${hist.output}`);
  const h = JSON.parse(hist.stdout);
  const hRow = h.submissions.find((s) => s.taskId === other.id);
  assert.ok(hRow, 'history must include the rejected submission');
  assert.equal(hRow.verdict, 'rejected');
  assert.ok(hRow.reason, 'history row must carry the rejection reason');
  assert.deepEqual(hRow.failed, sr.failedChecks, 'history failed checks must match status --json');
  assert.equal(hRow.hints[0].check, failedCheckName);
  const histHuman = runNode(dir, ['vibe.mjs', 'history']);
  assert.equal(histHuman.ok, true, `vibe.mjs history failed:\n${histHuman.output}`);
  assert.match(histHuman.stdout, /rejected/i);
  assert.match(histHuman.stdout, /tests|build/, 'history output must name the failed check');

  // The rejected task stays claimed by the student and can be released again.
  assert.equal(rejected.claimedBy, student.id);
  const rel = runNode(dir, ['vibe.mjs', 'release', '--task', String(other.id)]);
  assert.equal(rel.ok, true, `release after rejection failed:\n${rel.output}`);
  assert.match(rel.stdout, /back in the backlog/i);
  const snap = await api(server, 'GET', '/api/state');
  assert.equal(snap.data.tasks.find((x) => x.id === other.id).status, 'backlog');
});
