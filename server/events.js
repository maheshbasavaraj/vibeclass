// VibeClass — WebSocket fanout + throttled state broadcasting.
import { WebSocketServer, WebSocket } from 'ws';
import { getState, publicSnapshot } from './state.js';
import { findStudentByToken } from './auth.js';

let wss = null;
let stateTimer = null;
let heartbeat = null;
const roles = new Map(); // ws -> { role: 'student'|'teacher'|'spectator', studentId, name }

export function attachWs(server) {
  if (!server || typeof server.on !== 'function') return;
  if (!wss) {
    wss = new WebSocketServer({ noServer: true, clientTracking: true });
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
          if (ws.readyState === WebSocket.OPEN) ws.ping();
        } catch {}
      }
    }, 25000);
    if (heartbeat.unref) heartbeat.unref();
  }
}

function resolveRole(token) {
  const spectator = { role: 'spectator', studentId: null, name: null };
  if (!token || typeof token !== 'string') return spectator;
  const found = findStudentByToken(token);
  if (found) {
    return { role: 'student', studentId: found.student.id, name: found.student.name };
  }
  try {
    const tt = getState().session && getState().session._teacherToken;
    if (tt && token === tt) return { role: 'teacher', studentId: null, name: 'Teacher' };
  } catch {}
  return spectator;
}

function handleConnection(ws, req, info) {
  roles.set(ws, info || { role: 'spectator', studentId: null, name: null });
  ws.on('error', () => {});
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
      if (ws.readyState === WebSocket.OPEN) ws.send(payload);
    } catch {}
  }
}

export function broadcastState() {
  if (stateTimer) return; // throttle: trailing timer flushes the latest snapshot
  stateTimer = setTimeout(() => {
    stateTimer = null;
    try {
      broadcast('state', publicSnapshot());
    } catch {}
  }, 80);
  if (stateTimer.unref) stateTimer.unref();
}

export function toast(text, level = 'info', extra = {}) {
  try {
    broadcast('toast', { text: String(text == null ? '' : text), level, ...(extra || {}) });
  } catch {}
}
