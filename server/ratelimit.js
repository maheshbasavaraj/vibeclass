// VibeClass — tiny in-memory token bucket rate limiter (per IP / token key).
// No timers: tokens refill lazily on each check. Map is pruned when it grows large.

const buckets = new Map(); // key -> { tokens, ts }
const MAX_BUCKETS = 5000;
const IDLE_PRUNE_MS = 10 * 60 * 1000;

function prune(now) {
  if (buckets.size <= 500) return;
  for (const [k, b] of buckets) {
    if (now - b.ts > IDLE_PRUNE_MS) buckets.delete(k);
  }
  if (buckets.size > MAX_BUCKETS) {
    // Drop the oldest half (Map preserves insertion order → approximate LRU by reset time).
    let drop = buckets.size - Math.floor(MAX_BUCKETS / 2);
    for (const k of buckets.keys()) {
      buckets.delete(k);
      drop -= 1;
      if (drop <= 0) break;
    }
  }
}

/**
 * Take `cost` tokens from the bucket `key`.
 * opts: { capacity = 10, refillPerSec = 1, cost = 1 }
 * -> { ok: boolean, retryAfterSec: number, remaining: number }
 */
export function takeToken(key, { capacity = 10, refillPerSec = 1, cost = 1 } = {}) {
  const now = Date.now();
  const cap = Math.max(1, Number(capacity) || 10);
  const rate = Math.max(0.001, Number(refillPerSec) || 1);
  let b = buckets.get(key);
  if (!b) {
    b = { tokens: cap, ts: now };
    buckets.set(key, b);
    if (buckets.size > MAX_BUCKETS) prune(now);
  } else {
    const elapsedSec = Math.max(0, (now - b.ts) / 1000);
    b.tokens = Math.min(cap, b.tokens + elapsedSec * rate);
    b.ts = now;
  }
  if (b.tokens >= cost) {
    b.tokens -= cost;
    return { ok: true, retryAfterSec: 0, remaining: Math.floor(b.tokens) };
  }
  const deficit = cost - b.tokens;
  return { ok: false, retryAfterSec: Math.max(1, Math.ceil(deficit / rate)), remaining: 0 };
}

export function resetLimiter() {
  buckets.clear();
}

export function limiterSize() {
  return buckets.size;
}

/**
 * Drop map entries whose timestamp is at least maxAgeMs old; returns how many were removed.
 * `maxAgeMs` is required and must be a positive finite number: defaulting it to 0 (or
 * accepting NaN / a negative window) would delete every entry on a bare call.
 */
export function pruneExpired(map, now = Date.now(), maxAgeMs) {
  if (typeof maxAgeMs !== 'number' || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
    throw new TypeError('pruneExpired: maxAgeMs must be a positive finite number');
  }
  let removed = 0;
  for (const [key, ts] of map) {
    if (!(now - ts < maxAgeMs)) {
      map.delete(key);
      removed += 1;
    }
  }
  return removed;
}
