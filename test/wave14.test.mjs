// Wave 14 audit items (192-196):
//   192 llm.js runHermesArgv kills a hung child on timeout (no orphan process)
//   193 routes.js API 405/OPTIONS Allow header advertises HEAD alongside GET
//   194 sandbox.js maybeRunGc honours minJobs on a fresh process
//   195 auth.js sanitizeName normalises Unicode to NFC
//   196 gate/static.js acceptsGzip respects q=0
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { api, startServer } from './_helpers.mjs';
import { runHermesArgv } from '../server/agents/llm.js';
import { maybeRunGc } from '../server/sandbox.js';
import { sanitizeName } from '../server/auth.js';
import { acceptsGzip } from '../server/gate/static.js';

function tmpDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  test.after(() => {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  });
  return d;
}

// ---------------------------------------------------------------------------
// item 192: timeout kills the spawned probe child
// ---------------------------------------------------------------------------
test('runHermesArgv kills the hung child on timeout (item 192)', async () => {
  const d = tmpDir('vibeclass-hermes-192-');
  // A fake `hermes.exe` that is a copy/hardlink of node, so `hermes -e <script>`
  // hangs until killed. Windows resolves bare `hermes` to hermes.exe on PATH.
  const fakeExe = path.join(d, 'hermes.exe');
  try {
    fs.linkSync(process.execPath, fakeExe);
  } catch {
    fs.copyFileSync(process.execPath, fakeExe);
  }
  const pidFile = path.join(d, 'pid');
  const script = `require("fs").writeFileSync(process.env.VC_PIDFILE, String(process.pid)); setTimeout(() => {}, 30000)`;
  const oldPath = process.env.PATH;
  const oldPid = process.env.VC_PIDFILE;
  process.env.PATH = `${d};C:\\Windows\\System32`;
  process.env.VC_PIDFILE = pidFile;
  try {
    const started = Date.now();
    const r = await runHermesArgv(['-e', script], 1500);
    const elapsed = Date.now() - started;
    assert.equal(r.found, false, 'timed-out probe reports found:false');
    assert.ok(elapsed < 8000, `returned after the timeout (${elapsed}ms)`);
    assert.ok(fs.existsSync(pidFile), 'fake child started and wrote its pid');
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(pid > 0);
    // Give the kill a moment to land, then confirm the process is gone.
    let alive = true;
    for (let i = 0; i < 20; i += 1) {
      try {
        process.kill(pid, 0);
        await new Promise((res) => setTimeout(res, 100));
      } catch {
        alive = false;
        break;
      }
    }
    assert.equal(alive, false, 'timed-out child must be killed, not orphaned');
  } finally {
    process.env.PATH = oldPath;
    if (oldPid === undefined) delete process.env.VC_PIDFILE;
    else process.env.VC_PIDFILE = oldPid;
  }
});

// ---------------------------------------------------------------------------
// item 193: Allow header includes HEAD whenever GET is allowed
// ---------------------------------------------------------------------------
test('API Allow header advertises HEAD alongside GET (item 193)', async () => {
  const server = await startServer();
  try {
    const opt = await api(server, 'OPTIONS', '/api/state');
    assert.equal(opt.status, 204);
    const allow = (opt.headers.get('allow') || '').split(',').map((s) => s.trim());
    assert.ok(allow.includes('GET'), `Allow should list GET: ${allow.join(', ')}`);
    assert.ok(allow.includes('HEAD'), `Allow should list HEAD: ${allow.join(', ')}`);
    assert.ok(allow.includes('OPTIONS'));

    const wrong = await api(server, 'POST', '/api/state');
    assert.equal(wrong.status, 405);
    assert.equal(wrong.headers.get('allow'), opt.headers.get('allow'), '405 and 204 advertise the same Allow list');
  } finally {
    await server.stop();
  }
});

// ---------------------------------------------------------------------------
// item 194: a fresh process must not gc on its very first gate job
// ---------------------------------------------------------------------------
test('maybeRunGc skips a fresh process before minJobs is reached (item 194)', async () => {
  const r = await maybeRunGc({ minJobs: 10 });
  assert.equal(r.ok, false);
  assert.equal(r.skipped, true, 'fresh process with 0 jobs must skip gc');
});

// ---------------------------------------------------------------------------
// item 195: NFC/NFD spellings of the same name sanitise identically
// ---------------------------------------------------------------------------
test('sanitizeName normalises Unicode to NFC (item 195)', () => {
  const nfc = 'Jos\u00e9';
  const nfd = 'Jose\u0301';
  assert.notEqual(nfc, nfd);
  assert.equal(sanitizeName(nfc), sanitizeName(nfd));
  assert.equal(sanitizeName(nfd), nfc);
});

// ---------------------------------------------------------------------------
// item 196: Accept-Encoding gzip;q=0 means no gzip
// ---------------------------------------------------------------------------
test('acceptsGzip respects q=0 and wildcard precedence (item 196)', () => {
  const req = (ae) => ({ headers: { 'accept-encoding': ae } });
  assert.equal(acceptsGzip(req('gzip;q=0')), false);
  assert.equal(acceptsGzip(req('gzip; q=0.000')), false);
  assert.equal(acceptsGzip(req('gzip;q=0, deflate')), false);
  assert.equal(acceptsGzip(req('gzip;q=0, *;q=1')), false, 'explicit gzip;q=0 overrides *');
  assert.equal(acceptsGzip(req('gzip, deflate, br')), true);
  assert.equal(acceptsGzip(req('gzip;q=0.5')), true);
  assert.equal(acceptsGzip(req('*')), true);
  assert.equal(acceptsGzip(req('*;q=0')), false);
  assert.equal(acceptsGzip(req('deflate, br')), false);
  assert.equal(acceptsGzip({ headers: {} }), false);
  assert.equal(acceptsGzip(null), false);
});
