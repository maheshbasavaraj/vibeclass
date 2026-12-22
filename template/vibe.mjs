#!/usr/bin/env node
// VibeClass student CLI — Node built-ins only. Zero dependencies.
//   node vibe.mjs start --task <id>       claim a task + create its branch + write TASK.md
//   node vibe.mjs tasks [--all] [--json]  list the task board (backlog + your task)
//   node vibe.mjs submit [-m "msg"]       scope-check + build + test, commit, push your task branch to the gate
//   node vibe.mjs submit --dry-run        run the local checks only (no commit, no push)
//   node vibe.mjs submit --force          skip the local checks and push anyway
//   node vibe.mjs submit [--json]         machine-readable local-check / push result
//   node vibe.mjs status [--json]         show your task status, verdict, failed checks + how to fix them
//   node vibe.mjs history [--json]        your recent gate results + the active task timeline
//   node vibe.mjs whoami [--json]         show your student id, points and active task
//   node vibe.mjs release [--task <id>]   give your claimed task back to the backlog
//   node vibe.mjs brief [--json]          print TASK.md (or its parsed fields as JSON)
//   node vibe.mjs help [command]          show help (or help for one command)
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

/** A user-facing failure with an optional hint. Thrown so `--json` commands can report it as JSON. */
export class CliError extends Error {
  constructor(message, hint = null) {
    super(message);
    this.name = 'CliError';
    this.hint = hint || null;
    this.cli = true;
  }
}

const die = (msg, hint) => {
  throw new CliError(msg, hint);
};

/** Print a caught error the way the CLI always has (✖ + dim hint). */
function reportError(err) {
  if (err && err.cli) {
    console.error(c.red(`✖ ${err.message}`));
    if (err.hint) console.error(c.dim(`  ${err.hint}`));
    return;
  }
  console.error(c.red(`✖ ${err?.stack ?? String(err)}`));
}

/**
 * Run a command; when `--json` was requested report a CliError as a JSON object on stdout
 * (so agents can parse failures too) and exit 1.
 */
async function withJsonErrors(asJson, fn) {
  try {
    return await fn();
  } catch (err) {
    if (asJson && err && err.cli) {
      log(JSON.stringify({ ok: false, error: err.message, hint: err.hint ?? null }, null, 2));
      process.exit(1);
    }
    throw err;
  }
}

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

/**
 * Run a local node script (build / tests). Inherits stdio by default; with `capture: true`
 * it collects stdout+stderr instead (used by `submit --json`). Never throws.
 */
function runNode(args, { timeoutMs = 180000, capture = false } = {}) {
  try {
    const out = execFileSync(process.execPath, args, {
      cwd: ROOT,
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      timeout: timeoutMs,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    return { ok: true, code: 0, timeout: false, output: capture ? String(out ?? '') : '' };
  } catch (err) {
    const code = typeof err?.status === 'number' ? err.status : 1;
    const output = capture ? `${err?.stdout ?? ''}${err?.stderr ?? ''}` : '';
    return { ok: false, code, timeout: err?.code === 'ETIMEDOUT', output };
  }
}

/** Last `n` characters of a possibly huge command output (for JSON payloads). */
function tail(text, n = 2000) {
  const s = String(text ?? '');
  return s.length > n ? s.slice(-n) : s;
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

/** Any dotfile/dot-directory segment (.git, .github, .env, .gitignore …) is never allowed. */
export function hasDotSegment(filePath) {
  return String(filePath || '')
    .replace(/\\/g, '/')
    .split('/')
    .some((s) => s.length > 1 && s.startsWith('.') && s !== '..');
}

export function isForbiddenPath(filePath) {
  const f = normalizeRepoPath(filePath);
  const base = path.posix.basename(f);
  // Dotfiles/dot-directories and secret-ish extensions — mirrors the server gate
  // (merge-queue.js isForbidden) so --dry-run rejects what the gate would reject.
  if (hasDotSegment(f)) return true;
  if (base === '.env' || base.startsWith('.env.') || /\.(pem|key|p12|pfx)$/i.test(base)) return true;
  return FORBIDDEN_PATHS.some((re) => re.test(f));
}

/** Human-readable protected paths for TASK.md (each must match FORBIDDEN_PATHS — tested). */
export const PROTECTED_DISPLAY = [
  'AGENTS.md',
  'vibe.mjs',
  'scripts/*',
  'package.json',
  'package-lock.json',
  'index.html',
  'src/main.js',
];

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

// ── failure hints (turning a rejected gate result into a next step) ───────────
const CHECK_HINTS = {
  scope:
    'Only files matching your task allowedFiles may change. Revert the rest (`git checkout -- <file>` for tracked files, delete new ones), then run `node vibe.mjs submit --dry-run`. `node vibe.mjs tasks --json` shows the globs.',
  syntax:
    'A changed JS file does not parse. Run `node --check <file>` on the files named in the detail above and fix the syntax error.',
  build:
    'Run `node scripts/build.mjs` locally — it names the feature file and the missing/invalid export (every feature needs `id`, `title`, `mount`).',
  tests:
    'Run `node --test test/` locally (from the repo root) and fix the failing test before pushing again.',
  merge:
    'main moved while gating: run `git fetch origin && git rebase origin/main`, resolve conflicts, then `node vibe.mjs submit` again.',
  'ai-review':
    'Read the review issues above and address or simplify the flagged code, then run `node vibe.mjs submit` again.',
  deploy:
    'The merged build failed to deploy — push again; if it keeps failing, show the teacher the output of `node vibe.mjs status`.',
  gate: 'The gate was interrupted (server restart or timeout) — push again with `node vibe.mjs submit`.',
  push: 'Check your connection and that the branch is yours. Plain HTTP rejects pushes to main — push your task-<id>-<slug> branch with `node vibe.mjs submit`.',
};
const FROZEN_HINT =
  'The sprint is not running (lobby/freeze/review/between). Watch the phase with `node vibe.mjs status`, wait for the next sprint, then `node vibe.mjs submit` again.';
const DEFAULT_HINT = 'Fix the problem above, then run `node vibe.mjs submit --dry-run` to re-check and `node vibe.mjs submit` to push again.';

/** Actionable next step for one failed gate check name. Pure. */
export function hintForCheck(name, detail = '') {
  const key = String(name || '').toLowerCase();
  if (CHECK_HINTS[key]) return CHECK_HINTS[key];
  if (/frozen|not running|sprint is/i.test(String(detail || ''))) return FROZEN_HINT;
  return DEFAULT_HINT;
}

/**
 * Hints for a rejected submission ({ verdict, checks, reason }). Empty unless rejected.
 * Returns [{ check, hint }] — one per failed check, or one general hint when no check ran.
 */
export function failureHints(submission) {
  if (!submission || submission.verdict !== 'rejected') return [];
  const checks = Array.isArray(submission.checks) ? submission.checks : [];
  const failed = checks.filter((chk) => chk && chk.ok === false);
  if (failed.length) {
    return failed.map((chk) => ({ check: String(chk.name ?? 'gate'), hint: hintForCheck(chk.name, chk.detail) }));
  }
  const reason = String(submission.reason || '');
  if (/frozen|not running|sprint is/i.test(reason)) return [{ check: 'sprint', hint: FROZEN_HINT }];
  return [{ check: 'gate', hint: CHECK_HINTS.gate }];
}

/** Human "how long ago" for a timestamp. Pure (pass `now` for deterministic tests). */
export function formatAgo(ts, now = Date.now()) {
  const t = ts == null || ts === '' ? NaN : Number(ts);
  const n = now == null || now === '' ? NaN : Number(now);
  if (!Number.isFinite(t) || !Number.isFinite(n)) return '';
  const sec = Math.max(0, Math.round((n - t) / 1000));
  if (sec < 5) return 'just now';
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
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
export function renderTaskMd(task = {}) {
  const lines = [];
  lines.push(`# Task #${task.id ?? '?'} — ${task.title ?? '(untitled)'}`);
  lines.push('');
  const meta = [];
  if (task.points != null) meta.push(`${task.points} pts`);
  if (task.difficulty) meta.push(`difficulty: ${task.difficulty}`);
  if (task.branch) meta.push(`branch: \`${task.branch}\``);
  if (meta.length) {
    lines.push(`> ${meta.join(' · ')}`);
    lines.push('');
  }
  lines.push('## What to build');
  lines.push('');
  lines.push(task.description || '(no description)');
  lines.push('');
  const acceptance = Array.isArray(task.acceptance) ? task.acceptance.map((a) => String(a).trim()).filter(Boolean) : [];
  if (acceptance.length) {
    lines.push('## Acceptance criteria');
    lines.push('');
    lines.push('The gate reviewer checks these — make sure your tests cover each one:');
    lines.push('');
    for (const a of acceptance) lines.push(`- [ ] ${a}`);
    lines.push('');
  }
  lines.push('## Allowed files (edit ONLY these)');
  lines.push('');
  lines.push('Every changed file must match one of these globs, or the gate rejects the push (scope check):');
  lines.push('');
  const allowed = Array.isArray(task.allowedFiles) ? task.allowedFiles.map(String).filter(Boolean) : [];
  if (allowed.length) for (const f of allowed) lines.push(`- \`${f}\``);
  else lines.push('- (none listed — ask the teacher)');
  lines.push('');
  lines.push('## Never edit (protected — rejected even if a glob matches)');
  lines.push('');
  for (const f of PROTECTED_DISPLAY) lines.push(`- \`${f}\``);
  lines.push('');
  lines.push('Never commit `TASK.md`, `.vibe/` or `dist/` either — they are generated/gitignored.');
  lines.push('');
  lines.push('## Workflow');
  lines.push('');
  lines.push('1. Read `AGENTS.md` and the sample features in `src/features/`.');
  lines.push('2. Implement the feature + its tests inside the allowed files.');
  lines.push('3. Run `node scripts/build.mjs` and `node --test test/` until both pass.');
  lines.push('4. Run `node vibe.mjs submit --dry-run` to check locally, then `node vibe.mjs submit -m "feat: ..."` to push branch `' + (task.branch ?? 'task-<id>-<slug>') + '` to the gate.');
  lines.push('5. Watch with `node vibe.mjs status` — on rejection it names the failed check and how to fix it.');
  lines.push('6. Review your gate results with `node vibe.mjs history`.');
  lines.push('');
  lines.push('The gate runs: scope → syntax → build → tests → AI review → merge → deploy.');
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
  const json = args.includes('--json');
  const dryRun = args.includes('--dry-run');
  const force = args.includes('--force');
  const mi = args.indexOf('-m');
  const mIdx = mi >= 0 ? mi : args.indexOf('--message');
  let message = mIdx >= 0 && args[mIdx + 1] ? args[mIdx + 1] : null;
  if (message && message.startsWith('--')) message = null;
  const say = (...a) => {
    if (!json) log(...a);
  };
  const sayErr = (...a) => {
    if (!json) console.error(...a);
  };

  /** Machine-readable result (`submit --json`); also built in human mode (unused there). */
  const result = {
    ok: false,
    command: 'submit',
    dryRun,
    force,
    branch: null,
    taskId: null,
    scope: null,
    build: null,
    tests: null,
    committed: null,
    pushed: null,
    error: null,
    hints: [],
  };
  const finish = (code) => {
    if (json) log(JSON.stringify(result, null, 2));
    process.exit(code);
  };

  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true }) || '';
  if (!/^task-\d+-/.test(branch)) {
    die(`current branch "${branch || '?'}" is not a task branch`, 'Run `node vibe.mjs start --task <id>` first (branches look like task-<id>-<slug>).');
  }
  const taskId = taskIdFromBranch(branch) ?? readState().taskId;
  result.branch = branch;
  result.taskId = taskId ?? null;
  const rem = remote();

  say(c.bold(`Local checks for ${branch}`) + c.dim(dryRun ? '  (dry run — nothing will be committed or pushed)' : ''));

  // 1. Scope pre-check: every changed file must match task.allowedFiles.
  let scopeOk = true;
  const changed = changedFiles();
  if (force) {
    say(c.yellow('ℹ --force: skipping scope check'));
    result.scope = { ok: true, skipped: true, changed: changed.length, allowed: null, violations: [] };
  } else if (changed.length === 0) {
    say(c.yellow('ℹ scope: no changed files vs origin/main yet.'));
    result.scope = { ok: true, skipped: true, changed: 0, allowed: null, violations: [], note: 'no changed files vs origin/main yet' };
  } else {
    const scope = await lookupAllowedFiles(rem, taskId);
    if (scope.allowedFiles) {
      const violations = scopeViolations(changed, scope.allowedFiles);
      result.scope = {
        ok: violations.length === 0,
        skipped: false,
        changed: changed.length,
        allowed: scope.allowedFiles,
        violations,
      };
      if (violations.length) {
        scopeOk = false;
        sayErr(c.red('✖ scope check failed — these changed files are outside task allowedFiles:'));
        for (const v of violations) sayErr(`  - ${c.magenta(v.file)} ${c.dim(`(${v.reason})`)}`);
        sayErr(c.dim(`  allowed: ${scope.allowedFiles.join(', ') || '(none listed)'}`));
        sayErr(c.dim(`  hint: ${hintForCheck('scope')}`));
      } else {
        say(c.green(`✔ scope: ${changed.length} changed file(s) match task #${taskId} allowedFiles`));
      }
    } else {
      say(c.yellow(`ℹ scope check skipped: ${scope.error}`));
      result.scope = { ok: true, skipped: true, changed: changed.length, allowed: null, violations: [], note: scope.error };
    }
  }

  // 2. Build + tests (abort clearly on failure unless --force).
  let checksOk = true;
  if (force) {
    say(c.yellow('ℹ --force: skipping build + tests'));
  } else {
    if (!existsSync(DIST_INDEX)) say(c.yellow('ℹ dist/ is missing or stale — the build will regenerate it.'));
    say(c.dim('→ node scripts/build.mjs'));
    const b = runNode(['scripts/build.mjs'], { capture: json });
    result.build = { ok: b.ok, code: b.code, timeout: !!b.timeout, ...(json ? { output: tail(b.output, 2000) } : {}) };
    if (b.ok) {
      say(c.green('✔ build passed'));
    } else {
      checksOk = false;
      sayErr(c.red(`✖ build failed${b.timeout ? ' (timed out)' : ` (exit ${b.code})`} — fix it before submitting.`));
      sayErr(c.dim(`  hint: ${hintForCheck('build')}`));
    }
    if (checksOk) {
      say(c.dim('→ node --test test/'));
      const t = runNode(['--test', 'test/'], { capture: json });
      result.tests = { ok: t.ok, code: t.code, timeout: !!t.timeout, ...(json ? { output: tail(t.output, 4000) } : {}) };
      if (t.ok) {
        say(c.green('✔ tests passed'));
      } else {
        checksOk = false;
        sayErr(c.red(`✖ tests failed${t.timeout ? ' (timed out)' : ` (exit ${t.code})`} — fix them before submitting.`));
        sayErr(c.dim(`  hint: ${hintForCheck('tests')}`));
      }
    } else {
      say(c.yellow('ℹ tests skipped because the build failed.'));
    }
  }

  const ok = scopeOk && checksOk;
  result.ok = ok;
  if (!ok) {
    result.error = 'local checks failed — nothing was committed or pushed';
    if (!scopeOk) result.hints.push({ check: 'scope', hint: hintForCheck('scope') });
    if (!checksOk) {
      const failedName = result.build && !result.build.ok ? 'build' : 'tests';
      result.hints.push({ check: failedName, hint: hintForCheck(failedName) });
    }
  }
  if (dryRun) {
    say('');
    if (ok) {
      say(c.green('✔ dry run passed — nothing was committed or pushed.'));
      say(c.dim('  Run `node vibe.mjs submit -m "feat: …"` to send it to the gate.'));
    } else {
      sayErr(c.red('✖ dry run failed — nothing was committed or pushed.'));
      sayErr(c.dim('  Fix the problems above and run `node vibe.mjs submit --dry-run` again.'));
    }
    finish(ok ? 0 : 1);
  }
  if (!ok) {
    if (json) finish(1);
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
    result.committed = msg;
    say(c.green(`✔ committed: ${msg}`));
  } else {
    say(c.yellow('ℹ nothing new to commit — pushing existing commits.'));
  }

  const headSha = git(['rev-parse', '--short', 'HEAD'], { allowFail: true }) || '?';
  say(c.dim(`→ pushing ${branch} (${headSha}) to the gate …`));
  const push = git(['push', '--force-with-lease', 'origin', `HEAD:${branch}`], { allowFail: true });
  if (push === null) {
    result.ok = false;
    result.error = 'push failed';
    result.hints.push({ check: 'push', hint: hintForCheck('push') });
    if (json) finish(1);
    die('push failed', 'Check your connection, or that the branch is yours. Plain HTTP rejects pushes to main — only your task-<id>-<slug> branch.');
  }

  result.pushed = { branch, sha: headSha };
  writeState({ taskId, branch });
  say(c.green(`✔ pushed ${branch} (${headSha})`));
  say('');
  say(c.bold('Gate is running:') + ' scope → syntax → build → tests → AI review → merge → deploy');
  say(`  Dashboard: ${c.cyan(rem.base + '/')}`);
  say(`  Console:   ${c.cyan('node vibe.mjs status')}`);
  say(`  History:   ${c.cyan('node vibe.mjs history')}`);
  say('');
  if (json) log(JSON.stringify(result, null, 2));
}

function statusIcon(ok) {
  return ok === true ? c.green('✔') : ok === false ? c.red('✖') : c.yellow('•');
}

/** Machine-readable status payload for `status --json` (pure, exported for tests). */
export function buildStatusPayload({ student, task, phase = null, serverNow = null } = {}) {
  const s = student || {};
  const sub = task?.submission ?? null;
  const checks = Array.isArray(sub?.checks) ? sub.checks : [];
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
    submission: sub,
    verdict: sub?.verdict ?? null,
    failedChecks: checks.filter((chk) => chk && chk.ok === false).map((chk) => String(chk.name ?? 'gate')),
    hints: failureHints(sub),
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
  if (s.verdict === 'rejected') {
    const hints = failureHints(s);
    if (hints.length) {
      log(c.yellow('What to do next'));
      for (const h of hints) log(`  ${c.bold(String(h.check))} → ${h.hint}`);
      log('');
    }
    log(c.yellow('Fix it, run `node scripts/build.mjs` + `node --test test/`, then `node vibe.mjs submit` again.'));
    log(c.dim('  Full gate history: `node vibe.mjs history` · machine-readable: `node vibe.mjs status --json`'));
  }
  if (s.verdict === 'approved') log(c.green('🎉 Merged and live! Claim another task with `node vibe.mjs start --task <id>`.'));
  if (s.verdict == null) log(c.dim('Gate is still running — check again in a few seconds (`node vibe.mjs status`).'));
}

/** Machine-readable task board payload for `tasks --json` (pure, exported for tests). */
export function buildTasksPayload({ tasks = [], studentId = null, phase = null, all = false, serverNow = null } = {}) {
  const list = (Array.isArray(tasks) ? tasks : [])
    .filter((t) => t && typeof t === 'object')
    .map((t) => ({
      id: t.id ?? null,
      title: String(t.title ?? ''),
      status: String(t.status ?? 'backlog'),
      points: t.points ?? null,
      difficulty: t.difficulty ?? null,
      branch: t.branch ?? null,
      claimedBy: t.claimedBy ?? null,
      mine: Boolean(studentId) && t.claimedBy === studentId,
      allowedFiles: Array.isArray(t.allowedFiles) ? t.allowedFiles.map(String) : [],
      acceptance: Array.isArray(t.acceptance) ? t.acceptance.map(String) : [],
    }));
  // Default view: claimable backlog + whatever is yours. --all shows the whole board.
  const shown = all ? list : list.filter((t) => t.status === 'backlog' || t.mine);
  return {
    phase: phase ?? null,
    serverNow: serverNow ?? null,
    total: list.length,
    count: shown.length,
    tasks: shown,
  };
}

/**
 * Pure payload for `history`: my latest gate result per task (sorted newest first) plus the
 * active task's timeline events. Exported for tests.
 */
export function buildHistoryPayload({ student = null, tasks = [], timeline = [], limit = 10, now = null } = {}) {
  const sid = student?.id ?? null;
  const all = (Array.isArray(tasks) ? tasks : [])
    .filter((t) => t && t.submission && (t.claimedBy === sid || t.submission.studentId === sid))
    .map((t) => {
      const s = t.submission;
      const checks = Array.isArray(s.checks)
        ? s.checks.map((chk) => ({
            name: String(chk?.name ?? 'gate'),
            ok: chk?.ok === true,
            ms: chk?.ms ?? null,
            detail: String(chk?.detail ?? ''),
          }))
        : [];
      return {
        taskId: t.id ?? null,
        title: String(t.title ?? ''),
        branch: t.branch ?? null,
        attempt: s.attempt ?? 1,
        sha: s.sha ?? null,
        verdict: s.verdict ?? null,
        reason: s.reason ?? null,
        at: s.at ?? null,
        failed: checks.filter((chk) => chk.ok === false).map((chk) => chk.name),
        hints: failureHints(s),
        checks,
      };
    })
    .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
  const n = Number(limit);
  const shown = Number.isFinite(n) && n > 0 ? all.slice(0, Math.floor(n)) : all;
  const events = (Array.isArray(timeline) ? timeline : [])
    .filter((e) => e && e.ts != null)
    .map((e) => ({ ts: Number(e.ts) || 0, event: String(e.event ?? 'event'), text: String(e.text ?? '') }))
    .sort((a, b) => b.ts - a.ts);
  return {
    student: student ? { id: student.id ?? null, name: student.name ?? null, points: student.points ?? null, completed: student.completed ?? null } : null,
    now: now ?? Date.now(),
    total: all.length,
    count: shown.length,
    submissions: shown,
    events,
  };
}

async function cmdTasks(args = []) {
  const asJson = args.includes('--json');
  const all = args.includes('--all');
  const rem = remote();
  const st = await api(rem, 'GET', '/api/state', { token: rem.token });
  if (!st.ok) die(st.data?.error || `could not load /api/state (HTTP ${st.status})`, 'Is the server running and are you on the class network?');
  const snap = st.data || {};
  const phase = snap.session?.sprint?.phase ?? null;
  const sprint = snap.session?.sprint ?? {};
  const payload = buildTasksPayload({
    tasks: snap.tasks,
    studentId: rem.user,
    phase,
    all,
    serverNow: snap.serverNow ?? Date.now(),
  });
  if (asJson) {
    log(JSON.stringify({ ...payload, sprint: { number: sprint.number ?? null, phase, remainingMs: sprint.remainingMs ?? null } }, null, 2));
    return;
  }
  log(
    c.bold(`Task board${sprint.number ? ` · sprint ${sprint.number}` : ''}`) +
      c.dim(` · phase: ${phase ?? '?'} · showing ${payload.count} of ${payload.total}`),
  );
  if (payload.count === 0) {
    log(c.dim(all ? 'No tasks yet — the teacher decomposes the goal into tasks.' : 'No backlog tasks right now. Try `node vibe.mjs tasks --all` or wait for the next sprint review.'));
    return;
  }
  log('');
  for (const t of payload.tasks) {
    const pts = t.points != null ? c.dim(` · ${t.points} pts · ${t.difficulty ?? '?'}`) : '';
    const tag = t.mine ? c.cyan(` ← yours (${t.status})`) : t.status === 'backlog' ? '' : c.dim(` (${t.status})`);
    log(`  ${c.bold(`#${String(t.id ?? '?').padEnd(3)}`)} ${t.title}${pts}${tag}`);
  }
  log('');
  if (phase && phase !== 'sprint') log(c.yellow(`ℹ phase is "${phase}" — tasks can only be claimed while a sprint is running.`));
  log(c.dim('Claim one with `node vibe.mjs start --task <id>` (one active task at a time).'));
}

async function cmdHistory(args = []) {
  const asJson = args.includes('--json');
  const li = args.indexOf('--limit');
  let limit = 10;
  if (li >= 0) {
    limit = Number(args[li + 1]);
    if (!Number.isInteger(limit) || limit <= 0) die('usage: node vibe.mjs history [--limit <n>] [--json]');
  }
  const rem = remote();
  const me = await api(rem, 'GET', '/api/me', { token: rem.token });
  if (!me.ok) die(me.data?.error || `could not load /api/me (HTTP ${me.status})`, 'Is your token still valid? Re-join the class if needed.');
  const st = await api(rem, 'GET', '/api/state', { token: rem.token });
  if (!st.ok) die(st.data?.error || `could not load /api/state (HTTP ${st.status})`);
  const student = me.data?.student || { id: rem.user, name: rem.user };
  const snap = st.data || {};
  const now = snap.serverNow ?? Date.now();
  const activeTask = me.data?.task ?? null;
  // `/api/state` strips per-task history, but `/api/me` returns the full active task (with events).
  const timeline = Array.isArray(activeTask?.history) ? activeTask.history.slice(-Math.max(limit, 10)) : [];
  const payload = buildHistoryPayload({ student, tasks: snap.tasks, timeline, limit, now });
  if (asJson) {
    log(
      JSON.stringify(
        {
          ...payload,
          timelineTask: activeTask
            ? { id: activeTask.id ?? null, title: activeTask.title ?? null, status: activeTask.status ?? null, branch: activeTask.branch ?? null }
            : null,
        },
        null,
        2,
      ),
    );
    return;
  }
  log(c.bold(`Gate history — ${student.name ?? rem.user}`) + c.dim(` · ${payload.total} submitted task${payload.total === 1 ? '' : 's'} · latest attempt per task`));
  if (payload.count === 0) {
    log(c.dim('No submissions yet. Push your task with `node vibe.mjs submit -m "feat: …"` then run `node vibe.mjs status`.'));
    return;
  }
  for (const s of payload.submissions) {
    const verdict =
      s.verdict === 'approved'
        ? c.green('✔ approved')
        : s.verdict === 'rejected'
          ? c.red('✖ rejected')
          : c.yellow(`⏳ ${s.verdict ?? 'queued'} — gate running…`);
    const when = s.at ? c.dim(` · ${formatAgo(s.at, now)}`) : '';
    log('');
    log(`${c.bold(`#${s.taskId} ${s.title}`)}  ${verdict}${c.dim(` · attempt ${s.attempt} · ${String(s.sha ?? '').slice(0, 7)}`)}${when}`);
    if (s.reason) log(`  ${c.red('reason:')} ${s.reason}`);
    if (s.failed.length) log(`  ${c.dim('failed:')} ${s.failed.join(', ')}`);
    for (const h of s.hints) log(c.dim(`  → ${h.hint}`));
  }
  if (activeTask && payload.events.length) {
    log('');
    log(c.bold(`Task #${activeTask.id} timeline`));
    for (const e of payload.events.slice(0, limit)) {
      const hhmm = new Date(e.ts).toTimeString().slice(0, 5);
      log(c.dim(`  ${hhmm}  ${e.event.padEnd(10)} ${e.text}`));
    }
  }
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
  const asJson = args.includes('--json');
  const say = (...a) => {
    if (!asJson) log(...a);
  };
  const ti = args.indexOf('--task');
  let taskId = null;
  if (ti >= 0) {
    taskId = Number(args[ti + 1]);
    if (!Number.isInteger(taskId) || taskId <= 0) die('usage: node vibe.mjs release [--task <id>] [--json]');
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

  say(c.dim(`→ releasing task #${taskId} as ${rem.user} …`));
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

  const forgot = Number(readState().taskId) === taskId;
  if (forgot) writeState({ taskId: null, branch: null });
  if (asJson) {
    log(JSON.stringify({ ok: true, taskId, released: true, status: 'backlog', base: rem.base }, null, 2));
    return;
  }
  log(c.green(`✔ task #${taskId} is back in the backlog.`));
  log(c.dim('  TASK.md is now stale — run `node vibe.mjs start --task <id>` to claim another task.'));
}

function cmdBrief(args = []) {
  if (!existsSync(TASK_FILE)) die('no TASK.md yet', 'Run `node vibe.mjs start --task <id>` first.');
  const md = readFileSync(TASK_FILE, 'utf8');
  if (args.includes('--json')) {
    log(JSON.stringify(parseTaskMd(md), null, 2));
    return;
  }
  log(md);
}

/**
 * Parse the TASK.md written by `vibe.mjs start` (renderTaskMd) back into structured data
 * for agents: id, title, points, difficulty, branch, description, acceptance,
 * allowedFiles, protectedFiles and workflow lines. Pure + exported for tests.
 */
export function parseTaskMd(md = '') {
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  const out = {
    id: null,
    title: '',
    points: null,
    difficulty: null,
    branch: null,
    description: '',
    acceptance: [],
    allowedFiles: [],
    protectedFiles: [],
    workflow: [],
  };
  const h1 = /^# Task #(\d+)\s+[—-]\s*(.*)$/.exec(lines[0] || '');
  if (h1) {
    out.id = Number(h1[1]);
    out.title = h1[2].trim();
  } else {
    const t = /^#\s+(.*)$/.exec(lines[0] || '');
    if (t) out.title = t[1].trim();
  }

  // Meta blockquote: `> 5 pts · difficulty: easy · branch: `task-12-slug``
  const metaLine = lines.find((l) => /^>\s/.test(l));
  if (metaLine) {
    for (const part of metaLine.replace(/^>\s*/, '').split('·').map((s) => s.trim()).filter(Boolean)) {
      let m;
      if ((m = /^(\d+)\s*pts?$/i.exec(part))) out.points = Number(m[1]);
      else if ((m = /^difficulty:\s*([a-z]+)$/i.exec(part))) out.difficulty = m[1].toLowerCase();
      else if ((m = /^branch:\s*`?([^`\s]+)`?$/i.exec(part))) out.branch = m[1];
    }
  }

  // Split on `## Heading` into lower-cased sections.
  const sections = {};
  let cur = null;
  for (const line of lines.slice(1)) {
    const hm = /^##\s+(.*?)\s*$/.exec(line);
    if (hm) {
      cur = hm[1].toLowerCase();
      sections[cur] = [];
      continue;
    }
    if (cur) sections[cur].push(line);
  }
  const section = (prefix) => {
    for (const [k, v] of Object.entries(sections)) if (k.startsWith(prefix)) return v;
    return [];
  };
  const bullets = (prefix) =>
    section(prefix)
      .map((l) => /^- `(.+)`\s*$/.exec(l.trim()))
      .filter(Boolean)
      .map((m) => m[1].trim());

  out.description = section('what to build').join('\n').trim();
  if (out.description === '(no description)') out.description = '';
  out.acceptance = section('acceptance')
    .map((l) => /^- \[[ xX]\]\s*(.+)$/.exec(l.trim()))
    .filter(Boolean)
    .map((m) => m[1].trim())
    .filter(Boolean);
  out.allowedFiles = bullets('allowed files');
  out.protectedFiles = bullets('never edit');
  out.workflow = section('workflow')
    .map((l) => /^\d+\.\s+(.+)$/.exec(l.trim()))
    .filter(Boolean)
    .map((m) => m[1].trim());
  return out;
}

/** Every command the CLI accepts (in help order). Exported so tests/docs can check coverage. */
export const COMMAND_NAMES = ['start', 'tasks', 'submit', 'status', 'history', 'whoami', 'release', 'brief', 'help'];

const COMMAND_SUMMARY = {
  start: 'Claim task <id>, write TASK.md, and check out branch task-<id>-<slug> from origin/main.',
  tasks: 'List the task board: claimable backlog tasks plus your own task (--all for every task).',
  submit: 'Run the local checks (scope → build → tests), commit your changes (if any), and push your task branch to the gate.',
  status: 'Show your current task, gate verdict, reason, check results and what to do next.',
  history: 'Show your recent gate results (latest attempt per task) and the active task timeline.',
  whoami: 'Show your student id, name, points, merged count and active task.',
  release: 'Give your claimed task back to the backlog (defaults to your current task).',
  brief: 'Print TASK.md, or parse it into JSON with --json.',
  help: 'Show this help, or `help <command>` for one command.',
};

/** Per-command help text, shown by `node vibe.mjs help <command>`. Exported for tests. */
export const HELP_TOPICS = {
  start: `node vibe.mjs start --task <id>

Claims task <id> on the server, writes TASK.md, fetches origin/main and checks out the
task branch (task-<id>-<slug>). If the task is already yours it continues on it.

Options
  --task <id>     the backlog task id (a bare number also works: start 3)

Notes
  - One active task per student: submit or \`release\` your current task first.
  - Tasks can only be claimed while the sprint phase is "sprint".
  - Run \`node vibe.mjs tasks\` to see claimable ids.`,
  tasks: `node vibe.mjs tasks [--all] [--json]

Lists the task board from /api/state: claimable backlog tasks plus any task you already
hold, with id, title, points, difficulty and your ownership marker.

Options
  --all       show every task on the board (claimed, gating, merged, rejected too)
  --json      machine-readable: { phase, sprint, total, count, tasks: [{ id, title, status,
              points, difficulty, branch, claimedBy, mine, allowedFiles, acceptance }] }

The sprint phase is printed first — claiming only works while it is "sprint".`,
  submit: `node vibe.mjs submit [-m "msg"] [--dry-run] [--force] [--json]

Runs the local checks, then commits everything and pushes your task branch to the gate.
Local checks: scope (changed files vs task.allowedFiles) → build (scripts/build.mjs)
→ tests (node --test test/).

Options
  -m, --message <msg>   commit message (task id is appended as "[task-<id>]")
  --dry-run             run the checks, print the result, stop — no commit, no push
  --force               skip scope + build + tests and push anyway (not recommended)
  --json                print one JSON object on stdout instead of human logs:
                        { ok, command, dryRun, force, branch, taskId,
                          scope: { ok, skipped, changed, allowed, violations },
                          build: { ok, code, timeout, output },
                          tests: { ok, code, timeout, output },
                          committed, pushed: { branch, sha }, error, hints: [{ check, hint }] }

Exit codes
  0  dry run passed, or the push reached the gate (the gate itself decides merge/reject)
  1  local checks failed (nothing committed or pushed) or a precondition failed

Check the result with \`node vibe.mjs status\` and \`node vibe.mjs history\`.`,
  status: `node vibe.mjs status [--json]

Shows your active (or most recent) task, its status, the gate verdict, the reason, every
gate check and — when rejected — the failed check plus a hint on how to fix it.

Options
  --json   machine-readable: { student, task, submission, verdict, failedChecks, hints,
           phase, serverNow }

hints is [{ check, hint }] for a rejected submission and [] otherwise.`,
  history: `node vibe.mjs history [--limit <n>] [--json]

Shows your recent gate results: the latest submission of each task you claimed or
submitted (newest first) with verdict, attempt, sha, reason, failed checks and hints.
If you hold an active task, its event timeline (claimed / submitted / rejected / merged)
is printed after the list (from /api/me, which keeps per-task history).

Options
  --limit <n>   how many submissions to show (default 10)
  --json        machine-readable: { student, now, total, count,
                submissions: [{ taskId, title, branch, attempt, sha, verdict, reason, at,
                                failed, hints, checks }],
                events: [{ ts, event, text }], timelineTask }

Note: the server keeps only the latest submission per task in /api/state, so earlier
attempts of the same task appear as timeline events, not as separate rows.`,
  whoami: `node vibe.mjs whoami [--json]

Shows your student id, name, points, merged count, helpers and active task.

Options
  --json   machine-readable: { student, task, base }`,
  release: `node vibe.mjs release [--task <id>] [--json]

Gives your claimed task back to the backlog. Defaults to the task of the current branch
or the active task from /api/me.

Options
  --task <id>   release a specific task (must be claimed by you)
  --json        machine-readable: { ok, taskId, released, status, base }

Submissions that are gating or already merged cannot be released.`,
  brief: `node vibe.mjs brief [--json]

Prints TASK.md (written by \`node vibe.mjs start\`).
With --json: prints the parsed task as one JSON object for agents —
  { id, title, points, difficulty, branch, description,
    acceptance: [...], allowedFiles: [...], protectedFiles: [...], workflow: [...] }`,
  help: `node vibe.mjs help [command]

Without arguments: the command list and a typical flow.
With a command name: detailed usage for that command (e.g. \`node vibe.mjs help submit\`).`,
};

/** Render the general help or the help for one command. Pure (exported for tests). */
export function renderHelp(topic = null) {
  const key = topic ? String(topic).toLowerCase() : null;
  if (key && Object.hasOwn(HELP_TOPICS, key)) {
    return `\n${c.bold(`vibe.mjs ${key}`)}\n\n${HELP_TOPICS[key]}\n\n${c.dim('Run `node vibe.mjs help` for the command list.')}\n`;
  }
  const rows = COMMAND_NAMES.map((name) => {
    const usage = {
      start: 'start --task <id>',
      tasks: 'tasks [--all] [--json]',
      submit: 'submit [-m "msg"] [--dry-run|--force] [--json]',
      status: 'status [--json]',
      history: 'history [--limit <n>] [--json]',
      whoami: 'whoami [--json]',
      release: 'release [--task <id>] [--json]',
      brief: 'brief [--json]',
      help: 'help [command]',
    }[name];
    return `  ${c.cyan(usage.padEnd(52))} ${COMMAND_SUMMARY[name]}`;
  });
  return `
${c.bold('vibe.mjs')} — VibeClass student CLI (zero dependencies)

${c.bold('USAGE')}
  node vibe.mjs <command> [options]
  node vibe.mjs help <command>          detailed options, output and exit codes

${c.bold('COMMANDS')}
${rows.join('\n')}

${c.bold('API')} is derived from ${c.dim('git remote get-url origin')}
  http://<studentId>:<token>@<host>:<port>/git/class.git  →  http://<host>:<port>

${c.bold('TYPICAL FLOW')}
  node vibe.mjs start --task 3
  # … code inside the allowed files …
  node scripts/build.mjs && node --test test/
  node vibe.mjs submit --dry-run
  node vibe.mjs submit -m "feat: add my widget"
  node vibe.mjs status
  node vibe.mjs history
  node vibe.mjs whoami
`;
}

function cmdHelp(args = []) {
  const topic = args.find((a) => !String(a).startsWith('-'));
  if (!topic) {
    log(renderHelp());
    return;
  }
  const key = String(topic).toLowerCase();
  if (!Object.hasOwn(HELP_TOPICS, key)) {
    console.error(c.red(`✖ unknown command "${topic}"`));
    console.error(c.dim(`  Known commands: ${COMMAND_NAMES.join(', ')}`));
    log(renderHelp());
    process.exit(1);
  }
  log(renderHelp(key));
}

// ── entry ────────────────────────────────────────────────────────────────────
async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case 'start': return cmdStart(rest);
    case 'tasks': return withJsonErrors(rest.includes('--json'), () => cmdTasks(rest));
    case 'submit': return withJsonErrors(rest.includes('--json'), () => cmdSubmit(rest));
    case 'status': return cmdStatus(rest);
    case 'history': return withJsonErrors(rest.includes('--json'), () => cmdHistory(rest));
    case 'whoami': return cmdWhoami(rest);
    case 'release': return withJsonErrors(rest.includes('--json'), () => cmdRelease(rest));
    case 'brief': return cmdBrief(rest);
    case 'help': case '--help': case '-h': case undefined: return cmdHelp(rest);
    default:
      console.error(c.red(`✖ unknown command "${cmd}"`));
      console.error(c.dim(`  Known commands: ${COMMAND_NAMES.join(', ')}`));
      log(renderHelp());
      process.exit(1);
  }
}

// Only run when executed directly (so tests can import parseRemoteUrl and the pure helpers).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    reportError(err);
    process.exit(1);
  });
}
