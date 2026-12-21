// Wave 10 audit items (172-176):
//   172 kick/release clears a stale task.submission so the next claimer starts clean
//   173 GET /api/tasks?owner=<name> still finds a departed student's merged tasks
//   174 clientIp() honours the left-most X-Forwarded-For only with TRUST_PROXY=1
//   175 the health panel shows "health audit skipped" for { ok:null, skipped:true }
//   176 runTests() reports "no tests found" as a pass instead of walking node_modules
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, api, startServer, git, cloneUrlFor, waitFor } from './_helpers.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmpDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  test.after(() => {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  });
  return d;
}

async function teacherLogin(server) {
  const l = await api(server, 'POST', '/api/teacher/login', { body: { pin: '1234' } });
  assert.equal(l.status, 200, `teacher login failed: ${l.text}`);
  return l.data.token;
}

async function joinStudent(server, name) {
  const j = await api(server, 'POST', '/api/join', { body: { name } });
  assert.equal(j.status, 200, `join failed: ${j.text}`);
  return j.data;
}

/** Create a task with one allowed file, claim it, clone, commit a change, return { task, dir }. */
async function prepareClaimedClone(server, teacherToken, student, token, label) {
  const made = await api(server, 'POST', '/api/teacher/tasks', {
    teacher: teacherToken,
    body: { title: `Wave10 ${label} task`, allowedFiles: ['src/features/notes.js'], points: 10, difficulty: 'easy' },
  });
  assert.equal(made.status, 200, `create task failed: ${made.text}`);
  const task = made.data.task;
  const start = await api(server, 'POST', '/api/teacher/sprint/start', { teacher: teacherToken });
  assert.equal(start.status, 200, `sprint start failed: ${start.text}`);
  const claim = await api(server, 'POST', `/api/tasks/${task.id}/claim`, { token, body: { token } });
  assert.equal(claim.status, 200, `claim failed: ${claim.text}`);
  const cloneUrl = cloneUrlFor(server, student.id, token);
  const dir = path.join(server.tmpRoot, `clone-${label}`);
  const clone = git(server.tmpRoot, ['-c', 'core.autocrlf=false', 'clone', cloneUrl, dir], { allowFail: true });
  assert.equal(clone.ok, true, `clone failed:\n${clone.output}`);
  git(dir, ['config', 'user.name', 'Wave10 Student']);
  git(dir, ['config', 'user.email', 'wave10@localhost']);
  git(dir, ['checkout', '-b', task.branch]);
  fs.appendFileSync(path.join(dir, 'src/features/notes.js'), `\n// wave10 ${label} change\n`, 'utf8');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', `wave10 ${label} change`]);
  return { task, dir };
}

/** Push outside a running sprint so a rejected submission is recorded while the task stays claimed. */
async function pushOffSprint(server, teacherToken, student, token, label) {
  const { task, dir } = await prepareClaimedClone(server, teacherToken, student, token, label);
  const ended = await api(server, 'POST', '/api/teacher/sprint/end', { teacher: teacherToken });
  assert.equal(ended.status, 200, `end sprint failed: ${ended.text}`);
  const push = git(dir, ['push', 'origin', task.branch], { allowFail: true, timeoutMs: 60000 });
  assert.equal(push.ok, true, `push failed:\n${push.output}`);
  await sleep(1500);
  const snap = (await api(server, 'GET', '/api/state')).data;
  const nowTask = (snap.tasks || []).find((x) => x.id === task.id);
  assert.ok(nowTask && nowTask.submission && nowTask.submission.verdict === 'rejected', 'stale rejected submission should be recorded');
  return task;
}

// ---------------------------------------------------------------------------
// item 172: kick and release clear the stale submission
// ---------------------------------------------------------------------------
test('kick clears the previous submission so the next claimer starts clean (item 172)', { timeout: 120000 }, async (t) => {
  const server = await startServer();
  t.after(async () => {
    await server.stop();
  });
  const tt = await teacherLogin(server);
  const { student, token } = await joinStudent(server, 'Kick Stale');
  const task = await pushOffSprint(server, tt, student, token, 'kick');

  const kick = await api(server, 'POST', `/api/teacher/students/${student.id}/kick`, { teacher: tt });
  assert.equal(kick.status, 200, `kick failed: ${kick.text}`);

  const snap = (await api(server, 'GET', '/api/state')).data;
  const after = (snap.tasks || []).find((x) => x.id === task.id);
  assert.equal(after.status, 'backlog', 'released to backlog');
  assert.equal(after.claimedBy, null, 'claim cleared');
  assert.equal(after.submission, null, 'stale submission must be cleared on kick');
});

test('student release clears the previous submission (item 172)', { timeout: 120000 }, async (t) => {
  const server = await startServer();
  t.after(async () => {
    await server.stop();
  });
  const tt = await teacherLogin(server);
  const { student, token } = await joinStudent(server, 'Release Stale');
  const task = await pushOffSprint(server, tt, student, token, 'release');

  const rel = await api(server, 'POST', `/api/tasks/${task.id}/release`, { token, body: { token } });
  assert.equal(rel.status, 200, `release failed: ${rel.text}`);
  const snap = (await api(server, 'GET', '/api/state')).data;
  const after = (snap.tasks || []).find((x) => x.id === task.id);
  assert.equal(after.status, 'backlog');
  assert.equal(after.claimedBy, null);
  assert.equal(after.submission, null, 'stale submission must be cleared on release');
});

// ---------------------------------------------------------------------------
// item 173: owner filter resolves departed students through task history
// ---------------------------------------------------------------------------
test('GET /api/tasks?owner=<name> finds a departed student\'s merged tasks (item 173)', { timeout: 120000 }, async (t) => {
  const dataDir = tmpDir('vibeclass-173-');
  const probe = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      import { pathToFileURL } from 'node:url';
      const state = await import(pathToFileURL(process.env.VC_ROOT + '/server/state.js').href);
      await state.initStore();
      await state.mutate((s) => {
        s.tasks = [{
          id: 1, title: 'Gone but merged', status: 'merged', claimedBy: 's9', claimedAt: 1,
          branch: 'task-1', points: 10,
          history: [
            { ts: 1, event: 'claimed', text: 'Claimed by Ada Lovelace' },
            { ts: 2, event: 'merged', text: 'Merged' },
          ],
          submission: null,
        }];
      });
      `,
    ],
    {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 60000,
      env: { ...process.env, VC_DATA_DIR: dataDir, VC_ROOT: ROOT, NO_COLOR: '1', LLM_DISABLED: '1' },
    }
  );
  assert.equal(probe.status, 0, `probe failed: ${probe.stderr}\n${probe.stdout}`);

  const server = await startServer({ extraEnv: { VC_DATA_DIR: dataDir } });
  t.after(async () => {
    await server.stop();
  });

  const byName = await api(server, 'GET', '/api/tasks?owner=Ada%20Lovelace');
  assert.equal(byName.status, 200, `owner by name failed: ${byName.text}`);
  assert.equal(byName.data.count, 1, 'departed student name resolves through history');
  assert.equal(byName.data.tasks[0].id, 1);

  const byId = await api(server, 'GET', '/api/tasks?owner=s9');
  assert.equal(byId.data.count, 1, 'departed student id still resolves');

  const none = await api(server, 'GET', '/api/tasks?owner=Nobody');
  assert.equal(none.data.count, 0, 'unknown owner matches nothing');
});

// ---------------------------------------------------------------------------
// item 174: TRUST_PROXY=1 keys rate limits on the left-most X-Forwarded-For
// ---------------------------------------------------------------------------
test('TRUST_PROXY=1 keys the login rate limit on X-Forwarded-For (item 174)', { timeout: 120000 }, async (t) => {
  const server = await startServer({ extraEnv: { TRUST_PROXY: '1' } });
  t.after(async () => {
    await server.stop();
  });

  const loginWith = (xff) => api(server, 'POST', '/api/teacher/login', { body: { pin: '1234' }, headers: { 'x-forwarded-for': xff } });

  // 10 attempts from one XFF address exhaust that bucket only.
  for (let i = 0; i < 10; i += 1) {
    const r = await loginWith('10.0.0.1, 172.16.0.1');
    assert.equal(r.status, 200, `attempt ${i + 1} for 10.0.0.1 should pass (got ${r.status}: ${r.text})`);
  }
  const blocked = await loginWith('10.0.0.1, 172.16.0.1');
  assert.equal(blocked.status, 429, '11th attempt for 10.0.0.1 must be rate-limited');

  // A different real client behind the same proxy still logs in (left-most entry wins).
  const other = await loginWith('10.0.0.2, 172.16.0.1');
  assert.equal(other.status, 200, `10.0.0.2 must have its own bucket (got ${other.status}: ${other.text})`);
});

test('without TRUST_PROXY the X-Forwarded-For header is ignored (item 174)', { timeout: 120000 }, async (t) => {
  const server = await startServer();
  t.after(async () => {
    await server.stop();
  });

  let last = null;
  for (let i = 0; i < 11; i += 1) {
    last = await api(server, 'POST', '/api/teacher/login', {
      body: { pin: '1234' },
      headers: { 'x-forwarded-for': `10.0.1.${i}` },
    });
  }
  assert.equal(last.status, 429, 'spoofed XFF must not mint fresh buckets when TRUST_PROXY is off');
});

// ---------------------------------------------------------------------------
// item 175: the health panel renders a skipped audit
// ---------------------------------------------------------------------------
test('auditLines renders "health audit skipped" for a skipped audit record (item 175)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8');
  const start = src.indexOf('function auditLines(');
  assert.ok(start >= 0, 'auditLines() not found in web/app.js');
  let depth = 0;
  let end = -1;
  let inBody = false;
  for (let i = src.indexOf('{', start); i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '{') {
      depth += 1;
      inBody = true;
    } else if (ch === '}') {
      depth -= 1;
      if (inBody && depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  assert.ok(end > start, 'could not extract auditLines() body');
  const auditLines = new Function(`${src.slice(start, end)}; return auditLines;`)();
  const counts = { pass: 0, fail: 0 };

  const withReason = auditLines({ ok: null, skipped: true, reason: 'gate queue still busy — health audit skipped' }, null, counts);
  assert.equal(withReason.length, 1, 'one line for a skipped audit');
  assert.match(withReason[0], /health audit skipped/i);

  const bare = { ok: null, skipped: true };
  const noReason = auditLines(bare, null, counts);
  assert.equal(noReason.length, 1, 'bare skipped record still renders a line');
  assert.match(noReason[0], /health audit skipped/i);

  // A healthy record still renders the pass line as before.
  const healthy = auditLines({ ok: true, build: { ok: true, out: 'build ok' } }, { ok: true, out: 'ℹ pass 3\nℹ fail 0' }, { pass: 3, fail: 0 });
  assert.match(healthy[0], /3 tests passed/);
});

// ---------------------------------------------------------------------------
// item 176: runTests() treats "no test files" as a pass, no bare `node --test`
// ---------------------------------------------------------------------------
test('runTests reports "no tests found" for a repo without test files (item 176)', { timeout: 60000 }, async () => {
  const dir = tmpDir('vibeclass-176-');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'no-tests', version: '1.0.0' }));
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'export const a = 1;\n');
  // A decoy directory a bare `node --test` would walk.
  fs.mkdirSync(path.join(dir, 'node_modules', 'pkg', 'test'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'test', 'x.test.js'), 'throw new Error("must not be discovered");\n');

  const out = path.join(dir, 'probe-out.json');
  const r = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
      import fs from 'node:fs';
      import { pathToFileURL } from 'node:url';
      const { runTests } = await import(pathToFileURL(process.env.VC_ROOT + '/server/sandbox.js').href);
      const res = await runTests(process.env.VC_PROBE_DIR, 20000);
      fs.writeFileSync(process.env.VC_OUT, JSON.stringify(res));
      `,
    ],
    {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 40000,
      env: { ...process.env, VC_PROBE_DIR: dir, VC_ROOT: ROOT, VC_OUT: out, VC_DATA_DIR: path.join(dir, 'data'), NO_COLOR: '1', LLM_DISABLED: '1' },
    }
  );
  assert.equal(r.status, 0, `probe failed: ${r.stderr}\n${r.stdout}`);
  const res = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(res.ok, true, 'no tests is a pass');
  assert.equal(res.out, 'no tests found');
  assert.equal(res.ms, 0);
  assert.equal(res.timedOut, false);
});
