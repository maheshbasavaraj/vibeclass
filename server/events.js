// VibeClass — WebSocket fanout + throttled/coalesced state broadcasting.
import { WebSocketServer, WebSocket } from 'ws';
import { publicSnapshot } from './state.js';
import { findStudentByToken, isTeacherToken } from './auth.js';

let wss = null;
let stateTimer = null;
let heartbeat = null;
const roles = new Map(); // ws -> { role: 'student'|'teacher'|'spectator', studentId, name }

const HEARTBEAT_MS = 25000;
const MIN_BROADCAST_INTERVAL_MS = 100; // ≤ 10 Hz

let lastFlushAt = 0;
let lastStateSig = '';

export function attachWs(server) {
  if (!server || typeof server.on !== 'function') return;
  if (!wss) {
    // Cap inbound frames (ws default is 100 MiB) — the largest legitimate message
    // is a few KB, so 64 KiB rejects oversized frames with close code 1009.
    wss = new WebSocketServer({ noServer: true, clientTracking: true, maxPayload: 64 * 1024 });
    wss.on('connection', handleConnection);
    wss.on('error', () => {});
  }

  server.on('upgrade', (req, socket, head) => {
    try {
      const u = new URL(req.url || '/', 'http://localhost');
      if (u.pathname !== '/ws') {
        try { socket.destroy(); } catch {}
        return;
      }
      const token = u.searchParams.get('token') || '';
      const info = resolveRole(token);
      wss.handleUpgrade(req, socket, head, (ws) => {
        try {
          wss.emit('connection', ws, req, info);
        } catch {
          try { ws.close(); } catch {}
        }
      });
    } catch {
      try { socket.destroy(); } catch {}
    }
  });

  if (!heartbeat) {
    heartbeat = setInterval(() => {
      if (!wss) return;
      for (const ws of wss.clients) {
        try {
          if (ws.readyState !== WebSocket.OPEN) continue;
          if (ws.isAlive === false) {
            // Missed the previous ping → peer is dead; free the socket.
            roles.delete(ws);
            try { ws.terminate(); } catch {}
            continue;
          }
          ws.isAlive = false;
          ws.ping();
        } catch {
          roles.delete(ws);
          try { ws.terminate(); } catch {}
        }
      }
    }, HEARTBEAT_MS);
    if (heartbeat.unref) heartbeat.unref();
  }
}

/** The live WebSocketServer (diagnostics / tests); null before attachWs or after closeWs. */
export function getWss() {
  return wss;
}

/** Stop the heartbeat and close every socket (graceful shutdown). */
export function closeWs() {
  try {
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
  } catch {}
  try {
    if (stateTimer) clearTimeout(stateTimer);
    stateTimer = null;
  } catch {}
  try {
    if (wss) {
      for (const ws of wss.clients) {
        try { ws.terminate(); } catch {}
      }
      try { wss.close(); } catch {}
    }
  } catch {}
  try {
    roles.clear();
  } catch {}
  // A re-attach must start fresh: otherwise the stale signature suppresses the first
  // snapshot and the stale timestamp throttles the first flush (item 212).
  lastStateSig = '';
  lastFlushAt = 0;
  wss = null;
}

function resolveRole(token) {
  const spectator = { role: 'spectator', studentId: null, name: null };
  if (!token || typeof token !== 'string') return spectator;
  const found = findStudentByToken(token);
  if (found) {
    return { role: 'student', studentId: found.student.id, name: found.student.name };
  }
  // Timing-safe compare (never a plain `===` on the teacher token).
  if (isTeacherToken(token)) return { role: 'teacher', studentId: null, name: 'Teacher' };
  return spectator;
}

function dropSocket(ws) {
  try { roles.delete(ws); } catch {}
  try { ws.terminate(); } catch {}
}

function handleConnection(ws, req, info) {
  roles.set(ws, info || { role: 'spectator', studentId: null, name: null });
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('error', () => {
    // A protocol error (e.g. 1009 frame too big) is already closing the socket —
    // let ws finish the close handshake instead of killing it (client would see 1006).
    if (ws.readyState === WebSocket.CLOSING) return;
    dropSocket(ws);
  });
  ws.on('close', () => { roles.delete(ws); });
  ws.on('message', (raw) => {
    // Never crash on bad frames.
    try {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      if (!text || text.length > 4096) return;
      const msg = JSON.parse(text);
      if (msg && msg.type === 'ping') {
        try {
          ws.send(JSON.stringify({ type: 'pong', data: { t: Date.now() } }));
        } catch {}
      }
    } catch {}
  });
  try {
    ws.send(JSON.stringify({ type: 'state', data: publicSnapshot() }));
  } catch {}
}

/**
 * Close every live socket belonging to a student (called after a teacher kick).
 * Without this the kicked student's tab stays connected as a student role, keeps
 * counting as online and keeps receiving toasts/state. Returns how many were closed.
 */
export function evictStudent(studentId) {
  let closed = 0;
  if (!wss || !studentId) return 0;
  for (const [ws, info] of roles) {
    try {
      if (info && info.role === 'student' && info.studentId === studentId) {
        roles.delete(ws);
        closed += 1;
        try { ws.close(4001, 'Removed from session'); } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }
  return closed;
}

export function getOnlineIds() {
  const ids = new Set();
  if (!wss) return ids;
  for (const [ws, info] of roles) {
    try {
      if (info && info.role === 'student' && info.studentId && ws.readyState === WebSocket.OPEN) {
        ids.add(info.studentId);
      }
    } catch {}
  }
  return ids;
}

// A frozen tab (laptop lid closed, a paused debugger) stops reading; ws keeps queueing in
// memory, and at 10 Hz with a full snapshot that grows without bound. Skip sockets that are
// already this far behind and drop the ones that are hopeless (item 210).
export const SEND_BUFFER_SKIP = 1024 * 1024;
export const SEND_BUFFER_DROP = 8 * 1024 * 1024;

/** 'send' | 'skip' | 'drop' for one socket based on its queued outbound bytes. */
export function sendDecision(ws) {
  const buffered = Number(ws && ws.bufferedAmount) || 0;
  if (buffered >= SEND_BUFFER_DROP) return 'drop';
  if (buffered >= SEND_BUFFER_SKIP) return 'skip';
  return 'send';
}

export function broadcast(type, data) {
  if (!wss) return;
  let payload;
  try {
    payload = JSON.stringify({ type, data });
  } catch {
    return;
  }
  for (const ws of wss.clients) {
    try {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const decision = sendDecision(ws);
      if (decision === 'drop') {
        dropSocket(ws);
        continue;
      }
      if (decision === 'skip') continue;
      ws.send(payload);
    } catch {
      dropSocket(ws);
    }
  }
}

/** Stable signature of a snapshot: ignores the ticking serverNow/remainingMs. */
function stateSignature(snap) {
  try {
    const sprint = { ...(snap.session?.sprint || {}) };
    if (sprint.endsAt) sprint.remainingMs = null; // computed from endsAt/now on the client
    return JSON.stringify({
      session: { ...(snap.session || {}), sprint },
      students: snap.students,
      tasks: snap.tasks,
      leaderboard: snap.leaderboard,
      activity: snap.activity,
      live: snap.live,
      queue: snap.queue,
      kudos: snap.kudos,
    });
  } catch {
    return '';
  }
}

/**
 * Coalesced broadcast of the public state snapshot:
 * at most one flush per 100ms (≤10 Hz), trailing edge always flushes the latest
 * state, and identical snapshots (nothing changed) are skipped.
 */
export function broadcastState() {
  if (!wss) return;
  if (stateTimer) return; // a flush is already scheduled and will pick up the latest state
  const wait = Math.max(0, MIN_BROADCAST_INTERVAL_MS - (Date.now() - lastFlushAt));
  stateTimer = setTimeout(() => {
    stateTimer = null;
    lastFlushAt = Date.now();
    try {
      if (!wss || wss.clients.size === 0) return;
      const snap = publicSnapshot();
      const sig = stateSignature(snap);
      if (sig && sig === lastStateSig) return; // skip identical snapshot
      lastStateSig = sig;
      broadcast('state', snap);
    } catch {}
  }, wait);
  if (stateTimer.unref) stateTimer.unref();
}

export function toast(text, level = 'info', extra = {}) {
  try {
    broadcast('toast', { text: String(text == null ? '' : text), level, ...(extra || {}) });
  } catch {}
}
