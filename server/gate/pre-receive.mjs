#!/usr/bin/env node
// server/gate/pre-receive.mjs — push policy for the bare classroom repo.
//
// Invoked by the generated `hooks/pre-receive` shim inside <data>/git/class.git.
// receive-pack feeds "<oldrev> <newrev> <refname>" lines on stdin; a non-zero exit
// rejects the whole push and our stderr lines are shown to the student as "remote: ...".
//
// Rules:
//   1. `refs/heads/main` only accepts server-side gate pushes (env VC_GATE_PUSH=1).
//      Student/HTTP pushes can never set that env (the HTTP handler builds the env).
//   2. Branches must be named task-<id>-<slug>.
//   3. HTTP pushes (REMOTE_USER = student id) may only push the branch of the task
//      that student currently has claimed (state.json is the source of truth).
//   4. Max 64 changed files and max 2 MB of changed content per push.
//   5. Local server-side pushes (no REMOTE_USER) are trusted for branch policy but
//      still limited by the size caps.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { CONFIG } from '../config.js';

const ZERO = '0000000000000000000000000000000000000000';
const MAX_FILES = 64;
const MAX_BYTES = 2 * 1024 * 1024;
const BRANCH_RE = /^task-(\d+)-([a-z0-9][a-z0-9-]*)$/;
const MAIN = 'refs/heads/main';

function fail(msg) {
  process.stderr.write(`VibeClass: ${msg}\n`);
  process.exit(1);
}

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function git(args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
}

function loadState() {
  try {
    const obj = JSON.parse(fs.readFileSync(CONFIG.stateFile, 'utf8'));
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

function findStudent(state, remoteUser) {
  if (!remoteUser) return null;
  const students = state && state.students && typeof state.students === 'object' ? state.students : {};
  for (const s of Object.values(students)) {
    // REMOTE_USER is always the student id. Matching on the display name too would let a
    // student named like another student's id (e.g. "s2") be attributed the wrong owner.
    if (s && typeof s === 'object' && s.id === remoteUser) return s;
  }
  return null;
}

/** Changed file paths (added/copied/modified/type-changed) introduced by this push. */
function changedFiles(newrev, oldrev) {
  let base = '';
  if (oldrev && oldrev !== ZERO) {
    try {
      git(['cat-file', '-e', `${oldrev}^{commit}`]);
      base = oldrev;
    } catch {
      base = '';
    }
  }
  if (!base) {
    try {
      base = git(['merge-base', newrev, MAIN]).trim().split(/\r?\n/)[0] || '';
    } catch {
      base = '';
    }
  }
  if (base) {
    try {
      const out = git(['-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-only', '-z', '--diff-filter=ACMR', base, newrev]);
      return out.split('\0').filter(Boolean);
    } catch {
      /* fall through to full tree */
    }
  }
  try {
    return git(['ls-tree', '-r', '--name-only', '-z', newrev]).split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

/** Sum of blob sizes for the given paths at newrev (single ls-tree call); null when it cannot be computed. */
function totalBytes(newrev, files) {
  if (!files.length) return 0;
  const wanted = new Set(files);
  let out = '';
  try {
    out = git(['ls-tree', '-r', '-l', '-z', newrev]);
  } catch {
    return null; // fail closed: an unmeasurable push must not bypass the size cap
  }
  let total = 0;
  for (const rec of out.split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).trim().split(/\s+/); // mode type object size
    const name = rec.slice(tab + 1);
    const size = Number(meta[3]);
    if (Number.isFinite(size) && wanted.has(name)) total += size;
  }
  return total;
}

/** Ownership check for student pushes; returns an error message or null. */
function checkOwnership(state, remoteUser, branch) {
  const student = findStudent(state, remoteUser);
  if (!student) return `unknown user "${remoteUser}" — push with the clone URL from the dashboard (it carries your student token).`;
  const tasks = Array.isArray(state.tasks) ? state.tasks : [];
  const task = tasks.find((t) => t && t.branch === branch);
  if (!task) {
    return `branch '${branch}' does not belong to any task. Use the branch from your TASK.md (task-<id>-<slug>).`;
  }
  if (task.claimedBy !== student.id) {
    if (task.claimedBy) return `branch '${branch}' belongs to task #${task.id}, which is claimed by another student. Claim your own task first.`;
    return `task #${task.id} is not claimed by you — run "node vibe.mjs start --task ${task.id}" to claim it, then push to ${task.branch}.`;
  }
  if (task.status === 'merged') return `task #${task.id} is already merged — claim a new task for your next push.`;
  if (task.status === 'backlog') return `task #${task.id} is back in the backlog — claim it again with "node vibe.mjs start --task ${task.id}" before pushing.`;
  return null;
}

const gatePush = process.env.VC_GATE_PUSH === '1';
const remoteUser = String(process.env.REMOTE_USER || '').trim();
const isStudentPush = !!remoteUser && remoteUser !== 'teacher';

let stateDoc = null;
let stateLoaded = false;
const getStateDoc = () => {
  if (!stateLoaded) {
    stateDoc = loadState();
    stateLoaded = true;
  }
  return stateDoc;
};

const lines = readStdin()
  .split(/\r?\n/)
  .map((l) => l.trim())
  .filter(Boolean);

for (const line of lines) {
  const [oldrev, newrev, refname] = line.split(/\s+/);
  if (!refname) continue;

  if (refname === MAIN) {
    if (gatePush) continue; // server-side merge queue / rollback
    fail("Direct pushes to 'main' are not allowed. Push to your task branch (task-<id>-<slug>) instead — only the gate merges approved work into main.");
  }

  if (gatePush) continue; // internal server pushes (helper agent) are trusted

  if (!refname.startsWith('refs/heads/')) {
    fail(`only branches under refs/heads are accepted (got '${refname}').`);
  }
  const branch = refname.slice('refs/heads/'.length);
  if (!branch.startsWith('task-')) {
    fail(`branch '${branch}' is not allowed. Push only to your task branch named task-<id>-<slug> (e.g. task-12-weather-card).`);
  }
  if (!BRANCH_RE.test(branch)) {
    fail(`branch '${branch}' is not a valid task branch. Use task-<id>-<slug> with a lowercase slug (letters, digits, dashes).`);
  }

  if (isStudentPush) {
    const state = getStateDoc();
    if (!state) fail('class state is unavailable, so task ownership cannot be verified. Ask the teacher to restart the server.');
    const own = checkOwnership(state, remoteUser, branch);
    if (own) fail(own);
  }

  if (newrev === ZERO) continue; // deleting a branch is fine once ownership passed

  const files = changedFiles(newrev, oldrev);
  if (files.length > MAX_FILES) {
    fail(`push rejected: ${files.length} changed files exceeds the limit of ${MAX_FILES} files per push. Split the work or remove generated files.`);
  }
  const bytes = totalBytes(newrev, files);
  if (bytes === null) {
    fail('push rejected: could not measure the size of the changed files (git ls-tree failed), so the 2 MB per-push limit cannot be enforced. Try pushing again.');
  }
  if (bytes > MAX_BYTES) {
    fail(`push rejected: changed files total ${(bytes / 1048576).toFixed(2)} MB, over the ${MAX_BYTES / 1048576} MB limit per push. Remove large or binary files.`);
  }
}

process.exit(0);
