// Wave 13 audit items (187-191):
//   187 deploy.js serveLive rejects non-GET methods even before anything is deployed
//   188 state.js sanitizeState clears a vanished owner's stale submission when releasing a task
//   189 routes.js csvCell neutralises spreadsheet formula cells
//   190 sprints.js recovers a sprint left in `review` after a crash/restart
//   191 sprints.js recap podium uses competition ranks for ties (1,1,3)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from './_helpers.mjs';
import { csvCell } from '../server/routes.js';
import { computeSprintRecap } from '../server/sprints.js';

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

// ---------------------------------------------------------------------------
// item 187: method check happens before the "not deployed yet" fallback
// ---------------------------------------------------------------------------
test('serveLive answers 405 for POST even when nothing is deployed (item 187)', () => {
  const dataDir = tmpDir('vibeclass-187-');
  const res = probe(
    `
    import fs from 'node:fs';
    import http from 'node:http';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const { serveLive } = await import(pathToFileURL(process.env.VC_ROOT + '/server/deploy.js').href);
    const srv = http.createServer((req, res) => serveLive(req, res));
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const post = await fetch('http://127.0.0.1:' + port + '/live/', { method: 'POST' });
    const get = await fetch('http://127.0.0.1:' + port + '/live/');
    const out = {
      postStatus: post.status,
      postAllow: post.headers.get('allow'),
      getStatus: get.status,
    };
    srv.close();
    fs.writeFileSync(process.env.VC_OUT, JSON.stringify(out));
    `,
    dataDir
  );
  assert.equal(res.postStatus, 405, 'POST must be 405, not the 200 fallback page');
  assert.equal(res.postAllow, 'GET, HEAD');
  assert.equal(res.getStatus, 200, 'GET still gets the fallback page');
});

// ---------------------------------------------------------------------------
// item 188: a task whose owner vanished is released without a stale submission
// ---------------------------------------------------------------------------
test('sanitizeState clears the stale submission when releasing an orphaned task (item 188)', () => {
  const dataDir = tmpDir('vibeclass-188-');
  const res = probe(
    `
    import fs from 'node:fs';
    import { pathToFileURL } from 'node:url';
    const { initStore, getState, sanitizeState } = await import(pathToFileURL(process.env.VC_ROOT + '/server/state.js').href);
    await initStore();
    const st = getState();
    st.tasks.push({
      id: 9001,
      title: 'Orphaned task',
      status: 'claimed',
      claimedBy: 'ghost-student',
      claimedAt: Date.now() - 1000,
      points: 10,
      difficulty: 'medium',
      submission: { sha: 'deadbeefcafe', verdict: 'rejected', attempt: 2, at: Date.now() - 500 },
      history: [],
    });
    sanitizeState(st);
    const t = st.tasks.find((x) => x.id === 9001);
    fs.writeFileSync(process.env.VC_OUT, JSON.stringify({
      status: t.status,
      claimedBy: t.claimedBy,
      submission: t.submission,
      released: (t.history || []).some((h) => h.event === 'released'),
    }));
    `,
    dataDir
  );
  assert.equal(res.status, 'backlog');
  assert.equal(res.claimedBy, null);
  assert.equal(res.submission, null, 'the next claimer must not inherit the gone owner submission');
  assert.equal(res.released, true, 'a released history entry records why');
});

// ---------------------------------------------------------------------------
// item 189: CSV cells cannot start a spreadsheet formula
// ---------------------------------------------------------------------------
test('csvCell neutralises formula-injection prefixes (item 189)', () => {
  assert.equal(csvCell('=1+1'), "'=1+1");
  assert.equal(csvCell('+cmd|calc'), "'+cmd|calc");
  assert.equal(csvCell('-2'), "'-2");
  assert.equal(csvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(csvCell('\tlead'), "'\tlead");
  assert.equal(csvCell('=HYPERLINK("http://x","y")'), '"\'=HYPERLINK(""http://x"",""y"")"');
  assert.equal(csvCell('Asha'), 'Asha', 'plain names stay untouched');
  assert.equal(csvCell('a,b'), '"a,b"', 'RFC-4180 quoting still applies');
  assert.equal(csvCell(null), '');
});

// ---------------------------------------------------------------------------
// item 190: a sprint stuck in `review` after a restart is recovered
// ---------------------------------------------------------------------------
test('recoverInterruptedReview moves a stuck review phase to between (item 190)', () => {
  const dataDir = tmpDir('vibeclass-190-');
  const res = probe(
    `
    import fs from 'node:fs';
    import { pathToFileURL } from 'node:url';
    const stateMod = await import(pathToFileURL(process.env.VC_ROOT + '/server/state.js').href);
    const { initStore, getState, mutate } = stateMod;
    const { recoverInterruptedReview, initSprints, stopSprints } = await import(pathToFileURL(process.env.VC_ROOT + '/server/sprints.js').href);
    await initStore();
    // direct call: autoNext=true -> between with a break timer
    await mutate((st) => {
      const sp = st.session.sprint;
      sp.phase = 'review';
      sp.number = 4;
      sp.autoNext = true;
      sp.breakSec = 15;
      sp.endsAt = null;
    });
    const handled = recoverInterruptedReview(getState());
    const a = getState().session.sprint;
    const first = { handled, phase: a.phase, hasEndsAt: !!a.endsAt, remainingMs: a.remainingMs, activity: (getState().activity || []).some((x) => /Recovered sprint 4/.test(x.text)) };
    // autoNext=false -> between with no timer
    await mutate((st) => {
      const sp = st.session.sprint;
      sp.phase = 'review';
      sp.number = 5;
      sp.autoNext = false;
    });
    const handled2 = recoverInterruptedReview(getState());
    const b = getState().session.sprint;
    const second = { handled: handled2, phase: b.phase, hasEndsAt: !!b.endsAt };
    // boot path: initSprints() recovers on its own
    await mutate((st) => {
      const sp = st.session.sprint;
      sp.phase = 'review';
      sp.number = 6;
      sp.autoNext = false;
    });
    initSprints();
    await new Promise((r) => setTimeout(r, 400));
    const bootPhase = getState().session.sprint.phase;
    stopSprints();
    fs.writeFileSync(process.env.VC_OUT, JSON.stringify({ first, second, bootPhase }));
    `,
    dataDir
  );
  assert.equal(res.first.handled, true);
  assert.equal(res.first.phase, 'between');
  assert.equal(res.first.hasEndsAt, true, 'autoNext=true schedules the break countdown');
  assert.equal(res.first.remainingMs, null);
  assert.equal(res.first.activity, true, 'a recovery activity entry is recorded');
  assert.equal(res.second.handled, true);
  assert.equal(res.second.phase, 'between');
  assert.equal(res.second.hasEndsAt, false, 'autoNext=false waits for the teacher');
  assert.equal(res.bootPhase, 'between', 'initSprints recovers a restarted review phase');
});

// ---------------------------------------------------------------------------
// item 191: recap podium ties share a rank (1,1,3)
// ---------------------------------------------------------------------------
test('computeSprintRecap podium shares ranks for tied students (item 191)', () => {
  const now = Date.now();
  const mk = (id, by, points) => ({
    id,
    title: `Task ${id}`,
    status: 'merged',
    claimedBy: by,
    claimedAt: now - 5000,
    points,
    history: [{ ts: now - 1000, event: 'merged', text: 'merged' }],
  });
  const state = {
    students: {
      t1: { id: 's1', name: 'Asha', helpers: 0 },
      t2: { id: 's2', name: 'Bilal', helpers: 0 },
      t3: { id: 's3', name: 'Chen', helpers: 0 },
    },
    tasks: [mk(1, 's1', 10), mk(2, 's2', 10), mk(3, 's3', 5)],
  };
  const recap = computeSprintRecap(state, { startedAt: now - 60000 }, 3, { at: now });
  assert.equal(recap.podium.length, 3);
  assert.deepEqual(recap.podium.map((p) => p.rank), [1, 1, 3], 'tied leaders share rank 1, next is 3');
  assert.deepEqual(recap.podium.map((p) => p.studentId), ['s1', 's2', 's3']);
  assert.equal(recap.mergedCount, 3);
  assert.equal(recap.pointsAwarded, 25);
});
