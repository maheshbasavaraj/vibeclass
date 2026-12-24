// VibeClass — student tokens, teacher token, Basic auth parsing.
import crypto from 'node:crypto';
import { CONFIG } from './config.js';
import { getState, mutate } from './state.js';

const PALETTE = [
  '#ff7a1a', '#ffc233', '#ff4d6d', '#ffd60a', '#fb923c', '#a3e635',
  '#ff9f1c', '#fb7185', '#facc15', '#f472b6', '#34d399', '#ff6b35',
];

export const NAME_MIN = 2;
export const NAME_MAX = 32;
export const MAX_STUDENTS = Number(CONFIG.maxStudents) > 0 ? Number(CONFIG.maxStudents) : 80;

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

/**
 * Sanitize a student display name: trim, strip control chars (C0 + DEL + C1),
 * collapse whitespace, cap at 32 chars. Returns '' when nothing usable remains.
 */
export function sanitizeName(raw) {
  let out = String(raw == null ? '' : raw)
    .normalize('NFC') // item 195: NFD "Jose\u0301" and NFC "José" are the same name
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/[\u200b-\u200f\u2028\u2029\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MAX);
  // The slice counts UTF-16 units, so a 32-unit name ending in an emoji was cut in the
  // middle of the surrogate pair, leaving a lone high surrogate in the stored name
  // (renders as a replacement glyph, and does not survive JSON round-trips cleanly) — drop
  // the orphaned half instead (item 208).
  const last = out.charCodeAt(out.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1);
  return out.trim();
}

function cleanName(raw) {
  return sanitizeName(raw) || 'Student';
}

/**
 * Pick a display name not already taken (case-insensitive).
 * Reserves room for the " 2", " 3" … suffix inside NAME_MAX so the suffix is never
 * sliced off — which used to make a 32-char name collide with itself on rejoin.
 */
export function uniqueStudentName(existingNames, rawBase) {
  const taken = new Set();
  for (const n of Array.isArray(existingNames) ? existingNames : []) {
    const k = String(n == null ? '' : n).trim().toLowerCase();
    if (k) taken.add(k);
  }
  const base = cleanName(rawBase);
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; n < 10000; n += 1) {
    const suffix = ` ${n}`;
    const stem = base.slice(0, Math.max(1, NAME_MAX - suffix.length)).trim();
    const cand = `${stem}${suffix}`;
    if (!taken.has(cand.toLowerCase())) return cand;
  }
  // Every numbered variant is taken — fall back to a random tag checked against the
  // taken set instead of returning the colliding base name (item 215).
  for (let i = 0; i < 100; i += 1) {
    const suffix = ` #${crypto.randomBytes(3).toString('hex')}`;
    const stem = base.slice(0, Math.max(1, NAME_MAX - suffix.length)).trim();
    const cand = `${stem}${suffix}`;
    if (!taken.has(cand.toLowerCase())) return cand;
  }
  return cleanName(`${base.slice(0, Math.max(1, NAME_MAX - 10))}${Date.now().toString(36)}`);
}

export async function createStudent(rawName) {
  const name = cleanName(rawName);
  const token = crypto.randomBytes(12).toString('hex'); // 24 hex chars
  const outcome = await mutate((state) => {
    const existing = Object.values(state.students || {}).filter((s) => s && typeof s === 'object');
    if (existing.length >= MAX_STUDENTS) {
      return { full: true, max: MAX_STUDENTS };
    }
    const names = existing.map((s) => s.name);
    const finalName = uniqueStudentName(names, name);
    // Monotonic student id (persisted counter): never reuse the id of a kicked student,
    // whose merged tasks still carry that claimedBy id in task history/export.
    if (!state.counters) state.counters = { task: 0, activity: 0, submission: 0, kudos: 0, student: 0 };
    const nums = existing
      .map((s) => Number(String(s.id || '').replace(/^s/i, '')))
      .filter((n) => Number.isFinite(n));
    const highest = Math.max(Number(state.counters.student) || 0, nums.length ? Math.max(...nums) : 0);
    const nextId = highest + 1;
    state.counters.student = nextId;
    // Pick the first palette color not already used by a current student, falling back to
    // modulo when every color is taken (item 171: after a kick, existing.length % len could
    // collide with a color a remaining student still wears).
    const usedColors = new Set(existing.map((s) => String(s.color || '').toLowerCase()));
    const color =
      PALETTE.find((c) => !usedColors.has(c.toLowerCase())) ||
      PALETTE[existing.length % PALETTE.length];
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
    return { full: false, student: st };
  });
  if (outcome.full) {
    const err = new Error(`Class is full (${outcome.max} students max)`);
    err.code = 'CLASS_FULL';
    err.status = 429;
    throw err;
  }
  return { student: outcome.student, token };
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

/** Timing-safe check of a teacher token value (used by HTTP auth and WS upgrade). */
export function isTeacherToken(token) {
  if (typeof token !== 'string' || !token.trim()) return false;
  let expected;
  try {
    expected = getTeacherToken();
  } catch {
    return false;
  }
  return safeEqual(token.trim(), expected);
}

export function isTeacher(req) {
  if (!req || !req.headers) return false;
  let token = req.headers['x-teacher-token'];
  if (Array.isArray(token)) token = token[0];
  if (typeof token !== 'string' || !token.trim()) token = bearerToken(req);
  return isTeacherToken(token);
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
