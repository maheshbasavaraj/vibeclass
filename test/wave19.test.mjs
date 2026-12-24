// Wave 19 audit items (217-221):
//   217 web/app.js fetchBriefText() aborts a hung brief request instead of spinning forever
//   218 git-server.js gitExec() timeout timer is unref'd (never holds the event loop open)
//   219 sandbox.js runCmd() timeout timer is unref'd (never holds the event loop open)
//   220 deploy.js readPointer() keeps the last pointer on a transient read error (EISDIR/EACCES)
//   221 index.js shutdown keeps its hard deadline armed across flushLogs()
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from './_helpers.mjs';

function tmpDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  test.after(() => {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  });
  return d;
}

function probe(script, dataDir) {
  const out = path.join(dataDir, 'probe-out.json');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, VC_DATA_DIR: dataDir, VC_ROOT: ROOT, VC_OUT: out, NO_COLOR: '1', LLM_DISABLED: '1' },
  });
  assert.equal(r.status, 0, `probe failed: ${r.stderr}\n${r.stdout}`);
  return JSON.parse(fs.readFileSync(out, 'utf8'));
}

/** Extract a named top-level function declaration from source text (balanced braces). */
function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name}() not found`);
  const declStart = src.slice(Math.max(0, start - 6), start) === 'async ' ? start - 6 : start;
  let parens = 0;
  let i = src.indexOf('(', start);
  for (; i < src.length; i += 1) {
    if (src[i] === '(') parens += 1;
    else if (src[i] === ')') {
      parens -= 1;
      if (parens === 0) break;
    }
  }
  let depth = 0;
  let inBody = false;
  for (let j = src.indexOf('{', i); j < src.length; j += 1) {
    if (src[j] === '{') {
      depth += 1;
      inBody = true;
    } else if (src[j] === '}') {
      depth -= 1;
      if (inBody && depth === 0) return src.slice(declStart, j + 1);
    }
  }
  throw new Error(`could not extract ${name}()`);
}

// ---------------------------------------------------------------------------
// item 217: a hung brief request is aborted by the client timeout
// ---------------------------------------------------------------------------
test('fetchBriefText aborts a request that never answers (item 217)', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8');
  const body = extractFn(src, 'fetchBriefText');
  const make = (fetchImpl) =>
    new Function('fetch', 'AbortController', 'setTimeout', 'clearTimeout', 'encodeURIComponent', `${body}; return fetchBriefText;`)(
      fetchImpl, AbortController, setTimeout, clearTimeout, encodeURIComponent
    );

  // Hung request: fetch only settles when the abort signal fires.
  let constructed = 0;
  const hangingFetch = (url, opts) => {
    assert.equal(opts.signal instanceof AbortSignal, true, 'fetch must be given an abort signal');
    constructed += 1;
    return new Promise((_, reject) => {
      opts.signal.addEventListener('abort', () => reject(new Error('aborted')));
    });
  };
  const fn = make(hangingFetch);
  const t0 = Date.now();
  await assert.rejects(() => fn(7, 40), /aborted/);
  assert.equal(constructed, 1);
  assert.ok(Date.now() - t0 < 2000, 'must abort promptly, not hang');

  // Happy path still returns the trimmed brief.
  const okFetch = async () => ({ ok: true, status: 200, text: async () => 'Task #7 — brief\n\n' });
  assert.equal(await make(okFetch)(7, 500), 'Task #7 — brief');
});

// ---------------------------------------------------------------------------
// item 218: gitExec() timeout timer is unref'd
// ---------------------------------------------------------------------------
test('gitExec timeout timer is unref\'d so it cannot hold the event loop open (item 218)', () => {
  const dataDir = tmpDir('vibeclass-218-');
  const out = probe(
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const { gitExec } = await import(pathToFileURL(process.env.VC_ROOT + '/server/git-server.js').href);
    const orig = globalThis.setTimeout;
    const seen = [];
    globalThis.setTimeout = (...a) => { const t = orig(...a); seen.push(t); return t; };
    const r = await gitExec(['--version'], { timeoutMs: 60000 });
    globalThis.setTimeout = orig;
    const unrefd = seen.filter((t) => t && typeof t.hasRef === 'function' && t.hasRef() === false).length;
    fs.writeFileSync(process.env.VC_OUT, JSON.stringify({ ok: r.ok, timers: seen.length, unrefd }));
    `,
    dataDir
  );
  assert.equal(out.ok, true, 'git --version should run');
  assert.ok(out.timers >= 1, 'gitExec must arm a timeout timer');
  assert.equal(out.unrefd, out.timers, 'every gitExec timeout timer must be unref\'d');
});

// ---------------------------------------------------------------------------
// item 219: runCmd() timeout timer is unref'd
// ---------------------------------------------------------------------------
test('runCmd timeout timer is unref\'d so it cannot hold the event loop open (item 219)', () => {
  const dataDir = tmpDir('vibeclass-219-');
  const out = probe(
    `
    import fs from 'node:fs';
    import { pathToFileURL } from 'node:url';
    const { runCmd } = await import(pathToFileURL(process.env.VC_ROOT + '/server/sandbox.js').href);
    const orig = globalThis.setTimeout;
    const seen = [];
    globalThis.setTimeout = (...a) => { const t = orig(...a); seen.push(t); return t; };
    const r = await runCmd(process.execPath, ['-e', 'process.exit(0)'], { timeoutMs: 60000 });
    globalThis.setTimeout = orig;
    const unrefd = seen.filter((t) => t && typeof t.hasRef === 'function' && t.hasRef() === false).length;
    fs.writeFileSync(process.env.VC_OUT, JSON.stringify({ ok: r.ok, timers: seen.length, unrefd }));
    `,
    dataDir
  );
  assert.equal(out.ok, true);
  assert.ok(out.timers >= 1, 'runCmd must arm a timeout timer');
  assert.equal(out.unrefd, out.timers, 'every runCmd timeout timer must be unref\'d');
});

// ---------------------------------------------------------------------------
// item 220: readPointer() keeps serving the last pointer when the file is unreadable
// ---------------------------------------------------------------------------
test('readPointer keeps the previous pointer when current.json cannot be read (item 220)', () => {
  const dataDir = tmpDir('vibeclass-220-');
  const out = probe(
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const { CONFIG } = await import(pathToFileURL(process.env.VC_ROOT + '/server/config.js').href);
    const { getLiveInfo } = await import(pathToFileURL(process.env.VC_ROOT + '/server/deploy.js').href);
    const sha = 'abcdef1234567890abcdef1234567890abcdef12';
    const dir = path.join(CONFIG.dataDir, 'live', 'abcdef12-1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>x</title>');
    const ptr = path.join(CONFIG.dataDir, 'live', 'current.json');
    fs.writeFileSync(ptr, JSON.stringify({ sha, dir, deployedAt: 1 }));
    const first = getLiveInfo();
    // Wait out the pointer TTL, then make the pointer unreadable: a directory cannot be read
    // as text (EISDIR on Windows and POSIX) — that is a read error, not "nothing deployed".
    await new Promise((r) => setTimeout(r, 650));
    fs.rmSync(ptr, { force: true });
    fs.mkdirSync(ptr);
    const second = getLiveInfo();
    fs.rmSync(ptr, { recursive: true, force: true });
    fs.writeFileSync(ptr, JSON.stringify({ sha, dir, deployedAt: 1 }));
    const third = getLiveInfo();
    fs.writeFileSync(process.env.VC_OUT, JSON.stringify({ first, second, third }));
    `,
    dataDir
  );
  assert.equal(out.first.sha, 'abcdef1234567890abcdef1234567890abcdef12');
  assert.equal(out.second.sha, out.first.sha, 'unreadable pointer must keep the last live sha');
  assert.equal(out.third.sha, out.first.sha, 'pointer recovers once readable again');
});

// ---------------------------------------------------------------------------
// item 221: shutdown keeps its hard deadline armed across flushLogs()
// ---------------------------------------------------------------------------
test('shutdown clears its deadline only after flushLogs() (item 221)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server/index.js'), 'utf8');
  const flushAt = src.indexOf('await flushLogs()');
  const clearAt = src.indexOf('clearTimeout(deadline)');
  assert.ok(flushAt > 0, 'flushLogs() call not found');
  assert.ok(clearAt > flushAt, 'clearTimeout(deadline) must come after await flushLogs()');
  assert.doesNotMatch(src, /deadline\.unref/, 'the shutdown deadline must stay ref\'d so it can fire');
});
