// VibeClass — structured, secret-free request/event logging.
// Every line goes to stdout (which may be redirected to server.log) and to <dataDir>/server.log.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { CONFIG } from './config.js';

const MAX_LOG_BYTES = 5 * 1024 * 1024;
let fileDisabled = false;

function logFilePath() {
  return path.join(CONFIG.dataDir, 'server.log');
}

/** Strip query strings (they can carry ?token=) and control chars; cap length. */
export function safePath(url) {
  const raw = String(url == null ? '' : url);
  const noQuery = raw.split('?')[0].split('#')[0];
  return noQuery.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200) || '/';
}

function appendLine(line) {
  if (fileDisabled) return;
  try {
    const f = logFilePath();
    let size = 0;
    try {
      size = fs.statSync(f).size;
    } catch {
      size = 0;
    }
    if (size >= MAX_LOG_BYTES) return;
    fsp.appendFile(f, `${line}\n`, 'utf8').catch(() => {});
  } catch {
    fileDisabled = true;
  }
}

export function logEvent(level, msg) {
  const line = `${new Date().toISOString()} [${String(level || 'info').toUpperCase()}] ${String(msg == null ? '' : msg).replace(/[\r\n]+/g, ' ').slice(0, 600)}`;
  try {
    console.log(line);
  } catch {}
  appendLine(line);
}

/** Structured access log: method, path (no query → no tokens), status, ms. */
export function logRequest(method, url, status, ms) {
  const line = `${new Date().toISOString()} ${String(method || 'GET').toUpperCase()} ${safePath(url)} ${Number(status) || 0} ${(Number(ms) || 0).toFixed(1)}ms`;
  try {
    console.log(line);
  } catch {}
  appendLine(line);
}
