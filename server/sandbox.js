// server/sandbox.js — git worktree + command runner used by the gate pipeline.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from './config.js';

const MAX_STREAM = 200000; // keep at most the last ~200KB of each stream

/** Persistent queue worktree path: <dataDir>/work/queue */
export function getQueueDir() {
  return path.join(CONFIG.dataDir, 'work', 'queue');
}

/**
 * Run a command with an args array (never a shell string).
 * Never rejects; resolves { ok, code, stdout, stderr, ms } (+ timedOut/error when relevant).
 */
export function runCmd(cmd, args = [], opts = {}) {
  const { cwd, timeoutMs = 60000, env } = opts;
  return new Promise((resolve) => {
    const t0 = Date.now();
    let stdout = '';
    let stderr = '';
    let done = false;
    let timedOut = false;
    let timer = null;
    let child = null;

    const finish = (code, extra = {}) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve({
        ok: code === 0 && !timedOut && !extra.error,
        code: typeof code === 'number' ? code : -1,
        stdout,
        stderr,
        ms: Date.now() - t0,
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

    timer = setTimeout(() => {
      if (done) return;
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      if (process.platform === 'win32' && child.pid) {
        try {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } catch { /* ignore */ }
      }
      finish(-1, { timedOut: true, stderr: stderr + `\n[timeout after ${timeoutMs}ms]` });
    }, timeoutMs);

    child.stdout?.on('data', (d) => {
      stdout += d.toString();
      if (stdout.length > MAX_STREAM) stdout = stdout.slice(-MAX_STREAM);
    });
    child.stderr?.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > MAX_STREAM) stderr = stderr.slice(-MAX_STREAM);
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

async function setupQueue() {
  const dir = getQueueDir();
  const gitDir = path.join(dir, '.git');

  if (!fs.existsSync(gitDir)) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    const clone = await runCmd('git', ['clone', CONFIG.repoDir, dir], {
      cwd: path.dirname(dir),
      timeoutMs: 60000,
    });
    if (!clone.ok) {
      throw new Error(`queue clone failed: ${combined(clone, 500)}`);
    }
    // Identity + line-ending hygiene so `git merge` commits work in the worktree.
    await runCmd('git', ['config', 'user.name', 'VibeClass Gate'], { cwd: dir, timeoutMs: 10000 });
    await runCmd('git', ['config', 'user.email', 'gate@vibeclass.local'], { cwd: dir, timeoutMs: 10000 });
    await runCmd('git', ['config', 'core.autocrlf', 'false'], { cwd: dir, timeoutMs: 10000 });
  }

  const fetch = await runCmd('git', ['fetch', 'origin', '--prune'], { cwd: dir, timeoutMs: 60000 });
  if (!fetch.ok) throw new Error(`queue fetch failed: ${combined(fetch, 500)}`);

  const hasMain = await runCmd('git', ['rev-parse', '--verify', 'origin/main'], { cwd: dir, timeoutMs: 15000 });
  if (!hasMain.ok) throw new Error('origin/main not found in queue worktree');

  const reset = await runCmd('git', ['reset', '--hard', 'origin/main'], { cwd: dir, timeoutMs: 30000 });
  if (!reset.ok) throw new Error(`queue reset failed: ${combined(reset, 500)}`);

  await runCmd('git', ['clean', '-fd'], { cwd: dir, timeoutMs: 30000 });

  return dir;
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
  const args = files.length ? ['--test', ...files] : ['--test'];
  const r = await runCmd(process.execPath, args, { cwd: dir, timeoutMs });
  return { ok: r.ok, out: combined(r, 6000), ms: r.ms, timedOut: !!r.timedOut };
}

/** node --check on each .js/.mjs file (others skipped), in parallel. */
export async function syntaxCheck(dir, files = []) {
  const jsFiles = (files || [])
    .map((f) => String(f).replace(/\\/g, '/'))
    .filter((f) => /\.(?:js|mjs|cjs)$/i.test(f));
  if (jsFiles.length === 0) return { ok: true, out: '' };
  const results = await Promise.all(
    jsFiles.map(async (f) => {
      const r = await runCmd(process.execPath, ['--check', f], { cwd: dir, timeoutMs: 20000 });
      if (r.ok) return null;
      const msg = combined(r, 300).split('\n').slice(0, 3).join(' | ');
      return `${f}: ${msg}`;
    })
  );
  const failures = results.filter(Boolean);
  return { ok: failures.length === 0, out: failures.join('\n') };
}

/**
 * Diff of baseSha...sha (defaults origin/main...FETCH_HEAD).
 * Returns { files: [{path, added, deleted, status}], diff } with diff truncated to 20000 chars.
 */
export async function diffFiles(dir, baseSha = 'origin/main', sha = 'FETCH_HEAD') {
  const range = `${baseSha}...${sha}`;

  const ns = await runCmd('git', ['diff', '--name-status', range], { cwd: dir, timeoutMs: 30000 });
  const numstat = await runCmd('git', ['diff', '--numstat', range], { cwd: dir, timeoutMs: 30000 });
  const d = await runCmd('git', ['diff', '-U3', range], { cwd: dir, timeoutMs: 30000 });

  const counts = new Map();
  if (numstat.ok) {
    for (const line of numstat.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const added = parts[0] === '-' ? 0 : Number(parts[0]) || 0;
      const deleted = parts[1] === '-' ? 0 : Number(parts[1]) || 0;
      const p = parts.slice(2).join('\t').replace(/\{.*? => (.*?)\}/g, '$1').replace(/^.* => /, '');
      counts.set(p, { added, deleted });
    }
  }

  const files = [];
  if (ns.ok) {
    for (const line of ns.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      if (parts.length < 2) continue;
      const status = parts[0].trim()[0] || 'M';
      const p = parts[parts.length - 1].replace(/\\/g, '/');
      const c = counts.get(p) || counts.get(parts[1]) || { added: 0, deleted: 0 };
      files.push({ path: p, added: c.added, deleted: c.deleted, status });
    }
  }

  let diff = d.ok ? d.stdout : '';
  if (diff.length > 20000) diff = diff.slice(0, 20000) + '\n… [diff truncated]';

  return { files, diff };
}
