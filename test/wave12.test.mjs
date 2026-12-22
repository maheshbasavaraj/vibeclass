// Wave 12 audit items (182-186):
//   182 static.js drops a stale cache entry whose file became non-cacheable
//   183 deploy.js only treats an exact (or >=8 char unambiguous prefix) live sha as versioned
//   184 web/app.js api() does not call teacherExpired() on a student-token 401
//   185 reset-demo.js also clears rotated logs, queue tmp files and *.tmp/*.bak scratch
//   186 merge-queue.js readQueueFile() logs queue_read_failed on a corrupt queue.json
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from './_helpers.mjs';
import { loadCached, staticCacheSize, staticCacheBytes } from '../server/gate/static.js';
import { shaMatchesLive } from '../server/deploy.js';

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

/** Extract a named top-level function declaration from source text (balanced braces). */
function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name}() not found`);
  const declStart = src.slice(Math.max(0, start - 6), start) === 'async ' ? start - 6 : start;
  // Skip the parameter list (it may contain destructuring braces) to reach the body.
  let parens = 0;
  let i = src.indexOf('(', start);
  for (; i < src.length; i += 1) {
    if (src[i] === '(') parens += 1;
    else if (src[i] === ')') {
      parens -= 1;
      if (parens === 0) break;
    }
  }
  let depth = 0;
  let inBody = false;
  for (let j = src.indexOf('{', i); j < src.length; j += 1) {
    if (src[j] === '{') {
      depth += 1;
      inBody = true;
    } else if (src[j] === '}') {
      depth -= 1;
      if (inBody && depth === 0) return src.slice(declStart, j + 1);
    }
  }
  throw new Error(`could not extract ${name}()`);
}

// ---------------------------------------------------------------------------
// item 182: a cached file that outgrows MAX_ENTRY_BYTES leaves no stale entry
// ---------------------------------------------------------------------------
test('loadCached drops the stale entry when the file becomes non-cacheable (item 182)', () => {
  const dir = tmpDir('vibeclass-182-');
  const file = path.join(dir, 'app.js');
  fs.writeFileSync(file, 'console.log("small");\n');
  const before = staticCacheSize();
  const beforeBytes = staticCacheBytes();
  const first = loadCached(file);
  assert.equal(first.cacheable, true);
  assert.equal(staticCacheSize(), before + 1);
  assert.ok(staticCacheBytes() > beforeBytes, 'bytes must be accounted for the small file');

  // Grow past MAX_ENTRY_BYTES (4 MiB) — the same entry now must not stay cached.
  fs.writeFileSync(file, 'a'.repeat(4 * 1024 * 1024 + 1024));
  const second = loadCached(file);
  assert.equal(second.cacheable, false);
  assert.equal(staticCacheSize(), before, 'stale entry must be removed from the cache');
  assert.equal(staticCacheBytes(), beforeBytes, 'its bytes must be returned to the budget');
});

// ---------------------------------------------------------------------------
// item 183: only exact / >=8-char unambiguous prefix of the live sha is versioned
// ---------------------------------------------------------------------------
test('shaMatchesLive rejects short prefixes, trailing junk and unrelated segments (item 183)', () => {
  const sha = 'abcdef1234567890abcdef1234567890abcdef12';
  assert.equal(shaMatchesLive(sha, sha), true, 'exact sha');
  assert.equal(shaMatchesLive(sha.slice(0, 8), sha), true, '8-char prefix');
  assert.equal(shaMatchesLive(sha.slice(0, 40), sha), true, '40-char prefix');
  assert.equal(shaMatchesLive(sha.slice(0, 4), sha), false, '4-char prefix is too loose');
  assert.equal(shaMatchesLive(sha.slice(0, 7), sha), false, '7-char prefix is too short');
  assert.equal(shaMatchesLive(sha + 'junk', sha), false, 'trailing junk must not match');
  assert.equal(shaMatchesLive('deadbeef', sha), false, 'unrelated word');
  assert.equal(shaMatchesLive('', sha), false);
  assert.equal(shaMatchesLive('abcdef12', ''), false, 'no live sha');
});

test('serveLive only marks exact/8-char-prefix versioned URLs immutable (item 183)', () => {
  const dataDir = tmpDir('vibeclass-183-');
  const res = probe(
    `
    import fs from 'node:fs';
    import http from 'node:http';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const { CONFIG } = await import(pathToFileURL(process.env.VC_ROOT + '/server/config.js').href);
    const { serveLive } = await import(pathToFileURL(process.env.VC_ROOT + '/server/deploy.js').href);
    const sha = 'abcdef1234567890abcdef1234567890abcdef12';
    const dir = path.join(CONFIG.dataDir, 'live', 'abcdef12-1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>x</title>');
    fs.writeFileSync(path.join(dir, 'main.js'), 'console.log("hi");\\n');
    fs.writeFileSync(path.join(CONFIG.dataDir, 'live', 'current.json'), JSON.stringify({ sha, dir, deployedAt: 1 }));
    const srv = http.createServer((req, res) => serveLive(req, res));
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const probePath = async (p) => {
      const r = await fetch('http://127.0.0.1:' + port + p);
      return { status: r.status, cc: r.headers.get('cache-control') };
    };
    const out = {};
    for (const p of ['/live/' + sha + '/main.js', '/live/' + sha.slice(0, 8) + '/main.js', '/live/' + sha.slice(0, 4) + '/main.js', '/live/' + sha + 'junk/main.js', '/live/' + sha.slice(0, 4) + '/main.js?v=' + sha.slice(0, 4), '/live/main.js?v=' + sha.slice(0, 8)]) {
      out[p] = await probePath(p);
    }
    srv.close();
    fs.writeFileSync(process.env.VC_OUT, JSON.stringify(out));
    `,
    dataDir
  );
  const sha = 'abcdef1234567890abcdef1234567890abcdef12';
  assert.match(res[`/live/${sha}/main.js`].cc, /immutable/, 'exact sha path is immutable');
  assert.match(res[`/live/${sha.slice(0, 8)}/main.js`].cc, /immutable/, '8-char prefix path is immutable');
  assert.doesNotMatch(res[`/live/${sha.slice(0, 4)}/main.js`].cc, /immutable/, '4-char prefix must not be immutable');
  assert.doesNotMatch(res[`/live/${sha}junk/main.js`].cc, /immutable/, 'sha+junk must not be immutable');
  assert.doesNotMatch(res[`/live/${sha.slice(0, 4)}/main.js?v=${sha.slice(0, 4)}`].cc, /immutable/, '4-char ?v= must not be immutable');
  assert.match(res[`/live/main.js?v=${sha.slice(0, 8)}`].cc, /immutable/, '8-char ?v= is immutable');
});

// ---------------------------------------------------------------------------
// item 184: a student-token 401 must not wipe the teacher session
// ---------------------------------------------------------------------------
test('api() only calls teacherExpired() when teacher auth failed (item 184)', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8');
  const body = extractFn(src, 'api');
  const makeApi = (fetchImpl, me, teacherToken, onExpired) =>
    new Function('fetch', 'me', 'teacherToken', 'teacherExpired', `${body}; return api;`)(
      fetchImpl, me, teacherToken, onExpired
    );
  const resp = (status, error) => async () => ({
    ok: false,
    status,
    headers: { get: () => 'application/json' },
    json: async () => ({ error }),
  });

  // Stale student token + valid teacher token -> 401 blames the student token.
  let expired = 0;
  const api1 = makeApi(resp(401, 'Unknown student'), { token: 'stale-student' }, 'teacher-tok', () => { expired += 1; });
  await assert.rejects(() => api1('/api/state'));
  assert.equal(expired, 0, 'student 401 must not expire the teacher session');

  // Teacher token really invalid -> wipe the teacher session.
  expired = 0;
  const api2 = makeApi(resp(401, 'Teacher authentication required'), { token: 'stale-student' }, 'teacher-tok', () => { expired += 1; });
  await assert.rejects(() => api2('/api/state'));
  assert.equal(expired, 1, 'teacher 401 must still expire the teacher session');

  // No student token attached -> any 401 with a teacher token means expiry (old behaviour).
  expired = 0;
  const api3 = makeApi(resp(401, 'Student token required'), null, 'teacher-tok', () => { expired += 1; });
  await assert.rejects(() => api3('/api/state'));
  assert.equal(expired, 1, 'no student token: 401 still treated as teacher expiry');
});

// ---------------------------------------------------------------------------
// item 185: reset-demo also clears rotated logs / queue tmp / scratch files
// ---------------------------------------------------------------------------
test('reset-demo removes rotated logs and *.tmp leftovers (item 185)', () => {
  const dataDir = tmpDir('vibeclass-185-');
  for (const f of ['state.json', 'server.log', 'server.log.1', 'queue.json.4242.tmp', 'scratch.tmp', 'notes.bak']) {
    fs.writeFileSync(path.join(dataDir, f), 'x');
  }
  fs.writeFileSync(path.join(dataDir, 'keep-me.txt'), 'keep');
  const r = spawnSync(process.execPath, [path.join(ROOT, 'server/reset-demo.js'), '--force'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, VC_DATA_DIR: dataDir, PORT: '1', NO_COLOR: '1' },
  });
  assert.equal(r.status, 0, `reset-demo failed: ${r.stderr}\n${r.stdout}`);
  const left = fs.readdirSync(dataDir).sort();
  assert.deepEqual(left, ['keep-me.txt'], `unexpected leftovers: ${left.join(', ')}`);
});

// ---------------------------------------------------------------------------
// item 186: a corrupt queue.json logs queue_read_failed instead of vanishing
// ---------------------------------------------------------------------------
test('readQueueFile logs queue_read_failed for a corrupt queue.json, quiet when absent (item 186)', () => {
  const dataDir = tmpDir('vibeclass-186-');
  const res = probe(
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const { CONFIG } = await import(pathToFileURL(process.env.VC_ROOT + '/server/config.js').href);
    const { logEvent, flushLogs } = await import(pathToFileURL(process.env.VC_ROOT + '/server/logger.js').href);
    const { initMergeQueue } = await import(pathToFileURL(process.env.VC_ROOT + '/server/merge-queue.js').href);
    // 1) absent queue.json at boot -> no warn
    await initMergeQueue();
    await flushLogs();
    const logPath = path.join(CONFIG.dataDir, 'server.log');
    const absentLines = fs.existsSync(logPath)
      ? fs.readFileSync(logPath, 'utf8').split(/\\r?\\n/).filter((l) => l.includes('queue_read_failed')).length
      : 0;
    // 2) corrupt queue.json -> one warn line with the parse error
    fs.writeFileSync(CONFIG.queueFile, '{ not json');
    await initMergeQueue();
    await flushLogs();
    const lines = fs.readFileSync(logPath, 'utf8').split(/\\r?\\n/).filter((l) => l.includes('queue_read_failed'));
    fs.writeFileSync(process.env.VC_OUT, JSON.stringify({ absentLines, lines }));
    `,
    dataDir
  );
  assert.equal(res.absentLines, 0, 'absent queue.json must stay quiet');
  assert.equal(res.lines.length, 1, 'corrupt queue.json must log one queue_read_failed');
  assert.match(res.lines[0], /"error":/, 'the parse error must be recorded');
});
