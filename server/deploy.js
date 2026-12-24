// server/deploy.js — build a merged worktree into data/live/<sha8>-<ts>/ and serve it.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { CONFIG } from './config.js';
import { runBuild } from './sandbox.js';
import { serveFile } from './gate/static.js';
import { logEvent } from './logger.js';

const HISTORY_KEEP = 5;
const LIVE_DIRS_KEEP = 10;

const FALLBACK_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>VibeClass — Live</title>
<style>html,body{margin:0;height:100%;background:#1e140d;color:#f8f2e5;font-family:system-ui,-apple-system,Segoe UI,sans-serif;display:grid;place-items:center}
.card{padding:32px 40px;border-radius:18px;background:linear-gradient(145deg,#372d14,#2d1d12);border:1px solid #514324;text-align:center;max-width:440px}
h1{margin:0 0 8px;font-size:22px;background:linear-gradient(90deg,#ff7a1a,#ffc233);-webkit-background-clip:text;background-clip:text;color:transparent}
p{margin:0;color:#c1b391;line-height:1.5;font-size:14px}</style></head>
<body><main class="card"><h1>Live preview</h1><p>Not deployed yet — merge a task through the gate and the class app will appear here.</p></main></body></html>`;

function liveRoot() {
  return CONFIG.liveRoot || path.join(CONFIG.dataDir, 'live');
}
function pointerPath() {
  return path.join(liveRoot(), 'current.json');
}
function historyPath() {
  return path.join(liveRoot(), 'history.json');
}

// Signature (file + mtime/size + error) of the last logged corrupt-read failure, so a
// corrupt pointer re-read on every TTL expiry warns once instead of every 500 ms.
const readWarned = new Map();

/** Distinct result for a file that exists but could not be read (locked / EISDIR / EACCES). */
export const DEPLOY_READ_ERROR = Symbol('DEPLOY_READ_ERROR');

function readJson(file, fallback, opts = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    readWarned.delete(file);
    return parsed;
  } catch (err) {
    // Missing file is the normal "nothing deployed yet" case; anything else (corrupt JSON,
    // EACCES, EISDIR) means a file that exists cannot be read → leave a server-side clue.
    const parseErr = err instanceof SyntaxError;
    const missing = err && err.code === 'ENOENT';
    if (!missing) {
      let sig = `${err?.code || ''}:${String(err?.message || err)}`;
      try { const st = fs.statSync(file); sig += `:${st.mtimeMs}:${st.size}`; } catch { /* gone */ }
      if (readWarned.get(file) !== sig) {
        readWarned.set(file, sig);
        try {
          logEvent('warn', 'deploy_read_failed', { path: file, error: String(err?.message || err).slice(0, 200) });
        } catch { /* logging must never break the live view */ }
      }
    }
    // A transient read error (not "file deleted", not genuinely corrupt JSON) must not be
    // mistaken for "nothing deployed" — callers that can keep a previous value ask for the
    // sentinel instead of the fallback (item 220).
    if (opts.keepOnReadError && !missing && !parseErr) return DEPLOY_READ_ERROR;
    return fallback;
  }
}

// Pointer cache: current.json lives in memory; the file is only re-stat'ed when the
// TTL expires (so hot /live/ requests do zero filesystem calls for the pointer).
// Every in-process write (deploy/rollback) invalidates it immediately.
const POINTER_TTL_MS = 500;
let pointerCache = { key: '', value: null, checkedAt: 0 };

export function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
    fs.renameSync(tmp, file);
  } catch (err) {
    // Never leak a *.tmp beside the live file when the write or the rename fails (item 169).
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
  if (file === pointerPath()) pointerCache = { key: '', value: null, checkedAt: 0 };
}

function statWarned(err) {
  const key = `stat:${pointerPath()}`;
  const sig = `${err?.code || ''}:${String(err?.message || err)}`;
  if (readWarned.get(key) === sig) return;
  readWarned.set(key, sig);
  try {
    logEvent('warn', 'deploy_stat_failed', { path: pointerPath(), error: String(err?.message || err).slice(0, 200) });
  } catch { /* logging must never break the live view */ }
}

function readPointer() {
  const now = Date.now();
  if (pointerCache.checkedAt && now - pointerCache.checkedAt < POINTER_TTL_MS) return pointerCache.value;
  let key = '';
  try {
    const st = fs.statSync(pointerPath());
    key = `${st.mtimeMs}:${st.size}`;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      pointerCache = { key: '', value: null, checkedAt: now };
      return null;
    }
    // A transient stat failure (EACCES / EBUSY / EMFILE — e.g. a backup tool holding the
    // file on Windows) is not "nothing deployed": keep serving the last known pointer and
    // leave a (deduped) clue instead of blanking the live view for the next TTL (item 209).
    statWarned(err);
    pointerCache = { key: pointerCache.key, value: pointerCache.value, checkedAt: now };
    return pointerCache.value;
  }
  readWarned.delete(`stat:${pointerPath()}`);
  if (pointerCache.key === key && pointerCache.value) {
    pointerCache.checkedAt = now;
    return pointerCache.value;
  }
  const p = readJson(pointerPath(), null, { keepOnReadError: true });
  if (p === DEPLOY_READ_ERROR) {
    // The pointer file changed but could not be read right now (locked / replaced by a dir):
    // keep serving the last known pointer and retry on the next call instead of blanking
    // the live view with a cached `null` for a full TTL (item 220).
    pointerCache = { key: pointerCache.key, value: pointerCache.value, checkedAt: 0 };
    return pointerCache.value;
  }
  let value = null;
  if (p && typeof p === 'object' && p.dir && fs.existsSync(path.join(p.dir, 'index.html'))) value = p;
  pointerCache = { key, value, checkedAt: now };
  return value;
}

/** { sha, deployedAt, url } — null-ish fields when nothing is deployed. */
export function getLiveInfo() {
  const p = readPointer();
  if (!p) return { sha: null, deployedAt: 0, url: '/live/' };
  return { sha: p.sha || null, deployedAt: p.deployedAt || 0, url: `/live/?v=${p.sha || ''}` };
}

export function listDeploys() {
  const h = readJson(historyPath(), []);
  return Array.isArray(h) ? h : [];
}

/** Current pointer + deploy history (for GET /api/live/history). */
export function getLiveHistory() {
  return { current: getLiveInfo(), history: listDeploys() };
}

function pushHistory(entry) {
  const hist = listDeploys().filter((e) => e && e.dir && e.dir !== entry.dir);
  hist.unshift(entry);
  writeJsonAtomic(historyPath(), hist.slice(0, HISTORY_KEEP));
}

/**
 * Delete old live dirs beyond the newest LIVE_DIRS_KEEP, never touching the active
 * deploy or any dir still referenced by history.
 */
export async function pruneLiveDirs() {
  try {
    const root = liveRoot();
    const entries = await fsp.readdir(root, { withFileTypes: true });
    const protect = new Set();
    const cur = readPointer();
    if (cur && cur.dir) protect.add(path.basename(cur.dir));
    for (const h of listDeploys()) {
      if (h && h.dir) protect.add(path.basename(h.dir));
    }
    const dirs = [];
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (!/^[0-9a-f]+-\d+$/i.test(e.name)) continue; // only deploy dirs (<sha8>-<ts>)
      const full = path.join(root, e.name);
      let mtimeMs = 0;
      try {
        mtimeMs = (await fsp.stat(full)).mtimeMs;
      } catch {}
      dirs.push({ name: e.name, full, mtimeMs });
    }
    dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const keep = new Set(protect);
    for (const d of dirs.slice(0, LIVE_DIRS_KEEP)) keep.add(d.name);
    for (const d of dirs) {
      if (keep.has(d.name)) continue;
      try {
        await fsp.rm(d.full, { recursive: true, force: true });
      } catch {}
    }
    return dirs.filter((d) => !keep.has(d.name)).length;
  } catch {
    return 0;
  }
}

/** Prune in the background so deploys are never blocked by directory cleanup. */
function schedulePrune() {
  setImmediate(() => {
    pruneLiveDirs().catch(() => {});
  });
}

/** Feature files listed in dist/manifest.js must exist (non-empty) in the deployed dir. */
function verifyFeatureFiles(distDir) {
  try {
    const man = fs.readFileSync(path.join(distDir, 'manifest.js'), 'utf8');
    const names = [];
    const re = /["']([^"'\n]+\.js)["']/g;
    let m;
    while ((m = re.exec(man)) !== null) {
      // Accept "clock.js", "./features/clock.js" and "features/clock.js" — compare by basename.
      const name = path.posix.basename(String(m[1]).replace(/\\/g, '/'));
      if (!name || name === 'main.js' || name === 'manifest.js') continue;
      if (!names.includes(name)) names.push(name);
    }
    if (!names.length) return { ok: false, error: 'manifest.js lists no features', names: [] };
    for (const name of names) {
      const f = path.join(distDir, 'features', name);
      const st = fs.existsSync(f) ? fs.statSync(f) : null;
      if (!st || st.size === 0) return { ok: false, error: `feature file missing or empty: features/${name}`, names };
    }
    return { ok: true, error: null, names };
  } catch (e) {
    return { ok: false, error: `manifest check failed: ${String(e?.message || e).slice(0, 120)}`, names: [] };
  }
}

function probeBaseUrl() {
  const raw = String(CONFIG.host || '127.0.0.1');
  const host = raw === '0.0.0.0' || raw === '::' || raw === '' ? '127.0.0.1' : raw;
  const lit = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${lit}:${CONFIG.port}`;
}

/**
 * Fetch one live URL and compare the bytes served with the file we deployed.
 * Catches a pointer/cache/route problem that a filesystem-only health check would miss.
 */
async function probeLiveAsset(base, urlPath, expectedAbs) {
  const expected = fs.readFileSync(expectedAbs);
  let res;
  try {
    res = await fetch(`${base}${urlPath}`, {
      headers: { 'cache-control': 'no-cache', 'accept-encoding': 'identity' },
      redirect: 'manual',
      signal: AbortSignal.timeout(4000),
    });
  } catch (e) {
    return { ok: false, error: `GET ${urlPath} failed: ${String(e?.cause?.code || e?.message || e).slice(0, 120)}` };
  }
  let body;
  try {
    body = Buffer.from(await res.arrayBuffer());
  } catch {
    body = Buffer.alloc(0);
  }
  if (res.status !== 200) return { ok: false, error: `GET ${urlPath} returned HTTP ${res.status}` };
  if (!body.length) return { ok: false, error: `GET ${urlPath} returned an empty body` };
  if (!body.equals(expected)) {
    return { ok: false, error: `GET ${urlPath} body differs from deployed file (${body.length}B vs ${expected.length}B)` };
  }
  return { ok: true };
}

/** After switching the pointer, verify the running server actually serves the new deploy. */
async function verifyLiveServing(sha, distDir, featureNames = []) {
  const live = readPointer();
  if (!live || live.sha !== sha || path.resolve(String(live.dir || '')) !== path.resolve(distDir)) {
    return { ok: false, error: 'live pointer did not switch to the new deploy' };
  }
  const base = probeBaseUrl();
  const bust = `?v=${encodeURIComponent(sha)}&_=${Date.now()}`;
  const checksList = [
    [`/live/index.html${bust}`, path.join(distDir, 'index.html')],
    [`/live/manifest.js${bust}`, path.join(distDir, 'manifest.js')],
  ];
  for (const [urlPath, file] of checksList) {
    const r = await probeLiveAsset(base, urlPath, file);
    if (!r.ok) return r;
  }
  if (featureNames.length) {
    const name = featureNames[0];
    const r = await probeLiveAsset(
      base,
      `/live/${encodeURIComponent(sha)}/features/${encodeURIComponent(name)}`,
      path.join(distDir, 'features', name),
    );
    if (!r.ok) return r;
  }
  return { ok: true };
}

/**
 * Build worktreeDir -> data/live/<sha8>-<ts>/, health check, atomically point current.json at it.
 */
export async function deploy(sha, worktreeDir) {
  const short = String(sha || '').slice(0, 8) || 'unknown';
  const ts = Date.now();
  const root = liveRoot();
  const distDir = path.join(root, `${short}-${ts}`);

  try {
    fs.mkdirSync(root, { recursive: true });

    const distSrc = path.join(worktreeDir, 'dist');
    const distReady = fs.existsSync(path.join(distSrc, 'index.html')) && fs.existsSync(path.join(distSrc, 'manifest.js'));
    if (!distReady) {
      const b = await runBuild(worktreeDir);
      if (!b.ok) return { ok: false, sha, distDir: null, error: `build failed: ${(b.out || '').slice(-400)}` };
    }

    if (!fs.existsSync(path.join(distSrc, 'index.html')) || !fs.existsSync(path.join(distSrc, 'manifest.js'))) {
      return { ok: false, sha, distDir: null, error: 'build output missing dist/index.html or dist/manifest.js' };
    }

    if (fs.existsSync(distDir)) fs.rmSync(distDir, { recursive: true, force: true });
    fs.cpSync(distSrc, distDir, { recursive: true });

    // Health checks on the copied output (index.html + manifest.js + every feature file).
    const idx = path.join(distDir, 'index.html');
    const man = path.join(distDir, 'manifest.js');
    if (!fs.existsSync(idx) || fs.statSync(idx).size === 0) {
      fs.rmSync(distDir, { recursive: true, force: true });
      return { ok: false, sha, distDir: null, error: 'health check failed: dist/index.html missing or empty' };
    }
    if (!fs.existsSync(man) || fs.statSync(man).size === 0) {
      fs.rmSync(distDir, { recursive: true, force: true });
      return { ok: false, sha, distDir: null, error: 'health check failed: dist/manifest.js missing or empty' };
    }
    const features = verifyFeatureFiles(distDir);
    if (!features.ok) {
      fs.rmSync(distDir, { recursive: true, force: true });
      return { ok: false, sha, distDir: null, error: `health check failed: ${features.error}` };
    }

    // Keep the pre-switch pointer/history so a failed live probe can restore them exactly.
    const prevPointer = readJson(pointerPath(), null);
    const prevHistory = listDeploys();

    const deployedAt = Date.now();
    writeJsonAtomic(pointerPath(), { sha, deployedAt, dir: distDir });
    pushHistory({ sha, dir: distDir, deployedAt });

    // Verify through the real HTTP /live/ route (pointer cache, routing, asset bytes), not
    // just filesystem existence. If the running server does not serve the new deploy,
    // restore the previous pointer/history and fail so the merge queue can roll main back.
    const liveCheck = await verifyLiveServing(sha, distDir, features.names || []);
    if (!liveCheck.ok) {
      if (prevPointer && prevPointer.dir && prevPointer.sha) {
        writeJsonAtomic(pointerPath(), prevPointer);
        writeJsonAtomic(historyPath(), prevHistory);
      } else {
        try {
          fs.rmSync(pointerPath(), { force: true });
        } catch { /* ignore */ }
        pointerCache = { key: '', value: null, checkedAt: 0 };
        writeJsonAtomic(historyPath(), prevHistory);
      }
      try { fs.rmSync(distDir, { recursive: true, force: true }); } catch { /* ignore */ }
      return { ok: false, sha, distDir: null, error: `live verification failed: ${liveCheck.error}` };
    }

    schedulePrune();

    return { ok: true, sha, distDir, error: null };
  } catch (e) {
    // Remove a partially-copied deploy dir — even one that already has index.html — unless it
    // is the current pointer target or referenced by history (item 164).
    try {
      if (fs.existsSync(distDir)) {
        const cur = readPointer();
        const stillReferenced =
          (cur && cur.dir && path.resolve(String(cur.dir)) === path.resolve(distDir)) ||
          listDeploys().some((h) => h && h.dir && path.resolve(String(h.dir)) === path.resolve(distDir));
        if (!stillReferenced) fs.rmSync(distDir, { recursive: true, force: true });
      }
    } catch { /* ignore */ }
    return { ok: false, sha, distDir: null, error: String(e?.message || e) };
  }
}

/** Point live back at an earlier deploy from history (full sha or unique prefix). */
export async function rollback(sha) {
  try {
    const key = String(sha || '').trim();
    if (!key) return { ok: false, error: 'missing sha' };
    const hist = listDeploys();
    // Exact sha wins; otherwise only an unambiguous prefix of a history sha matches
    // (previously `key.startsWith(e.sha)` accepted a full sha with arbitrary trailing junk).
    const usable = hist.filter((e) => e && e.sha && e.dir);
    let entry = usable.find((e) => e.sha === key);
    if (!entry) {
      const matches = usable.filter((e) => e.sha.startsWith(key));
      if (matches.length > 1) return { ok: false, code: 'conflict', error: `ambiguous sha prefix: ${key}` };
      entry = matches[0];
    }
    if (!entry) return { ok: false, code: 'not_found', error: `no deploy found for ${key}` };
    if (!fs.existsSync(path.join(entry.dir, 'index.html'))) {
      return { ok: false, code: 'not_found', error: 'deploy directory no longer exists on disk' };
    }
    // Same dist health check as deploy(): index.html + manifest.js non-empty and every
    // listed feature file present, before touching the pointer (item 153).
    const idx = path.join(entry.dir, 'index.html');
    const man = path.join(entry.dir, 'manifest.js');
    if (!fs.existsSync(idx) || fs.statSync(idx).size === 0) {
      return { ok: false, code: 'conflict', error: 'health check failed: index.html missing or empty' };
    }
    if (!fs.existsSync(man) || fs.statSync(man).size === 0) {
      return { ok: false, code: 'conflict', error: 'health check failed: manifest.js missing or empty' };
    }
    const features = verifyFeatureFiles(entry.dir);
    if (!features.ok) return { ok: false, code: 'conflict', error: `health check failed: ${features.error}` };

    // Keep the pre-switch pointer/history so a failed live probe restores them exactly.
    const prevPointer = readJson(pointerPath(), null);
    const prevHistory = listDeploys();

    writeJsonAtomic(pointerPath(), { sha: entry.sha, deployedAt: entry.deployedAt || Date.now(), dir: entry.dir });
    // Keep the active deploy first in history.
    const reordered = [entry, ...hist.filter((e) => e && e.dir !== entry.dir)].slice(0, HISTORY_KEEP);
    writeJsonAtomic(historyPath(), reordered);

    // Verify through the real HTTP /live/ route; restore the previous pointer on failure.
    const liveCheck = await verifyLiveServing(entry.sha, entry.dir, features.names || []);
    if (!liveCheck.ok) {
      if (prevPointer && prevPointer.dir && prevPointer.sha) writeJsonAtomic(pointerPath(), prevPointer);
      else { try { fs.rmSync(pointerPath(), { force: true }); } catch { /* ignore */ } pointerCache = { key: '', value: null, checkedAt: 0 }; }
      writeJsonAtomic(historyPath(), prevHistory);
      return { ok: false, code: 'conflict', error: `live verification failed: ${liveCheck.error}` };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

function plainText(res, status, body) {
  try {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  } catch { /* ignore */ }
}

function sendFallbackHtml(res) {
  try {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Pragma: 'no-cache' });
    res.end(FALLBACK_HTML);
  } catch { /* ignore */ }
}

/**
 * True when a path/query segment names the live sha exactly, or is an unambiguous
 * prefix of at least 8 chars of it (4 chars was too loose — it matched random words,
 * and a longer segment starting with the sha matched too).
 */
export function shaMatchesLive(segment, liveSha) {
  if (!segment || !liveSha) return false;
  const v = String(segment).toLowerCase();
  const sha = String(liveSha).toLowerCase();
  if (v === sha) return true;
  return v.length >= 8 && v.length < sha.length && sha.startsWith(v);
}

/**
 * Express handler for /live/*.
 *  - current.json pointer is cached in memory (TTL re-stat) so deploys appear without restart.
 *  - index.html is always `Cache-Control: no-store` (fresh shell after every deploy).
 *  - static assets are gzip-compressed when accepted, carry a content ETag (304 on
 *    If-None-Match) and revalidate by default. Assets requested through a versioned URL
 *    that matches the live sha (`/live/<sha>/main.js` or `/live/main.js?v=<sha>`) are
 *    served `public, max-age=31536000, immutable`.
 *  - Falls back to a built-in "not deployed yet" page.
 */
export function serveLive(req, res) {
  // Method check first (item 187): before anything is deployed, a POST used to fall
  // through to the fallback HTML and answer 200.
  const method = String(req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    plainText(res, 405, 'Method not allowed');
    return;
  }

  const live = readPointer();
  if (!live) {
    sendFallbackHtml(res);
    return;
  }

  const dir = live.dir;
  const rootAbs = path.resolve(dir);
  const rawUrl = req.url || '/';
  const qIdx = rawUrl.indexOf('?');
  const query = qIdx >= 0 ? rawUrl.slice(qIdx + 1) : '';
  let pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  try { pathname = decodeURIComponent(pathname); } catch { /* keep raw */ }
  // Works whether mounted at /live or matched as /live/*.
  if (pathname === '/live' || pathname === '/live/') pathname = '/';
  else if (pathname.startsWith('/live/')) pathname = pathname.slice('/live'.length);
  if (!pathname.startsWith('/')) pathname = '/' + pathname;
  if (pathname.includes('\0')) {
    plainText(res, 400, 'Bad request');
    return;
  }

  const liveSha = String(live.sha || '');
  const shaParam = (/(?:^|&)v=([^&]+)/.exec(query) || [])[1] || '';
  const matchesLiveSha = (s) => shaMatchesLive(s, liveSha);

  // Versioned asset path: /live/<sha>/<asset> — strip the sha prefix and mark immutable.
  let immutable = false;
  const segs = pathname.split('/').filter(Boolean);
  if (segs.length >= 1 && matchesLiveSha(segs[0])) {
    pathname = '/' + segs.slice(1).join('/');
    immutable = true;
  }
  if (!immutable && shaParam && matchesLiveSha(shaParam)) immutable = true;

  // Resolve safely inside the deploy dir (no traversal).
  let abs;
  try {
    abs = path.resolve(rootAbs, '.' + pathname);
  } catch {
    plainText(res, 400, 'Bad request');
    return;
  }
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) {
    plainText(res, 404, 'Not found');
    return;
  }

  const indexAbs = path.join(rootAbs, 'index.html');
  const serveIndex = () => {
    if (!serveFile(req, res, indexAbs, { noStore: true })) plainText(res, 500, 'Failed to serve index.html');
  };

  if (pathname === '/' || pathname === '/index.html') {
    serveIndex();
    return;
  }

  let st = null;
  try { st = fs.statSync(abs); } catch { st = null; }
  if (st && st.isDirectory()) {
    if (fs.existsSync(path.join(abs, 'index.html'))) {
      if (!serveFile(req, res, path.join(abs, 'index.html'), { noStore: true })) plainText(res, 404, 'Not found');
    } else {
      plainText(res, 404, 'Not found');
    }
    return;
  }
  if (st && st.isFile()) {
    const isHtml = /\.html?$/i.test(abs);
    const ok = isHtml
      ? serveFile(req, res, abs, { noStore: true })
      : serveFile(req, res, abs, { immutable, cacheControl: 'public, max-age=0, must-revalidate' });
    if (!ok) plainText(res, 404, 'Not found');
    return;
  }

  // Missing: SPA-ish fallback — extensionless paths get index.html, asset-looking paths 404.
  if (/\.[a-z0-9]+$/i.test(pathname)) {
    plainText(res, 404, 'Not found');
    return;
  }
  serveIndex();
}
