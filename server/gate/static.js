// server/gate/static.js — zero-dependency static file serving: gzip, ETag/304, Cache-Control.
// Used by deploy.serveLive for /live/* and offered as an express middleware for web/
// (routes.js can mount `webStatic()` in place of express.static to get gzip + ETags there).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.wasm': 'application/wasm',
  '.xml': 'application/xml; charset=utf-8',
};

const COMPRESSIBLE_RE = /^(?:text\/|application\/(?:json|javascript|xml|manifest\+json)|image\/svg\+xml)/i;
const MIN_GZIP_BYTES = 512;
const MAX_ENTRY_BYTES = 4 * 1024 * 1024; // do not cache huge files
const CACHE_BUDGET_BYTES = 32 * 1024 * 1024;
const NO_STORE = 'no-store';
const REVALIDATE = 'public, max-age=0, must-revalidate';
const IMMUTABLE = 'public, max-age=31536000, immutable';

export function contentTypeFor(file) {
  return MIME[path.extname(String(file || '')).toLowerCase()] || 'application/octet-stream';
}

export function acceptsGzip(req) {
  const ae = req && req.headers ? req.headers['accept-encoding'] : '';
  const parts = String(ae || '').split(',').map((x) => x.trim()).filter(Boolean);
  let gzipQ = null;
  let starQ = null;
  for (const part of parts) {
    const [rawName, ...params] = part.split(';');
    const name = rawName.trim().toLowerCase();
    if (name !== 'gzip' && name !== 'x-gzip' && name !== '*') continue;
    let q = 1;
    for (const p of params) {
      const m = /^q\s*=\s*([0-9.]+)$/i.exec(p.trim());
      if (m) q = Number(m[1]);
    }
    if (name === '*') starQ = q;
    else gzipQ = q;
  }
  // An explicit gzip entry wins over `*`; q=0 means "not acceptable" (item 196).
  if (gzipQ != null) return gzipQ > 0;
  return starQ != null && starQ > 0;
}

// abs path -> { mtimeMs, size, type, etag, raw, gz, usedAt }
const fileCache = new Map();
let cacheBytes = 0;

function evictIfNeeded() {
  if (cacheBytes <= CACHE_BUDGET_BYTES) return;
  const entries = [...fileCache.entries()].sort((a, b) => a[1].usedAt - b[1].usedAt);
  for (const [key, e] of entries) {
    if (cacheBytes <= CACHE_BUDGET_BYTES * 0.75) break;
    fileCache.delete(key);
    cacheBytes -= e.raw.length + (e.gz ? e.gz.length : 0);
  }
}

function etagFor(st, raw) {
  const hash = crypto.createHash('sha1').update(raw).digest('base64url').slice(0, 16);
  return `W/"${st.size.toString(36)}-${hash}"`;
}

/** Load a file with a stat-keyed (mtime + size) in-memory cache. Returns null when missing/not a file. */
export function loadCached(abs) {
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  const hit = fileCache.get(abs);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    hit.usedAt = Date.now();
    return hit;
  }
  let raw;
  try {
    raw = fs.readFileSync(abs);
  } catch {
    return null;
  }
  const entry = {
    mtimeMs: st.mtimeMs,
    size: st.size,
    type: contentTypeFor(abs),
    etag: etagFor(st, raw),
    raw,
    gz: null,
    usedAt: Date.now(),
    cacheable: raw.length <= MAX_ENTRY_BYTES,
  };
  if (entry.cacheable) {
    if (hit) cacheBytes -= hit.raw.length + (hit.gz ? hit.gz.length : 0);
    fileCache.set(abs, entry);
    cacheBytes += raw.length;
    evictIfNeeded();
  } else if (hit) {
    // The file grew past MAX_ENTRY_BYTES (or otherwise became non-cacheable): drop the
    // stale entry and its bytes so it is not re-gzipped on every request or counted forever.
    fileCache.delete(abs);
    cacheBytes -= hit.raw.length + (hit.gz ? hit.gz.length : 0);
    if (cacheBytes < 0) cacheBytes = 0;
  }
  return entry;
}

function gzipFor(entry) {
  if (entry.gz) return entry.gz;
  const gz = zlib.gzipSync(entry.raw, { level: 6 });
  if (entry.cacheable) {
    entry.gz = gz;
    cacheBytes += gz.length;
    evictIfNeeded();
  }
  return gz;
}

function etagMatches(header, etag) {
  if (!header) return false;
  const bare = (s) => String(s).trim().replace(/^W\//, '');
  const target = bare(etag);
  return String(header)
    .split(',')
    .some((c) => c.trim() === '*' || bare(c) === target);
}

/**
 * Serve one file with gzip, ETag/304 and Cache-Control.
 * opts: { noStore?: boolean, immutable?: boolean, cacheControl?: string }
 * Returns true when a response was written, false when the file does not exist.
 */
export function serveFile(req, res, abs, opts = {}) {
  const entry = loadCached(abs);
  if (!entry) return false;
  const noStore = !!opts.noStore;
  const cacheControl = noStore ? NO_STORE : opts.immutable ? IMMUTABLE : opts.cacheControl || REVALIDATE;
  const headers = {
    'Content-Type': entry.type,
    'Cache-Control': cacheControl,
    ETag: entry.etag,
    'X-Content-Type-Options': 'nosniff',
  };
  if (noStore) headers.Pragma = 'no-cache';

  const compressible = COMPRESSIBLE_RE.test(entry.type) && entry.raw.length >= MIN_GZIP_BYTES;
  if (compressible) headers.Vary = 'Accept-Encoding';

  const method = String(req.method || 'GET').toUpperCase();
  const isHead = method === 'HEAD';

  // HEAD is answered like GET without a body (RFC 9110 §9.3.2), so a conditional HEAD
  // must revalidate to 304 as well — otherwise HEAD/If-None-Match reports 200 with a
  // Content-Length and cache validators disagree (item 207).
  if (!noStore && (method === 'GET' || isHead) && etagMatches(req.headers && req.headers['if-none-match'], entry.etag)) {
    res.writeHead(304, { ETag: entry.etag, 'Cache-Control': cacheControl, ...(headers.Vary ? { Vary: headers.Vary } : {}) });
    res.end();
    return true;
  }

  let body = entry.raw;
  if (compressible && acceptsGzip(req)) {
    body = gzipFor(entry);
    headers['Content-Encoding'] = 'gzip';
  }
  headers['Content-Length'] = String(body.length);
  res.writeHead(200, headers);
  if (isHead) res.end();
  else res.end(body);
  return true;
}

/**
 * Express middleware for a static directory (replacement for express.static with gzip + ETag).
 * Falls through to next() for anything it cannot serve, so SPA fallbacks keep working.
 */
export function createStaticMiddleware(root, opts = {}) {
  const rootAbs = path.resolve(root);
  return function staticMiddleware(req, res, next) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return next();
    let pathname = String(req.url || '/');
    const q = pathname.indexOf('?');
    if (q >= 0) pathname = pathname.slice(0, q);
    try {
      pathname = decodeURIComponent(pathname);
    } catch {
      return next();
    }
    if (pathname.includes('\0')) return next();
    const rel = pathname.replace(/^\/+/, '');
    let abs;
    try {
      abs = path.resolve(rootAbs, rel || 'index.html');
    } catch {
      return next();
    }
    if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) return next();
    let st;
    try {
      st = fs.statSync(abs);
    } catch {
      return next();
    }
    if (st.isDirectory()) {
      const idx = path.join(abs, 'index.html');
      if (!fs.existsSync(idx)) return next();
      if (serveFile(req, res, idx, { noStore: true })) return;
      return next();
    }
    if (!st.isFile()) return next();
    const isHtml = /\.html?$/i.test(abs);
    const cacheControl = opts.cacheControl || REVALIDATE;
    if (serveFile(req, res, abs, { noStore: isHtml, cacheControl })) return;
    return next();
  };
}

/** Test hook: number of cached entries (diagnostics). */
export function staticCacheSize() {
  return fileCache.size;
}

/** Test hook: bytes currently accounted to the file cache (diagnostics). */
export function staticCacheBytes() {
  return cacheBytes;
}
