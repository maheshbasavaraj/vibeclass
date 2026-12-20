// Edge cases + new wave-2 surfaces of vibe.mjs (pure helpers + help text).
// Run with: node --test test/   (from template/)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRemoteUrl,
  renderTaskMd,
  globMatch,
  scopeViolations,
  isForbiddenPath,
  buildStatusPayload,
  buildTasksPayload,
  buildHistoryPayload,
  hintForCheck,
  failureHints,
  formatAgo,
  renderHelp,
  COMMAND_NAMES,
  HELP_TOPICS,
  PROTECTED_DISPLAY,
  FORBIDDEN_PATHS,
} from '../vibe.mjs';

// Build a remote URL without a literal user:secret@ pair in the source.
const withCreds = (user, secret, host = 'localhost:4321') => `http://${user}:${secret}@${host}/git/class.git`;

// ── parseRemoteUrl ───────────────────────────────────────────────────────────
test('parseRemoteUrl keeps colons in the token and decodes percent-encoding', () => {
  const plain = parseRemoteUrl(withCreds('s7', 'abc:def:123'));
  assert.equal(plain.user, 's7');
  assert.equal(plain.token, 'abc:def:123');
  assert.equal(plain.base, 'http://localhost:4321');

  const encoded = parseRemoteUrl(withCreds('s7', 'a%2Fb%3D%3D'));
  assert.equal(encoded.token, 'a/b==');

  const https = parseRemoteUrl(withCreds('s1', 'tok', 'class.example.com'));
  assert.equal(https.base, 'http://class.example.com'); // cloneUrl is always plain http
  assert.equal(https.host, 'class.example.com');
});

test('parseRemoteUrl rejects missing credentials, non-http and malformed input', () => {
  assert.throws(() => parseRemoteUrl('http://s7@localhost:4321/git/class.git'), /credentials/i);
  assert.throws(() => parseRemoteUrl('file:///tmp/repo.git'), /http/i);
  assert.throws(() => parseRemoteUrl('not a url'), /could not parse|remote url/i);
  assert.throws(() => parseRemoteUrl(''), /could not parse|remote url|missing/i);
});

// ── glob / path edge cases ───────────────────────────────────────────────────
test('globMatch treats dots and regex metacharacters literally', () => {
  assert.equal(globMatch('src/features/a.js', 'src/features/aXjs'), false);
  assert.equal(globMatch('src/features/a+.js', 'src/features/a+.js'), true);
  assert.equal(globMatch('src/features/a+.js', 'src/features/a.js'), false);
  assert.equal(globMatch('src/features/(x).js', 'src/features/(x).js'), true);
  assert.equal(globMatch('src/features/$a.js', 'src/features/$a.js'), true);
  assert.equal(globMatch('test/a.test.mjs', 'test/axtest.mjs'), false);
  // globMatch(glob, filePath) — `*` stays inside one path segment
  assert.equal(globMatch('src/features/*.js', 'src/features/a.js'), true);
  assert.equal(globMatch('src/features/*.js', 'src/features/sub/a.js'), false);
});

test('globMatch supports ** at the end and zero-directory **/', () => {
  assert.equal(globMatch('src/features/**.js', 'src/features/a.js'), true);
  assert.equal(globMatch('src/features/**.js', 'src/features/sub/deep/a.js'), true);
  assert.equal(globMatch('src/**/a.js', 'src/a.js'), true);
  assert.equal(globMatch('src/**/a.js', 'src/x/y/a.js'), true);
  assert.equal(globMatch('src/*/a.js', 'src/x/y/a.js'), false);
  // ? must not cross a path separator
  assert.equal(globMatch('src/features/a?.js', 'src/features/a/.js'), false);
  assert.equal(globMatch('src/features/a?.js', 'src/features/ab.js'), true);
});

test('isForbiddenPath is case-insensitive, normalizes separators and covers every PROTECTED_DISPLAY entry', () => {
  assert.equal(isForbiddenPath('src\\main.js'), true);
  assert.equal(isForbiddenPath('./src/main.js'), true);
  assert.equal(isForbiddenPath('SRC/MAIN.JS'), true);
  assert.equal(isForbiddenPath('AGENTS.MD'), true);
  assert.equal(isForbiddenPath('scripts/deep/x.mjs'), true);
  assert.equal(isForbiddenPath('src/features/main.js'), false);
  for (const f of PROTECTED_DISPLAY) {
    assert.equal(isForbiddenPath(f), true, `PROTECTED_DISPLAY entry "${f}" must match a FORBIDDEN_PATHS rule`);
  }
  // package.json + package-lock.json share one regex; everything else is 1:1
  assert.ok(PROTECTED_DISPLAY.length >= FORBIDDEN_PATHS.length, 'PROTECTED_DISPLAY must not omit any forbidden rule');
});

test('scopeViolations normalizes Windows paths and ./ prefixes before matching', () => {
  const allowed = ['src/features/todo-*.js'];
  assert.deepEqual(scopeViolations(['src\\features\\todo-a.js'], allowed), []);
  assert.deepEqual(scopeViolations(['./src/features/todo-a.js'], allowed), []);
  const bad = scopeViolations(['./src/features/other.js', 'src/main.js'], allowed);
  assert.equal(bad.length, 2);
  assert.equal(bad[0].file, 'src/features/other.js');
  assert.match(bad[0].reason, /allowedFiles/);
  assert.equal(bad[1].file, 'src/main.js');
  assert.match(bad[1].reason, /protected/i);
});

// ── renderTaskMd ─────────────────────────────────────────────────────────────
test('renderTaskMd omits empty sections and never prints undefined', () => {
  const md = renderTaskMd({ id: 9, title: 'Lonely task' });
  assert.match(md, /^# Task #9 — Lonely task/);
  assert.doesNotMatch(md, /undefined/);
  assert.doesNotMatch(md, /## Acceptance criteria/);
  assert.match(md, /\(none listed — ask the teacher\)/);
  assert.match(md, /\(no description\)/);
  assert.match(md, /task-<id>-<slug>/);
});

test('renderTaskMd lists the allowed globs, protected paths, gate order and workflow', () => {
  const md = renderTaskMd({
    id: 5,
    title: 'Notes',
    description: 'Keep short notes.',
    acceptance: ['works', '', '  trimmed  '],
    allowedFiles: ['src/features/notes-*.js', 'test/notes-*.test.mjs'],
    branch: 'task-5-notes',
    points: 10,
    difficulty: 'easy',
  });
  assert.match(md, /> 10 pts · difficulty: easy · branch: `task-5-notes`/);
  assert.match(md, /- \[ \] works/);
  assert.match(md, /- \[ \] trimmed/);
  assert.ok(md.includes('`src/features/notes-*.js`'));
  assert.ok(md.includes('`test/notes-*.test.mjs`'));
  assert.match(md, /## Never edit/);
  for (const f of PROTECTED_DISPLAY) assert.ok(md.includes('`' + f + '`'), `TASK.md must list protected ${f}`);
  assert.match(md, /scope check/);
  assert.match(md, /scope → syntax → build → tests → AI review → merge → deploy/);
  assert.match(md, /node vibe\.mjs submit --dry-run/);
  assert.match(md, /node vibe\.mjs history/);
});

// ── hints ────────────────────────────────────────────────────────────────────
test('hintForCheck maps each gate check to a distinct, concrete next step', () => {
  const names = ['scope', 'syntax', 'build', 'tests', 'merge', 'ai-review', 'deploy', 'gate'];
  const seen = new Set();
  for (const n of names) {
    const h = hintForCheck(n, '');
    assert.ok(h.length > 20, `${n} hint too short`);
    seen.add(h);
  }
  assert.equal(seen.size, names.length, 'every check name should have its own hint');
  assert.match(hintForCheck('tests'), /node --test test\//);
  assert.match(hintForCheck('build'), /node scripts\/build\.mjs/);
  assert.match(hintForCheck('merge'), /rebase origin\/main/);
  assert.match(hintForCheck('scope'), /allowedFiles/);
  assert.match(hintForCheck('syntax'), /--check/);
  // unknown check name → default, unless the detail says the sprint is not running
  assert.match(hintForCheck('mystery', 'something odd'), /submit --dry-run/);
  assert.match(hintForCheck('mystery', 'Sprint is frozen — push again next sprint'), /sprint is not running/i);
  assert.match(hintForCheck(null), /submit --dry-run/);
});

test('failureHints returns one hint per failed check and falls back to the reason', () => {
  assert.deepEqual(failureHints(null), []);
  assert.deepEqual(failureHints({ verdict: 'approved', checks: [{ name: 'tests', ok: false }] }), []);
  assert.deepEqual(failureHints({ verdict: null, checks: [] }), []);
  const two = failureHints({
    verdict: 'rejected',
    checks: [{ name: 'scope', ok: false }, { name: 'tests', ok: true }, { name: 'build', ok: false }],
  });
  assert.deepEqual(two.map((h) => h.check), ['scope', 'build']);

  const frozen = failureHints({ verdict: 'rejected', reason: 'Sprint is frozen — push again next sprint', checks: [] });
  assert.equal(frozen.length, 1);
  assert.match(frozen[0].hint, /sprint is not running/i);

  const generic = failureHints({ verdict: 'rejected', reason: 'something else', checks: [] });
  assert.equal(generic[0].check, 'gate');
});

// ── --json payloads ──────────────────────────────────────────────────────────
test('buildStatusPayload exposes failedChecks and actionable hints for a rejected submission', () => {
  const rejected = buildStatusPayload({
    student: { id: 's1', name: 'Asha', points: 0, completed: 0, helpers: 0 },
    task: {
      id: 2,
      title: 'Quiz',
      status: 'rejected',
      branch: 'task-2-quiz',
      points: 10,
      submission: {
        verdict: 'rejected',
        reason: 'tests failed: boom',
        checks: [
          { name: 'scope', ok: true },
          { name: 'syntax', ok: true },
          { name: 'build', ok: true },
          { name: 'tests', ok: false, detail: 'tests failed: boom' },
        ],
      },
    },
    phase: 'sprint',
  });
  assert.equal(rejected.verdict, 'rejected');
  assert.deepEqual(rejected.failedChecks, ['tests']);
  assert.equal(rejected.hints.length, 1);
  assert.equal(rejected.hints[0].check, 'tests');
  assert.match(rejected.hints[0].hint, /node --test test\//);
  assert.equal(rejected.phase, 'sprint');

  const approved = buildStatusPayload({
    student: { id: 's1' },
    task: { id: 2, title: 'Quiz', status: 'merged', submission: { verdict: 'approved', checks: [{ name: 'tests', ok: true }] } },
  });
  assert.deepEqual(approved.failedChecks, []);
  assert.deepEqual(approved.hints, []);

  const empty = buildStatusPayload({});
  assert.equal(empty.task, null);
  assert.equal(empty.verdict, null);
  assert.deepEqual(empty.failedChecks, []);
  assert.deepEqual(empty.hints, []);
  // still JSON-serializable with all keys present
  assert.deepEqual(JSON.parse(JSON.stringify(empty)), empty);
});

test('buildTasksPayload defaults to backlog + my task, --all shows the whole board', () => {
  const tasks = [
    { id: 1, title: 'A', status: 'backlog', points: 10, difficulty: 'easy', allowedFiles: ['src/features/a*.js'] },
    { id: 2, title: 'B', status: 'claimed', claimedBy: 's7', points: 20, difficulty: 'medium' },
    { id: 3, title: 'C', status: 'claimed', claimedBy: 's8', points: 20, difficulty: 'hard' },
    { id: 4, title: 'D', status: 'merged', claimedBy: 's8', submission: { verdict: 'approved' } },
    null,
  ];
  const mine = buildTasksPayload({ tasks, studentId: 's7', phase: 'sprint', serverNow: 123 });
  assert.deepEqual(mine.tasks.map((t) => t.id), [1, 2]);
  assert.equal(mine.total, 4);
  assert.equal(mine.count, 2);
  assert.equal(mine.tasks[0].mine, false);
  assert.equal(mine.tasks[1].mine, true);
  assert.equal(mine.phase, 'sprint');
  assert.equal(mine.serverNow, 123);
  assert.deepEqual(mine.tasks[1].acceptance, []);

  const all = buildTasksPayload({ tasks, studentId: 's7', all: true });
  assert.deepEqual(all.tasks.map((t) => t.id), [1, 2, 3, 4]);
  assert.equal(all.tasks[0].allowedFiles[0], 'src/features/a*.js');
  assert.equal(all.tasks[2].mine, false);
  assert.equal(all.count, 4);

  // no student id → only claimable backlog tasks
  assert.deepEqual(buildTasksPayload({ tasks }).tasks.map((t) => t.id), [1]);
  assert.deepEqual(buildTasksPayload({}).tasks, []);
  assert.equal(buildTasksPayload({}).total, 0);
});

test('buildHistoryPayload keeps only my submissions, newest first, with failed checks and hints', () => {
  const tasks = [
    { id: 1, title: 'Old', claimedBy: 's7', submission: { studentId: 's7', at: 1000, attempt: 1, sha: 'aaaaaaa', verdict: 'approved', checks: [{ name: 'tests', ok: true }] } },
    {
      id: 2,
      title: 'Newest',
      claimedBy: 's7',
      submission: {
        studentId: 's7',
        at: 3000,
        attempt: 2,
        sha: 'bbbbbbb',
        verdict: 'rejected',
        reason: 'tests failed: x',
        checks: [{ name: 'scope', ok: true }, { name: 'tests', ok: false, detail: 'tests failed: x' }],
      },
    },
    { id: 3, title: 'Other', claimedBy: 's8', submission: { studentId: 's8', at: 4000, verdict: 'approved', checks: [] } },
    { id: 4, title: 'No sub', claimedBy: 's7', submission: null },
  ];
  const p = buildHistoryPayload({ student: { id: 's7', name: 'Asha' }, tasks, limit: 10, now: 5000 });
  assert.deepEqual(p.submissions.map((s) => s.taskId), [2, 1]);
  assert.equal(p.total, 2);
  assert.equal(p.count, 2);
  assert.equal(p.now, 5000);
  assert.equal(p.submissions[0].attempt, 2);
  assert.equal(p.submissions[0].sha, 'bbbbbbb');
  assert.deepEqual(p.submissions[0].failed, ['tests']);
  assert.equal(p.submissions[0].hints[0].check, 'tests');
  assert.match(p.submissions[0].hints[0].hint, /node --test test\//);
  assert.deepEqual(p.submissions[1].failed, []);
  assert.deepEqual(p.submissions[1].hints, []);
  assert.deepEqual(JSON.parse(JSON.stringify(p)), p);

  // student matched by submission.studentId even if claimedBy differs
  const bySub = buildHistoryPayload({ student: { id: 's9' }, tasks: [{ id: 5, title: 'X', claimedBy: 's7', submission: { studentId: 's9', at: 1, verdict: 'approved', checks: [] } }] });
  assert.deepEqual(bySub.submissions.map((s) => s.taskId), [5]);

  const limited = buildHistoryPayload({ student: { id: 's7' }, tasks, limit: 1 });
  assert.equal(limited.count, 1);
  assert.equal(limited.total, 2);
  assert.equal(limited.submissions[0].taskId, 2);

  assert.deepEqual(buildHistoryPayload({}).submissions, []);
  assert.deepEqual(buildHistoryPayload({}).events, []);
});

test('buildHistoryPayload sorts timeline events newest first and drops junk', () => {
  const p = buildHistoryPayload({
    student: { id: 's7' },
    tasks: [],
    timeline: [
      { ts: 100, event: 'claimed', text: 'c' },
      { ts: 300, event: 'rejected', text: 'r' },
      null,
      { event: 'no-ts' },
      { ts: 200, event: 'submitted', text: 's' },
    ],
  });
  assert.deepEqual(p.events.map((e) => e.ts), [300, 200, 100]);
  assert.deepEqual(p.events.map((e) => e.event), ['rejected', 'submitted', 'claimed']);
  assert.equal(p.events[0].text, 'r');
});

// ── formatAgo ────────────────────────────────────────────────────────────────
test('formatAgo formats seconds, minutes, hours and days', () => {
  const now = 1_700_000_000_000;
  assert.equal(formatAgo(now, now), 'just now');
  assert.equal(formatAgo(now - 2000, now), 'just now');
  assert.equal(formatAgo(now - 45_000, now), '45s ago');
  assert.equal(formatAgo(now - 5 * 60_000, now), '5m ago');
  assert.equal(formatAgo(now - 3 * 3600_000, now), '3h ago');
  assert.equal(formatAgo(now - 2 * 24 * 3600_000, now), '2d ago');
  assert.equal(formatAgo(now + 10_000, now), 'just now', 'future timestamps clamp to just now');
  assert.equal(formatAgo('nope', now), '');
  assert.equal(formatAgo(null, now), '');
  assert.equal(formatAgo(undefined, now), '');
  assert.equal(formatAgo(now, 'nope'), '');
});

// ── help ─────────────────────────────────────────────────────────────────────
test('help covers every command and every HELP_TOPICS entry', () => {
  const help = renderHelp();
  for (const name of COMMAND_NAMES) {
    assert.ok(help.includes(name), `help must mention ${name}`);
    assert.equal(typeof HELP_TOPICS[name], 'string', `HELP_TOPICS.${name} missing`);
    assert.ok(HELP_TOPICS[name].length > 40, `HELP_TOPICS.${name} too short`);
    assert.ok(HELP_TOPICS[name].includes(`node vibe.mjs ${name}`), `HELP_TOPICS.${name} must show its usage`);
  }
  assert.equal(new Set(COMMAND_NAMES).size, COMMAND_NAMES.length, 'COMMAND_NAMES must be unique');
  assert.deepEqual(Object.keys(HELP_TOPICS).sort(), [...COMMAND_NAMES].sort(), 'every command needs a HELP_TOPICS entry');
  // new commands and their flags are documented
  assert.match(HELP_TOPICS.tasks, /--all/);
  assert.match(HELP_TOPICS.tasks, /--json/);
  assert.match(HELP_TOPICS.history, /--limit/);
  assert.match(HELP_TOPICS.history, /--json/);
  assert.match(HELP_TOPICS.submit, /--dry-run/);
  assert.match(HELP_TOPICS.submit, /--json/);
  assert.match(HELP_TOPICS.release, /--json/);
  // per-topic rendering (case-insensitive)
  assert.match(renderHelp('submit'), /Exit codes/);
  assert.match(renderHelp('TASKS'), /--all/);
  // unknown topics fall back to the general help
  assert.equal(renderHelp('definitely-not-a-command'), help);
});
