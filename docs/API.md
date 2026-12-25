# VibeClass HTTP API

Base URL: `http://<host>:4321` (default port `4321`, env `PORT`). Everything under `/api/*` speaks JSON; errors are always `{ "error": "message" }` with a matching HTTP status. Unknown `/api/*` routes return `404 {"error":"Not found"}`; a known path called with the wrong method returns `405 {"error":"Method … not allowed for …"}` with an `Allow` header. Mutating `/api/*` requests must send `Content-Type: application/json` (otherwise `415`) and are capped at 256 KB (otherwise `413`).

- [Authentication](#authentication)
- [Public endpoints](#public-endpoints)
- [Student endpoints](#student-endpoints)
- [Teacher endpoints](#teacher-endpoints)
- [Git smart-HTTP](#git-smart-http)
- [Live preview and dashboard](#live-preview-and-dashboard)
- [WebSocket](#websocket)
- [Status codes](#status-codes)

---

## Authentication

Three kinds of caller:

| Caller | How to authenticate | Notes |
|---|---|---|
| **Student** | Header `x-student-token: <token>` (or `?token=<token>` query, or `{"token":"<token>"}` in a JSON body, or `Authorization: Bearer <token>`). | The 24-hex-char token is issued by `POST /api/join` and is embedded in the git clone URL (`http://<studentId>:<token>@host:port/git/class.git`). `vibe.mjs` reads it from `git remote get-url origin` and always sends `x-student-token`. |
| **Teacher** | Header `x-teacher-token: <teacherToken>` or `Authorization: Bearer <teacherToken>`. | The teacher token is returned by `POST /api/teacher/login` (body `{ "pin": "..." }`). A student token is **not** accepted as a teacher token. |
| **Anonymous** | None. | `GET /api/health`, `GET /api/state`, `GET /api/tasks`, `GET /api/leaderboard`, `GET /api/students/:id`, `GET /api/live/history`, `POST /api/join`, `GET /api/tasks/:id/brief`, the dashboard, `/live/*` and WebSocket "spectator" connections. |

Examples below assume:

```bash
BASE=http://localhost:4321
TOKEN=<your 24-hex student token>       # exported from POST /api/join
TT=<your teacher token>                 # exported from POST /api/teacher/login
```

> The docs show `<token>` placeholders. Real responses contain the real token — don't paste them on a projector or into slides.

---

## Public endpoints

### `GET /api/health`

Liveness + detail for the dashboard and ops scripts. No auth. Includes sprint phase/number, the live sha, queue depth, student count, server uptime and RSS memory, the mutation `stateVersion`, `llm` tier availability from config (`llm.mode`: `configured` | `none` | `disabled`, no network probe), limits and the node version.

```bash
curl -s $BASE/api/health
```

```json
{
  "ok": true,
  "phase": "between",
  "live": { "sha": "a5e7a43…", "deployedAt": 1797735920664, "url": "/live/?v=a5e7a4320419…" },
  "liveSha": "a5e7a4320419…",
  "sprint": 1,
  "queue": 0,
  "students": 14,
  "uptimeSec": 3600,
  "uptimeMs": 3600000,
  "memoryMB": 78.4,
  "stateVersion": 412,
  "llm": { "disabled": false, "main": true, "fast": true, "mode": "configured" },
  "limits": { "maxStudents": 80, "maxBodyKB": 256 },
  "node": "v22.14.0",
  "serverNow": 1797736074730
}
```

`llm.mode` is `disabled` when `LLM_DISABLED=1`, `configured` when an HTTP provider (main `LLM_BASE_URL`+`LLM_MODEL` or fast `LLM_FAST_MODEL`+`LLM_FAST_BASE_URL`) is set, and `none` otherwise (the `hermes` CLI may still be probed lazily at call time; every agent job falls back to a heuristic when no provider answers).

### `GET /api/state`

Full public snapshot of the classroom. No auth. Secrets (student tokens, teacher PIN, teacher token) are **not** included.

```bash
curl -s $BASE/api/state
```

```jsonc
{
  "session": {
    "id": "vibeclass", "title": "VibeClass", "goal": "attendance and mood tracker class app", "createdAt": 0,
    "sprint": {
      "number": 1, "phase": "sprint",        // lobby | sprint | freeze | review | between
      "durationSec": 600, "startedAt": 0, "endsAt": 0, "remainingMs": 41250,
      "autoNext": true, "aiReview": true, "breakSec": 20,
      "reviewSummary": null                   // {summary, kudos[], tips[], at, sprint} after a review
    }
  },
  "students": [ { "id": "s6", "name": "Bhav2", "color": "#facc15", "points": 20, "completed": 1, "helpers": 0, "online": true } ],
  "leaderboard": [ { "id": "s6", "name": "Bhav2", "color": "#facc15", "points": 20, "completed": 1, "taskId": null, "taskTitle": null } ],
  "tasks": [ /* Task objects, see docs/CONTRACT.md §1 */ ],
  "activity": [ { "id": 12, "ts": 0, "type": "merge", "text": "🎉 …", "student": "Bhav2", "taskId": 1, "level": "good" } ],
  "serverNow": 1797736074730,
  "live": { "sha": "a5e7a43…", "deployedAt": 0, "url": "/live/?v=a5e7a43…" },
  "queue": 0
}
```

`activity` is the last 80 events. `remainingMs` is computed from `serverNow`; while paused it is the stored remainder.

### `GET /api/tasks`

The task list (same `Task` objects as `state.tasks`), plus queue depth. No auth. Handy for the dashboard and external agents that only want tasks.

Optional filters (both validated, combined with AND):

| Query | Meaning |
|---|---|
| `?status=<status>` | One of `backlog`, `claimed`, `submitted`, `gating`, `rejected`, `merged`. Unknown values return `400 {"error":"Unknown status filter …"}`. |
| `?owner=<studentId\|name>` | Only tasks claimed by that student (id like `s1` or display name, case-insensitive). |

```bash
curl -s $BASE/api/tasks
curl -s "$BASE/api/tasks?status=backlog"
curl -s "$BASE/api/tasks?status=claimed&owner=Asha"
```

```json
{
  "tasks": [ /* Task objects */ ],
  "count": 3,
  "total": 12,
  "filters": { "status": null, "owner": null },
  "queue": 0,
  "serverNow": 1797736074730
}
```

`count` is the number of filtered tasks, `total` the unfiltered board size, and `filters` echoes the applied filters (`null` when unset).

### `GET /api/leaderboard`

Students sorted by points, then merged count, with 1-based `rank`. Ties share a rank: students with equal `points` **and** equal `completed` get the same `rank` (competition ranking, e.g. `1, 1, 3`), and the snapshot's `leaderboard[]` carries `rank` too. No auth.

```bash
curl -s $BASE/api/leaderboard
```

```json
{
  "leaderboard": [
    { "rank": 1, "id": "s6", "name": "Bhav2", "color": "#facc15", "points": 20, "completed": 1, "taskId": null, "taskTitle": null }
  ],
  "updatedAt": 1797736074730
}
```

### `GET /api/students/:id`

Public student profile. No auth. `404 {"error":"Student not found"}` for an unknown id.

```bash
curl -s $BASE/api/students/s6
```

```jsonc
{
  "student": { "id": "s6", "name": "Bhav2", "color": "#facc15", "points": 20, "completed": 1, "helpers": 0, "online": true, "joinedAt": 0, "badges": [ { "id": "first_merge", "at": 0, "sprint": 1 } ], "badgeCount": 1 },
  "rank": 1,
  "totalStudents": 14,
  "activeTask": { "id": 3, "title": "Flashcard deck", "status": "claimed", "points": 20, "difficulty": "medium" },
  "mergedTasks": [ { "id": 1, "title": "Clock widget", "points": 10, "difficulty": "easy", "sprint": 1, "mergedSha": "a5e7a43…", "mergedAt": 0, "attempt": 1 } ],
  "badgeProgress": [ { "id": "hat_trick", "label": "Hat Trick", "emoji": "🎩", "description": "Merge 3 tasks", "current": 1, "target": 3, "ratio": 0.33 } ],
  "badgeCatalog": [ /* the 9 badge definitions */ ],
  "kudos": [ { "reason": "Clean first merge", "points": 5, "ts": 0, "sprint": 1 } ],
  "serverNow": 1797736074730
}
```

### `GET /api/live/history`

Deploy history for the live preview. No auth. Returns the currently deployed build plus the last deploys (sha, task, timestamps) — the dashboard's Deploy History panel and the teacher's history-aware rollback are fed from this.

```bash
curl -s $BASE/api/live/history
```

```jsonc
{ "current": { "sha": "a5e7a43…", "deployedAt": 0, "url": "/live/?v=a5e7a43…" }, "history": [ /* newest first */ ] }
```

### `POST /api/join`

Create a student and get a token. Body `{ "name": "Asha" }`. The name is trimmed, control/zero-width chars are stripped, whitespace collapsed, and the result must be 2–32 chars; duplicate names get a ` 2`, ` 3`, … suffix. Rate-limited per IP (see [Rate limits](#rate-limits)); when the class is full (`VC_MAX_STUDENTS`, default 80) the response is `429 {"error":"Class is full (N students max)"}`.

```bash
curl -s -X POST $BASE/api/join -H 'content-type: application/json' -d '{"name":"Asha"}'
```

```json
{
  "student": { "id": "s7", "name": "Asha", "color": "#22d3ee" },
  "token": "9f2c…",
  "cloneUrl": "http://s7:<token>@192.168.1.24:4321/git/class.git",
  "cloneUrlSafe": "http://192.168.1.24:4321/git/class.git",
  "cloneCommand": "git -c credential.helper= clone http://s7:<token>@192.168.1.24:4321/git/class.git",
  "branchHint": "task-<id>-<slug> — run: node vibe.mjs start --task <id>",
  "webUrl": "http://192.168.1.24:4321/"
}
```

`400 {"error":"name is required"}` when the name is missing/blank, `400 {"error":"name must be 2-32 characters"}` when it is too short after sanitising, `429` when the class is full or you are joining too fast. The host/port in the URLs come from the request's `Host` header.

### `GET /api/tasks/:id/brief`

Plain-text task brief (`text/plain; charset=utf-8`). Accepts an optional `?token=` but does not require it. Always sent with `Cache-Control: no-store` — the brief is generated live from task state, so a cached copy would go stale as soon as the teacher edits the task.

```bash
curl -s "$BASE/api/tasks/1/brief"
```

Returns `404 {"error":"Task not found"}` or `400 {"error":"Invalid task id"}` as JSON.

---

## Student endpoints

All student endpoints require a student token (see [Authentication](#authentication)).

### `GET /api/me`

Who am I + my active task.

```bash
curl -s $BASE/api/me -H "x-student-token: $TOKEN"
```

```json
{
  "student": { "id": "s6", "name": "Bhav2", "color": "#facc15", "points": 20, "completed": 1, "helpers": 0 },
  "task": null
}
```

`task` is the student's active task (`claimed | submitted | gating | rejected`) or `null`. `401 {"error":"Student token required"}` with a bad/missing token.

### `POST /api/tasks/:id/claim`

Claim a backlog task. Only during phase `sprint`; one active task per student.

```bash
curl -s -X POST $BASE/api/tasks/3/claim -H "x-student-token: $TOKEN"
```

```json
{ "ok": true, "task": { "id": 3, "title": "Todo widget", "branch": "task-3-todo-widget", "status": "claimed", "allowedFiles": ["src/features/todo-*.js"], "…": "…" }, "branch": "task-3-todo-widget" }
```

Errors: `404 Task not found`, `409 Tasks can only be claimed during a sprint`, `409 Task is not available (status: merged)`, `409 You already have an active task (#1 …)`.

### `POST /api/tasks/:id/release`

Give back a task you own (status `claimed` or `rejected`). Returns it to the backlog.

```bash
curl -s -X POST $BASE/api/tasks/3/release -H "x-student-token: $TOKEN"
# → {"ok":true}
```

Errors: `403 You can only release your own task`, `409 Merged tasks cannot be released`, `409 Your submission is being gated — wait for the verdict`, `404 Task not found`.

### `POST /api/tasks/:id/spawn-helper`

Ask the platform's AI helper to draft the task on your branch. Only your own task, only in phase `sprint`, status `claimed` or `rejected`; rate-limited to one call per student per 90 s (the 90 s cooldown only applies after a successful draft — an error or validation response releases it immediately). The helper commit is pushed and goes through the normal gate.

```bash
curl -s -X POST $BASE/api/tasks/3/spawn-helper -H "x-student-token: $TOKEN"
```

```json
{ "ok": true, "files": ["src/features/todo-widget.js", "test/todo-widget.test.mjs"], "pushedSha": "…", "branch": "task-3-todo-widget", "notes": "…", "source": "llm" }
```

Errors: `403 You can only use the AI helper on your own task`, `409 AI helper is only available during a sprint`, `409 AI helper needs a claimed or rejected task (status: gating)`, `429 AI helper is cooling down — try again in 42s`, `422` (invalid/unsafe/out-of-scope output), `503` (no LLM configured), `504` (helper timed out), `502` (main agent failure).

---

## Teacher endpoints

Login:

```bash
TT=$(curl -s -X POST $BASE/api/teacher/login -H 'content-type: application/json' -d '{"pin":"246810"}' | node -pe "JSON.parse(require('fs').readFileSync(0,'utf8')).token")
# → {"token":"<teacherToken>"}   or 401 {"error":"Invalid PIN"}
```

Every teacher endpoint below needs `-H "x-teacher-token: $TT"` (or `Authorization: Bearer $TT`). Missing/wrong token → `401 {"error":"Teacher authentication required"}`.

| Endpoint | Body | Success response | Notes |
|---|---|---|---|
| `POST /api/teacher/goal` | `{ "goal": "study timer with flashcards" }` | `{ tasks:[Task…], source:"llm"\|"heuristic", note }` | Main agent decomposes the goal and appends the new tasks to the backlog. `400 goal is required`. May take up to ~2 min with an LLM; `502`/`503` on agent failure. |
| `POST /api/teacher/tasks` | `{ title, description?, acceptance?:string[], allowedFiles?:string[], points?, difficulty? }` | `{ task }` | Manual task. `title` required. |
| `DELETE /api/teacher/tasks/:id` | — | `{ ok:true }` | Only `backlog` tasks: `409 Only backlog tasks can be deleted (task is <status>)`; refusals are logged with the task id and status. |
| `POST /api/teacher/tasks/:id/release` | — | `{ ok:true, task }` | Force-release any task not `merged`. `409 Submission is being gated — wait for the verdict before releasing` while the task is `submitted`/`gating` (the gate may already have pushed to main). |
| `POST /api/teacher/sprint/start` | — | `{ ok:true }` | `409 A sprint is already running` during `sprint`/`freeze`; `409 Manager review is in progress` during `review`; auto-start is skipped when there are no students and no backlog tasks. |
| `POST /api/teacher/sprint/pause` | — | `{ ok:true, paused:true, phase, remainingMs }` | Freezes the countdown; `remainingMs` is preserved. `409` when there is nothing to pause (`lobby`/`review`, or already paused). |
| `POST /api/teacher/sprint/resume` | — | `{ ok:true, resumed:true, phase, endsAt }` | `409 Sprint is not paused` when the clock is not paused. |
| `POST /api/teacher/sprint/extend` | `{ "sec": 60 }` | `{ ok:true, extended:true, addedSec, phase }` | Positive seconds; each call is clamped to at most 3600 s; `400 sec must be a positive number`; `409` when no clock is running (`lobby`/`review`). |
| `POST /api/teacher/sprint/end` | — | `{ ok:true }` | Jumps straight to `freeze`. `409` when no sprint is running (naming the current phase). |
| `POST /api/teacher/config` | `{ durationSec?, breakSec?, autoNext?, aiReview? }` | `{ ok:true, sprint:{durationSec, breakSec, autoNext, aiReview} }` | `durationSec` clamped to 10–7200, `breakSec` to 0–600 (`0` skips the break and, with `autoNext`, starts the next sprint immediately). |
| `POST /api/teacher/review` | — | `{ summary }` | Runs the manager review now (also runs automatically in `review`). `409` + `Retry-After` while a review is already running or for 30 s after one finished (repeated POSTs are refused; `POST /api/teacher/reset` clears the cooldown). |
| `POST /api/teacher/rollback` | `{ "sha": "<deployed sha>" }` | `{ ok, … }` | Points `/live/` back at an earlier deployed build. Failures keep the `{ ok:false, error }` body and now carry a real status: `404` unknown deploy / deploy dir gone, `409` ambiguous sha prefix, broken deploy dir or failed live verification. |
| `POST /api/teacher/reset` | — | `{ ok:true }` | Clears tasks/activity/points and returns to `lobby`; students are kept. |
| `POST /api/teacher/students/:id/kick` | — | `{ ok:true, evicted }` | Removes a student, releases their unmerged task and closes their live WebSocket connections (`evicted` = sockets closed). `404 Student not found`. `409` while the student has a task in `submitted`/`gating` — wait for the gate verdict first. |
| `POST /api/teacher/students/:id/kudos` | `{ reason?, points? }` | `{ ok:true, kudos }` | Shout-out to one student: `reason` trimmed to 140 chars (default `Great work!`), bonus `points` clamped 0–50, recorded in `state.kudos` (last 100), activity-logged and toasted. `400 reason must be a string`, `404 Student not found`. |
| `GET /api/teacher/queue` | — | `{ depth, pending, running, jobs, gating, updatedAt, serverNow }` | Live gate-queue view: pending/running jobs with `position`, `sha`, `branch`, `taskId`, `studentName`, `waitMs`, plus in-flight `submitted`/`gating` tasks. |
| `GET /api/teacher/export` | — (query `?format=json\|csv`) | JSON report or CSV download | Token-free grading export: one row per student with `studentId, name, points, mergedTasks, mergedPoints, completed, helpers, badges, activeTask, kudos, kudosPoints, joinedAt`; JSON adds `session`, `totals` and the last 40 `kudos`. CSV carries `Content-Disposition: attachment`. `400 format must be json or csv`. |

Sample:

```bash
curl -s -X POST $BASE/api/teacher/sprint/start -H "x-teacher-token: $TT"
curl -s -X POST $BASE/api/teacher/sprint/extend -H "x-teacher-token: $TT" -H 'content-type: application/json' -d '{"sec":60}'
curl -s -X POST $BASE/api/teacher/tasks -H "x-teacher-token: $TT" -H 'content-type: application/json' \
  -d '{"title":"Mood emoji picker","description":"Today’s mood in one click.","acceptance":["picking an emoji shows it"],"allowedFiles":["src/features/mood-*.js","test/mood-*.test.mjs"],"points":10,"difficulty":"easy"}'
```

> `POST /api/join`, claims, releases and submissions broadcast `state` over WebSocket; most teacher actions also emit a `toast`.

---

## Git smart-HTTP

`/git/class.git/*` is a standard smart-HTTP git server (`git-upload-pack` for fetch/clone, `git-receive-pack` for push), authenticated with **HTTP Basic** where the password is a student token (the username is the student id and is informational).

```bash
git -c credential.helper= clone http://s7:<token>@192.168.1.24:4321/git/class.git class-app
cd class-app
node vibe.mjs start --task 3
node vibe.mjs submit -m "feat: todo widget"          # git push --force-with-lease origin HEAD:task-3-todo-widget
```

- No/invalid credentials → `401` with a `WWW-Authenticate: Basic` challenge.
- Pushing `main` directly is refused: `403 Direct pushes to main are not allowed. Push to your task branch (task-<id>-<slug>) instead.`
- Only the student who claimed a task may push its branch; a push to a `task-<id>-<slug>` branch is turned into a submission and queued for the gate.
- `-c credential.helper=` is strongly recommended on Windows (see [SECURITY](SECURITY.md)).

---

## Live preview and dashboard

| Route | What it serves |
|---|---|
| `GET /` and other non-`/api`, non-`/git`, non-`/live` paths | The dashboard (`web/index.html`, plus `web/app.js`, `web/style.css`). |
| `GET /live/` and `GET /live/*` | The last deployed build of the class app (immutable per sha directory, pointer swapped on deploy). `404` text if nothing has been deployed yet. |

---

## WebSocket

`ws://<host>:4321/ws?token=<studentToken | teacherToken>` (or no token → read-only spectator).

Messages are `{ "type": "...", "data": ... }`:

- `state` — full public snapshot (same shape as `GET /api/state`), throttled/coalesced by the server.
- `toast` — `{ text, level, student?, taskId?, … }` for fun in-dash notifications (claims, merges, phase changes).

The socket is used by the dashboard to keep the timer, board and activity live; `vibe.mjs` does not need it (it polls `GET /api/me` + `GET /api/state`).

---

## Rate limits

In-memory token buckets (lazy refill, no timers), keyed by client IP or student id. A rejected call gets `429 {"error":"Too many requests — try again in Ns"}` with a `Retry-After` header.

| Action | Key | Burst capacity | Refill | Notes |
|---|---|---|---|---|
| `POST /api/join` | client IP | 10 | 0.5 / s | A whole class joining from one NAT/proxy shares the bucket. |
| `POST /api/tasks/:id/claim` | student id | 8 | 0.5 / s | One active task per student is still enforced inside a single state mutation. |
| `POST /api/tasks/:id/release` | student id | 10 | 0.5 / s | |
| `POST /api/tasks/:id/spawn-helper` | student id | 6 | 0.05 / s | Layers on the 90 s per-student AI-helper cooldown. |
| `POST /api/teacher/login` | client IP | 10 | 0.2 / s | Slows PIN guessing; still choose a strong `TEACHER_PIN`. |
| `git-receive-pack` (push) | client IP | 20 | 0.5 / s | Plain-text `429` with `Retry-After`. |

By default the client IP is the socket address. Behind a reverse proxy set `TRUST_PROXY=1` to key on the left-most `X-Forwarded-For` entry instead (ignored otherwise — the header is client-spoofable).

## Logging and secrets

Every request is logged to `server.log` as `<iso> METHOD <path-without-query> <status> <ms>` — query strings are stripped so `?token=` never reaches the log. Event log lines pass through a redactor that masks URL userinfo (`http://***@host`), `Bearer`/`Basic` values, and `token`/`pin`/`password`/`x-teacher-token`/`x-student-token`-style fields. The teacher PIN is never written to `server.log` (see [SECURITY](SECURITY.md)).

---

## Status codes

| Code | Meaning in VibeClass |
|---|---|
| `200` | OK |
| `400` | Bad input (`name is required`, `name must be 2-32 characters`, `Invalid task id`, `Invalid JSON body`, `sec must be a positive number`) |
| `401` | Missing/invalid student token or teacher token/PIN |
| `403` | Valid student, but not allowed (`You can only release your own task`, helper on someone else's task, push to `main`) |
| `404` | Unknown task, student, or `/api/*` route |
| `405` | Known `/api/*` path called with the wrong method (JSON error + `Allow` header) |
| `409` | State conflict (sprint not running, task not in backlog, already has an active task, task gated/merged, invalid transition) |
| `413` | Request body larger than 256 KB |
| `415` | Non-JSON `Content-Type` on a mutating `/api/*` request |
| `422` | AI helper produced invalid/unsafe/out-of-scope output |
| `429` | Rate limit, AI helper cooldown, or class full (see `Retry-After`) |
| `500` | Unexpected server error (handler trapped; process stays up) |
| `502` / `503` / `504` | Agent unavailable/failed/timed out |

See also: [README](../README.md) · [QUICKSTART](QUICKSTART.md) · [SECURITY](SECURITY.md) · [CONTRACT](CONTRACT.md) · [SYNC-STRATEGY](SYNC-STRATEGY.md)
