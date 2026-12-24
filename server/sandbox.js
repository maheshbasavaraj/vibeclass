// server/sandbox.js — git worktree + command runner used by the gate pipeline.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG, toGitPath } from './config.js';
import { registerChild, unregisterChild, killChild } from './gate/proc-registry.js';

const MAX_STREAM = 200000; // keep at most the last ~200KB of each stream
const DIFF_CAPTURE_CHARS = 40000; // hard cap on git diff output the gate will even read
const SYNTAX_CHECK_CONCURRENCY = 4; // max parallel `node --check` processes (item 205)

/** Persistent queue worktree path: <dataDir>/work/queue */
export function getQueueDir() {
  return path.join(CONFIG.dataDir, 'work', 'queue');
}

/**
 * Run a command with an args array (never a shell string).
 * Never rejects; resolves { ok, code, stdout, stderr, ms } (+ timedOut/error when relevant).
 */
export function runCmd(cmd, args = [], opts = {}) {
  const {
    cwd,
    timeoutMs = 60000,
    env,
    // Stream capture options: `keepStdout: 'head'` retains the first maxStream chars
    // (diffs must keep their beginning); 'tail' (default) keeps the last maxStream chars
    // (build/test logs fail at the end). `killOnLimit` stops the child once stdout is full.
    maxStream = MAX_STREAM,
    keepStdout = 'tail',
    killOnLimit = false,
  } = opts;
  return new Promise((resolve) => {
    const t0 = Date.now();
    let stdout = '';
    let stderr = '';
    let done = false;
    let timedOut = false;
    let truncated = false;
    let timer = null;
    let child = null;

    const finish = (code, extra = {}) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      if (child) unregisterChild(child);
      resolve({
        ok: code === 0 && !timedOut && !extra.error,
        code: typeof code === 'number' ? code : -1,
        stdout,
        stderr,
        ms: Date.now() - t0,
        ...(truncated ? { truncated: true } : {}),
        ...extra,
      });
    };

    try {
      child = spawn(cmd, args, {
        cwd,
        env: env ? { ...process.env, ...env } : process.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ ok: false, code: -1, stdout: '', stderr: String(e?.message || e), ms: Date.now() - t0, error: true });
      return;
    }
    registerChild(child, { label: `runCmd:${cmd}` });

    timer = setTimeout(() => {
      if (done) return;
      timedOut = true;
      killChild(child);
      finish(-1, { timedOut: true, stderr: stderr + `\n[timeout after ${timeoutMs}ms]` });
    }, timeoutMs);
    // The spawned child keeps the loop alive while it runs; an unref'd timeout must not
    // hold the process open by itself after shutdown (item 219).
    if (timer.unref) timer.unref();

    child.stdout?.on('data', (d) => {
      if (done) return;
      if (keepStdout === 'head' && truncated) return; // first part already full
      stdout += d.toString();
      if (stdout.length <= maxStream) return;
      truncated = true;
      if (keepStdout === 'head') {
        stdout = stdout.slice(0, maxStream);
        if (killOnLimit) {
          killChild(child);
          finish(-1, { truncated: true });
          return;
        }
      } else {
        stdout = stdout.slice(-maxStream);
      }
    });
    child.stderr?.on('data', (d) => {
      if (done) return;
      stderr += d.toString();
      if (stderr.length > maxStream) stderr = stderr.slice(-maxStream);
    });
    child.on('error', (e) => {
      finish(-1, { error: true, stderr: stderr + String(e?.message || e) });
    });
    child.on('close', (code) => finish(typeof code === 'number' ? code : -1));
  });
}

function combined(r, cap = 8000) {
  const out = [r.stdout, r.stderr].filter(Boolean).join('\n').trim();
  return out.length > cap ? out.slice(-cap) : out;
}

let setupChain = Promise.resolve();

async function cloneQueue(dir) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  const clone = await runCmd('git', ['clone', '--quiet', toGitPath(CONFIG.repoDir), toGitPath(dir)], {
    cwd: path.dirname(dir),
    timeoutMs: 60000,
  });
  if (!clone.ok) throw new Error(`queue clone failed: ${combined(clone, 500)}`);
  // Identity + line-ending hygiene so `git merge` commits work in the worktree.
  await runCmd('git', ['config', 'user.name', 'VibeClass Gate'], { cwd: dir, timeoutMs: 10000 });
  await runCmd('git', ['config', 'user.email', 'gate@vibeclass.local'], { cwd: dir, timeoutMs: 10000 });
  await runCmd('git', ['config', 'core.autocrlf', 'false'], { cwd: dir, timeoutMs: 10000 });
  await runCmd('git', ['config', 'core.quotepath', 'false'], { cwd: dir, timeoutMs: 10000 });
  await runCmd('git', ['config', 'protocol.version', '0'], { cwd: dir, timeoutMs: 10000 });
}

async function setupQueueOnce() {
  const dir = getQueueDir();
  const gitDir = path.join(dir, '.git');

  if (!fs.existsSync(gitDir)) {
    await cloneQueue(dir);
  }

  const fetch = await runCmd('git', ['fetch', 'origin', '--prune'], { cwd: dir, timeoutMs: 60000 });
  if (!fetch.ok) throw new Error(`queue fetch failed: ${combined(fetch, 500)}`);

  const hasMain = await runCmd('git', ['rev-parse', '--verify', 'origin/main'], { cwd: dir, timeoutMs: 15000 });
  if (!hasMain.ok) throw new Error('origin/main not found in queue worktree');

  const reset = await runCmd('git', ['reset', '--hard', 'origin/main'], { cwd: dir, timeoutMs: 30000 });
  if (!reset.ok) throw new Error(`queue reset failed: ${combined(reset, 500)}`);

  await runCmd('git', ['clean', '-fdx'], { cwd: dir, timeoutMs: 30000 });

  return dir;
}

async function setupQueue() {
  try {
    return await setupQueueOnce();
  } catch (first) {
    // The reused worktree may be corrupt (killed process, partial clone, moved repo):
    // rebuild it once from scratch before giving up.
    try {
      await cloneQueue(getQueueDir());
      return await setupQueueOnce();
    } catch {
      throw first;
    }
  }
}

/**
 * Ensure the persistent queue clone exists and is fresh at origin/main.
 * Serialized so concurrent callers never stomp on each other.
 */
export async function ensureQueueWorktree() {
  const run = setupChain.then(() => setupQueue());
  setupChain = run.catch(() => {});
  return run;
}

export const GATE_STEP_TIMEOUT_MS = 30000;

/** node scripts/build.mjs in dir, 30s timeout (child process tree is killed on timeout). */
export async function runBuild(dir, timeoutMs = GATE_STEP_TIMEOUT_MS) {
  const r = await runCmd(process.execPath, ['scripts/build.mjs'], { cwd: dir, timeoutMs });
  return { ok: r.ok, out: combined(r, 6000), ms: r.ms, timedOut: !!r.timedOut };
}

// Discover test files under <dir>/test (Node 24 on Windows does not accept a bare
// directory argument like `node --test test/`; explicit files work everywhere).
function collectTestFiles(dir) {
  const out = [];
  const walk = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(?:test|spec)\.[cm]?js$/i.test(e.name)) {
        out.push(path.relative(dir, p).replace(/\\/g, '/'));
      }
    }
  };
  walk(path.join(dir, 'test'));
  return out.sort();
}

/** node --test on test/ files in dir, 30s timeout (child process tree is killed on timeout). */
export async function runTests(dir, timeoutMs = GATE_STEP_TIMEOUT_MS) {
  const files = collectTestFiles(dir);
  // No test/ files: don't fall back to bare `node --test`, which would walk node_modules
  // and can blow the 30 s step timeout (item 176). Report "no tests found" as a pass.
  if (!files.length) return { ok: true, out: 'no tests found', ms: 0, timedOut: false };
  const r = await runCmd(process.execPath, ['--test', ...files], { cwd: dir, timeoutMs });
  return { ok: r.ok, out: combined(r, 6000), ms: r.ms, timedOut: !!r.timedOut };
}

/** node --check on each .js/.mjs file (others skipped), in parallel. */
export async function syntaxCheck(dir, files = []) {
  const jsFiles = (files || [])
    .map((f) => String(f).replace(/\\/g, '/'))
    .filter((f) => /\.(?:js|mjs|cjs)$/i.test(f));
  if (jsFiles.length === 0) return { ok: true, out: '' };
  // Bounded pool: a large diff must not spawn one `node --check` per file all at once
  // (200 files → 200 node processes). At most SYNTAX_CHECK_CONCURRENCY run concurrently.
  const results = new Array(jsFiles.length);
  let next = 0;
  const worker = async () => {
    while (next < jsFiles.length) {
      const i = next++;
      const f = jsFiles[i];
      const r = await runCmd(process.execPath, ['--check', f], { cwd: dir, timeoutMs: 20000 });
      if (!r.ok) {
        const msg = combined(r, 300).split('\n').slice(0, 3).join(' | ');
        results[i] = `${f}: ${msg}`;
      }
    }
  };
  const workers = Math.min(SYNTAX_CHECK_CONCURRENCY, jsFiles.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  const failures = results.filter(Boolean);
  return { ok: failures.length === 0, out: failures.join('\n') };
}

/**
 * Diff of baseSha...sha (defaults origin/main...FETCH_HEAD).
 * Returns { files: [{path, added, deleted, status}], diff } with diff truncated to 20000 chars.
 * Uses `--no-renames` + NUL-delimited output + core.quotepath=false so renames show up as
 * delete+add and unusual filenames are reported literally (scope checks must see real paths).
 */
export async function diffFiles(dir, baseSha = 'origin/main', sha = 'FETCH_HEAD') {
  const range = `${baseSha}...${sha}`;
  const gitOpts = { cwd: dir, timeoutMs: 30000 };

  const [ns, numstat, d] = await Promise.all([
    runCmd('git', ['-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-status', '-z', range], gitOpts),
    runCmd('git', ['-c', 'core.quotepath=false', 'diff', '--no-renames', '--numstat', '-z', range], gitOpts),
    runCmd(
      'git',
      ['-c', 'core.quotepath=false', 'diff', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', '-U3', range],
      { ...gitOpts, maxStream: DIFF_CAPTURE_CHARS, keepStdout: 'head', killOnLimit: true },
    ),
  ]);

  const counts = new Map();
  if (numstat.ok) {
    for (const entry of numstat.stdout.split('\0')) {
      if (!entry) continue;
      const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry);
      if (!m) continue;
      const added = m[1] === '-' ? 0 : Number(m[1]) || 0;
      const deleted = m[2] === '-' ? 0 : Number(m[2]) || 0;
      counts.set(m[3].replace(/\\/g, '/'), { added, deleted });
    }
  }

  const files = [];
  if (ns.ok) {
    const tokens = ns.stdout.split('\0');
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const statusRaw = tokens[i];
      const p = tokens[i + 1];
      if (!statusRaw || !p) continue;
      const status = statusRaw.trim()[0] || 'M';
      const norm = p.replace(/\\/g, '/');
      const c = counts.get(norm) || { added: 0, deleted: 0 };
      files.push({ path: norm, added: c.added, deleted: c.deleted, status });
    }
  }

  // Keep the *beginning* of the patch (the cap in runCmd stops git once 40k chars were
  // produced); previously runCmd kept the tail and the head could be lost before slicing.
  let diff = (d.ok || d.truncated) && d.stdout ? d.stdout : '';
  if (d.truncated || diff.length > 20000) diff = diff.slice(0, 20000) + '\n… [diff truncated]';

  return { files, diff };
}

// ---------------------------------------------------------------------------
// Periodic repository maintenance (git gc) — keeps class.git packed and small.
// ---------------------------------------------------------------------------
let gcInFlight = false;
let gcJobsSince = 0;
// Seed at module load (item 194): with 0, a fresh process ran gc on its very first
// gate job regardless of `minJobs`, because `now - 0 < minIntervalMs` is false.
let gcLastAt = Date.now();

/** Count one completed gate job; gc runs at most every `minJobs` jobs or `minIntervalMs`. */
export function noteGateJob() {
  gcJobsSince += 1;
}

export async function maybeRunGc({ force = false, minJobs = 10, minIntervalMs = 15 * 60 * 1000 } = {}) {
  if (gcInFlight) return { ok: false, skipped: true };
  const now = Date.now();
  if (!force && gcJobsSince < minJobs && now - gcLastAt < minIntervalMs) return { ok: false, skipped: true };
  gcInFlight = true;
  gcJobsSince = 0;
  gcLastAt = now;
  try {
    const r = await runCmd('git', ['--git-dir', toGitPath(CONFIG.repoDir), 'gc', '--quiet', '--prune=now'], {
      timeoutMs: 120000,
    });
    return { ok: r.ok, out: combined(r, 300), skipped: false };
  } catch (e) {
    return { ok: false, out: String(e?.message || e), skipped: false };
  } finally {
    gcInFlight = false;
  }
}
