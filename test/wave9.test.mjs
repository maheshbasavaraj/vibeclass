// Wave 9 audit items (167-171):
//   167 freeze-end straggler cleanup is skipped while the gate queue is still busy
//   168 notifyBranchPush releases its dedupe key when the handler throws
//   169 atomic writers never leave *.tmp files behind when the rename fails
//   170 POST /api/teacher/rollback returns 404 / 409 for failures (body shape kept)
//   171 createStudent picks a palette color not worn by a current student
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, api, startServer } from './_helpers.mjs';
import { setSubmissionHandler, notifyBranchPush } from '../server/git-server.js';

function tmpDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  test.after(() => {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  });
  return d;
}

/** Run an in-process probe against a fresh temp data dir; returns parsed VC_OUT. */
function probe(script, dataDir) {
  const out = path.join(dataDir, 'probe-out.json');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, VC_DATA_DIR: dataDir, VC_ROOT: ROOT, VC_OUT: out, NO_COLOR: '1', LLM_DISABLED: '1' },
  });
  assert.equal(r.status, 0, `probe failed: ${r.stderr}\n${r.stdout}`);
  return { out: JSON.parse(fs.readFileSync(out, 'utf8')), stderr: String(r.stderr || '') };
}

async function teacherLogin(server) {
  const l = await api(server, 'POST', '/api/teacher/login', { body: { pin: '1234' } });
  assert.equal(l.status, 200, `teacher login failed: ${l.text}`);
  return l.data.token;
}

// ---------------------------------------------------------------------------
// item 167: stragglers are only dropped once the gate queue drained
// ---------------------------------------------------------------------------
test('applyFreezeCleanup leaves submitted/gating stragglers alone while the gate queue is busy (item 167)', () => {
  const dataDir = tmpDir('vibeclass-167-');
  const res = probe(
    `
    import fs from 'node:fs';
    import { pathToFileURL } from 'node:url';
    const { applyFreezeCleanup } = await import(pathToFileURL(process.env.VC_ROOT + '/server/sprints.js').href);
    const mk = (id, status) => ({
      id, title: 'task ' + id, status, claimedBy: 's1', claimedAt: 1, history: [],
      submission: status === 'claimed' ? null : { sha: 'a'.repeat(40), branch: 'task-' + id, verdict: null },
    });
    const stateJobs = () => ({
      counters: { activity: 0 }, activity: [],
      tasks: [mk(1, 'claimed'), mk(2, 'submitted'), mk(3, 'gating')],
    });
    const busy = stateJobs();
    applyFreezeCleanup(busy, { drained: false, timedOut: true });
    const idle = stateJobs();
    applyFreezeCleanup(idle, { drained: true, timedOut: false });
    fs.writeFileSync(process.env.VC_OUT, JSON.stringify({
      busyStatus: busy.tasks.map((t) => t.status),
      busyVerdicts: busy.tasks.map((t) => (t.submission ? t.submission.verdict : null)),
      busyActivity: busy.activity.length,
      idleStatus: idle.tasks.map((t) => t.status),
      idleVerdicts: idle.tasks.map((t) => (t.submission ? t.submission.verdict : null)),
      idleActivity: idle.activity.length,
      idleHistory: idle.tasks.map((t) => t.history.map((h) => h.event)),
    }));
    `,
    dataDir
  );
  // Busy queue: claimed task is still released, but submitted/gating tasks keep their state.
  assert.deepEqual(res.out.busyStatus, ['backlog', 'submitted', 'gating']);
  assert.deepEqual(res.out.busyVerdicts, [null, null, null]);
  assert.equal(res.out.busyActivity, 0);
  // Drained queue: stragglers are rejected + sent back to backlog, one activity entry each.
  assert.deepEqual(res.out.idleStatus, ['backlog', 'backlog', 'backlog']);
  // item 178: dropped submissions are cleared, so the next claimer starts clean.
  assert.deepEqual(res.out.idleVerdicts, [null, null, null]);
  assert.equal(res.out.idleActivity, 2);
  assert.deepEqual(res.out.idleHistory[1], ['rejected']);
});

// ---------------------------------------------------------------------------
// item 168: a failed submission handler releases the push dedupe key
// ---------------------------------------------------------------------------
test('notifyBranchPush retries a push after the handler throws (item 168)', async () => {
  let calls = 0;
  setSubmissionHandler(async () => {
    calls += 1;
    if (calls === 1) throw new Error('boom');
    return { ok: true };
  });
  const sha = 'cccccccccccccccccccccccccccccccccccccccc';
  const branch = 'task-9-retry';
  const student = { id: 's9', name: 'Cy' };

  const first = await notifyBranchPush(student, branch, sha);
  assert.equal(first, null, 'throwing handler yields null');
  const second = await notifyBranchPush(student, branch, sha);
  assert.deepEqual(second, { ok: true }, 'resend is delivered after the failure');
  assert.equal(calls, 2, 'handler was called again');
  const third = await notifyBranchPush(student, branch, sha);
  assert.equal(third, null, 'a successful delivery still dedupes the repeat');
  assert.equal(calls, 2);
});

// ---------------------------------------------------------------------------
// item 169: atomic writers clean up their *.tmp on a failed rename
// ---------------------------------------------------------------------------
test('writeJsonAtomic and state.persist leave no *.tmp files when the target cannot be replaced (item 169)', () => {
  const dataDir = tmpDir('vibeclass-169-');
  const res = probe(
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const dataDir = process.env.VC_DATA_DIR;
    fs.mkdirSync(dataDir, { recursive: true });
    const { writeJsonAtomic } = await import(pathToFileURL(process.env.VC_ROOT + '/server/deploy.js').href);
    const target = path.join(dataDir, 'current.json');
    fs.mkdirSync(target); // a directory at the target path makes rename fail
    let threw = false;
    try { writeJsonAtomic(target, { sha: 'x' }); } catch { threw = true; }
    const deployTmp = fs.readdirSync(dataDir).filter((n) => n.endsWith('.tmp'));

    const state = await import(pathToFileURL(process.env.VC_ROOT + '/server/state.js').href);
    await state.initStore();
    // Replace state.json with a directory so persist()'s rename fails (e.g. locked file on Windows).
    const stateFile = path.join(dataDir, 'state.json');
    fs.rmSync(stateFile, { force: true });
    fs.mkdirSync(stateFile);
    await state.mutate(() => {});
    const stateTmp = fs.readdirSync(dataDir).filter((n) => n.endsWith('.tmp'));
    fs.writeFileSync(process.env.VC_OUT, JSON.stringify({ threw, deployTmp, stateTmp }));
    `,
    dataDir
  );
  assert.equal(res.out.threw, true, 'writeJsonAtomic rethrows the rename failure');
  assert.deepEqual(res.out.deployTmp, [], 'no deploy *.tmp leaked');
  assert.deepEqual(res.out.stateTmp, [], 'no state *.tmp leaked');
  assert.match(res.stderr, /persist failed/, 'state.persist failure is still reported');
});

// ---------------------------------------------------------------------------
// item 170: rollback failures carry real HTTP status codes
// ---------------------------------------------------------------------------
test('POST /api/teacher/rollback answers 404 for an unknown deploy and 409 for an ambiguous prefix (item 170)', async () => {
  const server = await startServer();
  try {
    const token = await teacherLogin(server);
    // Unknown deploy → 404, body keeps { ok:false, error }.
    const miss = await api(server, 'POST', '/api/teacher/rollback', {
      teacher: token,
      body: { sha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' },
    });
    assert.equal(miss.status, 404, `unknown deploy: ${miss.text}`);
    assert.equal(miss.data.ok, false);
    assert.match(miss.data.error, /no deploy found/);
    assert.equal('code' in miss.data, false, 'internal code field is stripped from the body');

    // Two history entries sharing a prefix → ambiguous → 409.
    const liveDir = path.join(server.dataDir, 'live');
    fs.mkdirSync(liveDir, { recursive: true });
    const entry = (sha) => ({ sha, dir: path.join(liveDir, 'x-' + sha.slice(0, 6)), deployedAt: 1 });
    fs.writeFileSync(
      path.join(liveDir, 'history.json'),
      JSON.stringify([entry('abc1234aaaaaaaa0000000000000000000000aa'), entry('abc1234bbbbbbbb0000000000000000000000bb')])
    );
    const amb = await api(server, 'POST', '/api/teacher/rollback', { teacher: token, body: { sha: 'abc1234' } });
    assert.equal(amb.status, 409, `ambiguous prefix: ${amb.text}`);
    assert.equal(amb.data.ok, false);
    assert.match(amb.data.error, /ambiguous sha prefix/);
  } finally {
    await server.stop();
  }
});

// ---------------------------------------------------------------------------
// item 171: a joiner never reuses a color a remaining student wears
// ---------------------------------------------------------------------------
test('createStudent after a kick picks an unused palette color (item 171)', () => {
  const dataDir = tmpDir('vibeclass-171-');
  const res = probe(
    `
    import fs from 'node:fs';
    import { pathToFileURL } from 'node:url';
    const root = process.env.VC_ROOT;
    const state = await import(pathToFileURL(root + '/server/state.js').href);
    await state.initStore();
    const { createStudent } = await import(pathToFileURL(root + '/server/auth.js').href);
    const a = await createStudent('Ana');
    const b = await createStudent('Ben');
    // Kick Ana: Ben (#ffc233) stays; the old existing.length % len rule gave the next
    // joiner PALETTE[1] === Ben's color.
    await state.mutate((s) => { delete s.students[a.token]; });
    const c = await createStudent('Cy');
    const d = await createStudent('Di');
    fs.writeFileSync(process.env.VC_OUT, JSON.stringify({
      a: a.student.color, b: b.student.color, c: c.student.color, d: d.student.color,
    }));
    `,
    dataDir
  );
  assert.equal(res.out.a, '#ff7a1a');
  assert.equal(res.out.b, '#ffc233');
  assert.notEqual(res.out.c, res.out.b, 'new joiner does not reuse the remaining student color');
  assert.equal(res.out.c, '#ff7a1a', 'freed color is reused first');
  assert.notEqual(res.out.d, res.out.c);
  assert.notEqual(res.out.d, res.out.b);
});
