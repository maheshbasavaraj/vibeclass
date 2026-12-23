// Wave 16 audit items (202-206):
//   202 deploy.js readJson() logs deploy_read_failed when current.json/history.json exist but cannot be parsed
//   203 logger.js backs off 60 s after a failed rotation instead of retrying rm+rename on every line
//   204 routes.js requestHost() validates Host before building clone/web URLs
//   205 sandbox.js syntaxCheck() caps concurrent `node --check` processes at 4
//   206 web/app.js api() aborts a stalled request after timeoutMs (default 20 s)
//
// NOTE: `npm test` runs test/index.js, which imports every *.test.mjs into ONE process.
// config.js is evaluated once there, so VC_DATA_DIR set at runtime cannot re-point CONFIG.
// Tests that depend on an isolated data dir therefore run in a child process probe
// (same pattern as wave6+); CONFIG-dependent-but-disk-free tests may run in-process.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const modUrl = (rel) => pathToFileURL(path.join(ROOT, rel)).href;

function tmpDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  test.after(() => {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  });
  return d;
}

/** Run an ESM probe in a fresh process with its own VC_DATA_DIR / env; asserts exit 0 + OK marker. */
function runProbe(name, script, env = {}) {
  const dir = tmpDir(`vibeclass-w16-${name}-`);
  const file = path.join(dir, 'probe.mjs');
  // Hard guard: a probe must never read/write the repo's real data/ dir (item 202's
  // probe writes corrupt current.json history on purpose).
  const guard = `if (!String(process.env.VC_DATA_DIR || '').startsWith(${JSON.stringify(dir)})) throw new Error('probe VC_DATA_DIR must be its temp dir');\n`;
  fs.writeFileSync(file, guard + script);
  const r = spawnSync(process.execPath, [file], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 90000,
    env: {
      ...process.env,
      VC_DATA_DIR: path.join(dir, 'data'),
      VC_ROOT: ROOT,
      NO_COLOR: '1',
      LLM_DISABLED: '1',
      ...env,
    },
  });
  assert.equal(r.status, 0, `probe ${name} failed (status ${r.status}):\n${r.stderr}\n${r.stdout}`);
  assert.match(r.stdout, new RegExp(`PROBE_${name}_OK`), `probe ${name} did not finish`);
}

// ---------------------------------------------------------------------------
// item 202: corrupt live/current.json and live/history.json log deploy_read_failed
// ---------------------------------------------------------------------------
test('readJson logs deploy_read_failed for corrupt current.json/history.json, not for missing files (item 202)', () => {
  runProbe('202', `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
const { CONFIG } = await import(${JSON.stringify(modUrl('server/config.js'))});
const { flushLogs } = await import(${JSON.stringify(modUrl('server/logger.js'))});
const { getLiveInfo, listDeploys } = await import(${JSON.stringify(modUrl('server/deploy.js'))});

const logFile = path.join(CONFIG.dataDir, 'server.log');
const readLog = () => { try { return fs.readFileSync(logFile, 'utf8'); } catch { return ''; } };
const count = (h, n) => h.split(n).length - 1;
const liveDir = CONFIG.liveRoot || path.join(CONFIG.dataDir, 'live');
fs.mkdirSync(liveDir, { recursive: true });
const cur = path.join(liveDir, 'current.json');
const hist = path.join(liveDir, 'history.json');

// Missing files are the normal "nothing deployed yet" state: no warning.
assert.equal(getLiveInfo().sha, null);
assert.deepEqual(listDeploys(), []);
await flushLogs();
assert.equal(count(readLog(), 'deploy_read_failed'), 0, 'missing files must not warn');

// Corrupt pointer: existing file that cannot be parsed -> one warn with path + error.
fs.writeFileSync(cur, '{ not json');
let log = readLog();
for (let i = 0; i < 25 && !/deploy_read_failed.*current\\.json/.test(log); i += 1) {
  assert.equal(getLiveInfo().sha, null, 'corrupt pointer still degrades to "not deployed"');
  await flushLogs();
  log = readLog();
  if (/deploy_read_failed.*current\\.json/.test(log)) break;
  await new Promise((r) => setTimeout(r, 200));
}
assert.equal(count(log, 'deploy_read_failed'), 1, 'one deploy_read_failed warn for current.json');
assert.match(log, /deploy_read_failed.*current\\.json/);

// The pointer is re-read every 500 ms while corrupt; the same failure must not spam.
for (let i = 0; i < 3; i += 1) {
  await new Promise((r) => setTimeout(r, 550));
  assert.equal(getLiveInfo().sha, null);
  await flushLogs();
}
assert.equal(count(readLog(), 'deploy_read_failed'), 1, 'same corrupt pointer warned only once');

// Corrupt history.json is warned for as well (and only once across repeated reads).
fs.writeFileSync(hist, '[{"dir":');
for (let i = 0; i < 10 && count(readLog(), 'deploy_read_failed') < 2; i += 1) {
  assert.deepEqual(listDeploys(), []);
  await flushLogs();
  if (count(readLog(), 'deploy_read_failed') >= 2) break;
  await new Promise((r) => setTimeout(r, 100));
}
log = readLog();
assert.equal(count(log, 'deploy_read_failed'), 2, 'history.json corruption warns too');
assert.match(log, /deploy_read_failed.*history\\.json/);
assert.deepEqual(listDeploys(), []);
await flushLogs();
assert.equal(count(readLog(), 'deploy_read_failed'), 2, 'history.json warned only once');
console.log('PROBE_202_OK');
`);
});

// ---------------------------------------------------------------------------
// item 203: failed log rotation backs off instead of retrying on every line
// ---------------------------------------------------------------------------
const ROTATE_SETUP = `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
const { CONFIG } = await import(${JSON.stringify(modUrl('server/config.js'))});
const logger = await import(${JSON.stringify(modUrl('server/logger.js'))});
const CAP = 5 * 1024 * 1024;
const LOG = path.join(CONFIG.dataDir, 'server.log');
fs.mkdirSync(CONFIG.dataDir, { recursive: true });
try { fs.rmSync(LOG, { force: true }); } catch {}
try { fs.rmSync(LOG + '.1', { recursive: true, force: true }); } catch {}
fs.writeFileSync(LOG, Buffer.alloc(CAP + 64, 0x78));
`;

test('logger skips rotation retries during the cooldown after a failed rotate (item 203)', () => {
  runProbe('203a', `${ROTATE_SETUP}
// server.log.1 as a directory makes rmSync + renameSync fail (stands in for a Windows lock).
fs.mkdirSync(LOG + '.1');
logger.logEvent('info', 'rotate-a');
await logger.flushLogs();
assert.ok(fs.statSync(LOG).size > CAP, 'failed rotation keeps appending to the capped file');
assert.ok(fs.statSync(LOG + '.1').isDirectory(), 'blocker dir still in place');

// Blocker gone, but inside the 60 s cooldown: rotation must NOT be retried.
fs.rmdirSync(LOG + '.1');
logger.logEvent('info', 'rotate-b');
await logger.flushLogs();
assert.ok(fs.statSync(LOG).size > CAP, 'no rotation retried during cooldown');
assert.equal(fs.existsSync(LOG + '.1'), false, 'no server.log.1 created during cooldown');
console.log('PROBE_203a_OK');
`, { VC_LOG_ROTATE_RETRY_MS: '60000' });
});

test('rotation resumes once the cooldown has elapsed (item 203)', () => {
  runProbe('203b', `${ROTATE_SETUP}
fs.mkdirSync(LOG + '.1');
logger.logEvent('info', 'rotate-d');
await logger.flushLogs();
assert.ok(fs.statSync(LOG).size > CAP, 'first attempt failed and appended');

fs.rmdirSync(LOG + '.1');
await new Promise((r) => setTimeout(r, 600)); // past the 300 ms cooldown
let rotatedOk = false;
for (let i = 0; i < 12 && !rotatedOk; i += 1) {
  logger.logEvent('info', 'rotate-e');
  await logger.flushLogs();
  rotatedOk = fs.existsSync(LOG + '.1')
    && !fs.statSync(LOG + '.1').isDirectory()
    && fs.statSync(LOG).size < CAP;
  if (!rotatedOk) await new Promise((r) => setTimeout(r, 400));
}
assert.ok(rotatedOk, 'rotated file created after cooldown');
assert.ok(fs.statSync(LOG + '.1').size > CAP, 'rotated file holds the old capped log');
assert.ok(fs.statSync(LOG).size < CAP, 'fresh server.log starts below the cap');
assert.match(fs.readFileSync(LOG, 'utf8'), /rotate-e/);
console.log('PROBE_203b_OK');
`, { VC_LOG_ROTATE_RETRY_MS: '300' });
});

// ---------------------------------------------------------------------------
// item 204: requestHost validates the Host header
// ---------------------------------------------------------------------------
test('requestHost accepts real host[:port] values and falls back on hostile/malformed Host (item 204)', async () => {
  const { CONFIG } = await import('../server/config.js');
  const { requestHost } = await import('../server/routes.js');
  const fallback = `localhost:${CONFIG.port}`;
  const call = (host) => requestHost({ headers: host === undefined ? {} : { host }, protocol: 'http' }).host;

  assert.equal(call('class.local:4321'), 'class.local:4321');
  assert.equal(call('192.168.1.5:4321'), '192.168.1.5:4321');
  assert.equal(call('[::1]:4321'), '[::1]:4321');
  assert.equal(call('vibe.example.com'), 'vibe.example.com');
  assert.equal(call(undefined), fallback, 'missing Host falls back');
  assert.equal(call(''), fallback, 'empty Host falls back');

  const bad = [
    'evil.com/path',
    'evil.com" --upload-pack=sh',
    'evil.com;rm -rf /',
    'a b',
    'host:99999',
    'host:0',
    'host:abc',
    'host\r\nX-Inject: 1',
    '//evil.com',
    '-evil.com',
    'user@evil.com',
  ];
  for (const host of bad) {
    assert.equal(call(host), fallback, `Host ${JSON.stringify(host)} must fall back`);
  }
});

// ---------------------------------------------------------------------------
// item 205: syntaxCheck caps concurrent `node --check` children at 4
// ---------------------------------------------------------------------------
test('syntaxCheck bounds concurrency to 4 and still reports every failing file (item 205)', async () => {
  const { syntaxCheck } = await import('../server/sandbox.js');
  const { activeChildPids } = await import('../server/gate/proc-registry.js');
  const dir = tmpDir('vibeclass-wave16-syntax-');
  const files = [];
  for (let i = 0; i < 16; i += 1) {
    const f = `good${i}.js`;
    fs.writeFileSync(path.join(dir, f), `export const x${i} = ${i};\n`);
    files.push(f);
  }
  for (const f of ['bad1.js', 'bad2.js']) {
    fs.writeFileSync(path.join(dir, f), 'const broken = ;\n');
    files.push(f);
  }
  fs.writeFileSync(path.join(dir, 'notes.md'), 'const notJs = ;\n'); // must be ignored
  files.push('notes.md');

  let maxSeen = 0;
  const poll = setInterval(() => {
    const n = activeChildPids().length;
    if (n > maxSeen) maxSeen = n;
  }, 2);
  let res;
  try {
    res = await syntaxCheck(dir, files);
  } finally {
    clearInterval(poll);
  }

  assert.equal(res.ok, false, 'syntax errors must be reported');
  assert.match(res.out, /bad1\.js/, 'bad1.js reported');
  assert.match(res.out, /bad2\.js/, 'bad2.js reported');
  assert.doesNotMatch(res.out, /good\d+\.js/, 'valid files must not be reported');
  assert.doesNotMatch(res.out, /notes\.md/, 'non-JS files are skipped');
  assert.ok(maxSeen <= 4, `at most 4 concurrent node --check children (saw ${maxSeen})`);
  assert.ok(maxSeen >= 2, `pool should actually run files in parallel (saw ${maxSeen})`);
});

// ---------------------------------------------------------------------------
// item 206: api() times out a stalled fetch
// ---------------------------------------------------------------------------
function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name}() not found`);
  const declStart = src.slice(Math.max(0, start - 6), start) === 'async ' ? start - 6 : start;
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

test('api() aborts a stalled request after timeoutMs and succeeds when the server answers (item 206)', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8');
  const body = extractFn(src, 'api');
  const api = new Function('fetch', 'me', 'teacherToken', 'teacherExpired', `${body}; return api;`)(
    fetch,
    null,
    '',
    () => {}
  );

  const held = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/slow') {
      held.push(res); // never answer
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  test.after(() => {
    for (const res of held) {
      try { res.destroy(); } catch {}
    }
    server.closeAllConnections?.();
    server.close();
  });

  // Stalled request: rejects fast with a clear timeout error.
  const t0 = Date.now();
  await assert.rejects(
    () => api(`${base}/slow`, { student: false, teacher: false, timeoutMs: 150 }),
    (err) => {
      assert.equal(err.timeout, true, 'err.timeout set');
      assert.match(err.message, /Request timed out after 150ms/);
      return true;
    }
  );
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 3000, `timeout fired promptly (took ${elapsed} ms)`);

  // Normal response still resolves, and the timer is cleared (no 20 s hold on the event loop).
  const ok = await api(`${base}/ok`, { student: false, teacher: false });
  assert.deepEqual(ok, { ok: true });
});
