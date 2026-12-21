// Wave 5 audit items (147-151):
//   147 teacher release refused while a submission is in the gate
//   148 teacher kick refused while a submission is in the gate
//   149 push outside a running sprint keeps the task `claimed` (rejected submission recorded)
//   150 pause/resume/extend are truthful (409 when nothing applies) and serialized via mutate()
//   151 5xx errors are answered generically and logged server-side
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { api, startServer, git, cloneUrlFor, waitFor } from './_helpers.mjs';

// Point config.js at a throwaway data dir BEFORE importing any server module.
const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'vibeclass-wave5-'));
process.env.VC_DATA_DIR = tmpData;
test.after(() => {
  try {
    fs.rmSync(tmpData, { recursive: true, force: true });
  } catch {}
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function joinStudent(server, name) {
  const j = await api(server, 'POST', '/api/join', { body: { name } });
  assert.equal(j.status, 200, `join failed: ${j.text}`);
  return j.data;
}

async function teacherLogin(server) {
  const l = await api(server, 'POST', '/api/teacher/login', { body: { pin: '1234' } });
  assert.equal(l.status, 200, `teacher login failed: ${l.text}`);
  return l.data.token;
}

/** Create a task whose only allowed file is src/features/notes.js, claim it, and clone the repo. */
async function prepareClaimedClone(server, teacherToken, student, token, label) {
  const made = await api(server, 'POST', '/api/teacher/tasks', {
    teacher: teacherToken,
    body: {
      title: `Wave5 ${label} task`,
      allowedFiles: ['src/features/notes.js'],
      points: 10,
      difficulty: 'easy',
    },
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
  git(dir, ['config', 'user.name', 'Wave5 Student']);
  git(dir, ['config', 'user.email', 'wave5@localhost']);
  git(dir, ['checkout', '-b', task.branch]);
  fs.appendFileSync(path.join(dir, 'src/features/notes.js'), `\n// wave5 ${label} change\n`, 'utf8');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', `wave5 ${label} change`]);
  return { task, dir };
}

// ---------------------------------------------------------------------------
// item 150: sprint controls are truthful and serialized
// ---------------------------------------------------------------------------
test('sprint pause/resume/extend report 409 when nothing applies and apply cleanly during a sprint', async (t) => {
  const server = await startServer();
  t.after(async () => {
    await server.stop();
  });
  const tt = await teacherLogin(server);

  // Lobby: no countdown to pause / resume / extend.
  const p0 = await api(server, 'POST', '/api/teacher/sprint/pause', { teacher: tt });
  assert.equal(p0.status, 409, `pause in lobby must be 409 (got ${p0.status}: ${p0.text})`);
  assert.match(p0.data.error, /Nothing to pause/);
  const r0 = await api(server, 'POST', '/api/teacher/sprint/resume', { teacher: tt });
  assert.equal(r0.status, 409, 'resume in lobby must be 409');
  assert.match(r0.data.error, /not paused/);
  const e0 = await api(server, 'POST', '/api/teacher/sprint/extend', { teacher: tt, body: { sec: 60 } });
  assert.equal(e0.status, 409, 'extend in lobby must be 409');
  assert.match(e0.data.error, /Nothing to extend/);

  await api(server, 'POST', '/api/teacher/sprint/start', { teacher: tt });
  const state1 = (await api(server, 'GET', '/api/state')).data;

  const p1 = await api(server, 'POST', '/api/teacher/sprint/pause', { teacher: tt });
  assert.equal(p1.status, 200, `pause failed: ${p1.text}`);
  assert.equal(p1.data.ok, true);
  assert.equal(p1.data.paused, true);
  assert.equal(p1.data.phase, 'sprint');
  assert.ok(p1.data.remainingMs > 0, 'pause reports the preserved remaining time');

  const s2 = (await api(server, 'GET', '/api/state')).data;
  assert.equal(s2.session.sprint.endsAt, null, 'paused sprint has no endsAt');
  assert.ok(s2.session.sprint.remainingMs > 0, 'paused sprint keeps remainingMs');

  const p2 = await api(server, 'POST', '/api/teacher/sprint/pause', { teacher: tt });
  assert.equal(p2.status, 409, 'double pause must be 409');
  assert.match(p2.data.error, /already paused/);

  // Extend while paused adds to the stored remaining time.
  const exPaused = await api(server, 'POST', '/api/teacher/sprint/extend', { teacher: tt, body: { sec: 30 } });
  assert.equal(exPaused.status, 200, `extend while paused failed: ${exPaused.text}`);
  assert.equal(exPaused.data.addedSec, 30);
  const s3 = (await api(server, 'GET', '/api/state')).data;
  assert.ok(
    s3.session.sprint.remainingMs >= s2.session.sprint.remainingMs + 29000,
    'extend while paused adds to remainingMs'
  );

  const r1 = await api(server, 'POST', '/api/teacher/sprint/resume', { teacher: tt });
  assert.equal(r1.status, 200, `resume failed: ${r1.text}`);
  assert.equal(r1.data.resumed, true);
  assert.ok(Number(r1.data.endsAt) > Date.now(), 'resume restores an endsAt in the future');
  const r2 = await api(server, 'POST', '/api/teacher/sprint/resume', { teacher: tt });
  assert.equal(r2.status, 409, 'resume when running must be 409');

  // Extend while running adds to endsAt (clamped to 3600s per call).
  const before = (await api(server, 'GET', '/api/state')).data.session.sprint.endsAt;
  const ex = await api(server, 'POST', '/api/teacher/sprint/extend', { teacher: tt, body: { sec: 60 } });
  assert.equal(ex.status, 200, `extend failed: ${ex.text}`);
  assert.equal(ex.data.extended, true);
  assert.equal(ex.data.addedSec, 60);
  const after = (await api(server, 'GET', '/api/state')).data.session.sprint.endsAt;
  const delta = after - before;
  assert.ok(delta >= 59000 && delta <= 62000, `extend 60s must move endsAt by ~60s (delta ${delta})`);

  const exBig = await api(server, 'POST', '/api/teacher/sprint/extend', { teacher: tt, body: { sec: 99999 } });
  assert.equal(exBig.status, 200);
  assert.equal(exBig.data.addedSec, 3600, 'extend clamps to 3600s per call');
  void state1;
});

// ---------------------------------------------------------------------------
// items 147 + 148: no release / kick while the gate is deciding
// ---------------------------------------------------------------------------
test('teacher release and kick are refused while a submission is in the gate', { timeout: 120000 }, async (t) => {
  const server = await startServer();
  t.after(async () => {
    await server.stop();
  });
  const tt = await teacherLogin(server);
  const { student, token } = await joinStudent(server, 'Gate Guard');
  const { task, dir } = await prepareClaimedClone(server, tt, student, token, 'gate');

  const push = git(dir, ['push', 'origin', task.branch], { allowFail: true, timeoutMs: 60000 });
  assert.equal(push.ok, true, `push failed:\n${push.output}`);

  // The gate starts immediately; catch the short window where the task is submitted/gating.
  const inGate = await waitFor(
    async () => {
      const s = (await api(server, 'GET', '/api/state')).data;
      const tNow = (s.tasks || []).find((x) => x.id === task.id);
      return tNow && ['submitted', 'gating'].includes(tNow.status) ? tNow : null;
    },
    { timeoutMs: 15000, intervalMs: 100, label: 'task in submitted/gating' }
  );
  assert.ok(inGate, 'task should enter submitted/gating after push');

  const rel = await api(server, 'POST', `/api/teacher/tasks/${task.id}/release`, { teacher: tt });
  assert.equal(rel.status, 409, `teacher release during gate must be 409 (got ${rel.status}: ${rel.text})`);
  assert.match(rel.data.error, /being gated/i);

  const kick = await api(server, 'POST', `/api/teacher/students/${student.id}/kick`, { teacher: tt });
  assert.equal(kick.status, 409, `teacher kick during gate must be 409 (got ${kick.status}: ${kick.text})`);
  assert.match(kick.data.error, /in the gate/i);
});

// ---------------------------------------------------------------------------
// item 149: push outside a running sprint does not eat the claimed slot
// ---------------------------------------------------------------------------
test('push while the sprint is not running records a rejected submission but keeps the task claimed', { timeout: 120000 }, async (t) => {
  const server = await startServer();
  t.after(async () => {
    await server.stop();
  });
  const tt = await teacherLogin(server);
  const { student, token } = await joinStudent(server, 'Off Sprint');
  const { task, dir } = await prepareClaimedClone(server, tt, student, token, 'offsprint');

  // End the sprint → freeze (phase !== 'sprint'), then push during the freeze grace.
  const ended = await api(server, 'POST', '/api/teacher/sprint/end', { teacher: tt });
  assert.equal(ended.status, 200, `end sprint failed: ${ended.text}`);
  const push = git(dir, ['push', 'origin', task.branch], { allowFail: true, timeoutMs: 60000 });
  assert.equal(push.ok, true, `push failed:\n${push.output}`);

  await sleep(1500);
  const snap = (await api(server, 'GET', '/api/state')).data;
  const nowTask = (snap.tasks || []).find((x) => x.id === task.id);
  assert.ok(nowTask, 'task still on the board');
  assert.equal(nowTask.status, 'claimed', 'off-sprint push must not move the task to rejected');
  assert.equal(nowTask.claimedBy, student.id, 'student keeps ownership');
  assert.ok(nowTask.submission, 'the rejected submission is recorded');
  assert.equal(nowTask.submission.verdict, 'rejected');
  assert.match(nowTask.submission.reason, /frozen/i);

  // And because it is still claimed, the student can release it (not stuck).
  const rel = await api(server, 'POST', `/api/tasks/${task.id}/release`, { token, body: { token } });
  assert.equal(rel.status, 200, `release after off-sprint push failed: ${rel.text}`);
  const afterRel = (await api(server, 'GET', '/api/state')).data;
  const relTask = (afterRel.tasks || []).find((x) => x.id === task.id);
  assert.equal(relTask.status, 'backlog');
  assert.equal(relTask.claimedBy, null);
});

// ---------------------------------------------------------------------------
// item 151: 5xx errors are generic to the client and logged server-side
// ---------------------------------------------------------------------------
test('apiErrorHandler hides 5xx details from clients and logs them', () => {
  // Run in a fresh child process so config.js resolves VC_DATA_DIR to our own temp dir
  // (node --test may share one module cache across test files in this repo).
  const probeDir = path.join(tmpData, 'errprobe-data');
  fs.mkdirSync(probeDir, { recursive: true });
  const probeFile = path.join(tmpData, 'errprobe.mjs');
  const routesUrl = new URL('../server/routes.js', import.meta.url).href;
  const loggerUrl = new URL('../server/logger.js', import.meta.url).href;
  fs.writeFileSync(
    probeFile,
    `import fs from 'node:fs';
const { apiErrorHandler } = await import(${JSON.stringify(routesUrl)});
const { flushLogs } = await import(${JSON.stringify(loggerUrl)});
function fakeRes() {
  const out = { statuses: [], body: null };
  const res = {
    headersSent: false,
    status(c) { out.statuses.push(c); return this; },
    json(o) { out.body = o; this.headersSent = true; return this; },
    end() { this.headersSent = true; },
  };
  return { res, out };
}
const a = fakeRes();
apiErrorHandler(
  new Error('ENOENT: no such file C:/Users/teacher/secret/state.json'),
  { method: 'POST', originalUrl: '/api/boom?token=secret-token', url: '/api/boom' },
  a.res,
  () => {}
);
const b = fakeRes();
apiErrorHandler(Object.assign(new Error('Bad thing'), { status: 409 }), { method: 'POST', url: '/api/x' }, b.res, () => {});
const c = fakeRes();
apiErrorHandler(Object.assign(new SyntaxError('Unexpected token'), { status: 400, type: 'entity.parse.failed' }), { method: 'POST', url: '/api/x' }, c.res, () => {});
await flushLogs();
console.log('PROBE ' + JSON.stringify({ a: a.out, b: b.out, c: c.out }));
`,
    'utf8'
  );
  const r = spawnSync(process.execPath, [probeFile], {
    env: { ...process.env, VC_DATA_DIR: probeDir },
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(r.status, 0, `probe failed:\n${r.stdout}\n${r.stderr}`);
  const line = String(r.stdout || '')
    .split(/\r?\n/)
    .find((l) => l.startsWith('PROBE '));
  assert.ok(line, `no probe output:\n${r.stdout}\n${r.stderr}`);
  const out = JSON.parse(line.slice(6));
  assert.deepEqual(out.a.statuses, [500]);
  assert.equal(out.a.body.error, 'Internal server error', 'internal paths must not leak to the client');
  assert.ok(!JSON.stringify(out.a.body).includes('secret'), 'no filesystem detail in the response');
  assert.equal(out.b.body.error, 'Bad thing', '4xx messages are preserved');
  assert.equal(out.c.body.error, 'Invalid JSON body', 'parse errors keep their 400 message');
  assert.deepEqual(out.c.statuses, [400]);

  const log = fs.readFileSync(path.join(probeDir, 'server.log'), 'utf8');
  assert.match(log, /request_failed POST \/api\/boom 500:/, 'the real error is logged with method + path');
  assert.match(log, /ENOENT: no such file/, 'the real error message is kept server-side');
  assert.ok(!log.includes('secret-token'), 'query token must not be logged');
  assert.ok(!/request_failed POST \/api\/x 409/.test(log), '4xx errors are not logged as request_failed');
});
