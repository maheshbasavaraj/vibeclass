// Integration tests for the smart-HTTP git server (item 86):
// auth 401 (no creds / bad token), clone with student creds, push to a task branch,
// and rejection of pushes to main / badly named branches.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { api, startServer, git, cloneUrlFor } from './_helpers.mjs';

const TIMEOUT = 120000;
let server;
let student;
let token;
let teacherToken;
let task;
let cloneUrl;
let studentDir;

before(async () => {
  server = await startServer();
  const join = await api(server, 'POST', '/api/join', { body: { name: 'Git Tester' } });
  assert.equal(join.status, 200, `join failed: ${join.text}`);
  student = join.data.student;
  token = join.data.token;
  cloneUrl = cloneUrlFor(server, student.id, token);
  studentDir = path.join(server.tmpRoot, 'student');

  // The push policy only accepts pushes to a task branch the student currently holds,
  // so set up a task + running sprint and claim it before pushing.
  const login = await api(server, 'POST', '/api/teacher/login', { body: { pin: '1234' } });
  assert.equal(login.status, 200, `teacher login failed: ${login.text}`);
  teacherToken = login.data.token;
  const created = await api(server, 'POST', '/api/teacher/tasks', {
    teacher: teacherToken,
    body: {
      title: 'Git Smoke',
      description: 'A feature pushed by the git-server integration test.',
      acceptance: ['Exports id, title and mount'],
      allowedFiles: ['src/features/git-smoke*.js', 'test/git-smoke*.test.mjs'],
      points: 10,
      difficulty: 'easy',
    },
  });
  assert.equal(created.status, 200, `create task failed: ${created.text}`);
  task = created.data.task;
  const sprint = await api(server, 'POST', '/api/teacher/sprint/start', { teacher: teacherToken });
  assert.equal(sprint.status, 200, `sprint start failed: ${sprint.text}`);
  const claim = await api(server, 'POST', `/api/tasks/${task.id}/claim`, { token, body: { token } });
  assert.equal(claim.status, 200, `claim failed: ${claim.text}`);
  assert.equal(claim.data.branch, task.branch);
});

after(async () => {
  if (server) await server.stop();
});

test('git endpoint rejects unauthenticated requests with 401', { timeout: TIMEOUT }, async () => {
  const res = await fetch(`${server.base}/git/class.git/info/refs?service=git-upload-pack`, {
    headers: { accept: '*/*' },
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate') || '', /^Basic\s+realm=/i);
  const body = await res.text();
  assert.match(body, /authentication required/i);

  // A push endpoint without credentials is also 401 (and answers instead of hanging).
  const pushRes = await fetch(`${server.base}/git/class.git/git-receive-pack`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-git-receive-pack-request' },
    body: '0000',
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(pushRes.status, 401);
});

test('git endpoint rejects a valid username with a bad token (401)', { timeout: TIMEOUT }, async () => {
  const bad = Buffer.from(`${student.id}:not-a-real-token-000000`).toString('base64');
  const res = await fetch(`${server.base}/git/class.git/info/refs?service=git-upload-pack`, {
    headers: { authorization: `Basic ${bad}`, accept: '*/*' },
    signal: AbortSignal.timeout(10000),
  });
  assert.equal(res.status, 401);
});

test('student can clone the seeded class repo with credentials', { timeout: TIMEOUT }, async () => {
  const r = git(server.tmpRoot, ['-c', 'core.autocrlf=false', 'clone', cloneUrl, studentDir], { allowFail: true });
  assert.equal(r.ok, true, `git clone failed:\n${r.output}`);

  for (const f of ['package.json', 'vibe.mjs', 'index.html', 'src/main.js', 'scripts/build.mjs', 'test/smoke.test.mjs', '.gitignore']) {
    assert.equal(fs.existsSync(path.join(studentDir, f)), true, `clone is missing ${f}`);
  }
  // .gitignore keeps build output out of student commits (item 78).
  assert.match(fs.readFileSync(path.join(studentDir, '.gitignore'), 'utf8'), /^dist\/$/m);

  const branch = git(studentDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  assert.equal(branch.stdout, 'main');
  const log = git(studentDir, ['log', '--oneline', '-1']);
  assert.match(log.stdout, /Initial classroom app scaffold/);
  // The origin URL keeps the student credentials so vibe.mjs can derive the API base.
  const remote = git(studentDir, ['remote', 'get-url', 'origin']);
  assert.match(remote.stdout, new RegExp(`^http://${student.id}:`));
});

test('clone with a bad token fails with 401', { timeout: TIMEOUT }, async () => {
  const badUrl = `http://${student.id}:deadbeefdeadbeefdeadbeef@127.0.0.1:${server.port}/git/class.git`;
  const badDir = path.join(server.tmpRoot, 'bad-clone');
  const r = git(server.tmpRoot, ['clone', badUrl, badDir], { allowFail: true });
  assert.notEqual(r.ok, true, 'clone with a bad token should not succeed');
  assert.match(r.output, /401|authentication|authorization/i);
});

test('student can push their claimed task-<id>-<slug> branch, but not main or badly named branches', { timeout: TIMEOUT }, async () => {
  git(studentDir, ['config', 'user.name', 'Git Tester']);
  git(studentDir, ['config', 'user.email', 'git-tester@localhost']);

  git(studentDir, ['fetch', 'origin']);
  git(studentDir, ['checkout', '-b', task.branch, 'origin/main']);
  fs.writeFileSync(
    path.join(studentDir, 'src', 'features', 'git-smoke.js'),
    "export const id = 'git-smoke';\nexport const title = 'Git Smoke';\nexport function mount(root) {\n  const p = document.createElement('p');\n  p.textContent = 'smoke';\n  root.append(p);\n}\n",
  );
  const add = git(studentDir, ['add', 'src/features/git-smoke.js']);
  assert.equal(add.ok, true);
  const commit = git(studentDir, ['commit', '-m', `test: git smoke feature [task-${task.id}]`]);
  assert.equal(commit.ok, true, `commit failed:\n${commit.output}`);

  // 1. Push to the claimed task branch succeeds.
  const push = git(studentDir, ['push', 'origin', `HEAD:${task.branch}`], { allowFail: true });
  assert.equal(push.ok, true, `push to task branch failed:\n${push.output}`);

  const remoteRefs = git(studentDir, ['ls-remote', 'origin']).stdout;
  const localSha = git(studentDir, ['rev-parse', 'HEAD']).stdout;
  assert.match(remoteRefs, new RegExp(`${localSha}\\s+refs/heads/${task.branch}`));

  // 2. Direct push to main is rejected by the pre-receive hook.
  const toMain = git(studentDir, ['push', 'origin', 'HEAD:main'], { allowFail: true });
  assert.notEqual(toMain.ok, true, 'push to main should be rejected');
  assert.match(toMain.output, /main/i);
  assert.match(toMain.output, /not allowed|rejected/i);

  // 3. A branch that is not task-<id>-<slug> is rejected.
  const badBranch = git(studentDir, ['push', 'origin', 'HEAD:refs/heads/feature-nope'], { allowFail: true });
  assert.notEqual(badBranch.ok, true, 'push to a non task branch should be rejected');
  assert.match(badBranch.output, /not allowed|rejected/i);

  // 3b. A task branch that does not exist in the class state (not claimed by this student) is rejected.
  const unowned = git(studentDir, ['push', 'origin', 'HEAD:refs/heads/task-999-not-mine'], { allowFail: true });
  assert.notEqual(unowned.ok, true, 'push to an unclaimed task branch should be rejected');
  assert.match(unowned.output, /task|claim/i);

  // 4. A push authenticated with a bad token is rejected with 401.
  const badUrl = `http://${student.id}:deadbeefdeadbeefdeadbeef@127.0.0.1:${server.port}/git/class.git`;
  const badPush = git(studentDir, ['push', badUrl, `HEAD:${task.branch}`], { allowFail: true });
  assert.notEqual(badPush.ok, true, 'push with a bad token should fail');
  assert.match(badPush.output, /401|authentication|authorization/i);

  // main stayed at the scaffold commit.
  const mainLog = git(studentDir, ['log', '--oneline', '-1', 'origin/main']);
  assert.match(mainLog.stdout, /Initial classroom app scaffold/);
});
