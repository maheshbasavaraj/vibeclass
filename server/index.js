// VibeClass — server entry point. Run with: node server/index.js
// Boots store → git repo → merge queue (lazy) → sprint ticker → HTTP listener,
// logs per-step boot timings, traps stray errors, and shuts down cleanly.
import http from 'node:http';
import express from 'express';
import { CONFIG } from './config.js';
import { initStore, getState, flushState } from './state.js';
import { initRepo } from './git-server.js';
import { attachWs, closeWs } from './events.js';
import { createRoutes } from './routes.js';
import { initSprints, stopSprints } from './sprints.js';
import { logEvent, flushLogs } from './logger.js';

// --- Global crash containment (item 13): log the problem and keep serving. ---
process.on('uncaughtException', (err) => {
  try {
    logEvent('error', `uncaughtException: ${err && err.stack ? err.stack : err}`);
  } catch {}
});
process.on('unhandledRejection', (reason) => {
  try {
    const msg = reason && reason.stack ? reason.stack : reason;
    logEvent('error', `unhandledRejection: ${msg}`);
  } catch {}
});

const app = express();
app.disable('x-powered-by');
app.set('etag', false);
app.use(createRoutes());

const server = http.createServer(app);
attachWs(server);

/** Run one boot step and log its duration (item 100). */
async function timed(label, fn) {
  const t0 = process.hrtime.bigint();
  try {
    const out = await fn();
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    logEvent('info', `boot: ${label} ${ms.toFixed(1)}ms`);
    return out;
  } catch (err) {
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    logEvent('error', `boot: ${label} failed after ${ms.toFixed(1)}ms: ${err && err.message ? err.message : err}`);
    throw err;
  }
}

async function boot() {
  const bootT0 = process.hrtime.bigint();
  await timed('initStore', () => initStore());
  await timed('initRepo', () => initRepo());

  // The gate pipeline (merge-queue + agents) is loaded lazily — only needed once a push lands.
  await timed('initMergeQueue', async () => {
    try {
      const mq = await import('./merge-queue.js');
      if (typeof mq.initMergeQueue === 'function') await mq.initMergeQueue();
    } catch (err) {
      logEvent('warn', `merge queue not initialized: ${err && err.message ? err.message : err}`);
    }
  });

  await timed('initSprints', async () => initSprints());

  await timed('listen', () =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(CONFIG.port, CONFIG.host, resolve);
    })
  );

  let session = {};
  try {
    session = getState().session || {};
  } catch {}
  const pin = session.teacherPin || '';
  const generated = session._pinGenerated === true || session._pinSource === 'generated';
  console.log(`VibeClass running at http://localhost:${CONFIG.port}`);
  if (generated && pin) {
    // Printed exactly once, on the run that generated it (item 87 / secret hygiene).
    console.log(`Teacher PIN: ${pin}  (generated on first run — saved to data/pin.txt, printed once)`);
  } else if (session._pinSource === 'env') {
    console.log('Teacher PIN: set via TEACHER_PIN environment variable (not printed)');
  } else {
    console.log('Teacher PIN: unchanged — see data/pin.txt or TEACHER_PIN (not printed again)');
  }
  logEvent(
    'info',
    `VibeClass ready on ${CONFIG.host}:${CONFIG.port} in ${(Number(process.hrtime.bigint() - bootT0) / 1e6).toFixed(0)}ms (data: ${CONFIG.dataDir})`
  );
}

// --- Graceful shutdown (item 12): stop timers, flush state, exit 0. ---
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    logEvent('info', `shutdown: ${signal} received — stopping timers and flushing state`);
  } catch {}
  try {
    stopSprints();
  } catch {}
  try {
    closeWs();
  } catch {}
  try {
    server.close();
  } catch {}
  // Never hang forever on a stuck keep-alive socket — or on a log append that never lands.
  const deadline = setTimeout(() => {
    try {
      process.exit(0);
    } catch {}
  }, 4000);
  try {
    await flushState();
  } catch {}
  try {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  } catch {}
  try {
    logEvent('info', 'shutdown: complete');
    // Keep the hard deadline armed across flushLogs(): a stalled log write must not make
    // shutdown hang forever now that the timer used to be cleared before flushing (item 221).
    await flushLogs();
  } catch {}
  try {
    clearTimeout(deadline);
  } catch {}
  try {
    process.exit(0);
  } catch {}
}

for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
  process.on(sig, () => {
    shutdown(sig).catch(() => {
      try {
        process.exit(0);
      } catch {}
    });
  });
}

boot().catch((err) => {
  console.error('Failed to start VibeClass:', err && err.stack ? err.stack : err);
  process.exit(1);
});
