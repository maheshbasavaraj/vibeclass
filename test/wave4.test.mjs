// Wave 4 audit items (142-146): API docs drift guard lives in docs.test.mjs;
// here: stale work-dir pruning, tie-aware ranks, `vibe.mjs brief --json`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, api, startServer } from './_helpers.mjs';
import { parseTaskMd, renderTaskMd } from '../template/vibe.mjs';

// Point config.js at a throwaway data dir BEFORE importing any server module.
const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'vibeclass-wave4-'));
process.env.VC_DATA_DIR = tmpData;
test.after(() => {
  try {
    fs.rmSync(tmpData, { recursive: true, force: true });
  } catch {}
});

const { initStore, pruneStaleWorkDirs, mutate, publicSnapshot } = await import('../server/state.js');
await initStore();

// ---------------------------------------------------------------------------
// item 144: prune stale helper-* / seed-* worktree dirs on boot
// ---------------------------------------------------------------------------
test('pruneStaleWorkDirs removes only helper-*/seed-* dirs older than maxAgeMs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibeclass-work-'));
  test.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  const now = Date.now();
  const make = (name, ageMs) => {
    const p = path.join(dir, name);
    fs.mkdirSync(path.join(p, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(p, 'nested', 'file.txt'), 'x');
    const t = new Date(now - ageMs);
    fs.utimesSync(p, t, t);
    return p;
  };
  make('helper-3-1700000000-abc123', 2 * 60 * 60 * 1000); // stale
  make('seed-999-deadbe', 2 * 60 * 60 * 1000); // stale
  make('helper-4-1700000500-fresh1', 60 * 1000); // fresh -> keep
  make('other-old-dir', 5 * 60 * 60 * 1000); // not a temp worktree -> keep
  fs.writeFileSync(path.join(dir, 'helper-file-old'), 'not a dir');

  const res = await pruneStaleWorkDirs({ dir, maxAgeMs: 60 * 60 * 1000, now });
  assert.deepEqual(res.removed.slice().sort(), ['helper-3-1700000000-abc123', 'seed-999-deadbe']);
  assert.equal(res.kept, 1);
  assert.equal(fs.existsSync(path.join(dir, 'helper-3-1700000000-abc123')), false, 'stale helper dir removed');
  assert.equal(fs.existsSync(path.join(dir, 'seed-999-deadbe')), false, 'stale seed dir removed');
  assert.equal(fs.existsSync(path.join(dir, 'helper-4-1700000500-fresh1')), true, 'fresh helper dir kept');
  assert.equal(fs.existsSync(path.join(dir, 'other-old-dir')), true, 'non-work dir untouched');
  assert.equal(fs.existsSync(path.join(dir, 'helper-file-old')), true, 'files with the prefix untouched');

  // A missing work dir is a no-op, never a throw.
  const none = await pruneStaleWorkDirs({ dir: path.join(dir, 'does-not-exist'), maxAgeMs: 1000, now });
  assert.deepEqual(none, { removed: [], kept: 0, scanned: 0 });
});

// ---------------------------------------------------------------------------
// item 145: tie-aware competition ranks in the snapshot
// ---------------------------------------------------------------------------
test('publicSnapshot leaderboard gives equal (points, completed) students the same rank', async () => {
  await mutate((st) => {
    const mk = (id, name, points, completed) => ({
      id,
      name,
      color: '#22d3ee',
      joinedAt: 0,
      points,
      completed,
      helpers: 0,
    });
    st.students = {
      tok_a: mk('s1', 'Alice', 10, 1),
      tok_b: mk('s2', 'Bob', 10, 1),
      tok_c: mk('s3', 'Cara', 10, 0),
      tok_d: mk('s4', 'Dan', 5, 0),
    };
  });
  const lb = publicSnapshot().leaderboard;
  assert.equal(lb.length, 4);
  assert.deepEqual(
    lb.map((r) => [r.id, r.rank]),
    [
      ['s1', 1],
      ['s2', 1],
      ['s3', 3],
      ['s4', 4],
    ],
    'equal points+completed share rank 1, next is 3 (competition ranking)'
  );
});

test('GET /api/leaderboard and /api/students/:id report tie-aware ranks', async (t) => {
  const server = await startServer();
  t.after(async () => {
    await server.stop();
  });
  const a = await api(server, 'POST', '/api/join', { body: { name: 'Tie One' } });
  const b = await api(server, 'POST', '/api/join', { body: { name: 'Tie Two' } });
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);

  const lb = await api(server, 'GET', '/api/leaderboard');
  assert.equal(lb.status, 200);
  assert.equal(lb.data.leaderboard.length, 2);
  assert.ok(lb.data.leaderboard.every((r) => r.rank === 1), 'both 0-pt students tie at rank 1');

  const pa = await api(server, 'GET', `/api/students/${a.data.student.id}`);
  const pb = await api(server, 'GET', `/api/students/${b.data.student.id}`);
  assert.equal(pa.data.rank, 1);
  assert.equal(pb.data.rank, 1);
});

// ---------------------------------------------------------------------------
// item 146: vibe.mjs brief --json
// ---------------------------------------------------------------------------
const TASK_FIXTURE = {
  id: 12,
  title: 'Flashcard deck',
  description: 'Build a flashcard deck with spaced repetition.',
  acceptance: ['Cards flip on click', 'Pure shuffle() is exported and tested'],
  allowedFiles: ['src/features/flashcards.js', 'test/flashcards.test.mjs'],
  points: 20,
  difficulty: 'medium',
  branch: 'task-12-flashcards',
};

test('parseTaskMd round-trips renderTaskMd output', () => {
  const parsed = parseTaskMd(renderTaskMd(TASK_FIXTURE));
  assert.equal(parsed.id, 12);
  assert.equal(parsed.title, 'Flashcard deck');
  assert.equal(parsed.points, 20);
  assert.equal(parsed.difficulty, 'medium');
  assert.equal(parsed.branch, 'task-12-flashcards');
  assert.equal(parsed.description, TASK_FIXTURE.description);
  assert.deepEqual(parsed.acceptance, TASK_FIXTURE.acceptance);
  assert.deepEqual(parsed.allowedFiles, TASK_FIXTURE.allowedFiles);
  assert.ok(parsed.protectedFiles.length > 0, 'protected file list parsed');
  assert.ok(parsed.protectedFiles.includes('src/main.js'));
  assert.equal(parsed.workflow.length, 6);
  assert.match(parsed.workflow[0], /Read `AGENTS\.md`/);
  assert.match(parsed.workflow[3], /task-12-flashcards/);

  // Empty / minimal input never throws.
  const empty = parseTaskMd('');
  assert.equal(empty.id, null);
  assert.deepEqual(empty.acceptance, []);
  assert.deepEqual(empty.allowedFiles, []);
});

test('node vibe.mjs brief --json prints the parsed task as JSON', () => {
  // Copy the CLI into a temp dir so its TASK.md never touches the real template dir.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibeclass-brief-'));
  test.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  fs.copyFileSync(path.join(ROOT, 'template', 'vibe.mjs'), path.join(dir, 'vibe.mjs'));
  fs.writeFileSync(path.join(dir, 'TASK.md'), renderTaskMd(TASK_FIXTURE), 'utf8');

  const run = spawnSync(process.execPath, ['vibe.mjs', 'brief', '--json'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
    env: { ...process.env, NO_COLOR: '1' },
  });
  assert.equal(run.status, 0, `brief --json failed: ${run.stderr}`);
  const out = JSON.parse(run.stdout);
  assert.equal(out.id, TASK_FIXTURE.id);
  assert.equal(out.title, TASK_FIXTURE.title);
  assert.equal(out.branch, TASK_FIXTURE.branch);
  assert.deepEqual(out.allowedFiles, TASK_FIXTURE.allowedFiles);
  assert.deepEqual(out.acceptance, TASK_FIXTURE.acceptance);
  assert.ok(Array.isArray(out.workflow) && out.workflow.length === 6);

  // Plain `brief` still prints the raw markdown.
  const plain = spawnSync(process.execPath, ['vibe.mjs', 'brief'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
    env: { ...process.env, NO_COLOR: '1' },
  });
  assert.equal(plain.status, 0);
  assert.match(plain.stdout, /^# Task #12 — Flashcard deck/);

  // Missing TASK.md still exits 1 with a hint.
  fs.rmSync(path.join(dir, 'TASK.md'));
  const missing = spawnSync(process.execPath, ['vibe.mjs', 'brief', '--json'], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
    env: { ...process.env, NO_COLOR: '1' },
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no TASK\.md yet/);
});
