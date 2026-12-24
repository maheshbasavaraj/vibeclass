// VibeClass — structured, secret-free request/event logging.
// Every line goes to stdout (which may be redirected to server.log) and to <dataDir>/server.log.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { CONFIG } from './config.js';

const MAX_LOG_BYTES = 5 * 1024 * 1024;
// After a rotation fails (e.g. server.log.1 locked on Windows), don't pay the sync
// stat + rm + rename on every single line — skip rotation attempts for 60 s (item 203).
const ROTATE_RETRY_MS = Number(process.env.VC_LOG_ROTATE_RETRY_MS) > 0 ? Number(process.env.VC_LOG_ROTATE_RETRY_MS) : 60000;
let rotateBlockedUntil = 0;
let fileWarned = false;

function warnFileError(err) {
  if (fileWarned) return;
  fileWarned = true;
  try {
    process.stderr.write(
      `[logger] file logging failed (${String(err?.code || err?.message || err).slice(0, 120)}) — retrying on the next line\n`
    );
  } catch { /* ignore */ }
}

function logFilePath() {
  return path.join(CONFIG.dataDir, 'server.log');
}

/** Strip query strings (they can carry ?token=) and control chars; cap length. */
export function safePath(url) {
  const raw = String(url == null ? '' : url);
  const noQuery = raw.split('?')[0].split('#')[0];
  return noQuery.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200) || '/';
}

/**
 * Strip credential material from a log line: URL userinfo, Authorization-style
 * Bearer/Basic values, and token/pin/password query/body params.
 */
export function redactSecrets(input) {
  return String(input == null ? '' : input)
    .replace(/\/\/[^/@\s:]+(?::[^/@\s]*)?@/g, '//***@') // http://user:token@host
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9+/=._~-]+/gi, '$1 ***')
    .replace(/([?&](?:token|studentToken|teacherToken|pin|password|pass|key|apiKey|api_key)=)[^&\s"'`]+/gi, '$1***')
    .replace(/(\b(?:x-student-token|x-teacher-token|authorization|teacherPin|apiKey|api_key|password)\b\s*[:=]\s*)"?[^\s",}]+/gi, '$1***')
    // JSON-shaped secrets in structured details (logEvent 3rd arg, item 177)
    .replace(/("(?:token|studentToken|teacherToken|pin|password|pass|key|apiKey|api_key|secret)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, '$1"***"');
}

const pendingWrites = new Set();
// A stalled disk (full, locked file) would otherwise grow this set without bound —
// cap the in-flight appends and drop-with-one-warning beyond the cap (item 214).
const MAX_PENDING_WRITES = Number(process.env.VC_LOG_MAX_PENDING) > 0 ? Number(process.env.VC_LOG_MAX_PENDING) : 500;
let dropWarned = false;

/** Resolve once every queued log write has hit disk (call before process.exit). */
export async function flushLogs() {
  try {
    await Promise.allSettled([...pendingWrites]);
  } catch {}
}

function appendLine(line) {
  try {
    const f = logFilePath();
    if (Date.now() >= rotateBlockedUntil) {
      let size = 0;
      try {
        size = fs.statSync(f).size;
      } catch {
        size = 0;
      }
      if (size >= MAX_LOG_BYTES) {
        // Rotate once at the cap (server.log → server.log.1) and keep logging instead of
        // silently dropping every later line (item 156). If rotation fails we still append,
        // and back off for ROTATE_RETRY_MS before trying again (item 203).
        try {
          const rotated = `${f}.1`;
          try { fs.rmSync(rotated, { force: true }); } catch { /* ignore */ }
          fs.renameSync(f, rotated);
          rotateBlockedUntil = 0;
        } catch {
          rotateBlockedUntil = Date.now() + ROTATE_RETRY_MS;
        }
      }
    }
    if (pendingWrites.size >= MAX_PENDING_WRITES) {
      if (!dropWarned) {
        dropWarned = true;
        try {
          process.stderr.write(`[logger] ${MAX_PENDING_WRITES} log writes pending — dropping new lines until the disk catches up\n`);
        } catch { /* ignore */ }
      }
      return;
    }
    const p = fsp.appendFile(f, `${line}\n`, 'utf8').then(
      () => {
        fileWarned = false;
        dropWarned = false;
      },
      (err) => {
        warnFileError(err);
      }
    );
    pendingWrites.add(p);
    p.finally(() => pendingWrites.delete(p));
  } catch (err) {
    // A transient write error (e.g. a Windows file lock) must not silence file logging for the
    // rest of the process: warn once on stderr and retry with the next line (item 166).
    warnFileError(err);
  }
}

export function logEvent(level, msg, details) {
  // Call sites pass a structured details object (path, error, sha, …) as a third arg.
  // Serialise it into the line so the context is not silently dropped (item 177).
  let extra = '';
  if (details !== undefined && details !== null) {
    try {
      extra = ` ${typeof details === 'string' ? details : JSON.stringify(details)}`;
    } catch {
      extra = ' [unserialisable details]';
    }
  }
  const body = redactSecrets(String(msg == null ? '' : msg) + extra)
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 900);
  const line = `${new Date().toISOString()} [${String(level || 'info').toUpperCase()}] ${body}`;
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
