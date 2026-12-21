// Wave 5 audit items (152-156): OPTIONS 204, rollback health check, .env.example docs,
// helper cooldown map pruning, logger rotation at the 5MB cap.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, api, startServer } from './_helpers.mjs';
import { pruneExpired } from '../server/ratelimit.js';

function tmpDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  test.after(() => {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  });
  return d;
}

/** Run an ESM probe in a child process with its own VC_DATA_DIR (isolated CONFIG). */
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
// item 152: OPTIONS on a known API route answers 204 with the Allow header
// ---------------------------------------------------------------------------
test('OPTIONS on a known API route answers 204 with Allow; unknown path stays 404 (item 152)', async () => {
  const server = await startServer();
  try {
    const opt = await api(server, 'OPTIONS', '/api/state');
    assert.equal(opt.status, 204);
    const allow = opt.headers.get('allow') || '';
    assert.match(allow, /\bGET\b/);
    assert.match(allow, /\bOPTIONS\b/);

    const wrong = await api(server, 'POST', '/api/state');
    assert.equal(wrong.status, 405);
    assert.equal(wrong.headers.get('allow'), allow, '405 and 204 advertise the same Allow list');

    const unknown = await api(server, 'OPTIONS', '/api/definitely-not-a-route');
    assert.equal(unknown.status, 404);
  } finally {
    await server.stop();
  }
});

// ---------------------------------------------------------------------------
// item 155: expired cooldown entries are pruned
// ---------------------------------------------------------------------------
test('pruneExpired drops stale cooldown entries and keeps fresh ones (item 155)', () => {
  const now = 10_000_000;
  const map = new Map([
    ['old-1', now - 120_000],
    ['edge', now - 90_000],
    ['fresh', now - 89_999],
    ['newest', now],
  ]);
  const removed = pruneExpired(map, now, 90_000);
  assert.equal(removed, 2);
  assert.deepEqual([...map.keys()].sort(), ['fresh', 'newest']);
  // An empty map is a no-op.
  assert.equal(pruneExpired(new Map(), now, 1), 0);
});

// ---------------------------------------------------------------------------
// item 156: logger rotates at the cap instead of dropping lines
// ---------------------------------------------------------------------------
test('logger rotates server.log -> server.log.1 at the 5MB cap and keeps logging (item 156)', () => {
  const dataDir = tmpDir('vibeclass-log-');
  const res = probe(
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const dataDir = process.env.VC_DATA_DIR;
    fs.mkdirSync(dataDir, { recursive: true });
    const logFile = path.join(dataDir, 'server.log');
    fs.writeFileSync(logFile, Buffer.alloc(5 * 1024 * 1024, 97));
    const { logEvent, flushLogs } = await import(pathToFileURL(path.join(process.env.VC_ROOT, 'server', 'logger.js')).href);
    logEvent('info', 'after rotate ping');
    await flushLogs();
    const rotated = fs.existsSync(logFile + '.1') ? fs.statSync(logFile + '.1').size : -1;
    const currentText = fs.readFileSync(logFile, 'utf8');
    fs.writeFileSync(process.env.VC_OUT, JSON.stringify({ rotated, currentBytes: Buffer.byteLength(currentText), hasLine: currentText.includes('after rotate ping') }));
    `,
    dataDir,
  );
  assert.ok(res.rotated >= 5 * 1024 * 1024, `server.log.1 should hold the old 5MB file (got ${res.rotated})`);
  assert.ok(res.hasLine, 'new line is written to the fresh server.log');
  assert.ok(res.currentBytes < 4096, `fresh log should be small (got ${res.currentBytes})`);
});

// ---------------------------------------------------------------------------
// item 153: rollback runs the health check before switching the pointer
// ---------------------------------------------------------------------------
test('rollback refuses a broken deploy dir and restores the pointer when live verification fails (item 153)', () => {
  const dataDir = tmpDir('vibeclass-rb-');
  const res = probe(
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const dataDir = process.env.VC_DATA_DIR;
    const liveDir = path.join(dataDir, 'live');
    const mk = (name, files) => {
      const dir = path.join(liveDir, name);
      fs.mkdirSync(path.join(dir, 'features'), { recursive: true });
      for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), body);
      return dir;
    };
    const curDir = mk('curcurcur-1', { 'index.html': '<h1>cur</h1>', 'manifest.js': '["features/a.js"]', 'features/a.js': 'export const id="a";' });
    const goodDir = mk('goodgoodg-2', { 'index.html': '<h1>good</h1>', 'manifest.js': '["features/a.js"]', 'features/a.js': 'export const id="a";' });
    const badDir = mk('badbadbad-3', { 'index.html': '<h1>bad</h1>' }); // no manifest.js
    const cur = { sha: 'curcurcur0000000aaaaaaaa', dir: curDir, deployedAt: 1 };
    const good = { sha: 'goodgoodg0000000aaaaaaaa', dir: goodDir, deployedAt: 2 };
    const bad = { sha: 'badbadbad0000000aaaaaaaa', dir: badDir, deployedAt: 3 };
    fs.writeFileSync(path.join(liveDir, 'current.json'), JSON.stringify(cur));
    fs.writeFileSync(path.join(liveDir, 'history.json'), JSON.stringify([cur, good, bad]));
    const { rollback, getLiveInfo } = await import(pathToFileURL(path.join(process.env.VC_ROOT, 'server', 'deploy.js')).href);
    const broken = await rollback(bad.sha);
    const afterBroken = getLiveInfo().sha;
    const offLine = await rollback(good.sha);
    const afterOffline = getLiveInfo().sha;
    const hist = JSON.parse(fs.readFileSync(path.join(liveDir, 'history.json'), 'utf8'));
    fs.writeFileSync(process.env.VC_OUT, JSON.stringify({
      brokenOk: broken.ok, brokenError: broken.error, afterBroken,
      offLineOk: offLine.ok, offLineError: offLine.error, afterOffline,
      histHead: hist[0].sha, histLen: hist.length, curSha: cur.sha,
    }));
    `,
    dataDir,
  );
  assert.equal(res.brokenOk, false);
  assert.match(res.brokenError, /health check failed: manifest\.js missing or empty/);
  assert.equal(res.afterBroken, res.curSha, 'pointer untouched after a failed health check');

  assert.equal(res.offLineOk, false);
  assert.match(res.offLineError, /live verification failed/);
  assert.equal(res.afterOffline, res.curSha, 'pointer restored after a failed live probe');
  assert.equal(res.histHead, res.curSha, 'history restored after a failed live probe');
  assert.equal(res.histLen, 3);
});

// ---------------------------------------------------------------------------
// item 154: .env.example documents the gate + data-dir variables
// ---------------------------------------------------------------------------
test('.env.example documents the gate deadline/retry and data-dir alias variables (item 154)', () => {
  const env = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
  for (const key of ['VC_GATE_DEADLINE_MS', 'VC_GATE_MAX_ATTEMPTS', 'VC_GATE_RETRY_BASE_MS', 'VIBECLASS_DATA_DIR', 'VC_DATA_DIR']) {
    assert.ok(env.includes(key), `.env.example should mention ${key}`);
  }
});
