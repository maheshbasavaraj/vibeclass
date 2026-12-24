// Wave 17 audit items (207-211):
//   207 gate/static.js serveFile() answers 304 for a conditional HEAD as it does for GET
//   208 auth.js sanitizeName() never leaves a lone high surrogate after the 32-unit cap
//   209 deploy.js readPointer() keeps the cached pointer on a transient stat error (+ one warn)
//   210 events.js broadcast() skips sockets that are behind (>1 MiB buffered) and drops hopeless ones
//   211 routes.js SPA fallback 404s unknown extension-bearing paths instead of serving index.html
//
// NOTE: `npm test` runs test/index.js, which imports every *.test.mjs into ONE process, so the
// in-process tests here only use pure functions / their own temp dirs. Tests that need an
// isolated VC_DATA_DIR run in a child probe (same pattern as wave6+/wave16), with a guard that
// refuses to run unless VC_DATA_DIR is the probe's own temp dir.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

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

function runProbe(name, script, env = {}) {
  const dir = tmpDir(`vibeclass-w17-${name}-`);
  const file = path.join(dir, 'probe.mjs');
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
  return r.stdout;
}

// ---------------------------------------------------------------------------
// item 207: HEAD + If-None-Match must revalidate to 304 like GET
// ---------------------------------------------------------------------------
test('serveFile answers 304 for a conditional HEAD, not just GET (item 207)', async () => {
  const { serveFile } = await import('../server/gate/static.js');
  const dir = tmpDir('vibeclass-w17-207-');
  const file = path.join(dir, 'asset.js');
  fs.writeFileSync(file, `export const n = ${'7'.repeat(1200)};\n`); // > MIN_GZIP_BYTES

  const call = (method, headers = {}) => {
    const res = {
      status: 0,
      headers: {},
      body: undefined,
      writeHead(status, h) {
        this.status = status;
        this.headers = h || {};
      },
      end(b) {
        this.body = b;
      },
    };
    assert.equal(serveFile({ method, headers }, res, file, { cacheControl: 'public, max-age=0, must-revalidate' }), true);
    return res;
  };

  const get = call('GET');
  assert.equal(get.status, 200);
  const etag = get.headers.ETag;
  assert.ok(etag, 'ETag present');
  assert.ok(get.body && get.body.length > 0, 'GET carries a body');

  const condGet = call('GET', { 'if-none-match': etag });
  assert.equal(condGet.status, 304, 'GET If-None-Match is 304');
  assert.equal(condGet.body, undefined, '304 has no body');

  const condHead = call('HEAD', { 'if-none-match': etag });
  assert.equal(condHead.status, 304, 'HEAD If-None-Match is 304');
  assert.equal(condHead.body, undefined, '304 HEAD has no body');

  const head = call('HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body, undefined, 'plain HEAD has no body');
  assert.equal(head.headers['Content-Length'], String(get.body.length), 'HEAD reports the GET Content-Length');
});

// ---------------------------------------------------------------------------
// item 208: sanitizeName never leaves half a surrogate pair behind
// ---------------------------------------------------------------------------
test('sanitizeName drops the orphaned surrogate half instead of storing an invalid name (item 208)', async () => {
  const { sanitizeName, NAME_MAX } = await import('../server/auth.js');
  const loneHigh = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;
  const loneLow = /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  // 31 ASCII units + an emoji (2 units) → the cap falls between the pair's halves.
  const cut = sanitizeName(`${'a'.repeat(NAME_MAX - 1)}😀`);
  assert.equal(cut, 'a'.repeat(NAME_MAX - 1));
  assert.ok(!loneHigh.test(cut) && !loneLow.test(cut), 'no lone surrogate survives');

  // A name made only of emoji is capped cleanly too (code-point aligned).
  const emoji = sanitizeName('😀'.repeat(40));
  assert.ok(emoji.length <= NAME_MAX);
  assert.ok(!loneHigh.test(emoji) && !loneLow.test(emoji), 'emoji-only name stays valid UTF-16');

  // Unchanged behaviour for ordinary names (NFC, trimmed, control chars collapsed).
  assert.equal(sanitizeName('  Jose\u0301   Rivera  '), 'José Rivera');
  assert.equal(sanitizeName('a'.repeat(40)), 'a'.repeat(NAME_MAX));
});

// ---------------------------------------------------------------------------
// item 209: a transient stat error keeps the live pointer; one deduped warn
// ---------------------------------------------------------------------------
test('readPointer keeps the cached pointer on a transient stat error and warns once (item 209)', () => {
  runProbe('209', `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
const { CONFIG } = await import(${JSON.stringify(modUrl('server/config.js'))});
const { flushLogs } = await import(${JSON.stringify(modUrl('server/logger.js'))});
const { getLiveInfo, writeJsonAtomic } = await import(${JSON.stringify(modUrl('server/deploy.js'))});

const logFile = path.join(CONFIG.dataDir, 'server.log');
const readLog = () => { try { return fs.readFileSync(logFile, 'utf8'); } catch { return ''; } };
const count = (h, n) => h.split(n).length - 1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const liveDir = CONFIG.liveRoot || path.join(CONFIG.dataDir, 'live');
const distDir = path.join(liveDir, 'abcdef12-1');
fs.mkdirSync(distDir, { recursive: true });
fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><h1>live</h1>');
const sha = 'abcdef1234567890abcdef1234567890abcdef12';
writeJsonAtomic(path.join(liveDir, 'current.json'), { sha, deployedAt: 1, dir: distDir });
assert.equal(getLiveInfo().sha, sha, 'pointer loaded');

// Pretend another process holds current.json: statSync throws EBUSY for the pointer only.
const realStat = fs.statSync;
fs.statSync = function (p, ...rest) {
  if (String(p).endsWith('current.json')) {
    const e = new Error('EBUSY: resource busy or locked, stat current.json');
    e.code = 'EBUSY';
    throw e;
  }
  return realStat.call(fs, p, ...rest);
};

await sleep(600); // past the 500 ms pointer TTL so the stat is retried
const info = getLiveInfo();
assert.equal(info.sha, sha, 'transient stat error must NOT blank the live pointer');
await flushLogs();
assert.equal(count(readLog(), 'deploy_stat_failed'), 1, 'exactly one deploy_stat_failed warn');

await sleep(600);
assert.equal(getLiveInfo().sha, sha, 'still serving the cached pointer');
await flushLogs();
assert.equal(count(readLog(), 'deploy_stat_failed'), 1, 'same stat failure is not re-warned');

// Recovery: the real stat succeeds again — pointer still there, and the warn key is cleared.
fs.statSync = realStat;
await sleep(600);
assert.equal(getLiveInfo().sha, sha);

// A *new* failure after recovery warns again (the dedupe key was cleared on success).
fs.statSync = function (p, ...rest) {
  const e = new Error('EACCES: permission denied, stat current.json');
  e.code = 'EACCES';
  throw e;
};
await sleep(600);
assert.equal(getLiveInfo().sha, sha);
await flushLogs();
assert.equal(count(readLog(), 'deploy_stat_failed'), 2, 'a different failure warns again');
fs.statSync = realStat;
console.log('PROBE_209_OK');
`);
});

// ---------------------------------------------------------------------------
// item 210: broadcast() skips backpressured sockets and drops hopeless ones
// ---------------------------------------------------------------------------
test('broadcast() skips a socket over 1 MiB buffered and terminates one over 8 MiB (item 210)', () => {
  runProbe('210', `
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(path.join(process.env.VC_ROOT, 'package.json'));
const { WebSocket } = require('ws');
const { attachWs, broadcast, getWss, closeWs, sendDecision, SEND_BUFFER_SKIP, SEND_BUFFER_DROP } =
  await import(${JSON.stringify(modUrl('server/events.js'))});

// Pure decision helper.
assert.equal(sendDecision({ bufferedAmount: 0 }), 'send');
assert.equal(sendDecision({ bufferedAmount: SEND_BUFFER_SKIP - 1 }), 'send');
assert.equal(sendDecision({ bufferedAmount: SEND_BUFFER_SKIP }), 'skip');
assert.equal(sendDecision({ bufferedAmount: SEND_BUFFER_DROP }), 'drop');
assert.equal(sendDecision(undefined), 'send');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const server = http.createServer((req, res) => res.end('ok'));
attachWs(server);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const client = new WebSocket('ws://127.0.0.1:' + port + '/ws?token=nope');
const msgs = [];
client.on('message', (d) => msgs.push(String(d)));
client.on('error', () => {});
await new Promise((resolve, reject) => { client.on('open', resolve); client.on('error', reject); });
for (let i = 0; i < 40 && msgs.length === 0; i += 1) await sleep(50);
assert.equal(msgs.length, 1, 'initial state snapshot received');
const serverWs = [...getWss().clients][0];
assert.ok(serverWs, 'server-side socket tracked');

// 2 MiB queued → skip.
Object.defineProperty(serverWs, 'bufferedAmount', { configurable: true, get: () => 2 * 1024 * 1024 });
broadcast('toast', { text: 'skipped' });
await sleep(200);
assert.equal(msgs.length, 1, 'no frame sent to a socket that is 2 MiB behind');

// Caught up → delivered again.
Object.defineProperty(serverWs, 'bufferedAmount', { configurable: true, get: () => 0 });
broadcast('toast', { text: 'delivered' });
await sleep(200);
assert.equal(msgs.length, 2, 'frame delivered once the socket caught up');
assert.match(msgs[1], /delivered/);

// 8 MiB queued → dropped (terminated).
Object.defineProperty(serverWs, 'bufferedAmount', { configurable: true, get: () => SEND_BUFFER_DROP });
const closed = new Promise((resolve) => client.on('close', resolve));
broadcast('toast', { text: 'dropped' });
await Promise.race([closed, sleep(3000).then(() => { throw new Error('client was not terminated'); })]);
// The server-side close event can land a tick after the client sees the close.
for (let i = 0; i < 40 && getWss().clients.size !== 0; i += 1) await sleep(50);
assert.equal(getWss().clients.size, 0, 'hopeless socket removed from the server');
closeWs();
server.close();
console.log('PROBE_210_OK');
`);
});

// ---------------------------------------------------------------------------
// item 211: unknown asset paths 404 instead of returning index.html
// ---------------------------------------------------------------------------
test('SPA fallback answers 404 for missing assets and still serves index.html for routes (item 211)', () => {
  runProbe('211', `
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(path.join(process.env.VC_ROOT, 'package.json'));
const express = require('express');
const { createRoutes } = await import(${JSON.stringify(modUrl('server/routes.js'))});

const app = express();
app.disable('etag');
app.use(createRoutes());
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;

const get = (p) => fetch(base + p);

const missing = await get('/main.jss');
assert.equal(missing.status, 404, 'missing asset is 404');
assert.match(missing.headers.get('content-type') || '', /text\\/plain/);
assert.equal((await missing.text()).trim(), 'Not found');

const missingPng = await get('/img/logo.png');
assert.equal(missingPng.status, 404, 'missing image is 404');

const route = await get('/tables/abc');
assert.equal(route.status, 200, 'extensionless route still gets the SPA shell');
assert.match(route.headers.get('content-type') || '', /text\\/html/);
assert.match(await route.text(), /<html/i);

try {
  const real = await get('/app.js');
  assert.equal(real.status, 200, 'real asset still served');
  assert.match(real.headers.get('content-type') || '', /javascript/);
  console.log('PROBE_211_OK');
} finally {
  server.closeAllConnections?.();
  server.close();
}
`);
});
