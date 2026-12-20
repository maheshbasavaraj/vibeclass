// VibeClass — bare git repo + smart HTTP via `git http-backend`.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { CONFIG, toGitPath } from './config.js';
import { basicAuth, findStudentByToken } from './auth.js';

const knownHeads = new Map(); // branch -> sha (last seen)
let submissionHandler = null;
let syncChain = Promise.resolve();

function git(args, opts = {}) {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd: opts.cwd,
        timeout: opts.timeoutMs || 60000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        });
      }
    );
  });
}

function bareArgs(...rest) {
  return ['--git-dir', toGitPath(CONFIG.repoDir), ...rest];
}

async function readHeads() {
  const map = new Map();
  const r = await git(bareArgs('for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads'));
  if (!r.ok) return map;
  for (const line of r.stdout.split(/\r?\n/)) {
    const idx = line.indexOf(' ');
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim();
    const sha = line.slice(idx + 1).trim();
    if (name && sha) map.set(name, sha);
  }
  return map;
}

export async function initRepo() {
  const repoDir = CONFIG.repoDir;
  const gitDir = toGitPath(repoDir);
  await fsp.mkdir(path.dirname(repoDir), { recursive: true });

  const headFile = path.join(repoDir, 'HEAD');
  if (!fs.existsSync(headFile)) {
    const init = await git(['init', '--bare', '-b', 'main', gitDir]);
    if (!init.ok) throw new Error(`git init failed: ${init.stderr.trim() || init.stdout.trim()}`);
  }

  await git(bareArgs('symbolic-ref', 'HEAD', 'refs/heads/main'));
  await git(bareArgs('config', 'receive.denyNonFastForwards', 'false'));
  await git(bareArgs('config', 'receive.denyDeletes', 'false'));
  await git(bareArgs('config', 'http.receivepack', 'true'));
  await git(bareArgs('config', 'http.uploadpack', 'true'));

  let mainSha = getMainSha();
  if (!mainSha) {
    // Seed main from template/ (idempotent: only when main does not exist).
    const tmp = path.join(CONFIG.workDir, `.seed-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
    await fsp.mkdir(tmp, { recursive: true });
    try {
      if (fs.existsSync(CONFIG.templateDir)) {
        const skip = new Set(['.git', 'dist', 'node_modules', '.vibe', 'TASK.md']);
        await fsp.cp(CONFIG.templateDir, tmp, {
          recursive: true,
          filter: (src) => {
            const rel = path.relative(CONFIG.templateDir, src);
            if (!rel) return true;
            return !rel.split(path.sep).some((part) => skip.has(part));
          },
        });
      }
      const init = await git(['init', '-q', '-b', 'main'], { cwd: tmp });
      if (!init.ok) throw new Error(`seed git init failed: ${init.stderr.trim()}`);
      const add = await git(['add', '-A'], { cwd: tmp });
      if (!add.ok) throw new Error(`seed git add failed: ${add.stderr.trim()}`);
      const commit = await git(
        [
          '-c', 'user.name=VibeClass',
          '-c', 'user.email=vibeclass@localhost',
          'commit', '-q', '--allow-empty',
          '-m', 'Initial classroom app scaffold',
        ],
        { cwd: tmp }
      );
      if (!commit.ok) throw new Error(`seed git commit failed: ${commit.stderr.trim()}`);
      const push = await git(['push', '-q', gitDir, 'HEAD:refs/heads/main'], { cwd: tmp });
      if (!push.ok) throw new Error(`seed git push failed: ${push.stderr.trim()}`);
      mainSha = getMainSha();
    } finally {
      try {
        await fsp.rm(tmp, { recursive: true, force: true });
      } catch {}
    }
  }

  // Seed known-heads map so the first sync only reports real changes.
  const heads = await readHeads();
  knownHeads.clear();
  for (const [branch, sha] of heads) knownHeads.set(branch, sha);
}

export function getMainSha() {
  try {
    const out = execFileSync(
      'git',
      bareArgs('rev-parse', '--verify', '--quiet', 'refs/heads/main'),
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }
    );
    const sha = String(out || '').trim();
    return /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

export function getBranchSha(branch) {
  if (typeof branch !== 'string' || !branch || branch.includes('..') || /[\s~^:?*\[\\]/.test(branch)) return null;
  try {
    const out = execFileSync(
      'git',
      bareArgs('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`),
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }
    );
    const sha = String(out || '').trim();
    return /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

export function setSubmissionHandler(fn) {
  submissionHandler = typeof fn === 'function' ? fn : null;
}

async function invokeHandler(student, branch, sha) {
  if (!submissionHandler) return;
  try {
    await Promise.resolve(submissionHandler({ student, branch, sha }));
  } catch {}
}

/**
 * Compare bare-repo branch heads against the last-known map and fire the
 * submission handler for changed non-main branches. Serialized.
 */
export function syncRefs(student) {
  const run = syncChain.then(async () => {
    const heads = await readHeads();
    if (!heads.size && !knownHeads.size) return;
    const changed = [];
    for (const [branch, sha] of heads) {
      if (knownHeads.get(branch) !== sha) changed.push({ branch, sha });
    }
    for (const branch of [...knownHeads.keys()]) {
      if (!heads.has(branch)) knownHeads.delete(branch);
    }
    for (const c of changed) {
      knownHeads.set(c.branch, c.sha);
      if (c.branch !== 'main' && c.branch !== 'HEAD') {
        await invokeHandler(student, c.branch, c.sha);
      }
    }
  });
  syncChain = run.then(
    () => {},
    () => {}
  );
  return run.catch(() => {});
}

export function syncRefsForStudent(student) {
  return syncRefs(student);
}

/** Used by the spawn-helper flow after it pushes a branch with git CLI directly. */
export function notifyBranchPush(student, branch, sha) {
  if (!branch || !sha) return Promise.resolve();
  const run = syncChain.then(async () => {
    knownHeads.set(branch, sha);
    await invokeHandler(student, branch, sha);
  });
  syncChain = run.then(
    () => {},
    () => {}
  );
  return run.catch(() => {});
}

function parseCgiHeaders(buf) {
  const i1 = buf.indexOf('\r\n\r\n');
  const i2 = buf.indexOf('\n\n');
  let idx = -1;
  let sepLen = 0;
  if (i1 >= 0 && (i2 < 0 || i1 < i2)) {
    idx = i1;
    sepLen = 4;
  } else if (i2 >= 0) {
    idx = i2;
    sepLen = 2;
  }
  if (idx < 0) return null;
  const headerText = buf.subarray(0, idx).toString('utf8');
  const body = buf.subarray(idx + sepLen);
  let status = 200;
  const headers = {};
  let hasContentType = false;
  let chunked = false;
  for (const line of headerText.split(/\r?\n/)) {
    if (!line) continue;
    const c = line.indexOf(':');
    if (c <= 0) continue;
    const key = line.slice(0, c).trim();
    const val = line.slice(c + 1).trim();
    if (/^status$/i.test(key)) {
      const m = /^(\d{3})/.exec(val);
      if (m) status = Number(m[1]);
    } else if (/^transfer-encoding$/i.test(key)) {
      // git http-backend chunk-encodes its own body when it has no Content-Length.
      // Node re-chunks whatever we write, so strip this header and de-chunk the body ourselves.
      if (/chunked/i.test(val)) chunked = true;
    } else if (/^(connection|keep-alive)$/i.test(key)) {
      // Connection management is Node's job.
    } else if (/^content-type$/i.test(key)) {
      headers[key] = val;
      hasContentType = true;
    } else {
      headers[key] = val;
    }
  }
  if (!hasContentType) headers['Content-Type'] = 'application/octet-stream';
  // NOTE: body is returned still chunk-framed when chunked=true; callers de-chunk
  // (streaming via makeDechunker, buffered via decodeChunkedBuffer).
  return { status, headers, body, chunked };
}

function decodeChunkedBuffer(buf) {
  const out = [];
  let rest = buf;
  for (;;) {
    const crlf = rest.indexOf('\r\n');
    if (crlf < 0) break;
    const sizeStr = rest.subarray(0, crlf).toString('ascii').split(';')[0].trim();
    const size = parseInt(sizeStr, 16);
    if (!Number.isFinite(size)) break;
    if (size === 0) break;
    if (rest.length < crlf + 2 + size + 2) break;
    out.push(rest.subarray(crlf + 2, crlf + 2 + size));
    rest = rest.subarray(crlf + 2 + size + 2);
  }
  return { body: Buffer.concat(out) };
}

function makeDechunker() {
  let buf = Buffer.alloc(0);
  let done = false;
  return {
    push(chunk) {
      if (done) return Buffer.alloc(0);
      buf = Buffer.concat([buf, chunk]);
      const out = [];
      for (;;) {
        const crlf = buf.indexOf('\r\n');
        if (crlf < 0) break;
        const sizeStr = buf.subarray(0, crlf).toString('ascii').split(';')[0].trim();
        const size = parseInt(sizeStr, 16);
        if (!Number.isFinite(size)) { done = true; break; }
        if (size === 0) { done = true; buf = Buffer.alloc(0); break; }
        if (buf.length < crlf + 2 + size + 2) break;
        out.push(buf.subarray(crlf + 2, crlf + 2 + size));
        buf = buf.subarray(crlf + 2 + size + 2);
      }
      return out.length === 1 ? out[0] : Buffer.concat(out);
    },
  };
}

export function handleGit(req, res) {
  let student = null;
  try {
    const basic = basicAuth(req);
    const authInfo = basic ? findStudentByToken(basic.pass) : null;
    if (!authInfo) {
      res.writeHead(401, {
        'WWW-Authenticate': 'Basic realm="vibeclass"',
        'Content-Type': 'text/plain; charset=utf-8',
      });
      res.end('Authentication required. Use your student id as username and your student token as password.\n');
      return;
    }
    student = authInfo.student;

    const rawUrl = req.originalUrl || req.url || '/';
    const qIdx = rawUrl.indexOf('?');
    const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    const queryString = qIdx >= 0 ? rawUrl.slice(qIdx + 1) : '';

    let pathInfo = rawPath;
    if (pathInfo.startsWith('/git/')) pathInfo = pathInfo.slice(4);
    else if (pathInfo === '/git') pathInfo = '/';
    if (!pathInfo.startsWith('/')) pathInfo = `/${pathInfo}`;

    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed\n');
      return;
    }

    const isReceivePack = method === 'POST' && /git-receive-pack/.test(pathInfo);
    const oldMain = isReceivePack ? getMainSha() : null;

    const env = {
      ...process.env,
      GIT_PROJECT_ROOT: toGitPath(path.dirname(CONFIG.repoDir)),
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: pathInfo,
      QUERY_STRING: queryString,
      REQUEST_METHOD: method,
      CONTENT_TYPE: req.headers['content-type'] || '',
      CONTENT_LENGTH: req.headers['content-length'] || '',
      REMOTE_USER: basic.user || student.id,
      REMOTE_ADDR: req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : '',
      HTTP_CONTENT_ENCODING: req.headers['content-encoding'] || '',
      REQUEST_URI: pathInfo + (queryString ? `?${queryString}` : ''),
      // Always serve protocol v0. Some git clients (git 2.56 on Windows) fail to
      // parse the v2 `ls-refs` reply over HTTP ("expected flush after ref listing"),
      // and v0 is universally supported for both fetch and push.
      GIT_PROTOCOL: '',
      HTTP_GIT_PROTOCOL: '',
    };

    let child;
    try {
      child = spawn('git', ['http-backend'], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('git backend unavailable\n');
      return;
    }

    let responded = false;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      try {
        res.end();
      } catch {}
    };
    const fail = (code, msg) => {
      if (responded) {
        finish();
        return;
      }
      responded = true;
      try {
        if (!res.headersSent) {
          res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`${msg}\n`);
          finished = true;
        } else {
          finish();
        }
      } catch {}
    };

    child.on('error', (e) => { if (process.env.GIT_DEBUG === '1') console.error('[githttp child error]', e && e.message); fail(500, 'Failed to start git http-backend'); });
    child.stderr.on('data', (d) => { if (process.env.GIT_DEBUG === '1') console.error('[githttp stderr]', d.toString().slice(0, 300)); });
    if (process.env.GIT_DEBUG === '1') {
      const t0 = Date.now();
      const dbg = (...a) => console.error('[githttp +' + (Date.now() - t0) + 'ms]', ...a);
      dbg(method, rawPath + (queryString ? '?' + queryString : ''), 'len=' + (req.headers['content-length'] || '-'), 'proto=' + (req.headers['git-protocol'] || '-'));
      req.on('data', (c) => dbg('req data', c.length));
      req.on('end', () => dbg('req end'));
      child.stdin.on('finish', () => dbg('stdin finish'));
      child.stdout.on('data', (c) => dbg('stdout data', c.length));
      child.stdout.on('end', () => dbg('stdout end'));
      child.on('close', (code) => dbg('child close', 'code=' + code, 'responded=' + responded, 'headersSent=' + res.headersSent));
      res.on('finish', () => dbg('res finish'));
      try {
        const sock = req.socket;
        sock.on('end', () => dbg('socket end (client FIN)'));
        sock.on('error', (e) => dbg('socket error', e.message));
        res.on('error', (e) => dbg('res error', e.message));
        sock.on('close', (hadErr) => dbg('socket close', 'hadErr=' + hadErr));
      } catch {}
      res.on('close', () => dbg('res close', 'writableEnded=' + res.writableEnded, 'reqComplete=' + req.complete));
      const origEnd = res.end.bind(res);
      res.end = (...args) => { dbg('res.end called', 'headersSent=' + res.headersSent, 'writableEnded=' + res.writableEnded, 'chunked=' + !!res.chunkedEncoding); try { return origEnd(...args); } catch (e) { dbg('res.end threw', e.message); throw e; } };
    }
    child.stdin.on('error', () => {});
    req.on('aborted', () => {
      try {
        child.kill();
      } catch {}
    });

    if (method === 'POST') {
      req.on('error', () => {
        try {
          child.kill();
        } catch {}
      });
      req.pipe(child.stdin);
    } else {
      try {
        child.stdin.end();
      } catch {}
    }

    const afterResponse = () => {
      if (isReceivePack && student) syncRefs(student).catch(() => {});
    };

    if (!isReceivePack) {
      // Stream: parse CGI headers from the first chunk(s), then relay body.
      let headerBuf = Buffer.alloc(0);
      let parsed = null;
      let dechunker = null;
      child.stdout.on('data', (chunk) => {
        if (parsed) {
          try {
            const out = dechunker ? dechunker.push(chunk) : chunk;
            if (out.length) res.write(out);
          } catch {}
          return;
        }
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const p = parseCgiHeaders(headerBuf);
        if (p) {
          parsed = p;
          responded = true;
          try {
            res.writeHead(p.status, p.headers);
            if (p.chunked) {
              dechunker = makeDechunker();
              const out = dechunker.push(p.body);
              if (out.length) res.write(out);
            } else if (p.body.length) {
              res.write(p.body);
            }
          } catch {}
          headerBuf = Buffer.alloc(0);
        }
      });
      child.stdout.on('end', () => {
        if (!responded) {
          fail(502, 'Malformed response from git backend');
          return;
        }
        finish();
        afterResponse();
      });
      child.on('close', () => {
        if (!responded) fail(502, 'git backend closed without a response');
        else finish();
      });
    } else {
      // Buffer receive-pack output so we can enforce the main-branch guard.
      const chunks = [];
      child.stdout.on('data', (chunk) => chunks.push(chunk));
      child.on('close', () => {
        const buf = Buffer.concat(chunks);
        let p = parseCgiHeaders(buf);
        if (!p) {
          fail(502, 'Malformed response from git backend');
          afterResponse();
          return;
        }
        if (p.chunked) p = { ...p, body: decodeChunkedBuffer(p.body).body };
        let blocked = false;
        try {
          if (oldMain !== getMainSha()) {
            blocked = true;
            const gd = toGitPath(CONFIG.repoDir);
            if (oldMain) {
              execFileSync('git', ['--git-dir', gd, 'update-ref', 'refs/heads/main', oldMain], {
                stdio: 'ignore',
                windowsHide: true,
              });
            } else {
              execFileSync('git', ['--git-dir', gd, 'update-ref', '-d', 'refs/heads/main'], {
                stdio: 'ignore',
                windowsHide: true,
              });
            }
          }
        } catch {}
        responded = true;
        try {
          if (blocked) {
            res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Direct pushes to main are not allowed. Push to your task branch (task-<id>-<slug>) instead.\n');
            finished = true;
          } else {
            res.writeHead(p.status, p.headers);
            if (p.body && p.body.length) res.write(p.body);
            res.end();
            finished = true;
          }
        } catch {}
        afterResponse();
      });
    }
  } catch {
    try {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('git server error\n');
      } else {
        res.end();
      }
    } catch {}
  }
}
