// Shared helpers for VibeClass integration tests (not a test file itself).
// Each test spawns its own server child process with a fresh temp data dir and a
// free ephemeral port, so tests are self-contained and never touch data/ or port 4321.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Every server child spawned here is tracked so a hard process exit (an assertion throw,
// a runner kill, an uncaught error) still takes the server and its gate children down.
// Leaked server children are also what makes `node --test test/` hang after the last test:
// the child's stdout/stderr pipes are open handles in this process, so the event loop
// never drains. We therefore unref the child and its pipes, and register one exit hook.
const liveChildren = new Set();
let exitHookInstalled = false;
function ensureExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => {
    for (const child of liveChildren) {
      try {
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        /* ignore */
      }
    }
  });
}

/**
 * Spawn `node server/index.js` against a fresh temp data dir on a free port with
 * LLM_DISABLED=1 and TEACHER_PIN=1234. Resolves once /api/health responds.
 */
export async function startServer({ extraEnv = {}, timeoutMs = 45000 } = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vibeclass-test-'));
  const dataDir = path.join(tmpRoot, 'data');
  let port = await getFreePort();
  if (port === 4321) port = await getFreePort();

  const env = {
    ...process.env,
    VC_DATA_DIR: dataDir,
    PORT: String(port),
    HOST: '127.0.0.1',
    LLM_DISABLED: '1',
    LLM_BASE_URL: '',
    LLM_API_KEY: '',
    LLM_FAST_BASE_URL: '',
    LLM_FAST_API_KEY: '',
    TEACHER_PIN: '1234',
    PENDING_AI_ACTION_DELAY_MS: '0',
    NO_COLOR: '1',
    ...extraEnv,
  };
  // When the suite runs under `node --test`, the runner exports NODE_TEST_CONTEXT to test
  // files. If it leaks into the server child, every `node --test` the gate spawns inside
  // the gate thinks it is a nested test file and silently skips all test files ("tests
  // passed" with nothing run). Start the server with a clean test-runner environment.
  delete env.NODE_TEST_CONTEXT;

  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let logs = '';
  const capture = (d) => {
    logs += d.toString('utf8');
    if (logs.length > 50000) logs = logs.slice(-50000);
  };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);

  // Unref the child + its pipes so a server that outlives its test can never pin the
  // test process's event loop (the stop() hook normally kills it first; this is the safety net).
  ensureExitHook();
  liveChildren.add(child);
  child.unref();
  if (typeof child.stdout.unref === 'function') child.stdout.unref();
  if (typeof child.stderr.unref === 'function') child.stderr.unref();

  let exited = false;
  let exitInfo = null;
  child.on('exit', (code, signal) => {
    exited = true;
    exitInfo = { code, signal };
    liveChildren.delete(child);
  });

  const base = `http://127.0.0.1:${port}`;
  const started = Date.now();
  let ready = false;
  while (Date.now() - started < timeoutMs) {
    if (exited) {
      cleanupDir(tmpRoot);
      throw new Error(`server exited before becoming ready (${JSON.stringify(exitInfo)}):\n${logs}`);
    }
    try {
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      /* not up yet */
    }
    await sleep(150);
  }
  if (!ready) {
    await stop();
    throw new Error(`server did not become ready within ${timeoutMs}ms on ${base}:\n${logs}`);
  }

  async function stop() {
    if (!exited && child.pid) {
      try {
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } else {
          child.kill('SIGTERM');
        }
      } catch {
        /* ignore */
      }
      const until = Date.now() + 5000;
      while (!exited && Date.now() < until) await sleep(50);
      if (!exited) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }
    }
    liveChildren.delete(child);
    cleanupDir(tmpRoot);
  }

  return {
    base,
    port,
    tmpRoot,
    dataDir,
    child,
    logs: () => logs,
    stop,
  };
}

function cleanupDir(dir) {
  for (let i = 0; i < 5; i += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      /* Windows file locks (git children) can linger briefly */
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}

/** JSON API request helper. */
export async function api(server, method, pathname, { token, teacher, body, headers = {}, timeoutMs = 15000 } = {}) {
  // Never reuse keep-alive sockets: the server closes idle connections after 5s while
  // undici keeps them ~4s, and reusing a half-closed socket surfaces as a spurious
  // "ECONNRESET" on the next POST (seen on the claim right after a long poll loop).
  const h = { accept: 'application/json', connection: 'close', ...headers };
  if (token) h['x-student-token'] = token;
  if (teacher) h['x-teacher-token'] = teacher;
  let payload;
  if (body !== undefined) {
    h['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let res;
  const maxAttempts = method === 'GET' ? 4 : 1;
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      res = await fetch(new URL(pathname, `${server.base}/`), {
        method,
        headers: h,
        body: payload,
        signal: AbortSignal.timeout(timeoutMs),
      });
      break;
    } catch (err) {
      const reason = err?.cause ? `${err.cause.code || ''} ${err.cause.message || err.cause}`.trim() : err?.message || err;
      // Windows/undici can reset a pooled keep-alive socket; retry idempotent GETs briefly.
      if (method === 'GET' && attempt < maxAttempts && !/TIMEOUT|ABORT/i.test(reason)) {
        await new Promise((r) => setTimeout(r, 150 * attempt));
        continue;
      }
      throw new Error(`API ${method} ${pathname} failed after ${attempt} attempt(s): ${reason} (server exitCode=${server.child?.exitCode})\n--- server log tail ---\n${server.logs ? server.logs().slice(-3000) : ''}`);
    }
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: res.status, ok: res.ok, headers: res.headers, text, data };
}

/** Run git with credential helpers disabled (never pop a GUI prompt). */
export function git(cwd, args, { allowFail = false, timeoutMs = 90000 } = {}) {
  const r = spawnSync('git', ['-c', 'credential.helper=', ...args], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const stdout = String(r.stdout || '').trim();
  const stderr = String(r.stderr || '').trim();
  const result = {
    ok: r.status === 0 && !r.error,
    status: r.status,
    stdout,
    stderr,
    error: r.error || null,
    output: `${stdout}\n${stderr}`.trim(),
  };
  if (!result.ok && !allowFail) {
    throw new Error(`git ${args.join(' ')} failed (status=${r.status}${r.error ? `, ${r.error.message}` : ''}):\n${stdout}\n${stderr}`);
  }
  return result;
}

/** Run `node <args...>` in cwd (e.g. vibe.mjs CLI or build/test scripts). */
export function runNode(cwd, args, { timeoutMs = 180000, env = {} } = {}) {
  const r = spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    env: { ...process.env, NO_COLOR: '1', ...env },
  });
  const stdout = String(r.stdout || '');
  const stderr = String(r.stderr || '');
  return {
    ok: r.status === 0 && !r.error,
    status: r.status,
    stdout,
    stderr,
    error: r.error || null,
    output: `${stdout}\n${stderr}`.trim(),
  };
}

/** Poll `fn` until it returns truthy or the timeout elapses. */
export async function waitFor(fn, { timeoutMs = 90000, intervalMs = 400, label = 'condition' } = {}) {
  const until = Date.now() + timeoutMs;
  let last;
  while (Date.now() < until) {
    last = await fn();
    if (last) return last;
    await sleep(intervalMs);
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
}

/** Build a student clone URL from join details (same shape as the dashboard clone URL). */
export function cloneUrlFor(server, studentId, token) {
  return `http://${studentId}:${token}@127.0.0.1:${server.port}/git/class.git`;
}
