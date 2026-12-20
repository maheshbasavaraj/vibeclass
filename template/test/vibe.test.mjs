import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRemoteUrl,
  renderTaskMd,
  globMatch,
  globToRegExp,
  scopeViolations,
  isForbiddenPath,
  normalizeRepoPath,
  buildStatusPayload,
} from '../vibe.mjs';

test('parseRemoteUrl extracts base and token from a class clone URL', () => {
  const r = parseRemoteUrl('http://s1:abc123def456@localhost:4321/git/class.git');
  assert.equal(r.base, 'http://localhost:4321');
  assert.equal(r.user, 's1');
  assert.equal(r.token, 'abc123def456');
  assert.equal(r.host, 'localhost:4321');
});

test('parseRemoteUrl handles LAN hosts, https and encoded passwords', () => {
  const lan = parseRemoteUrl('http://s12:deadbeef@192.168.1.24:4321/git/class.git');
  assert.equal(lan.base, 'http://192.168.1.24:4321');
  assert.equal(lan.token, 'deadbeef');

  const tls = parseRemoteUrl('https://s2:tok@class.example.com/git/class.git');
  assert.equal(tls.base, 'https://class.example.com');
  assert.equal(tls.token, 'tok');
});

test('parseRemoteUrl rejects URLs without credentials or wrong protocol', () => {
  assert.throws(() => parseRemoteUrl('http://localhost:4321/git/class.git'), /credentials/i);
  assert.throws(() => parseRemoteUrl('git@github.com:org/class.git'), /unrecognized|http/i);
  assert.throws(() => parseRemoteUrl('ssh://git@host/class.git'), /http/i);
  assert.throws(() => parseRemoteUrl(''), /no remote URL/i);
});

test('renderTaskMd includes title, description, acceptance, allowedFiles and branch', () => {
  const md = renderTaskMd({
    id: 3,
    title: 'Todo widget',
    description: 'Build a todo list.',
    acceptance: ['adds items', 'removes items'],
    allowedFiles: ['src/features/todo-*.js', 'test/todo-*.test.mjs'],
    branch: 'task-3-todo-widget',
    points: 20,
    difficulty: 'medium',
  });
  assert.match(md, /^# Task #3 — Todo widget/);
  assert.match(md, /Build a todo list\./);
  assert.match(md, /- \[ \] adds items/);
  assert.match(md, /`src\/features\/todo-\*\.js`/);
  assert.match(md, /`test\/todo-\*\.test\.mjs`/);
  assert.match(md, /task-3-todo-widget/);
});

test('globMatch mirrors the gate glob rules (*, **, ?)', () => {
  assert.equal(globMatch('src/features/todo-*.js', 'src/features/todo-list.js'), true);
  assert.equal(globMatch('src/features/todo-*.js', 'src/features/todo-.js'), true);
  assert.equal(globMatch('src/features/todo-*.js', 'src/features/other.js'), false);
  // `*` must not cross a directory boundary
  assert.equal(globMatch('src/features/*.js', 'src/features/sub/a.js'), false);
  assert.equal(globMatch('src/features/**/*.js', 'src/features/sub/a.js'), true);
  assert.equal(globMatch('test/todo-*.test.mjs', 'test/todo-list.test.mjs'), true);
  assert.equal(globMatch('src/features/todo-?.js', 'src/features/todo-a.js'), true);
  assert.equal(globMatch('src/features/todo-?.js', 'src/features/todo-ab.js'), false);
});

test('normalizeRepoPath handles Windows separators and leading ./', () => {
  assert.equal(normalizeRepoPath('src\\features\\a.js'), 'src/features/a.js');
  assert.equal(normalizeRepoPath('./src/features/a.js'), 'src/features/a.js');
  assert.equal(normalizeRepoPath('  src/features/a.js  '), 'src/features/a.js');
});

test('isForbiddenPath protects shell, CLI and student-forbidden files', () => {
  for (const f of ['AGENTS.md', 'vibe.mjs', 'scripts/build.mjs', 'package.json', 'index.html', 'src/main.js']) {
    assert.equal(isForbiddenPath(f), true, `${f} should be forbidden`);
  }
  for (const f of ['src/features/clock.js', 'test/clock.test.mjs', 'src/features/clock.css']) {
    assert.equal(isForbiddenPath(f), false, `${f} should be allowed`);
  }
});

test('scopeViolations accepts files matching allowedFiles', () => {
  const allowed = ['src/features/todo-*.js', 'src/features/todo-*.css', 'test/todo-*.test.mjs'];
  const changed = [
    'src/features/todo-list.js',
    'src/features/todo-list.css',
    'test/todo-list.test.mjs',
  ];
  assert.deepEqual(scopeViolations(changed, allowed), []);
});

test('scopeViolations reports out-of-scope and protected files', () => {
  const allowed = ['src/features/todo-*.js'];
  const bad = scopeViolations(
    ['src/features/todo-list.js', 'src/features/clock.js', 'src/main.js', 'scripts/build.mjs'],
    allowed,
  );
  const byFile = Object.fromEntries(bad.map((v) => [v.file, v.reason]));
  assert.equal(byFile['src/features/todo-list.js'], undefined);
  assert.match(byFile['src/features/clock.js'], /allowedFiles/);
  assert.match(byFile['src/main.js'], /protected/);
  assert.match(byFile['scripts/build.mjs'], /protected/);
  assert.equal(bad.length, 3);
});

test('scopeViolations flags everything when a task lists no allowedFiles', () => {
  const bad = scopeViolations(['src/features/todo-list.js'], []);
  assert.equal(bad.length, 1);
  assert.match(bad[0].reason, /no allowedFiles/i);
});

test('globToRegExp returns an anchored RegExp', () => {
  const re = globToRegExp('src/features/a-*.js');
  assert.ok(re instanceof RegExp);
  assert.equal(re.test('src/features/a-b.js'), true);
  assert.equal(re.test('x/src/features/a-b.js'), false);
});

test('buildStatusPayload is JSON-serialisable and stable for agents', () => {
  const payload = buildStatusPayload({
    student: { id: 's3', name: 'Meera', points: 20, completed: 1, helpers: 0 },
    task: {
      id: 4,
      title: 'Todo widget',
      status: 'rejected',
      branch: 'task-4-todo-widget',
      points: 20,
      submission: { sha: 'abc1234', verdict: 'rejected', reason: 'tests failed', checks: [] },
    },
    phase: 'sprint',
    serverNow: 1700000000000,
  });
  assert.equal(payload.student.id, 's3');
  assert.equal(payload.student.points, 20);
  assert.equal(payload.task.id, 4);
  assert.equal(payload.verdict, 'rejected');
  assert.equal(payload.submission.reason, 'tests failed');
  assert.equal(payload.phase, 'sprint');
  assert.deepEqual(JSON.parse(JSON.stringify(payload)), payload);

  const empty = buildStatusPayload({ student: { id: 's1', name: 'Asha' }, task: null });
  assert.equal(empty.task, null);
  assert.equal(empty.verdict, null);
  assert.equal(empty.student.points, null);
});
