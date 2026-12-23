// Wave 15 audit items (197-201):
//   197 events.js WebSocketServer caps inbound frames (maxPayload 64 KiB → close 1009)
//   198 git-server.js kills git http-backend when the client disconnects early
//   199 git-server.js answers 502 (not a truncated 200) when backend output exceeds 64 MB
//   200 git-server.js 405 advertises Allow: GET, POST
//   201 gate/pre-receive.mjs fails closed when totalBytes() cannot measure the push
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

// config.js reads VC_DATA_DIR at import time — point it at a scratch dir BEFORE any
// server module is loaded so initStore() never touches the real data/ directory.
const SCRATCH_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'vibeclass-wave15-data-'));
process.env.VC_DATA_DIR = SCRATCH_DATA;
test.after(() => {
  try {
    fs.rmSync(SCRATCH_DATA, { recursive: true, force: true });
  } catch {}
});
const { attachWs, closeWs } = await import('../server/events.js');
const { handleGit } = await import('../server/git-server.js');
const { getTeacherToken } = await import('../server/auth.js');
const { initStore } = await import('../server/state.js');
await initStore();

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
// item 197: oversized WS frame is rejected with close code 1009
// ---------------------------------------------------------------------------
test('WebSocket server rejects frames over 64 KiB with close 1009 (item 197)', { timeout: 20000 }, async () => {
  const server = http.createServer();
  attachWs(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const code = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=nope`);
      const timer = setTimeout(() => reject(new Error('ws did not close on oversized frame')), 8000);
      ws.on('open', () => {
        ws.send('x'.repeat(70 * 1024));
      });
      ws.on('close', (c) => {
        clearTimeout(timer);
        resolve(c);
      });
      ws.on('error', () => {});
    });
    assert.equal(code, 1009, 'oversized frame must close with 1009 (message too big)');
  } finally {
    closeWs();
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---------------------------------------------------------------------------
// Fake `git` backend harness for items 198/199: PATH points at a dir whose
// git.exe is a copy of node, and cwd holds an extensionless JS file named
// `http-backend` that node executes when git-server spawns `git http-backend`.
// ---------------------------------------------------------------------------
function fakeBackend(body) {
  const d = tmpDir('vibeclass-gitfake-');
  const bin = path.join(d, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const fakeExe = path.join(bin, 'git.exe');
  try {
    fs.linkSync(process.execPath, fakeExe);
  } catch {
    fs.copyFileSync(process.execPath, fakeExe);
  }
  fs.writeFileSync(path.join(d, 'http-backend'), `const fs=require('fs');\n${body}\n`, 'utf8');
  return d;
}

async function withFakeGit(backendBody, fn) {
  const d = fakeBackend(backendBody);
  const oldPath = process.env.PATH;
  const oldCwd = process.cwd();
  const oldPid = process.env.VC_FAKE_PIDFILE;
  const pidFile = path.join(d, 'backend.pid');
  process.env.PATH = `${path.join(d, 'bin')};${oldPath}`;
  process.env.VC_FAKE_PIDFILE = pidFile;
  process.chdir(d);
  const server = http.createServer((req, res) => handleGit(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const auth = `Basic ${Buffer.from(`teacher:${getTeacherToken()}`).toString('base64')}`;
  try {
    await fn({ base: `http://127.0.0.1:${port}`, auth, pidFile });
  } finally {
    process.chdir(oldCwd);
    process.env.PATH = oldPath;
    if (oldPid === undefined) delete process.env.VC_FAKE_PIDFILE;
    else process.env.VC_FAKE_PIDFILE = oldPid;
    await new Promise((resolve) => server.close(resolve));
    await new Promise((r) => setTimeout(r, 300));
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// item 198: client abort kills the running git backend
// ---------------------------------------------------------------------------
test('git backend is killed when the client disconnects early (item 198)', { timeout: 30000 }, async () => {
  const backendBody = `
    fs.writeFileSync(process.env.VC_FAKE_PIDFILE, String(process.pid));
    setTimeout(() => {}, 60000);
  `;
  await withFakeGit(backendBody, async ({ base, auth, pidFile }) => {
    const ac = new AbortController();
    const p = fetch(`${base}/git/class.git/git-receive-pack`, {
      method: 'POST',
      headers: { authorization: auth, 'content-type': 'application/x-git-receive-pack-request' },
      body: '0000',
      signal: ac.signal,
    }).catch(() => 'aborted');
    // Wait for the fake backend to start, then drop the connection.
    for (let i = 0; i < 100 && !fs.existsSync(pidFile); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(fs.existsSync(pidFile), 'fake git backend should have started');
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    ac.abort();
    await p;
    let alive = true;
    for (let i = 0; i < 40; i += 1) {
      if (!pidAlive(pid)) {
        alive = false;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(alive, false, 'backend process must be killed after client disconnect');
  });
});

// ---------------------------------------------------------------------------
// item 199: backend output over 64 MB → 502, not a truncated 200
// ---------------------------------------------------------------------------
test('oversized git backend output answers 502 instead of truncated 200 (item 199)', { timeout: 45000 }, async () => {
  const backendBody = `
    fs.writeFileSync(process.env.VC_FAKE_PIDFILE, String(process.pid));
    process.stdout.write('Content-Type: application/x-git-upload-pack-result\\r\\nStatus: 200 OK\\r\\n\\r\\n');
    const chunk = Buffer.alloc(1024 * 1024, 0x61);
    let sent = 0;
    (function pump() {
      while (sent < 70) {
        sent += 1;
        if (!process.stdout.write(chunk)) {
          process.stdout.once('drain', pump);
          return;
        }
      }
    })();
    setTimeout(() => {}, 60000);
  `;
  await withFakeGit(backendBody, async ({ base, auth, pidFile }) => {
    const res = await fetch(`${base}/git/class.git/info/refs?service=git-upload-pack`, {
      headers: { authorization: auth },
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    assert.equal(res.status, 502, `expected 502, got ${res.status}: ${text.slice(0, 120)}`);
    assert.match(text, /too large/i);
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      let alive = true;
      for (let i = 0; i < 30; i += 1) {
        if (!pidAlive(pid)) {
          alive = false;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(alive, false, 'oversized backend must be killed');
    }
  });
});

// ---------------------------------------------------------------------------
// item 200: git 405 advertises Allow: GET, POST
// ---------------------------------------------------------------------------
test('git endpoint 405 includes Allow: GET, POST (item 200)', { timeout: 20000 }, async () => {
  await withFakeGit('setTimeout(() => {}, 1000);', async ({ base, auth }) => {
    const res = await fetch(`${base}/git/class.git/info/refs?service=git-upload-pack`, {
      method: 'PUT',
      headers: { authorization: auth },
      body: 'x',
      signal: AbortSignal.timeout(10000),
    });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'GET, POST');
  });
});

// ---------------------------------------------------------------------------
// item 201: pre-receive fails closed when ls-tree -l cannot measure the push
// ---------------------------------------------------------------------------
test('pre-receive rejects a push it cannot measure instead of treating it as 0 bytes (item 201)', { timeout: 60000 }, async () => {
  const { spawnSync } = await import('node:child_process');
  const d = tmpDir('vibeclass-prerecv-201-');
  const repo = path.join(d, 'repo.git');
  const work = path.join(d, 'work');
  const g = (cwd, args) => spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  g(d, ['init', '--bare', '-b', 'main', repo]);
  g(d, ['init', '-b', 'main', work]);
  fs.writeFileSync(path.join(work, 'a.txt'), 'hello\n');
  g(work, ['-c', 'user.name=T', '-c', 'user.email=t@l', 'add', '-A']);
  g(work, ['-c', 'user.name=T', '-c', 'user.email=t@l', 'commit', '-m', 'init']);
  g(work, ['remote', 'add', 'origin', repo]);
  g(work, ['push', 'origin', 'main']);
  const newrev = g(work, ['rev-parse', 'HEAD']).stdout.trim();
  const oldrev = '0000000000000000000000000000000000000000';

  // Fake `git` on PATH: git.exe is a copy of node, and a JS file named `ls-tree` sits in
  // the repo cwd. `ls-tree -r --name-only` answers a.txt (changedFiles succeeds) while
  // `ls-tree -r -l` exits 1, so totalBytes() cannot measure the push. Other git calls fail.
  const bin = path.join(d, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const fakeExe = path.join(bin, 'git.exe');
  try {
    fs.linkSync(process.execPath, fakeExe);
  } catch {
    fs.copyFileSync(process.execPath, fakeExe);
  }
  fs.writeFileSync(
    path.join(repo, 'ls-tree'),
    `const a = process.argv.slice(2);\nif (a.includes('-l')) process.exit(1);\nprocess.stdout.write('a.txt\\0');\n`,
    'utf8',
  );
  const script = path.resolve('server', 'gate', 'pre-receive.mjs');
  const env = { ...process.env, PATH: `${bin};${process.env.PATH}`, VC_DATA_DIR: path.join(d, 'data'), GIT_DIR: repo };
  const r = spawnSync(process.execPath, [script], {
    cwd: repo,
    input: `${oldrev} ${newrev} refs/heads/task-1-demo\n`,
    encoding: 'utf8',
    windowsHide: true,
    env,
  });
  assert.notEqual(r.status, 0, `push should be rejected (stdout=${r.stdout} stderr=${r.stderr})`);
  assert.match(r.stderr, /could not measure|ls-tree failed/i);
});
