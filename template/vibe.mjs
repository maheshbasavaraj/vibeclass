#!/usr/bin/env node
// VibeClass student CLI — Node built-ins only. Zero dependencies.
//   node vibe.mjs start --task <id>       claim a task + create its branch + write TASK.md
//   node vibe.mjs submit [-m "msg"]       scope-check + build + test, commit, push your task branch to the gate
//   node vibe.mjs submit --dry-run        run the local checks only (no commit, no push)
//   node vibe.mjs submit --force          skip the local checks and push anyway
//   node vibe.mjs status [--json]         show your task status, verdict, checks
//   node vibe.mjs whoami [--json]         show your student id, points and active task
//   node vibe.mjs release [--task <id>]   give your claimed task back to the backlog
//   node vibe.mjs brief                   print TASK.md
//   node vibe.mjs help                    show help
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const TASK_FILE = path.join(ROOT, 'TASK.md');
const STATE_FILE = path.join(ROOT, '.vibe', 'state.json');
const DIST_INDEX = path.join(ROOT, 'dist', 'index.html');

// ── pretty output ────────────────────────────────────────────────────────────
const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const c = {
  bold: (s) => paint('1', s),
  dim: (s) => paint('2', s),
  red: (s) => paint('31', s),
  green: (s) => paint('32', s),
  yellow: (s) => paint('33', s),
  blue: (s) => paint('34', s),
  magenta: (s) => paint('35', s),
  cyan: (s) => paint('36', s),
};
const log = (...a) => console.log(...a);
const die = (msg, hint) => {
  console.error(c.red(`✖ ${msg}`));
  if (hint) console.error(c.dim(`  ${hint}`));
  process.exit(1);
};

// ── git helpers ──────────────────────────────────────────────────────────────
function git(args, { allowFail = false, inherit = false } = {}) {
  try {
    // -c credential.helper= disables Windows Git Credential Manager here: the
    // repo URL already carries student credentials, and GCM's GUI selector would
    // block non-interactive runs (IDE agents, scripts) forever waiting for a click.
    // NEVER call git without it — every invocation in this file goes through git().
    const out = execFileSync('git', ['-c', 'credential.helper=', ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return inherit ? '' : String(out).trim();
  } catch (err) {
    if (allowFail) return null;
    const stderr = err?.stderr ? String(err.stderr).trim() : '';
    die(`git ${args[0]} failed${stderr ? `: ${stderr}` : ''}`);
  }
}

/** Run a local node script (build / tests) with inherited stdio. Never throws. */
function runNode(args, { timeoutMs = 180000 } = {}) {
  try {
    execFileSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit', timeout: timeoutMs });
    return { ok: true, code: 0 };
  } catch (err) {
    const code = typeof err?.status === 'number' ? err.status : 1;
    return { ok: false, code, timeout: err?.code === 'ETIMEDOUT' };
  }
}

/**
 * Parse the origin URL. Expected form: http://<user>:<token>@<host>:<port>/git/class.git
 * Returns { base, token, user, host, protocol, repoPath }.
 */
export function parseRemoteUrl(raw) {
  if (!raw || typeof raw !== 'string') throw new Error('no remote URL');
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`unrecognized remote URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`remote must be http(s) (got ${url.protocol}//…). Expected http://<user>:<token>@host:port/git/class.git`);
  }
  const parts = decodeURIComponent(url.username || '').split(':');
  const user = parts[0] || '';
  const token = parts.slice(1).join(':') || '';
  // Some clients split user:token into username/password
  const pass = url.password ? decodeURIComponent(url.password) : '';
  if (!user || (!token && !pass)) {
    throw new Error('remote URL has no student credentials. Re-clone with `git -c credential.helper= clone <url>` using the URL from the join screen: http://<id>:<token>@host:port/git/class.git');
  }
  return {
    base: url.origin,
    host: url.host,
    protocol: url.protocol.replace(':', ''),
    user,
    token: token || pass,
  };
}

function remote() {
  const raw = git(['remote', 'get-url', 'origin'], { allowFail: true });
  if (!raw) die('no git remote named "origin"', 'Clone the repo with the URL shown on the VibeClass join screen.');
  try {
    return parseRemoteUrl(raw);
  } catch (err) {
    die(err.message);
  }
}

// ── allowedFiles scope matching (mirrors the server gate) ────────────────────
/** Normalize a repo-relative path to forward slashes without a leading "./". */
export function normalizeRepoPath(p) {
  return String(p ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

/** Convert a glob (`*`, `**`, `?`) to an anchored RegExp; same rules as the server gate. */
export function globToRegExp(glob) {
  const s = normalizeRepoPath(glob);
  let re = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '*') {
      if (s[i + 1] === '*') {
        if (s[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

/** True when `filePath` matches the glob. */
export function globMatch(glob, filePath) {
  try {
    return globToRegExp(glob).test(normalizeRepoPath(filePath));
  } catch {
    return false;
  }
}

// Files no student task may ever touch (the gate blocks these even if a glob matches).
export const FORBIDDEN_PATHS = [
  /^AGENTS\.md$/i,
  /^vibe\.mjs$/i,
  /^scripts\//i,
  /^package(-lock)?\.json$/i,
  /^index\.html$/i,
  /^src\/main\.js$/i,
];

export function isForbiddenPath(filePath) {
  const f = normalizeRepoPath(filePath);
  return FORBIDDEN_PATHS.some((re) => re.test(f));
}

/**
 * Compare changed files against a task's allowedFiles globs.
 * Returns [] when everything is in scope, else [{ file, reason }].
 */
export function scopeViolations(changedFiles, allowedFiles = []) {
  const globs = Array.isArray(allowedFiles) ? allowedFiles.map(normalizeRepoPath).filter(Boolean) : [];
  const violations = [];
  for (const raw of Array.isArray(changedFiles) ? changedFiles : []) {
    const file = normalizeRepoPath(raw);
    if (!file) continue;
    if (isForbiddenPath(file)) {
      violations.push({ file, reason: 'protected path — students never edit this' });
    } else if (globs.length === 0) {
      violations.push({ file, reason: 'task has no allowedFiles listed' });
    } else if (!globs.some((g) => globMatch(g, file))) {
      violations.push({ file, reason: 'not in task.allowedFiles' });
    }
  }
  return violations;
}

// ── HTTP helpers ─────────────────────────────────────────────────────────────
async function api(remoteInfo, method, pathname, { token, body, timeoutMs = 20000, soft = false } = {}) {
  const url = new URL(pathname, remoteInfo.base + '/');
  if (token && method === 'GET') url.searchParams.set('token', token);
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: {
        accept: 'application/json',
        ...(token ? { 'x-student-token': token } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (soft) return { ok: false, status: 0, data: { error: `cannot reach VibeClass server at ${remoteInfo.base}` } };
    die(`cannot reach VibeClass server at ${remoteInfo.base}`, `${err?.cause?.code ?? err?.message ?? err}. Is the server running and are you on the class network?`);
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text.slice(0, 300) || `HTTP ${res.status}` };
  }
  return { ok: res.ok, status: res.status, data };
}

// ── local state (.vibe/, gitignored) ─────────────────────────────────────────
function readState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}
function writeState(patch) {
  const next = { ...readState(), ...patch };
  mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(next, null, 2) + '\n');
  return next;
}

// ── TASK.md ──────────────────────────────────────────────────────────────────
export function renderTaskMd(task) {
  const lines = [];
  lines.push(`# Task #${task.id} — ${task.title}`);
  lines.push('');
  if (task.points != null || task.difficulty) {
    lines.push(`> ${task.points ?? '?'} pts · difficulty: ${task.difficulty ?? '?'} · branch: \`${task.branch}\``);
    lines.push('');
  }
  lines.push('## What to build');
  lines.push('');
  lines.push(task.description || '(no description)');
  lines.push('');
  if (Array.isArray(task.acceptance) && task.acceptance.length) {
    lines.push('## Acceptance criteria');
    lines.push('');
    for (const a of task.acceptance) lines.push(`- [ ] ${a}`);
    lines.push('');
  }
  lines.push('## Allowed files (edit ONLY these)');
  lines.push('');
  const allowed = Array.isArray(task.allowedFiles) ? task.allowedFiles : [];
  if (allowed.length) for (const f of allowed) lines.push(`- \`${f}\``);
  else lines.push('- (none listed — ask the teacher)');
  lines.push('');
  lines.push('## Workflow');
  lines.push('');
  lines.push('1. Read `AGENTS.md` and the sample features in `src/features/`.');
  lines.push('2. Implement the feature + its tests inside the allowed files.');
  lines.push('3. Run `node scripts/build.mjs` and `node --test test/` until both pass.');
  lines.push('4. Run `node vibe.mjs submit -m "feat: ..."` to push branch `' + task.branch + '` to the gate (add `--dry-run` to check locally first).');
  lines.push('5. Watch with `node vibe.mjs status`. If rejected, fix and submit again.');
  lines.push('');
  return lines.join('\n');
}

function writeTaskMd(task) {
  writeFileSync(TASK_FILE, renderTaskMd(task), 'utf8');
}

function taskIdFromBranch(branch) {
  const m = /^task-(\d+)-/.exec(branch || '');
  return m ? Number(m[1]) : null;
}

function assertCleanTree(action) {
  const dirty = git(['status', '--porcelain'], { allowFail: true });
  if (dirty) {
    die(`working tree has uncommitted changes — cannot ${action}`, 'Commit them (`git add -A && git commit -m "wip"`) or stash them first.');
  }
}

/** Files that differ from origin/main: committed on this branch, staged, unstaged and untracked. */
function changedFiles() {
  const files = new Set();
  const add = (out) => {
    for (const line of String(out || '').split(/\r?\n/)) {
      const f = normalizeRepoPath(line);
      if (f) files.add(f);
    }
  };
  add(git(['diff', '--name-only', 'origin/main...HEAD'], { allowFail: true }) || '');
  add(git(['diff', '--name-only'], { allowFail: true }) || '');
  add(git(['diff', '--cached', '--name-only'], { allowFail: true }) || '');
  add(git(['ls-files', '--others', '--exclude-standard'], { allowFail: true }) || '');
  return [...files].sort();
}

/** Look up a task's allowedFiles from the server snapshot. Never dies — returns { allowedFiles, error }. */
async function lookupAllowedFiles(rem, taskId) {
  if (!taskId) return { allowedFiles: null, error: 'unknown task id (no TASK.md / branch task-N-…)' };
  const st = await api(rem, 'GET', '/api/state', { token: rem.token, timeoutMs: 10000, soft: true });
  if (!st.ok) return { allowedFiles: null, error: `could not load /api/state (${st.data?.error || `HTTP ${st.status}`})` };
  const tasks = Array.isArray(st.data?.tasks) ? st.data.tasks : [];
  const task = tasks.find((t) => Number(t.id) === Number(taskId));
  if (!task) return { allowedFiles: null, error: `task #${taskId} was not found in /api/state` };
  const allowedFiles = Array.isArray(task.allowedFiles) ? task.allowedFiles.map(String) : [];
  return { allowedFiles, error: null };
}

// ── commands ─────────────────────────────────────────────────────────────────
async function cmdStart(args) {
  const idx = args.indexOf('--task');
  const idRaw = idx >= 0 ? args[idx + 1] : args.find((a) => /^\d+$/.test(a));
  const taskId = Number(idRaw);
  if (!idRaw || !Number.isInteger(taskId) || taskId <= 0) die('usage: node vibe.mjs start --task <id>');

  const rem = remote();
  log(c.dim(`→ claiming task #${taskId} as ${rem.user} @ ${rem.base} …`));

  let res = await api(rem, 'POST', `/api/tasks/${taskId}/claim`, { token: rem.token, body: { token: rem.token } });
  let task = res?.data?.task ?? null;
  let branch = res?.data?.branch ?? task?.branch ?? null;

  if (!res.ok) {
    const msg = res.data?.error || `claim failed (HTTP ${res.status})`;
    // Already claimed by me? Then just continue with the existing task.
    const me = await api(rem, 'GET', '/api/me', { token: rem.token });
    const mine = me?.data?.task;
    if (mine && Number(mine.id) === taskId) {
      task = mine;
      branch = mine.branch;
      log(c.yellow(`ℹ task #${taskId} is already yours — continuing.`));
    } else {
      console.error(c.red(`✖ ${msg}`));
      if (res.status === 409 && mine) {
        console.error(c.dim(`  You already have an active task: #${mine.id} "${mine.title}" (${mine.status}). Submit or release it first (\`node vibe.mjs release\`).`));
      } else if (res.status === 409) {
        console.error(c.dim('  Another student may have claimed it, the sprint may not be running, or it is no longer in the backlog.'));
      }
      process.exit(1);
    }
  }
  if (!task || !branch) die('server did not return a task/branch — is the server up to date?');

  // Stop credential helpers from ever prompting inside this repo.
  git(['config', '--local', 'credential.helper', ''], { allowFail: true });
  writeTaskMd(task);
  writeState({ taskId: Number(task.id), branch });
  log(c.green(`✔ TASK.md written for #${task.id} "${task.title}"`));

  log(c.dim('→ fetching origin …'));
  git(['fetch', 'origin']);

  const current = git(['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true }) || '';
  const localExists = Boolean(git(['show-ref', '--verify', `refs/heads/${branch}`], { allowFail: true }));

  const hasOriginMain = git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main'], { allowFail: true }) !== null;
  if (!hasOriginMain) die('could not find origin/main after fetch', 'Is this the class repo? Try `git fetch origin`.');

  if (localExists) {
    const ahead = git(['rev-list', '--count', `origin/main..${branch}`], { allowFail: true });
    if (current !== branch) {
      assertCleanTree(`switch to ${branch}`);
      git(['checkout', branch]);
    }
    if (Number(ahead) > 0) {
      log(c.cyan(`↻ branch ${branch} already exists with ${ahead} commit(s) — reusing it.`));
    } else if (current !== branch) {
      git(['reset', '--hard', 'origin/main']);
      log(c.cyan(`↻ branch ${branch} existed but was empty — fast-forwarded to origin/main.`));
    }
  } else {
    if (current !== branch) assertCleanTree(`create branch ${branch}`);
    git(['checkout', '-b', branch, 'origin/main']);
    log(c.cyan(`✔ on new branch ${branch} (from origin/main)`));
  }
  writeState({ taskId: Number(task.id), branch });

  log('');
  log(c.bold('Next steps'));
  log(`  1. Read ${c.cyan('TASK.md')} and ${c.cyan('AGENTS.md')}`);
  log(`  2. Edit ONLY: ${(task.allowedFiles || []).map((f) => c.magenta(f)).join(', ') || '(none listed)'}`);
  log(`  3. ${c.cyan('node scripts/build.mjs')} && ${c.cyan('node --test test/')}`);
  log(`  4. ${c.cyan('node vibe.mjs submit --dry-run')} to check locally, then ${c.cyan('node vibe.mjs submit -m "feat: …"')}`);
  log(`  5. ${c.cyan('node vibe.mjs status')} to watch the gate`);
  log('');
}

async function cmdSubmit(args) {
  const dryRun = args.includes('--dry-run');
  const force = args.includes('--force');
  const mi = args.indexOf('-m');
  const mIdx = mi >= 0 ? mi : args.indexOf('--message');
  const message = mIdx >= 0 && args[mIdx + 1] ? args[mIdx + 1] : null;

  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true }) || '';
  if (!/^task-\d+-/.test(branch)) {
    die(`current branch "${branch || '?'}" is not a task branch`, 'Run `node vibe.mjs start --task <id>` first (branches look like task-<id>-<slug>).');
  }
  const taskId = taskIdFromBranch(branch) ?? readState().taskId;
  const rem = remote();

  log(c.bold(`Local checks for ${branch}`) + c.dim(dryRun ? '  (dry run — nothing will be committed or pushed)' : ''));

  // 1. Scope pre-check: every changed file must match task.allowedFiles.
  let scopeOk = true;
  const changed = changedFiles();
  if (force) {
    log(c.yellow('ℹ --force: skipping scope check'));
  } else if (changed.length === 0) {
    log(c.yellow('ℹ scope: no changed files vs origin/main yet.'));
  } else {
    const scope = await lookupAllowedFiles(rem, taskId);
    if (scope.allowedFiles) {
      const violations = scopeViolations(changed, scope.allowedFiles);
      if (violations.length) {
        scopeOk = false;
        console.error(c.red('✖ scope check failed — these changed files are outside task allowedFiles:'));
        for (const v of violations) console.error(`  - ${c.magenta(v.file)} ${c.dim(`(${v.reason})`)}`);
        console.error(c.dim(`  allowed: ${scope.allowedFiles.join(', ') || '(none listed)'}`));
      } else {
        log(c.green(`✔ scope: ${changed.length} changed file(s) match task #${taskId} allowedFiles`));
      }
    } else {
      log(c.yellow(`ℹ scope check skipped: ${scope.error}`));
    }
  }

  // 2. Build + tests (abort clearly on failure unless --force).
  let checksOk = true;
  if (force) {
    log(c.yellow('ℹ --force: skipping build + tests'));
  } else {
    if (!existsSync(DIST_INDEX)) log(c.yellow('ℹ dist/ is missing or stale — the build will regenerate it.'));
    log(c.dim('→ node scripts/build.mjs'));
    const b = runNode(['scripts/build.mjs']);
    if (b.ok) {
      log(c.green('✔ build passed'));
    } else {
      checksOk = false;
      console.error(c.red(`✖ build failed${b.timeout ? ' (timed out)' : ` (exit ${b.code})`} — fix it before submitting.`));
    }
    if (checksOk) {
      log(c.dim('→ node --test test/'));
      const t = runNode(['--test', 'test/']);
      if (t.ok) {
        log(c.green('✔ tests passed'));
      } else {
        checksOk = false;
        console.error(c.red(`✖ tests failed${t.timeout ? ' (timed out)' : ` (exit ${t.code})`} — fix them before submitting.`));
      }
    } else {
      log(c.yellow('ℹ tests skipped because the build failed.'));
    }
  }

  const ok = scopeOk && checksOk;
  if (dryRun) {
    log('');
    if (ok) {
      log(c.green('✔ dry run passed — nothing was committed or pushed.'));
      log(c.dim('  Run `node vibe.mjs submit -m "feat: …"` to send it to the gate.'));
    } else {
      console.error(c.red('✖ dry run failed — nothing was committed or pushed.'));
      console.error(c.dim('  Fix the problems above and run `node vibe.mjs submit --dry-run` again.'));
    }
    process.exit(ok ? 0 : 1);
  }
  if (!ok) {
    die(
      'local checks failed — nothing was committed or pushed',
      'Fix the problems above, then run `node vibe.mjs submit --dry-run` to re-check. `--force` skips the checks (not recommended).',
    );
  }

  git(['add', '-A']);
  const staged = git(['diff', '--cached', '--quiet'], { allowFail: true });
  const hasStaged = staged === null; // exit 1 => there ARE staged changes
  if (hasStaged) {
    const msg = message ? `${message} [task-${taskId}]` : `task ${taskId}: update`;
    git(['commit', '-m', msg]);
    log(c.green(`✔ committed: ${msg}`));
  } else {
    log(c.yellow('ℹ nothing new to commit — pushing existing commits.'));
  }

  const headSha = git(['rev-parse', '--short', 'HEAD'], { allowFail: true }) || '?';
  log(c.dim(`→ pushing ${branch} (${headSha}) to the gate …`));
  const push = git(['push', '--force-with-lease', 'origin', `HEAD:${branch}`], { allowFail: true });
  if (push === null) die('push failed', 'Check your connection, or that the branch is yours. Plain HTTP rejects pushes to main — only your task-<id>-<slug> branch.');

  writeState({ taskId, branch });
  log(c.green(`✔ pushed ${branch} (${headSha})`));
  log('');
  log(c.bold('Gate is running:') + ' scope → syntax → build → tests → AI review → merge → deploy');
  log(`  Dashboard: ${c.cyan(rem.base + '/')}`);
  log(`  Console:   ${c.cyan('node vibe.mjs status')}`);
  log('');
}

function statusIcon(ok) {
  return ok === true ? c.green('✔') : ok === false ? c.red('✖') : c.yellow('•');
}

/** Machine-readable status payload for `status --json` (pure, exported for tests). */
export function buildStatusPayload({ student, task, phase = null, serverNow = null } = {}) {
  const s = student || {};
  return {
    student: {
      id: s.id ?? null,
      name: s.name ?? null,
      points: s.points ?? null,
      completed: s.completed ?? null,
      helpers: s.helpers ?? null,
    },
    task: task
      ? {
          id: task.id ?? null,
          title: task.title ?? null,
          status: task.status ?? null,
          branch: task.branch ?? null,
          points: task.points ?? null,
        }
      : null,
    submission: task?.submission ?? null,
    verdict: task?.submission?.verdict ?? null,
    phase: phase ?? null,
    serverNow: serverNow ?? null,
  };
}

async function cmdStatus(args = []) {
  const asJson = args.includes('--json');
  const rem = remote();
  const me = await api(rem, 'GET', '/api/me', { token: rem.token });
  if (!me.ok) die(me.data?.error || `could not load /api/me (HTTP ${me.status})`, 'Is your token still valid? Re-join the class if needed.');
  const student = me.data?.student;
  const studentId = student?.id;

  const st = await api(rem, 'GET', '/api/state', { token: rem.token });
  if (!st.ok) die(st.data?.error || `could not load /api/state (HTTP ${st.status})`);
  const snap = st.data || {};
  const tasks = Array.isArray(snap.tasks) ? snap.tasks : [];
  const activeStatuses = new Set(['claimed', 'submitted', 'gating', 'rejected']);

  let task = tasks.find((t) => t.claimedBy === studentId && activeStatuses.has(t.status)) || null;
  if (!task) {
    // Most recent task of mine that has a submission
    const mine = tasks
      .filter((t) => (t.claimedBy === studentId || t.submission?.studentId === studentId) && t.submission)
      .sort((a, b) => (b.submission?.at ?? 0) - (a.submission?.at ?? 0));
    task = mine[0] || null;
  }
  if (!task) {
    const meTask = me.data?.task;
    if (meTask) task = meTask;
  }

  const phase = snap.session?.sprint?.phase ?? null;
  if (asJson) {
    log(JSON.stringify(buildStatusPayload({ student, task, phase, serverNow: snap.serverNow ?? Date.now() }), null, 2));
    return;
  }

  log(c.bold(`VibeClass — ${student?.name ?? rem.user}${student?.points != null ? ` · ${student.points} pts · ${student.completed ?? 0} merged` : ''}`));
  if (!task) {
    log(c.dim('No task claimed yet. Run `node vibe.mjs start --task <id>` to grab one from the board.'));
    return;
  }
  const s = task.submission;
  const statusColor = { merged: c.green, rejected: c.red, gating: c.yellow, submitted: c.yellow, claimed: c.cyan }[task.status] || ((x) => x);
  log('');
  log(`${c.bold(`#${task.id} ${task.title}`)}  ${statusColor(String(task.status).toUpperCase())}${task.points != null ? c.dim(`  · ${task.points} pts`) : ''}`);
  log(c.dim(`branch: ${task.branch}`));

  if (!s) {
    log(c.dim('No submission pushed yet. Finish, test, then `node vibe.mjs submit -m "…"`.'));
    return;
  }
  log('');
  const verdict = s.verdict ?? 'queued';
  const verdictLine = s.verdict === 'approved'
    ? c.green('✔ approved')
    : s.verdict === 'rejected'
      ? c.red('✖ rejected')
      : c.yellow('⏳ ' + verdict + ' — gate running…');
  log(`attempt ${s.attempt ?? 1} · ${c.cyan(String(s.sha ?? '').slice(0, 7))} · ${verdictLine}`);
  if (s.reason) log(c.red(`reason: ${s.reason}`));
  if (Array.isArray(s.checks) && s.checks.length) {
    log('');
    for (const chk of s.checks) {
      const detail = chk.detail ? c.dim(' — ' + String(chk.detail).split('\n').slice(0, 4).join('\n    ')) : '';
      const ms = chk.ms != null ? c.dim(` (${chk.ms}ms)`) : '';
      log(`  ${statusIcon(chk.ok)} ${String(chk.name).padEnd(10)}${ms}${detail}`);
    }
  }
  if (s.review?.summary) {
    log('');
    log(c.dim(`review: ${s.review.summary}`));
    for (const issue of s.review.issues || []) {
      log(c.dim(`  - [${issue.severity ?? 'nit'}] ${issue.message}${issue.file ? ` (${issue.file})` : ''}`));
    }
  }
  log('');
  if (s.verdict === 'rejected') log(c.yellow('Fix the failed checks, run build + tests, then `node vibe.mjs submit` again.'));
  if (s.verdict === 'approved') log(c.green('🎉 Merged and live! Claim another task with `node vibe.mjs start --task <id>`.'));
}

async function cmdWhoami(args = []) {
  const rem = remote();
  const me = await api(rem, 'GET', '/api/me', { token: rem.token });
  if (!me.ok) die(me.data?.error || `could not load /api/me (HTTP ${me.status})`, 'Is your token still valid? Re-join the class if needed.');
  const student = me.data?.student || { id: rem.user, name: rem.user };
  const task = me.data?.task || null;

  if (args.includes('--json')) {
    log(JSON.stringify({ student, task, base: rem.base }, null, 2));
    return;
  }

  log(`${c.bold(student.name ?? rem.user)} ${c.dim(`· ${student.id ?? rem.user}`)}`);
  log(`  points: ${c.cyan(String(student.points ?? 0))}  merged: ${c.cyan(String(student.completed ?? 0))}  helpers: ${student.helpers ?? 0}`);
  if (task) {
    log(`  active task: ${c.bold(`#${task.id} ${task.title}`)} ${c.dim(`(${task.status} · ${task.branch})`)}`);
  } else {
    log(c.dim('  active task: none — run `node vibe.mjs start --task <id>` to claim one.'));
  }
  log(c.dim(`  server: ${rem.base}`));
}

async function cmdRelease(args = []) {
  const ti = args.indexOf('--task');
  let taskId = null;
  if (ti >= 0) {
    taskId = Number(args[ti + 1]);
    if (!Number.isInteger(taskId) || taskId <= 0) die('usage: node vibe.mjs release [--task <id>]');
  }

  const rem = remote();
  if (!taskId) {
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true }) || '';
    taskId = taskIdFromBranch(branch) ?? (Number(readState().taskId) || null);
  }
  if (!taskId) {
    const me = await api(rem, 'GET', '/api/me', { token: rem.token, soft: true });
    if (me.ok && me.data?.task?.id) taskId = Number(me.data.task.id);
  }
  if (!taskId) die('no task to release', 'Pass one explicitly: node vibe.mjs release --task <id>');

  log(c.dim(`→ releasing task #${taskId} as ${rem.user} …`));
  const res = await api(rem, 'POST', `/api/tasks/${taskId}/release`, { token: rem.token, body: { token: rem.token } });
  if (!res.ok) {
    const msg = res.data?.error || `release failed (HTTP ${res.status})`;
    const hint = res.status === 403
      ? 'You can only release a task you claimed.'
      : res.status === 409
        ? 'Submissions that are being gated or already merged cannot be released.'
        : undefined;
    die(msg, hint);
  }

  if (Number(readState().taskId) === taskId) writeState({ taskId: null, branch: null });
  log(c.green(`✔ task #${taskId} is back in the backlog.`));
  log(c.dim('  TASK.md is now stale — run `node vibe.mjs start --task <id>` to claim another task.'));
}

function cmdBrief() {
  if (!existsSync(TASK_FILE)) die('no TASK.md yet', 'Run `node vibe.mjs start --task <id>` first.');
  log(readFileSync(TASK_FILE, 'utf8'));
}

function cmdHelp() {
  log(`
${c.bold('vibe.mjs')} — VibeClass student CLI (zero dependencies)

${c.bold('USAGE')}
  node vibe.mjs <command> [options]

${c.bold('COMMANDS')}
  ${c.cyan('start --task <id>')}        Claim task <id>, write TASK.md, and check out branch task-<id>-<slug> from origin/main.
  ${c.cyan('submit [-m "msg"]')}        Run the local checks (scope → build → tests), commit your changes (if any), and push your task branch to the gate.
                          --dry-run  Run the same local checks, print the result, and stop — no commit, no push.
                          --force    Skip the local scope/build/test checks and push anyway.
  ${c.cyan('status [--json]')}         Show your current task, gate verdict, reason, and check results (--json for agents).
  ${c.cyan('whoami [--json]')}         Show your student id, name, points, merged count and active task.
  ${c.cyan('release [--task <id>]')}   Give your claimed task back to the backlog (defaults to your current task).
  ${c.cyan('brief')}                    Print TASK.md.
  ${c.cyan('help')}                     Show this help.

${c.bold('API')} is derived from ${c.dim('git remote get-url origin')}
  http://<studentId>:<token>@<host>:<port>/git/class.git  →  http://<host>:<port>

${c.bold('TYPICAL FLOW')}
  node vibe.mjs start --task 3
  # … code inside the allowed files …
  node scripts/build.mjs && node --test test/
  node vibe.mjs submit --dry-run
  node vibe.mjs submit -m "feat: add my widget"
  node vibe.mjs status
  node vibe.mjs whoami
`);
}

// ── entry ────────────────────────────────────────────────────────────────────
async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case 'start': return cmdStart(rest);
    case 'submit': return cmdSubmit(rest);
    case 'status': return cmdStatus(rest);
    case 'whoami': return cmdWhoami(rest);
    case 'release': return cmdRelease(rest);
    case 'brief': return cmdBrief();
    case 'help': case '--help': case '-h': case undefined: return cmdHelp();
    default:
      console.error(c.red(`✖ unknown command "${cmd}"`));
      cmdHelp();
      process.exit(1);
  }
}

// Only run when executed directly (so tests can import parseRemoteUrl and the pure helpers).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => die(err?.stack ?? String(err)));
}
