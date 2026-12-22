// Wave 11 audit items (177-181):
//   177 logEvent(level, msg, details) serialises + redacts its structured details
//   178 applyFreezeCleanup clears task.submission so the next claimer starts clean
//   179 persistQueue removes queue.json.<pid>.tmp when the write/rename fails
//   180 the health badge reads "skipped" for { ok:null, skipped:true }
//   181 vibe.mjs scopeViolations rejects dotfiles/secrets like the server gate
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from './_helpers.mjs';
import { scopeViolations } from '../template/vibe.mjs';

function tmpDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  test.after(() => {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  });
  return d;
}

/** Run an in-process probe against a fresh temp data dir; returns parsed VC_OUT. */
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
  let depth = 0;
  let inBody = false;
  for (let i = src.indexOf('{', start); i < src.length; i += 1) {
    if (src[i] === '{') {
      depth += 1;
      inBody = true;
    } else if (src[i] === '}') {
      depth -= 1;
      if (inBody && depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`could not extract ${name}()`);
}

// ---------------------------------------------------------------------------
// item 177: logEvent keeps the details object (and redacts secrets in it)
// ---------------------------------------------------------------------------
test('logEvent serialises its details arg and redacts secrets there (item 177)', () => {
  const dataDir = tmpDir('vibeclass-177-');
  const res = probe(
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const { logEvent, flushLogs } = await import(pathToFileURL(process.env.VC_ROOT + '/server/logger.js').href);
    logEvent('warn', 'queue_persist_failed', { error: 'boom', path: 'data/q.json', token: 'supersecret123' });
    logEvent('error', 'plain message only');
    await flushLogs();
    const txt = fs.readFileSync(path.join(process.env.VC_DATA_DIR, 'server.log'), 'utf8');
    fs.writeFileSync(process.env.VC_OUT, JSON.stringify({ txt }));
    `,
    dataDir
  );
  const lines = res.txt.split(/\r?\n/).filter(Boolean);
  const failed = lines.find((l) => l.includes('queue_persist_failed'));
  assert.ok(failed, 'details line must be logged');
  assert.match(failed, /"error":"boom"/, 'details.error must reach the log');
  assert.match(failed, /"path":"data\/q\.json"/, 'details.path must reach the log');
  assert.ok(!failed.includes('supersecret123'), 'token in details must be redacted');
  assert.match(failed, /"token":"\*\*\*"/);
  const plain = lines.find((l) => l.includes('plain message only'));
  assert.ok(plain && !plain.includes('undefined'), '2-arg call sites stay clean');
});

// ---------------------------------------------------------------------------
// item 178: freeze cleanup clears the dropped submission
// ---------------------------------------------------------------------------
test('applyFreezeCleanup clears task.submission on returned tasks (item 178)', () => {
  const dataDir = tmpDir('vibeclass-178-');
  const res = probe(
    `
    import fs from 'node:fs';
    import { pathToFileURL } from 'node:url';
    const { applyFreezeCleanup } = await import(pathToFileURL(process.env.VC_ROOT + '/server/sprints.js').href);
    const mk = (id, status) => ({
      id, title: 't' + id, status, claimedBy: 's1', claimedAt: 1, history: [],
      submission: status === 'claimed' ? null : { sha: 'a'.repeat(40), branch: 'task-' + id, verdict: null },
    });
    const state = { counters: { activity: 0 }, activity: [], tasks: [mk(1, 'claimed'), mk(2, 'submitted'), mk(3, 'gating')] };
    applyFreezeCleanup(state, { drained: true, timedOut: false });
    fs.writeFileSync(process.env.VC_OUT, JSON.stringify({
      statuses: state.tasks.map((t) => t.status),
      subs: state.tasks.map((t) => t.submission),
      history: state.tasks.map((t) => t.history.map((h) => h.event)),
    }));
    `,
    dataDir
  );
  assert.deepEqual(res.statuses, ['backlog', 'backlog', 'backlog']);
  assert.deepEqual(res.subs, [null, null, null], 'no stale submission may survive on a backlog task');
  assert.deepEqual(res.history[1], ['rejected']);
});

// ---------------------------------------------------------------------------
// item 179: persistQueue removes its tmp file when the rename fails
// ---------------------------------------------------------------------------
test('persistQueue cleans up queue.json.<pid>.tmp on a failed write (item 179)', () => {
  const dataDir = tmpDir('vibeclass-179-');
  const res = probe(
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const { CONFIG } = await import(pathToFileURL(process.env.VC_ROOT + '/server/config.js').href);
    const { persistQueue } = await import(pathToFileURL(process.env.VC_ROOT + '/server/merge-queue.js').href);
    // queue.json is a DIRECTORY, so the rename onto it fails after the tmp file is written.
    fs.mkdirSync(CONFIG.queueFile, { recursive: true });
    persistQueue();
    const leftovers = fs.readdirSync(path.dirname(CONFIG.queueFile)).filter((f) => f.endsWith('.tmp'));
    fs.writeFileSync(process.env.VC_OUT, JSON.stringify({ leftovers }));
    `,
    dataDir
  );
  assert.deepEqual(res.leftovers, [], 'no *.tmp file may be left behind after a failed persist');
});

// ---------------------------------------------------------------------------
// item 180: the health badge reads "skipped" for a skipped audit
// ---------------------------------------------------------------------------
test('renderHealth badge shows "skipped" for { ok:null, skipped:true } (item 180)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8');
  const body = extractFn(src, 'renderHealth');
  const badge = { className: '', textContent: '' };
  const grid = { children: [], replaceChildren(...k) { this.children = k; } };
  const audit = { hidden: false, children: [], replaceChildren(...k) { this.children = k; } };
  const dom = { healthBadge: badge, healthGrid: grid, healthAudit: audit };
  const h = (tag, props = {}) => ({ tag, ...props });
  const renderHealth = new Function(
    'state', 'dom', 'h', 'fmtClock', 'fmtAgo', 'testCounts', 'auditLines',
    `${body}; return renderHealth;`
  )(
    { session: { sprint: { health: { ok: null, skipped: true, reason: 'gate queue still busy — health audit skipped' } } } },
    dom, h, () => '00:00', () => '', () => ({ pass: 0, fail: 0 }), () => ['⏭ skipped']
  );
  renderHealth();
  assert.equal(badge.textContent, 'skipped');
  assert.match(badge.className, /warn/, 'skipped is a warning, not an error');
  assert.equal(audit.hidden, false);
});

// ---------------------------------------------------------------------------
// item 181: vibe.mjs scope check mirrors the gate's dotfile / secret bans
// ---------------------------------------------------------------------------
test('scopeViolations rejects dotfiles and secret extensions like the gate (item 181)', () => {
  const allowed = ['src/**', '**/*.md'];
  for (const f of ['.env', '.env.local', '.github/workflows/ci.yml', '.gitignore', 'src/.env', 'certs/server.pem', 'keys/id.key']) {
    const v = scopeViolations([f], allowed);
    assert.equal(v.length, 1, `${f} must be a violation`);
    assert.match(v[0].reason, /protected path/, `${f} reason`);
  }
  assert.deepEqual(scopeViolations(['src/a.js', 'docs/notes.md'], allowed), []);
  // Existing protected paths still flagged.
  assert.equal(scopeViolations(['AGENTS.md'], allowed).length, 1);
});
