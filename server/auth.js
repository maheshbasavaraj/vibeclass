// VibeClass — student tokens, teacher token, Basic auth parsing.
import crypto from 'node:crypto';
import { getState, mutate } from './state.js';

const PALETTE = [
  '#22d3ee', '#a78bfa', '#f472b6', '#fb923c', '#4ade80', '#facc15',
  '#38bdf8', '#f87171', '#c084fc', '#34d399', '#fbbf24', '#60a5fa',
];

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  try {
    return crypto.timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}

function cleanName(raw) {
  const s = String(raw == null ? '' : raw)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
  return s || 'Student';
}

export async function createStudent(rawName) {
  const name = cleanName(rawName);
  const token = crypto.randomBytes(12).toString('hex'); // 24 hex chars
  const student = await mutate((state) => {
    const existing = Object.values(state.students || {});
    const names = new Set(existing.map((s) => String(s.name || '').toLowerCase()));
    let finalName = name;
    if (names.has(finalName.toLowerCase())) {
      let n = 2;
      while (names.has(`${name} ${n}`.toLowerCase())) n += 1;
      finalName = `${name} ${n}`;
    }
    const nums = existing
      .map((s) => Number(String(s.id || '').replace(/^s/i, '')))
      .filter((n) => Number.isFinite(n));
    const nextId = (nums.length ? Math.max(...nums) : 0) + 1;
    const color = PALETTE[existing.length % PALETTE.length];
    const st = {
      id: `s${nextId}`,
      name: finalName,
      color,
      joinedAt: Date.now(),
      points: 0,
      completed: 0,
      helpers: 0,
    };
    state.students[token] = st;
    return st;
  });
  return { student, token };
}

export function findStudentByToken(token) {
  if (typeof token !== 'string' || !token) return null;
  let state;
  try {
    state = getState();
  } catch {
    return null;
  }
  const student = state.students && state.students[token];
  if (!student) return null;
  return { student, token };
}

export function getTeacherToken() {
  const state = getState();
  if (!state.session._teacherToken) {
    state.session._teacherToken = crypto.randomBytes(16).toString('hex');
    // Persist asynchronously (the in-memory value is already authoritative).
    mutate(() => {}).catch(() => {});
  }
  return state.session._teacherToken;
}

function bearerToken(req) {
  const h = req && req.headers && req.headers.authorization;
  if (typeof h !== 'string') return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1].trim() : null;
}

export function isTeacher(req) {
  if (!req || !req.headers) return false;
  let token = req.headers['x-teacher-token'];
  if (Array.isArray(token)) token = token[0];
  if (typeof token !== 'string' || !token.trim()) token = bearerToken(req);
  if (typeof token !== 'string' || !token.trim()) return false;
  let expected;
  try {
    expected = getTeacherToken();
  } catch {
    return false;
  }
  return safeEqual(token.trim(), expected);
}

export function basicAuth(req) {
  const h = req && req.headers && req.headers.authorization;
  if (typeof h !== 'string') return null;
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(h.trim());
  if (!m) return null;
  let decoded;
  try {
    decoded = Buffer.from(m[1], 'base64').toString('utf8');
  } catch {
    return null;
  }
  const idx = decoded.indexOf(':');
  if (idx < 0) return null;
  return { user: decoded.slice(0, idx), pass: decoded.slice(idx + 1) };
}

/**
 * Extract a student token from x-student-token header, ?token= query,
 * { token } body (used by the vibe.mjs CLI) or Authorization: Bearer.
 */
export function studentTokenFromReq(req) {
  if (!req) return null;
  const h = req.headers && req.headers['x-student-token'];
  if (typeof h === 'string' && h.trim()) return h.trim();
  const q = req.query && (req.query.token || req.query.studentToken);
  if (typeof q === 'string' && q.trim()) return q.trim();
  const b = req.body && req.body.token;
  if (typeof b === 'string' && b.trim()) return b.trim();
  const a = bearerToken(req);
  if (a) return a;
  return null;
}
