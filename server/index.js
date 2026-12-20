// VibeClass — server entry point. Run with: node server/index.js
import http from 'node:http';
import express from 'express';
import { CONFIG } from './config.js';
import { initStore, getState } from './state.js';
import { initRepo } from './git-server.js';
import { attachWs } from './events.js';
import { createRoutes } from './routes.js';
import { initSprints } from './sprints.js';

const app = express();
app.disable('x-powered-by');
app.set('etag', false);
app.use(createRoutes());

const server = http.createServer(app);
attachWs(server);

async function boot() {
  await initStore();
  await initRepo();

  try {
    const mq = await import('./merge-queue.js');
    if (typeof mq.initMergeQueue === 'function') mq.initMergeQueue();
  } catch (err) {
    console.warn('Merge queue not initialized:', err && err.message ? err.message : err);
  }

  initSprints();

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(CONFIG.port, CONFIG.host, resolve);
  });

  let pin = '1234';
  try {
    pin = getState().session.teacherPin;
  } catch {}
  console.log(`VibeClass running at http://localhost:${CONFIG.port}`);
  console.log(`Teacher PIN: ${pin}`);
}

boot().catch((err) => {
  console.error('Failed to start VibeClass:', err && err.stack ? err.stack : err);
  process.exit(1);
});
