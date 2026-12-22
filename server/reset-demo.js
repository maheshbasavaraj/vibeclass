// VibeClass — reset the runtime data directory to a clean demo state.
// Usage: node server/reset-demo.js --force   (or: npm run reset-demo)
// Refuses to run while a server is listening on CONFIG.port, and without --force.
// Honours VC_DATA_DIR: `VC_DATA_DIR=/tmp/vc node server/reset-demo.js --force`.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { CONFIG } from './config.js';

function isListening(port, host = '127.0.0.1', timeoutMs = 600) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host });
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(val);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

const force = process.argv.includes('--force') || process.argv.includes('-f');
const dataDir = CONFIG.dataDir;

const targets = [
  'state.json',
  'queue.json',
  'pin.txt',
  'server.log',
  'git',
  'live',
  'work',
];

async function main() {
  const exists = fs.existsSync(dataDir);
  const present = exists
    ? fs.readdirSync(dataDir).filter((name) => {
        if (targets.includes(name)) return true;
        if (/^state\.json(\.|$)/.test(name)) return true; // .bak1..3, .bad.<ts>, .tmp
        // Rotated logs, queue writer leftovers and other scratch files (*.tmp / *.bak).
        return /^queue\.json\./.test(name) || /^server\.log\./.test(name) || /\.(tmp|bak)$/i.test(name);
      })
    : [];

  if (!force) {
    console.log(`VibeClass data directory: ${dataDir}`);
    console.log(present.length ? `Would remove: ${present.join(', ')}` : 'Nothing to remove (already clean).');
    console.log('Re-run with --force (or `npm run reset-demo`) to actually reset.');
    return;
  }

  const live = await isListening(CONFIG.port);
  if (live) {
    console.error(`Refusing to reset: something is listening on port ${CONFIG.port}.`);
    console.error('Stop the VibeClass server first (graceful shutdown flushes state), then re-run.');
    process.exitCode = 1;
    return;
  }

  for (const name of present) {
    const full = path.join(dataDir, name);
    try {
      await fsp.rm(full, { recursive: true, force: true });
    } catch (err) {
      console.error(`Could not remove ${full}: ${err && err.message ? err.message : err}`);
      process.exitCode = 1;
      return;
    }
  }
  console.log(`Reset ${dataDir} (${present.length} item${present.length === 1 ? '' : 's'} removed).`);
  console.log('Next start generates fresh state and a new teacher PIN (printed once, saved to data/pin.txt).');
}

main().catch((err) => {
  console.error('reset-demo failed:', err && err.message ? err.message : err);
  process.exit(1);
});
