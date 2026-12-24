// Wave 18 audit items (212-216):
//   212 events.js closeWs() resets lastStateSig / lastFlushAt so a re-attach flushes immediately
//   213 state.js readStateFile() does not quarantine a state.json it could not read (retries, then fails)
//   214 logger.js caps pendingWrites so a stalled disk cannot grow memory without bound
//   215 auth.js uniqueStudentName() never returns a colliding base name after numbered attempts run out
//   216 routes.js /live mount logs live_route_failed instead of swallowing serveLive failures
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
  const dir = tmpDir(`vibeclass-w18-${name}-`);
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
// item 212: re-attach flushes the first snapshot even when it is unchanged
// ---------------------------------------------------------------------------
test('closeWs() resets lastStateSig/lastFlushAt so a re-attach gets its first snapshot (item 212)', () => {
  runProbe('212', `
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(path.join(process.env.VC_ROOT, 'package.json'));
const { WebSocket } = require('ws');
const ev = await import(${JSON.stringify(modUrl('server/events.js'))});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connect() {
  const server = http.createServer((req, res) => res.end('ok'));
  ev.attachWs(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const client = new WebSocket('ws://127.0.0.1:' + server.address().port + '/ws');
  const msgs = [];
  client.on('message', (d) => msgs.push(String(d)));
  client.on('error', () => {});
  await new Promise((res, rej) => { client.on('open', res); client.on('error', rej); });
  for (let i = 0; i < 40 && msgs.length === 0; i += 1) await sleep(50);
  assert.equal(msgs.length, 1, 'initial snapshot on connect');
  return { server, client, msgs };
}

const first = await connect();
ev.broadcastState();
for (let i = 0; i < 20 && first.msgs.length < 2; i += 1) await sleep(50);
assert.equal(first.msgs.length, 2, 'first instance flushed the state broadcast');
ev.closeWs();
first.client.terminate();
first.server.close();

// Re-attach in the same process: the snapshot is unchanged, but the new tab must get it.
const second = await connect();
ev.broadcastState();
for (let i = 0; i < 20 && second.msgs.length < 2; i += 1) await sleep(50);
assert.equal(second.msgs.length, 2, 're-attached socket receives the first broadcast even when unchanged');
assert.match(second.msgs[1], /"type":"state"/);
ev.closeWs();
second.client.terminate();
second.server.close();
console.log('PROBE_212_OK');
`);
});

// ---------------------------------------------------------------------------
// item 213: unreadable state.json is retried, not quarantined
// ---------------------------------------------------------------------------
test('a transiently locked state.json is retried and loaded, not quarantined (item 213)', () => {
  runProbe('213a', `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
const dataDir = process.env.VC_DATA_DIR;
fs.mkdirSync(dataDir, { recursive: true });
const stateFile = path.join(dataDir, 'state.json');
fs.writeFileSync(stateFile, JSON.stringify({ session: { teacherPin: '111111' }, students: { tokA: { id: 's1', name: 'KeepMe', color: '#ff7a1a' } } }));
fs.writeFileSync(stateFile + '.bak1', JSON.stringify({ session: { teacherPin: '999999' }, students: { tokB: { id: 's1', name: 'OldBackup', color: '#ff7a1a' } } }));

const realRead = fsp.readFile.bind(fsp);
let failsLeft = 3;
fsp.readFile = async (file, ...rest) => {
  if (String(file).endsWith('state.json') && failsLeft > 0) {
    failsLeft -= 1;
    const e = new Error('resource busy'); e.code = 'EBUSY'; throw e;
  }
  return realRead(file, ...rest);
};

const { initStore, getState } = await import(${JSON.stringify(modUrl('server/state.js'))});
await initStore();
const st = getState();
const names = Object.values(st.students).map((s) => s.name);
assert.deepEqual(names, ['KeepMe'], 'loaded the real state.json, not the older backup');
const bad = fs.readdirSync(dataDir).filter((f) => f.includes('.bad.'));
assert.equal(bad.length, 0, 'state.json was not quarantined');
console.log('PROBE_213a_OK');
`);
});

test('a persistently unreadable state.json fails boot instead of renaming the file (item 213)', () => {
  runProbe('213b', `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
const dataDir = process.env.VC_DATA_DIR;
fs.mkdirSync(dataDir, { recursive: true });
const stateFile = path.join(dataDir, 'state.json');
const original = JSON.stringify({ session: { teacherPin: '111111' }, students: {} });
fs.writeFileSync(stateFile, original);

const realRead = fsp.readFile.bind(fsp);
fsp.readFile = async (file, ...rest) => {
  if (String(file).endsWith('state.json')) {
    const e = new Error('permission denied'); e.code = 'EACCES'; throw e;
  }
  return realRead(file, ...rest);
};

const { initStore } = await import(${JSON.stringify(modUrl('server/state.js'))});
let err = null;
try { await initStore(); } catch (e) { err = e; }
assert.ok(err, 'initStore rejects on an unreadable state.json');
assert.equal(err.code, 'STATE_READ_FAILED');
assert.equal(fs.readFileSync(stateFile, 'utf8'), original, 'state.json left untouched');
const bad = fs.readdirSync(dataDir).filter((f) => f.includes('.bad.'));
assert.equal(bad.length, 0, 'no quarantine file was created');
console.log('PROBE_213b_OK');
`);
});

// ---------------------------------------------------------------------------
// item 214: pendingWrites is bounded
// ---------------------------------------------------------------------------
test('logger caps in-flight log appends and warns once when the disk stalls (item 214)', () => {
  runProbe('214', `
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
let appends = 0;
fsp.appendFile = () => { appends += 1; return new Promise(() => {}); };
let stderr = '';
process.stderr.write = (chunk) => { stderr += String(chunk); return true; };

const { logEvent } = await import(${JSON.stringify(modUrl('server/logger.js'))});
for (let i = 0; i < 8; i += 1) logEvent('info', 'line ' + i);
assert.equal(appends, 3, 'only the cap (3) of appends is in flight');
const warns = stderr.split('log writes pending').length - 1;
assert.equal(warns, 1, 'one warning, not one per dropped line');
process.stdout.write('PROBE_214_OK\\n');
`, { VC_LOG_MAX_PENDING: '3' });
});

// ---------------------------------------------------------------------------
// item 215: uniqueStudentName never returns a colliding fallback
// ---------------------------------------------------------------------------
test('uniqueStudentName falls back to a random tag, never the taken base (item 215)', async () => {
  const { uniqueStudentName, NAME_MAX } = await import('../server/auth.js');
  const taken = ['Ada'];
  for (let n = 2; n < 10000; n += 1) taken.push(`Ada ${n}`);
  const set = new Set(taken.map((s) => s.toLowerCase()));
  const name = uniqueStudentName(taken, 'Ada');
  assert.notEqual(name, 'Ada');
  assert.equal(set.has(name.toLowerCase()), false, `generated name ${name} is not already taken`);
  assert.ok(name.length <= NAME_MAX, 'within the name cap');
  assert.match(name, /Ada #/, 'random-tagged fallback');
});

// ---------------------------------------------------------------------------
// item 216: /live failures are logged
// ---------------------------------------------------------------------------
test('handleLiveFailure logs live_route_failed and answers 404 (item 216)', () => {
  runProbe('216', `
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
fs.mkdirSync(process.env.VC_DATA_DIR, { recursive: true });
const { handleLiveFailure } = await import(${JSON.stringify(modUrl('server/routes.js'))});
const res = {
  headersSent: false, statusCode: 0, ct: '', body: '',
  status(c) { this.statusCode = c; return this; },
  type(t) { this.ct = t; return this; },
  send(b) { this.body = b; return this; },
};
handleLiveFailure(new Error('boom'), res);
assert.equal(res.statusCode, 404);
assert.match(res.ct, /text\\/plain/);
assert.equal(res.body, 'Live preview is not available yet');

const { flushLogs } = await import(${JSON.stringify(modUrl('server/logger.js'))});
await flushLogs();
const log = fs.readFileSync(path.join(process.env.VC_DATA_DIR, 'server.log'), 'utf8');
assert.match(log, /live_route_failed boom/);
console.log('PROBE_216_OK');
`);
});
