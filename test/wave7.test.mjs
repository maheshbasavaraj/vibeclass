// Wave 7 audit items (157-161):
//   157 student ids are monotonic (a kicked student's id is never reused)
//   158 POST /api/teacher/sprint/end answers 409 when no sprint is running
//   159 teacher kick closes the kicked student's live WebSocket connections
//   160 git push dedupe key includes student + branch + sha (not sha alone)
//   161 rollback matches exact sha or unique prefix only (no trailing-junk match)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import WebSocket from 'ws';
import { ROOT, api, startServer, waitFor } from './_helpers.mjs';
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

function probe(script, dataDir) {
  const out = path.join(dataDir, 'probe-out.json');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, VC_DATA_DIR: dataDir, VC_ROOT: ROOT, VC_OUT: out, NO_COLOR: '1', LLM_DISABLED: '1' },
  });
  assert.equal(r.status, 0, `probe failed: ${r.stderr}\n${r.stdout}`);
  return JSON.parse(fs.readFileSync(out, 'utf8'));
}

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

// ---------------------------------------------------------------------------
// item 157: student ids are never recycled after a kick
// ---------------------------------------------------------------------------
test('kicking the newest student does not let the next joiner inherit that id (item 157)', async () => {
  const server = await startServer();
  try {
    const tt = await teacherLogin(server);
    const a = await joinStudent(server, 'Ana');
    const b = await joinStudent(server, 'Ben');
    assert.equal(a.student.id, 's1');
    assert.equal(b.student.id, 's2');

    const kick = await api(server, 'POST', `/api/teacher/students/${b.student.id}/kick`, { teacher: tt });
    assert.equal(kick.status, 200, `kick failed: ${kick.text}`);

    const c = await joinStudent(server, 'Cara');
    assert.equal(c.student.id, 's3', 'new student must not reuse the kicked s2 id');
    const state = await api(server, 'GET', '/api/state');
    assert.equal(state.data.students.some((s) => s.id === 's2'), false);
    assert.equal(state.data.students.some((s) => s.id === 's3' && s.name === 'Cara'), true);

    // The old id still has no live student record behind it.
    const old = await api(server, 'GET', '/api/students/s2', { teacher: tt });
    assert.equal(old.status, 404);
  } finally {
    await server.stop();
  }
});

// ---------------------------------------------------------------------------
// item 158: sprint/end is truthful when nothing is running
// ---------------------------------------------------------------------------
test('POST /api/teacher/sprint/end answers 409 when no sprint is running (item 158)', async () => {
  const server = await startServer();
  try {
    const tt = await teacherLogin(server);

    const lobby = await api(server, 'POST', '/api/teacher/sprint/end', { teacher: tt });
    assert.equal(lobby.status, 409, `end in lobby must be 409 (got ${lobby.status}: ${lobby.text})`);
    assert.match(lobby.data.error, /No sprint is running \(phase: lobby\)/);

    const start = await api(server, 'POST', '/api/teacher/sprint/start', { teacher: tt });
    assert.equal(start.status, 200, `start failed: ${start.text}`);
    const ended = await api(server, 'POST', '/api/teacher/sprint/end', { teacher: tt });
    assert.equal(ended.status, 200, `end during sprint failed: ${ended.text}`);
    assert.equal(ended.data.ok, true);

    const again = await api(server, 'POST', '/api/teacher/sprint/end', { teacher: tt });
    assert.equal(again.status, 409, 'second end in freeze must be 409');
    assert.match(again.data.error, /phase: freeze/);
  } finally {
    await server.stop();
  }
});

// ---------------------------------------------------------------------------
// item 159: kick closes the student's live WebSocket
// ---------------------------------------------------------------------------
test('teacher kick closes the kicked student live WebSocket and clears online (item 159)', async () => {
  const server = await startServer();
  let ws = null;
  try {
    const tt = await teacherLogin(server);
    const st = await joinStudent(server, 'Dana');
    const token = st.student.token || st.token;

    ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws?token=${encodeURIComponent(token)}`);
    const closed = new Promise((resolve) => {
      ws.on('close', (code, reason) => resolve({ code, reason: String(reason || '') }));
    });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    await waitFor(
      async () => {
        const s = await api(server, 'GET', '/api/state');
        return s.data.students.find((x) => x.id === st.student.id)?.online === true;
      },
      { timeoutMs: 10000, label: 'student online over ws' }
    );

    const kick = await api(server, 'POST', `/api/teacher/students/${st.student.id}/kick`, { teacher: tt });
    assert.equal(kick.status, 200, `kick failed: ${kick.text}`);
    assert.ok(kick.data.evicted >= 1, `expected at least one evicted socket, got ${kick.data.evicted}`);

    const info = await Promise.race([
      closed,
      new Promise((_, reject) => setTimeout(() => reject(new Error('ws was not closed after kick')), 8000)),
    ]);
    assert.equal(info.code, 4001, `expected close code 4001, got ${info.code}`);

    const state = await api(server, 'GET', '/api/state');
    assert.equal(state.data.students.some((s) => s.id === st.student.id), false);
  } finally {
    try {
      ws?.terminate();
    } catch {}
    await server.stop();
  }
});

// ---------------------------------------------------------------------------
// item 160: push dedupe key is per student+branch+sha, not per sha
// ---------------------------------------------------------------------------
test('notifyBranchPush delivers the same sha for a different student/branch and still dedupes repeats (item 160)', async () => {
  const calls = [];
  setSubmissionHandler(async (arg) => {
    calls.push(`${arg.student.id}:${arg.branch}:${arg.sha}`);
    return { ok: true };
  });
  const sha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const branch = 'task-1-demo';
  const s1 = { id: 's1', name: 'Ana' };
  const s2 = { id: 's2', name: 'Ben' };

  await notifyBranchPush(s1, branch, sha);
  await notifyBranchPush(s1, branch, sha); // duplicate → suppressed
  await notifyBranchPush(s2, branch, sha); // different student, same sha → delivered
  await notifyBranchPush(s1, 'task-2-other', sha); // different branch, same sha → delivered

  assert.deepEqual(
    calls.sort(),
    [`s1:${branch}:${sha}`, `s1:task-2-other:${sha}`, `s2:${branch}:${sha}`].sort()
  );
});

// ---------------------------------------------------------------------------
// item 161: rollback sha matching (exact / unique prefix only)
// ---------------------------------------------------------------------------
test('rollback rejects trailing-junk sha and ambiguous prefixes (item 161)', () => {
  const dataDir = tmpDir('vibeclass-rb7-');
  const res = probe(
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const dataDir = process.env.VC_DATA_DIR;
    const liveDir = path.join(dataDir, 'live');
    const mk = (name) => {
      const dir = path.join(liveDir, name);
      fs.mkdirSync(path.join(dir, 'features'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'index.html'), '<h1>x</h1>');
      fs.writeFileSync(path.join(dir, 'manifest.js'), '["features/a.js"]');
      fs.writeFileSync(path.join(dir, 'features/a.js'), 'export const id="a";');
      return dir;
    };
    const cur = { sha: 'curcurcur0000000aaaaaaaa', dir: mk('curcurcur-1'), deployedAt: 1 };
    const good = { sha: 'goodgoodg0000000aaaaaaaa', dir: mk('goodgoodg-2'), deployedAt: 2 };
    const dupA = { sha: 'dupdup1aaaa00000aaaaaaaa', dir: mk('dupdup1a-3'), deployedAt: 3 };
    const dupB = { sha: 'dupdup1bbbb00000aaaaaaaa', dir: mk('dupdup1b-4'), deployedAt: 4 };
    fs.writeFileSync(path.join(liveDir, 'current.json'), JSON.stringify(cur));
    fs.writeFileSync(path.join(liveDir, 'history.json'), JSON.stringify([cur, good, dupA, dupB]));
    const { rollback } = await import(pathToFileURL(path.join(process.env.VC_ROOT, 'server', 'deploy.js')).href);
    const junk = await rollback(good.sha + 'junk');
    const amb = await rollback('dupdup1');
    const uniq = await rollback('goodgood');
    fs.writeFileSync(process.env.VC_OUT, JSON.stringify({
      junkOk: junk.ok, junkError: junk.error,
      ambOk: amb.ok, ambError: amb.error,
      uniqOk: uniq.ok, uniqError: uniq.error,
    }));
    `,
    dataDir
  );

  assert.equal(res.junkOk, false);
  assert.match(res.junkError, /no deploy found/, 'a sha with trailing junk must not match');

  assert.equal(res.ambOk, false);
  assert.match(res.ambError, /ambiguous sha prefix/);

  // Unique prefix passes the match (then fails only because no live server is serving here).
  assert.equal(res.uniqOk, false);
  assert.doesNotMatch(res.uniqError, /no deploy found|ambiguous/);
  assert.match(res.uniqError, /live verification failed/);
});
