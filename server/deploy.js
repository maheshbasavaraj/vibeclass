// server/deploy.js — build a merged worktree into data/live/<sha8>-<ts>/ and serve it.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { CONFIG } from './config.js';
import { runBuild } from './sandbox.js';

const HISTORY_KEEP = 5;
const LIVE_DIRS_KEEP = 10;

const FALLBACK_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>VibeClass — Live</title>
<style>html,body{margin:0;height:100%;background:#0b1020;color:#e6edf7;font-family:system-ui,-apple-system,Segoe UI,sans-serif;display:grid;place-items:center}
.card{padding:32px 40px;border-radius:18px;background:linear-gradient(145deg,#151c36,#0f1530);border:1px solid #26304f;text-align:center;max-width:440px}
h1{margin:0 0 8px;font-size:22px;background:linear-gradient(90deg,#22d3ee,#a78bfa);-webkit-background-clip:text;background-clip:text;color:transparent}
p{margin:0;color:#93a1bf;line-height:1.5;font-size:14px}</style></head>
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

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

let pointerCache = { key: '', value: null };

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
  if (file === pointerPath()) pointerCache = { key: '', value: null };
}

/** current.json is read on every /live request and snapshot — cache it, keyed by stat. */
function readPointer() {
  let key = '';
  try {
    const st = fs.statSync(pointerPath());
    key = `${st.mtimeMs}:${st.size}`;
  } catch {
    pointerCache = { key: '', value: null };
    return null;
  }
  if (pointerCache.key === key) return pointerCache.value;
  const p = readJson(pointerPath(), null);
  let value = null;
  if (p && typeof p === 'object' && p.dir && fs.existsSync(path.join(p.dir, 'index.html'))) value = p;
  pointerCache = { key, value };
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
 * deploy or any dir still referenced by history. Runs asynchronously (fire and forget).
 */
function pruneLiveDirs() {
  setImmediate(async () => {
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
    } catch {}
  });
}

/** Feature files listed in dist/manifest.js must exist (non-empty) in the deployed dir. */
function verifyFeatureFiles(distDir) {
  try {
    const man = fs.readFileSync(path.join(distDir, 'manifest.js'), 'utf8');
    const names = [];
    const re = /["']([A-Za-z0-9._-]+\.js)["']/g;
    let m;
    while ((m = re.exec(man)) !== null) {
      if (!names.includes(m[1])) names.push(m[1]);
    }
    for (const name of names) {
      const f = path.join(distDir, 'features', name);
      const st = fs.existsSync(f) ? fs.statSync(f) : null;
      if (!st || st.size === 0) return { ok: false, error: `feature file missing or empty: features/${name}` };
    }
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: `manifest check failed: ${String(e?.message || e).slice(0, 120)}` };
  }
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

    const deployedAt = Date.now();
    writeJsonAtomic(pointerPath(), { sha, deployedAt, dir: distDir });
    pushHistory({ sha, dir: distDir, deployedAt });
    pruneLiveDirs();

    return { ok: true, sha, distDir, error: null };
  } catch (e) {
    try { if (fs.existsSync(distDir) && !fs.existsSync(path.join(distDir, 'index.html'))) fs.rmSync(distDir, { recursive: true, force: true }); } catch { /* ignore */ }
    return { ok: false, sha, distDir: null, error: String(e?.message || e) };
  }
}

/** Point live back at an earlier deploy from history (full sha or unique prefix). */
export async function rollback(sha) {
  try {
    const key = String(sha || '');
    if (!key) return { ok: false, error: 'missing sha' };
    const hist = listDeploys();
    const entry = hist.find((e) => e && e.sha && (e.sha === key || e.sha.startsWith(key) || key.startsWith(e.sha)));
    if (!entry) return { ok: false, error: `no deploy found for ${key}` };
    if (!fs.existsSync(path.join(entry.dir, 'index.html'))) {
      return { ok: false, error: 'deploy directory no longer exists on disk' };
    }
    writeJsonAtomic(pointerPath(), { sha: entry.sha, deployedAt: entry.deployedAt || Date.now(), dir: entry.dir });
    // Keep the active deploy first in history.
    const reordered = [entry, ...hist.filter((e) => e && e.dir !== entry.dir)].slice(0, HISTORY_KEEP);
    writeJsonAtomic(historyPath(), reordered);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

// One express.static middleware per deployed dir, reused across requests.
const staticCache = new Map();
function staticFor(dir) {
  let mw = staticCache.get(dir);
  if (!mw) {
    if (staticCache.size > 12) staticCache.clear();
    mw = express.static(dir, {
      index: 'index.html',
      etag: true,
      lastModified: true,
      fallthrough: true,
      setHeaders(res) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
      },
    });
    staticCache.set(dir, mw);
  }
  return mw;
}

/**
 * Express handler for /live/* — reads the (cached) pointer so deploys show up
 * without restarting. Falls back to a built-in "not deployed yet" page.
 */
export function serveLive(req, res) {
  const live = readPointer();
  if (!live) {
    res.status(200);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.end(FALLBACK_HTML);
    return;
  }

  const dir = live.dir;
  let rawUrl = req.url || '/';
  const qIdx = rawUrl.indexOf('?');
  const query = qIdx >= 0 ? rawUrl.slice(qIdx) : '';
  let pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  try { pathname = decodeURIComponent(pathname); } catch { /* keep raw */ }
  // Works whether mounted at /live or matched as /live/*.
  if (pathname === '/live' || pathname === '/live/') pathname = '/';
  else if (pathname.startsWith('/live/')) pathname = pathname.slice('/live'.length);
  if (!pathname.startsWith('/')) pathname = '/' + pathname;

  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');

  const originalUrl = req.url;
  req.url = pathname + query;

  const mw = staticFor(dir);
  mw(req, res, () => {
    // SPA-ish fallback: extensionless paths get index.html, asset-looking paths 404.
    const hasExt = /\.[a-z0-9]+$/i.test(pathname);
    if (hasExt) {
      req.url = originalUrl;
      res.status(404);
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Not found');
      return;
    }
    req.url = originalUrl;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.sendFile(path.join(dir, 'index.html'), (err) => {
      if (err && !res.headersSent) {
        res.status(500);
        res.end('Failed to serve index.html');
      }
    });
  });
}
