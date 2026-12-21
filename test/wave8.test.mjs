// Wave 8 audit items (162-166):
//   162 freeze-end health audit is skipped while a gate job is still in flight
//   163 spawn-helper releases its 90s cooldown on 422/502 validation responses
//   164 deploy() catch path removes a partial dist dir unless it is live / in history
//   165 POST /api/teacher/review has a cooldown (409 + Retry-After)
//   166 logger keeps logging after a transient write error (warn once on stderr)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { ROOT, api, startServer } from './_helpers.mjs';

function tmpDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  test.after(() => {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  });
  return d;
}

/** Run an in-process probe against a fresh temp data dir; returns parsed VC_OUT + stderr. */
function probe(script, dataDir) {
  const out = path.join(dataDir, 'probe-out.json');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, VC_DATA_DIR: dataDir, VC_ROOT: ROOT, VC_OUT: out, NO_COLOR: '1', LLM_DISABLED: '1' },
  });
  assert.equal(r.status, 0, `probe failed: ${r.stderr}\n${r.stdout}`);
  return { out: JSON.parse(fs.readFileSync(out, 'utf8')), stderr: String(r.stderr || '') };
}

async function teacherLogin(server) {
  const l = await api(server, 'POST', '/api/teacher/login', { body: { pin: '1234' } });
  assert.equal(l.status, 200, `teacher login failed: ${l.text}`);
  return l.data.token;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// item 162: drainGateQueue reports "not drained" while a gate job is in flight
// ---------------------------------------------------------------------------
test('drainGateQueue reports busy during a gate job and drained once idle (item 162)', () => {
  const dataDir = tmpDir('vibeclass-162-');
  const sha = 'a'.repeat(40);
  const res = probe(
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const dataDir = process.env.VC_DATA_DIR;
    const root = process.env.VC_ROOT;
    const sha = 'a'.repeat(40);
    fs.mkdirSync(dataDir, { recursive: true });
    // A pending gate job whose processing fails until the retry budget is spent (the store is
    // never initialised here), so the pump stays busy for ~1s.
    fs.writeFileSync(path.join(dataDir, 'queue.json'), JSON.stringify({
      updatedAt: Date.now(),
      jobs: [{ key: sha + '|task-1-demo', status: 'pending', attempts: 0, enqueuedAt: Date.now(),
        submission: { sha, branch: 'task-1-demo', studentId: 's1', id: 1, taskId: 1 } }],
    }));
    const mq = await import(pathToFileURL(path.join(root, 'server', 'merge-queue.js')).href);
    await mq.initMergeQueue();
    const busyNow = mq.isGateBusy();
    const sprints = await import(pathToFileURL(path.join(root, 'server', 'sprints.js')).href);
    const during = await sprints.drainGateQueue(150);
    const deadline = Date.now() + 10000;
    while (mq.isGateBusy() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    const after = await sprints.drainGateQueue(5000);
    fs.writeFileSync(process.env.VC_OUT, JSON.stringify({ busyNow, during, after, busyAfter: mq.isGateBusy() }));
    `,
    dataDir
  );

  assert.equal(res.out.busyNow, true, 'queue with a pending job must report busy');
  assert.equal(res.out.during.drained, false, 'drain() timing out must report drained:false');
  assert.equal(res.out.during.timedOut, true, 'the 150ms wait must be reported as a timeout');
  assert.equal(res.out.busyAfter, false, 'pump must finish the job once its retry budget is spent');
  assert.equal(res.out.after.drained, true, 'an idle queue must report drained:true');
  assert.equal(res.out.after.timedOut, false);
});

// ---------------------------------------------------------------------------
// item 163: spawn-helper cooldown is released after a 422 validation response
// ---------------------------------------------------------------------------
test('spawn-helper releases the 90s cooldown after a 422 invalid-JS response (item 163)', async () => {
  // Mock OpenAI-compatible endpoint: returns a draft whose main module has the required
  // exports but a syntax error, so the route answers 422 "invalid JavaScript".
  const mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      let slug = 'widget';
      try {
        const user = (JSON.parse(body).messages || []).map((m) => m.content).join('\n');
        const m = /Required main file: src\/features\/([a-z0-9-]+)\.js/.exec(user);
        if (m) slug = m[1];
      } catch {}
      const draft = {
        files: {
          [`src/features/${slug}.js`]: `export const id = '${slug}';\nexport const title = 'Broken draft';\nexport function mount(root) {\n  const broken = ;\n  root.textContent = String(broken);\n}\n`,
        },
        notes: 'mock draft with a syntax error',
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(draft) } }] }));
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const mockUrl = `http://127.0.0.1:${mock.address().port}`;

  const server = await startServer({
    extraEnv: { LLM_DISABLED: '', LLM_BASE_URL: mockUrl, LLM_MODEL: 'mock-llm', LLM_API_KEY: 'test-key' },
  });
  try {
    const tt = await teacherLogin(server);
    const j = await api(server, 'POST', '/api/join', { body: { name: 'Hana' } });
    assert.equal(j.status, 200, `join failed: ${j.text}`);
    const token = j.data.token || j.data.student.token;

    const created = await api(server, 'POST', '/api/teacher/tasks', {
      teacher: tt,
      body: {
        title: 'Widget counter',
        description: 'A counter widget',
        points: 10,
        allowedFiles: ['src/features/widget-counter*.js', 'test/widget-counter*.test.mjs'],
      },
    });
    assert.equal(created.status, 200, `manual task add failed: ${created.text}`);
    const task = created.data.task;
    assert.ok(task && task.id, `task missing: ${created.text}`);

    const start = await api(server, 'POST', '/api/teacher/sprint/start', { teacher: tt });
    assert.equal(start.status, 200, `sprint start failed: ${start.text}`);
    const claim = await api(server, 'POST', `/api/tasks/${task.id}/claim`, { token, body: { token } });
    assert.equal(claim.status, 200, `claim failed: ${claim.text}`);

    const first = await api(server, 'POST', `/api/tasks/${task.id}/spawn-helper`, { token, timeoutMs: 60000 });
    assert.equal(first.status, 422, `expected 422 invalid-JS response, got ${first.status}: ${first.text}`);
    assert.match(String(first.data.error || ''), /invalid JavaScript/);

    // Before the fix the 90s cooldown stayed set here and the retry got 429.
    const second = await api(server, 'POST', `/api/tasks/${task.id}/spawn-helper`, { token, timeoutMs: 60000 });
    assert.notEqual(second.status, 429, `cooldown must be released after a 422: ${second.text}`);
    assert.equal(second.status, 422, `expected the same 422 again, got ${second.status}: ${second.text}`);
  } finally {
    await server.stop();
    await new Promise((r) => mock.close(r));
  }
});

// ---------------------------------------------------------------------------
// item 164: deploy() catch path cleans up a partial dist dir
// ---------------------------------------------------------------------------
test('deploy() removes a partial dist dir on error unless it is live or in history (item 164)', () => {
  const setup = `
    const dataDir = process.env.VC_DATA_DIR;
    const liveDir = path.join(dataDir, 'live');
    fs.mkdirSync(liveDir, { recursive: true });
    const worktree = path.join(dataDir, 'wt');
    fs.mkdirSync(path.join(worktree, 'dist', 'features'), { recursive: true });
    fs.writeFileSync(path.join(worktree, 'dist', 'index.html'), '<h1>hi</h1>');
    fs.writeFileSync(path.join(worktree, 'dist', 'manifest.js'), 'export const features = ["features/widget.js"];');
    fs.writeFileSync(path.join(worktree, 'dist', 'features', 'widget.js'), 'export const id = "widget";');
    const { deploy } = await import(pathToFileURL(path.join(process.env.VC_ROOT, 'server', 'deploy.js')).href);
  `;

  // A) pointer write fails (current.json is a directory) → dist dir must be removed.
  const aDir = tmpDir('vibeclass-164a-');
  const a = probe(
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    ${setup}
    fs.mkdirSync(path.join(liveDir, 'current.json'), { recursive: true });
    const sha = 'abc12345' + '0'.repeat(32);
    const r = await deploy(sha, worktree);
    const leftover = fs.readdirSync(liveDir).filter((n) => /^abc12345-\\d+$/.test(n));
    fs.writeFileSync(process.env.VC_OUT, JSON.stringify({ ok: r.ok, error: r.error, leftover }));
    `,
    aDir
  );
  assert.equal(a.out.ok, false, 'deploy must fail when the pointer cannot be written');
  assert.equal(a.out.leftover.length, 0, `partial dist dir must be removed: ${JSON.stringify(a.out.leftover)}`);

  // B) pointer write succeeds, history write fails (history.json is a directory) → the dist
  //    dir is now the live pointer target and must be kept.
  const bDir = tmpDir('vibeclass-164b-');
  const b = probe(
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    ${setup}
    fs.mkdirSync(path.join(liveDir, 'history.json'), { recursive: true });
    const sha = 'abc12345' + '0'.repeat(32);
    const r = await deploy(sha, worktree);
    const leftover = fs.readdirSync(liveDir).filter((n) => /^abc12345-\\d+$/.test(n));
    let pointerDir = null;
    try { pointerDir = path.basename(JSON.parse(fs.readFileSync(path.join(liveDir, 'current.json'), 'utf8')).dir); } catch {}
    const kept = leftover.length === 1 && fs.existsSync(path.join(liveDir, leftover[0], 'index.html'));
    fs.writeFileSync(process.env.VC_OUT, JSON.stringify({ ok: r.ok, error: r.error, leftover, pointerDir, kept }));
    `,
    bDir
  );
  assert.equal(b.out.ok, false, 'deploy must fail when history cannot be written');
  assert.equal(b.out.leftover.length, 1, `live dist dir must be kept: ${JSON.stringify(b.out.leftover)}`);
  assert.equal(b.out.pointerDir, b.out.leftover[0], 'kept dir must be the one current.json points at');
  assert.equal(b.out.kept, true, 'kept dir must still contain index.html');
});

// ---------------------------------------------------------------------------
// item 165: POST /api/teacher/review is rate-limited
// ---------------------------------------------------------------------------
test('POST /api/teacher/review refuses repeats within the cooldown and reset clears it (item 165)', async () => {
  const server = await startServer();
  try {
    const tt = await teacherLogin(server);
    const first = await api(server, 'POST', '/api/teacher/review', { teacher: tt });
    assert.equal(first.status, 200, `first review failed: ${first.text}`);
    assert.ok(first.data && typeof first.data.summary === 'object', 'first review must return the summary');

    const again = await api(server, 'POST', '/api/teacher/review', { teacher: tt });
    assert.equal(again.status, 409, `repeat review must be 409 (got ${again.status}: ${again.text})`);
    assert.match(String(again.data.error || ''), /just ran|already running/);
    assert.ok(Number(again.data.retryAfterSec) >= 1, `expected retryAfterSec, got ${again.text}`);
    const retryAfter = Number(again.headers.get('retry-after'));
    assert.ok(retryAfter >= 1, `expected Retry-After header, got ${again.headers.get('retry-after')}`);

    const reset = await api(server, 'POST', '/api/teacher/reset', { teacher: tt });
    assert.equal(reset.status, 200, `reset failed: ${reset.text}`);
    const afterReset = await api(server, 'POST', '/api/teacher/review', { teacher: tt });
    assert.equal(afterReset.status, 200, `review after reset must run again: ${afterReset.text}`);
  } finally {
    await server.stop();
  }
});

// ---------------------------------------------------------------------------
// item 166: logger retries after a transient write failure, warning once
// ---------------------------------------------------------------------------
test('logger warns once on a transient write error and resumes logging on the next line (item 166)', () => {
  const dataDir = tmpDir('vibeclass-166-');
  const res = probe(
    `
    import fs from 'node:fs';
    import path from 'node:path';
    import { pathToFileURL } from 'node:url';
    const dataDir = process.env.VC_DATA_DIR;
    const logFile = path.join(dataDir, 'server.log');
    fs.mkdirSync(dataDir, { recursive: true });
    // A directory at the log path makes every append fail (a stand-in for a transient lock).
    fs.mkdirSync(logFile, { recursive: true });
    const logger = await import(pathToFileURL(path.join(process.env.VC_ROOT, 'server', 'logger.js')).href);
    logger.logEvent('info', 'first-fails');
    logger.logEvent('info', 'second-fails');
    await logger.flushLogs();
    // "Unlock" the file and log again — before the fix file logging stayed disabled forever.
    fs.rmSync(logFile, { recursive: true, force: true });
    logger.logEvent('info', 'third-succeeds');
    await logger.flushLogs();
    const content = fs.existsSync(logFile) && fs.statSync(logFile).isFile() ? fs.readFileSync(logFile, 'utf8') : '';
    fs.writeFileSync(process.env.VC_OUT, JSON.stringify({
      recovered: content.includes('third-succeeds'),
      hasFirst: content.includes('first-fails'),
    }));
    `,
    dataDir
  );

  const warnings = res.stderr.split('\n').filter((l) => l.includes('[logger] file logging failed'));
  assert.equal(warnings.length, 1, `expected exactly one stderr warning, got ${warnings.length}:\n${res.stderr}`);
  assert.equal(res.out.recovered, true, 'logging must resume on the next line after the error clears');
  assert.equal(res.out.hasFirst, false, 'lines written while the file was locked are not on disk');
});
