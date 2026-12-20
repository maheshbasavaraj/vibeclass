# VibeClass — Internal Build Contract (v1)

Single-room classroom platform. Node 24 ESM. Deps: `express`, `ws` only. Zero native deps.
Root: `F:/AI Projects/vibeclass`. Runtime data in `data/` (gitignored).

## File ownership (agents: touch ONLY the files listed for you)

| Area | Files |
|---|---|
| Core server | `server/config.js`, `server/state.js`, `server/events.js`, `server/auth.js`, `server/git-server.js`, `server/routes.js`, `server/index.js`, `server/sprints.js` |
| Gate pipeline | `server/sandbox.js`, `server/merge-queue.js`, `server/deploy.js`, `server/agents/llm.js`, `server/agents/tester-agent.js` |
| Orchestrator agents | `server/agents/main-agent.js`, `server/agents/manager-agent.js`, `server/agents/helper-agent.js` |
| Template app + CLI | everything under `template/` |
| Web dashboard | everything under `web/` |
| Integration tests | `test/` (parent owns) |

All modules are ESM (`"type":"module"`). Use `import ... from './x.js'` with extensions. Never use `process.cwd()` for paths — derive from `CONFIG.rootDir`.

## 1. State shape (`data/state.json`, single source of truth)

```jsonc
{
  "session": {
    "id": "vibeclass",
    "title": "VibeClass",
    "goal": "",                       // teacher-entered app goal
    "teacherPin": "1234",
    "createdAt": 0,
    "sprint": {
      "number": 0,                  // 0 = no sprint yet
      "phase": "lobby",             // lobby | sprint | freeze | review | between
      "durationSec": 600,
      "startedAt": null,            // epoch ms
      "endsAt": null,               // epoch ms (adjusted on pause/resume/extend)
      "remainingMs": null,          // set while paused
      "autoNext": true,             // auto start next sprint after `between` break
      "aiReview": true,             // LLM review gate on/off
      "breakSec": 20,
      "reviewSummary": null         // {summary, kudos[], tips[], at, sprint} from manager agent
    }
  },
  "students": {
    "<token>": { "id":"s1", "name":"Asha", "color":"#22d3ee", "joinedAt":0,
                 "points":0, "completed":0, "helpers":0 }
  },
  "tasks": [ /* Task */ ],
  "activity": [ { "id":1, "ts":0, "type":"join|claim|release|push|gate|merge|reject|sprint|review|deploy|system",
                  "text":"...", "student":"Asha", "taskId":3, "level":"info|good|warn|bad|fun" } ],
  "counters": { "task": 0, "activity": 0, "submission": 0 }
}
```

### Task
```jsonc
{
  "id": 1,                       // int, from counters.task
  "sprint": 1,                   // sprint number it was created/planned for (informational)
  "title": "Todo widget",
  "description": "Short paragraph of what to build.",
  "acceptance": ["criterion 1", "criterion 2"],
  "allowedFiles": ["src/features/todo-*.js", "test/todo-*.test.mjs"],  // glob strings (support `*` and `**`)
  "points": 10,                  // int
  "difficulty": "easy|medium|hard",
  "status": "backlog",           // backlog | claimed | submitted | gating | rejected | merged
  "claimedBy": null,             // student.id
  "claimedAt": null,
  "branch": "task-1-todo-widget", // slugified, assigned at creation, unique
  "submission": null,            // Submission (latest)
  "mergedSha": null,
  "createdBy": "main-agent",     // main-agent | teacher | manager-agent
  "history": [ { "ts":0, "event":"created|claimed|released|submitted|gate|rejected|merged", "text":"..." } ]
}
```

### Submission
```jsonc
{
  "id": 1, "sha": "abc123", "branch": "task-1-todo-widget", "studentId": "s1",
  "at": 0, "attempt": 1,
  "verdict": null,               // null (queued) | "approved" | "rejected"
  "reason": null,                // short summary when rejected
  "checks": [ { "name":"scope|syntax|build|tests|ai-review|merge|deploy", "ok":true, "ms":12, "detail":"" } ],
  "review": null                 // { decision, confidence, summary, issues[], suggestions[] } from tester-agent
}
```

### Status rules
- Claim: only in phase `sprint`. Task must be `backlog`. Student must have no other task in status `claimed|submitted|gating|rejected` (one active task per student). Atomic under `store.mutate`.
- Push on a task branch → submission created → task `submitted` → `gating`. Allowed from `claimed|submitted|rejected|gating` (re-push = newer sha supersedes; attempt = previous attempt + 1). Only the claiming student's token may push that branch.
- Gate approve → `merged`, student.points += points, student.completed += 1, points + `sprint` award activity.
- Gate reject → `rejected`, task stays claimed by same student; `submission.verdict='rejected'`, `reason` + failed `checks`; student may fix and push again.
- Sprint start: tasks still `claimed|rejected` are not auto-released; teacher can release; at freeze un-submitted claimed tasks are released to `backlog` (activity note).
- Sprint end: submissions still queued when freeze ends get rejected with reason "submitted after sprint freeze — push again next sprint" and task released to backlog.

## 2. Module APIs (exact exports)

### `server/config.js`
```js
export const CONFIG = {
  rootDir, dataDir, repoDir,        // dataDir = <root>/data, repoDir = <root>/data/git/class.git
  templateDir,                      // <root>/template
  webDir, liveRoot,                 // <root>/web, <root>/data/live
  port, host,                       // env PORT (default 4321), HOST (default 0.0.0.0)
  publicUrl,                        // env PUBLIC_URL or `http://localhost:${port}`
  teacherPin,                       // env TEACHER_PIN or state.session.teacherPin
  sprintDurationSec,                // env SPRINT_SEC default 600
  llm: { baseUrl, apiKey, model, timeoutMs }  // env LLM_BASE_URL, LLM_API_KEY, LLM_MODEL, LLM_TIMEOUT_MS (default 45000)
};
```
`CONFIG.rootDir` = parent of `server/`.

### `server/state.js`
```js
export async function initStore(): Promise<void>   // loads/creates data/state.json, fills defaults
export function getState(): object                 // live mutable object (read freely)
export async function mutate(fn): Promise<any>     // serialize: fn(state) may mutate; persist atomic; returns fn result; broadcasts 'state' (throttled) via events.broadcastState()
export function addActivity(state, {type, text, student, taskId, level}): entry  // mutates state.activity, cap 300, nextId from counters.activity
export function publicSnapshot(): object            // deep clone safe for clients: hides students tokens (send students as array without token), includes serverNow, live info, queue depth
```
`publicSnapshot()` shape:
```jsonc
{ "session": {...}, "students": [ {id,name,color,points,completed,online?} ], "tasks": [...], "leaderboard": [...],
  "activity": [...last 80...], "serverNow": 0,
  "live": { "sha": "...", "deployedAt": 0, "url": "/live/?v=<sha>" },
  "queue": 0 }
```
Leaderboard: students sorted by points desc, completed desc, name asc: `{id, name, color, points, completed, taskId|null, taskTitle|null}`.

### `server/events.js`
```js
export function attachWs(server): void             // ws server on path /ws (auth via ?token= student token OR teacher token; spectators allowed if valid)
export function broadcast(type, data): void        // {type, data} JSON to all clients
export function broadcastState(): void             // throttled (80ms) broadcast('state', publicSnapshot())
export function toast(text, level='info', extra={}): void  // broadcasts {type:'toast', data:{text, level, ...extra}}
```
### `server/auth.js`
```js
export async function createStudent(name): Promise<{student, token}>   // token = 24 hex chars; unique color from palette; enforces unique-ish names (append 2 if dup)
export function findStudentByToken(token): {student, token} | null
export function getTeacherToken(): string                                // stable random token stored in state.session._teacherToken (created lazily)
export function isTeacher(req): boolean                                  // header 'x-teacher-token' or Authorization Bearer matches
export function basicAuth(req): {user, pass} | null                      // parse Authorization: Basic
```
Student request auth: header `x-student-token` OR `?token=` query OR `Authorization: Bearer <studentToken>`.

### `server/git-server.js`
```js
export async function initRepo(): Promise<void>    // create bare repo at CONFIG.repoDir, receive.denyNonFastForwards=false, http.receivepack=true; seed main from CONFIG.templateDir (copy, commit "Initial classroom app scaffold") if repo empty. Must be idempotent.
export function handleGit(req, res): void          // smart HTTP for /git/class.git/* — authenticate via basicAuth (password = student token); proxy to `git http-backend` (spawn, env GIT_PROJECT_ROOT, GIT_HTTP_EXPORT_ALL=1, PATH_INFO, QUERY_STRING, REQUEST_METHOD, CONTENT_TYPE, CONTENT_LENGTH, REMOTE_USER, HTTP_CONTENT_ENCODING); parse CGI headers; stream body. After a receive-pack request completes, call syncRefs(student) which detects changed branch heads vs known map and invokes the submission handler for each changed branch (branch name, new sha, student). Also update known map when main changes.
export function setSubmissionHandler(fn): void     // fn({student, branch, sha}) => void   (called after push completes, outside mutate)
export function getMainSha(): string               // rev-parse refs/heads/main in bare repo
export function getBranchSha(branch): string|null
export function fetchBranchToWorktree(branch, sha): string  // returns worktree path helper? (sandbox handles worktrees; git-server only needs shas) — optional, may omit
```
Push flow detail: student pushes `task-<id>-<slug>`; the bare repo accepts the branch (so the student's code is in the repo like a PR branch). Gate merges it into `main`. Direct pushes to `main` by students: reject in handleGit (403) unless internal flag — only merge queue server-side may push main (it uses its own local push, not through handleGit). Server-side merge pushes to bare repo directly with `git push <repoDir> HEAD:main` from sandbox — allowed.

### `server/sandbox.js`
```js
export async function ensureQueueWorktree(): Promise<string>  // persistent worktree/clone dir data/work/queue bound to bare repo; fetch+reset --hard origin/main before each use
export async function runCmd(cmd, args, {cwd, timeoutMs=60000, env}): Promise<{ok, code, stdout, stderr, ms}>
export async function runBuild(dir): Promise<{ok, out, ms}>           // node scripts/build.mjs (cwd=dir)
export async function runTests(dir): Promise<{ok, out, ms}>           // node --test test/
export async function syntaxCheck(dir, files): Promise<{ok, out}>     // node --check on each .js/.mjs file
export async function diffFiles(dir, baseSha, sha): Promise<{files:[{path, added, deleted, status}], diff:string}>
```
### `server/deploy.js`
```js
export function getLiveInfo(): {sha, deployedAt, url}                  // read pointer data/live/current.json
export async function deploy(sha, worktreeDir): Promise<{ok, sha, distDir, error}>   // build output from worktreeDir -> data/live/<sha>-<ts>/ ; health check: dist/index.html + dist/manifest.js exist; write pointer atomically (data/live/current.json); keep previous pointer in history (last 5) for rollback
export function serveLive(req, res): void                              // express handler for /live/* reading pointer dir each request (no restart)
export async function rollback(sha): Promise<{ok, error}>              // point to an earlier deployed dir if present
export function listDeploys(): array
```
### `server/agents/llm.js`
```js
export function llmAvailable(): Promise<boolean>       // true if env HTTP provider configured OR `hermes` CLI on PATH (cache result)
export async function llmComplete({system, user, timeoutMs, maxTokens}): Promise<string>
// Provider chain: (1) HTTP OpenAI-compatible POST {baseUrl}/chat/completions with model+apiKey if CONFIG.llm.baseUrl; (2) `hermes -z <prompt>` via spawn (arg prompt = system+"\n\n"+user; strip ANSI; timeout 90s); (3) throw Error('LLM_UNAVAILABLE')
export function extractJson(text): any                 // tolerant: fenced ```json block, first {...} or [...] balanced scan, trailing-comma repair; throw on failure
```
Important: never log API keys. Prompt text passed via stdin for hermes if arg too long (>15000 chars use stdin: spawn hermes with ['-z', prompt] or fallback to writing prompt to temp file? keep arg, truncate diff to 12000 chars).

### `server/agents/main-agent.js`
```js
export async function decomposeGoal({goal, studentCount, existingTasks, sprintNumber, repoFiles}): Promise<{tasks:[{title, description, acceptance:[string], allowedFiles:[string], points:int, difficulty}] , source:'llm'|'heuristic', note}>
```
Rules for output tasks: each adds new module(s) under `src/features/<slug>.js` (+ optional `src/features/<slug>.css` + `test/<slug>.test.mjs`); allowedFiles must be `["src/features/<slug>*.js","src/features/<slug>*.css","test/<slug>*.test.mjs"]` (wildcard `slug*` permits splitting); never touch `index.html`, `src/main.js`, `scripts/*`, `package.json`, `vibe.mjs`, `AGENTS.md`; 3–8 tasks; unique slugs vs existingTasks; points by difficulty (easy 10, medium 20, hard 30). Use LLM JSON; on failure/absence use heuristic task templates derived from goal keywords (always returns something sensible, source 'heuristic').

### `server/agents/tester-agent.js`
```js
export async function reviewSubmission({task, diff, changedFiles, buildOut, testOut, attempt}): Promise<{decision:'approve'|'reject', confidence:number, summary:string, issues:[{file?, line?, severity:'blocker'|'nit', message}], suggestions:[string], source:'llm'|'heuristic'}>
```
LLM prompt: strict but pragmatic: reject only for real blockers (acceptance criteria unmet, runtime errors, broken exports, XSS/unsafe innerHTML with user input, touching forbidden files, nonsense code); nits don't block. If LLM unavailable/timeouts → heuristic approve (deterministic gates already passed) with summary "auto-approved (AI reviewer unavailable)". Truncate diff. Never block on style.

### `server/agents/manager-agent.js`
```js
export async function endOfSprintReview({state, sprintNumber}): Promise<{summary, kudos:[{student, reason}], tips:[string], newTasks:[task-like], source}>
```
Uses merged tasks + submissions + leaderboard of that sprint; generates 2–4 new tasks continuing the goal (same allowedFiles rules, unique slugs); fallback heuristic always works.

### `server/agents/helper-agent.js`
```js
export async function draftFeature({task, repoTree, existingFeatureSample}): Promise<{files: {path: content}, notes: string, source}>
```
LLM generates complete implementation for the task's allowedFiles only (+ test file). Then caller (routes) validates paths, syntax, commits to student branch, pushes. No LLM → throw Error('LLM_UNAVAILABLE') with message the student sees.

### `server/merge-queue.js`
```js
export function initMergeQueue(): void
export function enqueue(submission): void   // submission from state.tasks[].submission (object with id, sha, branch, studentId, taskId)
export function queueDepth(): number
export async function drain(): Promise<void>  // resolves when queue empty & idle
```
Processing (serial, one at a time, never throw):
1. Re-check task/student still valid (claimed by that student, sha matches current submission) else skip.
2. Diff/scope check in queue worktree: `git fetch origin <branch>`, base = origin/main; files changed = `git diff --name-only main...FETCH_HEAD`; every file must match one allowedFiles glob; reject forbidden paths (`AGENTS.md`, `vibe.mjs`, `scripts/`, `package.json`, `index.html`, `src/main.js` unless listed); max 25 files, max 300KB total; no binary.
3. `git merge --no-ff --no-edit FETCH_HEAD` into worktree at origin/main — conflict → reject reason "merge conflict: rebase on origin/main (`git pull --rebase origin main`) and push again".
4. syntaxCheck → build → tests (each with timeout 60s).
5. aiReview (if state.session.sprint.aiReview): tester-agent; reject if decision reject with confidence >= 0.6 and at least one blocker issue.
6. Merge to main: `git push <CONFIG.repoDir> HEAD:main` (bare repo; fast-forward guaranteed because serialized). If push fails retry once after re-fetch.
7. deploy(sha) → if deploy fails, rollback main to previous sha via `git push --force <bare> <prevSha>:main` and reject "deploy failed".
8. mutate: task.status='merged', submission verdict approved, checks[], student points, activity, history. Broadcast events: `toast` fun celebration {'🎉 Merged!', task, student}, state.
Reject: mutate task.status='rejected', submission.verdict='rejected', reason, checks; activity warn; toast.
Always broadcast state after step. Timing recorded per check `{name, ok, ms, detail}`.
Exports also `export function getQueueWorktree()` for reuse.

### `server/sprints.js`
```js
export function initSprints(): void          // 250ms ticker; drives phase transitions
export function startSprint({by}): Promise<{ok, error?}>
export function pauseSprint(): void
export function resumeSprint(): void
export function extendSprint(sec): void
export function endSprintNow(): Promise<void>   // sprint -> freeze immediately
export async function runManagerReview(): Promise<summary>   // used in review phase + teacher manual trigger
export async function resetSession(): Promise<void>          // clear tasks/activity/points, sprint back to lobby (keep students)
```
Phase machine:
- `sprint` → at endsAt: phase `freeze`, endsAt = now + 20000 (20s grace), toast "⏰ Time! Freeze". During freeze: no new claims; pushes still queued; new submissions rejected at handler.
- `freeze` → at endsAt: await drain(); reject stragglers; release claimed-but-not-submitted tasks to backlog; run full test health audit; phase `review`; toast "🧑‍⚖️ Managers reviewing…"; then runManagerReview(); phase `between`; endsAt = now + breakSec*1000; if autoNext: when between ends → startSprint() (number+1). Else stay `between` until teacher starts.
- `review` → automatically transitions to `between` after manager review (~30s max).
Snapshot in state.session.sprint: always include computed `remainingMs` field via publicSnapshot (serverNow-based; while paused return stored remainingMs).

### `server/routes.js`
```js
export function createRoutes(): express.Router     // mounts /api/*, /live, /git, static web/
```
Endpoints (JSON):
Public:
- `GET /api/health` → {ok:true, phase, live}
- `GET /api/state` → publicSnapshot()
- `POST /api/join` {name} → {student:{id,name,color}, token, cloneUrl, cloneUrlSafe, branchHint, webUrl} (cloneUrl = `http://<id>:<token>@<host><port>/git/class.git` using request host header; cloneUrlSafe = without creds for display)
- `GET /api/tasks/:id/brief?token=` → plain-text brief (or {error})
- `POST /api/tasks/:id/claim` (student) → {ok, task, branch} | 409 {error}
- `POST /api/tasks/:id/release` (student, only own) → {ok}
- `POST /api/tasks/:id/spawn-helper` (student, own task, in sprint, rate-limit 1 per 90s, sets student.helpers++) → {ok, files:[paths], pushedSha, branch} — generates with helper-agent, writes into queue worktree clone of branch, commits, pushes to bare repo, triggers submission handler.
- `GET /api/me?token=` → {student, task}
Teacher (`x-teacher-token` or Bearer):
- `POST /api/teacher/login` {pin} → {token} | 401
- `POST /api/teacher/goal` {goal} → {tasks, source, note}  (decompose + append to backlog, activity)
- `POST /api/teacher/tasks` {title, description, acceptance?, allowedFiles?, points?, difficulty?} → {task}
- `DELETE /api/teacher/tasks/:id` (only backlog)
- `POST /api/teacher/sprint/start` | `/pause` | `/resume` | `/extend` {sec} | `/end`
- `POST /api/teacher/config` {durationSec?, autoNext?, aiReview?}
- `POST /api/teacher/review` → {summary}
- `POST /api/teacher/rollback` {sha} → {ok}
- `POST /api/teacher/reset`
- `POST /api/teacher/students/:id/kick`? optional
- `POST /api/teacher/tasks/:id/release` → force release a task
Static: `/live/*` → deploy.serveLive; `/git/*` → git-server.handleGit; everything else → `web/` static; `GET /` → web/index.html.
All errors JSON `{error: "message"}` with proper status. Wrap async handlers try/catch → 500 {error}.

### `server/index.js`
```js
// boot: initStore(); initRepo(); initMergeQueue(); initSprints(); attachWs(server); app.listen
```
Also exports nothing; runnable `node server/index.js`. Must log `VibeClass running at http://localhost:<port>` and teacher PIN.

## 3. Template app (`template/`) — zero-dependency static ES-module app

Browser app that the CLASS builds. No npm install needed: Node 24 built-ins only.
```
template/
  index.html            # <div id="app"></div>; <script type="module" src="./main.js"></script>; <link rel="stylesheet" href="./styles.css">
  src/main.js           # imports {features} from './manifest.js'? -> build generates dist/manifest.js exporting default array of filenames; main.js: import manifest from './manifest.js'; for each file dynamic import(`./features/${file}`), validate {id,title,mount}, create <section class="feature" id="feature-<id>">, call mount(el) in try/catch error boundary (show error card, console.error). Header shows app title + live clock; footer "VibeClass".
  src/styles.css        # base styles (dark playful), grid layout, .feature cards
  src/features/clock.js # sample feature: export const id='clock', title='Class Clock', mount(el) {...} (live clock in IST)
  src/features/notes.js # sample: random shout-out / fun fact picker (pure logic exported `pickShout(list, rng)` for tests)
  test/notes.test.mjs   # node:test tests for pickShout
  test/smoke.test.mjs   # imports every file in src/features/*.js, asserts exports id/title string + mount function
  scripts/build.mjs     # zero-dep build: clean dist; copy index.html, src/main.js, src/styles.css, src/features/*; concat feature css (src/features/*.css) onto styles.css; generate dist/manifest.js (`export default [...]` sorted) + dist/manifest.json; verify each feature module imports cleanly in node & exports id/title/mount; exit 1 with clear message on failure. Print "build ok: N features".
  scripts/dev.mjs?      # NOT needed
  vibe.mjs              # student CLI (see below)
  AGENTS.md             # rules for any student AI agent (Claude Code, Codex, Antigravity, Hermes, Cursor…)
  package.json          # {name:"class-app", type:"module", private:true, scripts:{build:"node scripts/build.mjs", test:"node --test test/", start:"node vibe.mjs start", submit:"node vibe.mjs submit"}}
  .gitignore            # dist/, TASK.md, .vibe/, node_modules/
```
Feature contract (documented in AGENTS.md): `export const id` (kebab), `export const title`; optional `export function mount(root)` — ONLY DOM access inside mount; all logic in exported pure functions for testability; no external CDN/network; no top-level await; works in modern Chrome/Firefox.

`vibe.mjs` CLI (Node builtins only, reads `git remote get-url origin` to derive `http://user:token@host:port/git/class.git`):
- `node vibe.mjs start --task <id>`: call `GET <api>/api/tasks/<id>/claim?token=` (POST claim with token in body `{token}`); on success write TASK.md with title/description/acceptance/allowedFiles/branch, `git fetch origin`, create/checkout branch `task-<id>-<slug>` from `origin/main`, print next steps. If already claimed by me, just checkout.
- `node vibe.mjs submit [-m "message"]`: verify current branch is a task branch; `git add -A`; `git commit -m "<msg> [task-<id>]"` (skip commit if clean); `git push --force-with-lease origin HEAD:<branch>`; print status URL and that gate is running.
- `node vibe.mjs status`: GET /api/state, print my active task + verdict/checks/reason.
- `node vibe.mjs brief`: print TASK.md.
All API calls send `x-student-token`. Friendly error messages.

## 4. Web dashboard (`web/`) — single page, no build step, no CDN

`web/index.html`, `web/app.js` (vanilla ES module), `web/style.css`. Talks to REST `/api/*` + WS `/ws?token=`.
Must implement:
- Landing/join: name input → POST /api/join → store token in localStorage (`vc_token`); teacher login modal with PIN → `vc_teacher`.
- Main cockpit (after join; spectators can view with no token? show read-only state):
  - Header: VibeClass logo, sprint number + phase pill, big timer (mm:ss, ticking locally from serverNow/endsAt, resync on every state ws msg), student chip / teacher badge, sound toggle.
  - Left: task board columns Backlog / In Progress / In Gate / Merged (recent), task cards with points, difficulty, claimant avatar, allowed files chips, status, reject reason + checks if rejected, "Claim" button if claimable, "Release" button on own task, "Copy setup commands" (clone URL + `node vibe.mjs start --task N`), "Get AI helper" button (spawn-helper) on own task during sprint.
  - Center: LIVE PREVIEW panel — iframe `/live/?v=<sha>` with LIVE badge, deployed sha short, auto-reload on new sha (fade + toast), plus "Sprint health" (last test audit), and queue depth indicator.
  - Right: Leaderboard (top with medals, points, task), Activity feed (color-coded scrolling events), Sprint recap card when reviewSummary exists (summary, kudos).
  - Teacher panel (visible when teacher token): goal textarea + "✨ Decompose with Main Agent" button, duration input (sec), toggle autoNext / aiReview, Start sprint / Pause / Resume / +1 min / End now, "Run manager review", rollback last deploy, reset. Show clone base URL & PIN hint (PIN from join? teacher knows).
  - Fun: confetti burst on `toast` celebration/merge events, emoji bursts, button sounds optional (WebAudio beep, off by default), phase banner gradients (sprint=hot orange/pink, freeze=ice blue, review=purple, between=green), "blast" micro-animations, streaks of merged tasks. Keep all motion cheap (CSS transforms) and respect prefers-reduced-motion.
- Must be robust: no crash if API shape partial; reconnect WS with backoff; full state replace on each `state` event; escape all user text (textContent, never innerHTML with user data).
- Responsive down to 1100px; looks great at 1440–1920. Dark theme, electric gradients, rounded cards, generous type. No external fonts/images.

## 5. Git workflow (for reference)
- Bare repo: `data/git/class.git`; branches: `main` (protected, only gate writes), `task-<id>-<slug>` (student push).
- Clone URL: `http://<studentId>:<token>@<host>:<port>/git/class.git`.
- The template app's `node scripts/build.mjs` + `node --test test/` are the deterministic gates. No npm install ever needed at runtime or in gates.
