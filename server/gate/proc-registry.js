// server/gate/proc-registry.js — process-wide registry of live child processes.
// Every long-running child spawned by the gate/git layer (git commands, build/test/node
// children, git http-backend) registers here so:
//   - a timeout can kill the whole child tree through one helper, and
//   - server shutdown (process 'exit') kills any stragglers instead of leaving
//     orphaned git/node processes that keep holding repo/worktree locks on Windows.
import { spawnSync } from 'node:child_process';

const live = new Map(); // pid -> { child, label, createdAt }

/** Register a spawned child process so it is killed if the server exits. */
export function registerChild(child, { label = '' } = {}) {
  if (!child || !child.pid) return child;
  live.set(child.pid, { child, label, createdAt: Date.now() });
  const drop = () => live.delete(child.pid);
  child.once('exit', drop);
  child.once('error', drop);
  return child;
}

/** Remove a child from the registry (it exited or was already reaped). */
export function unregisterChild(client) {
  const pid = typeof client === 'number' ? client : client && client.pid;
  if (pid) live.delete(pid);
}

function killTreeSync(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 4000,
      });
      return;
    } catch {
      /* fall through to process.kill */
    }
    try { process.kill(pid); } catch { /* ignore */ }
    return;
  }
  // POSIX: try the process group first (works when the child leads a group), then the pid.
  try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
  try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
}

/** Kill one child (and its tree on Windows). Safe to call repeatedly. */
export function killChild(client) {
  const child = client && typeof client === 'object' ? client : null;
  const pid = child ? child.pid : typeof client === 'number' ? client : null;
  if (!pid) return false;
  const it = live.get(pid);
  live.delete(pid);
  const handle = it?.child || child;
  try { if (handle && typeof handle.kill === 'function') handle.kill('SIGKILL'); } catch { /* ignore */ }
  killTreeSync(pid);
  return true;
}

/** Kill every registered child process. Used on shutdown; synchronous by design. */
export function killAllChildren() {
  const pids = [...live.keys()];
  for (const pid of pids) {
    const it = live.get(pid);
    live.delete(pid);
    try { if (it?.child && typeof it.child.kill === 'function') it.child.kill('SIGKILL'); } catch { /* ignore */ }
    killTreeSync(pid);
  }
  return pids.length;
}

/** Diagnostics: pids currently tracked. */
export function activeChildPids() {
  return [...live.keys()];
}

// Last-resort cleanup: when the server process exits for any reason (graceful
// SIGINT/SIGTERM shutdown, fatal error, process.exit), synchronously kill whatever
// children are still alive. Registered once at module load.
if (!globalThis.__vibeclassProcRegistryHooked) {
  globalThis.__vibeclassProcRegistryHooked = true;
  process.once('exit', () => {
    try { killAllChildren(); } catch { /* ignore */ }
  });
}
