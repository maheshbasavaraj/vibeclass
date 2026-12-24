# VibeClass — Project Report

**A classroom vibe-coding cockpit: a whole class — and its AI agents — builds one real web app in 10-minute sprints.**

| | |
|---|---|
| Repository | https://github.com/maheshbasavaraj/vibeclass (public) |
| Snapshot | commit `b129a79`, branch `main`, 24 Dec 2026 |
| History | 24 commits, 20–24 Dec 2026 |
| Code size | 23,574 lines across 64 JS/MJS/CSS/HTML files (17,647 lines of production code) |
| Runtime | Node 24 (ESM), 2 npm dependencies (`express`, `ws`); template + CLI have zero |
| Tests | Root integration suite: 92 pass / 0 fail (last full run) + wave19 5/5 · template suite 46/46 |
| Improvement backlog | 226 numbered items in 10 waves — 220 done, 6 open |
| Live instance | `http://<host>:4321` (dashboard), `/live/` (the class app), optional cloudflared tunnel |

---

## 1. Executive summary

VibeClass is a single-room classroom platform where a whole class — and its AI agents — builds **one real web app together in 10-minute sprints**. A teacher types a goal; a *main agent* decomposes it into small, non-overlapping tasks (with allowed-file scopes, acceptance criteria and points). Each student claims exactly one task, implements it in **any** IDE or coding agent, and pushes a task branch to the platform's built-in git server. A serialised **gate** checks scope → syntax → build → tests → AI review, merges the branch to `main`, rebuilds and swaps the **live preview** in seconds — or rejects it with a clear reason and leaves the live app untouched.

Everything is visible on one projector dashboard: task board, timer, leaderboard, live preview, activity feed.

**Business point of view.** The product removes the three costs that stop AI-coding classes from shipping: setup day (accounts, repos, CI, permissions), coordination risk (one broken push kills the demo), and teacher admin (planning, review, grading). It runs on one laptop on a LAN, costs nothing per seat, and leaves the institution with a public artifact per session.

**Technical point of view.** It is a real pipeline, not a demo: a self-hosted smart-HTTP git bare repo with per-task branches and a protected `main`, a serialised merge queue with a sandbox worktree, a nine-step deterministic gate, immutable deploys with health checks and rollback, WebSocket state broadcast, rate limiting, redacted rotating logs, and 138 automated tests. AI is used where it helps (planning, review, drafting) and is never the authority on what merges.

---

## 2. What has been done — at a glance

| Area | Delivered |
|---|---|
| Server | Node 24 ESM + express 5 + ws: 30 REST routes, WebSocket hub, state store with atomic persistence and backups |
| Git | Self-hosted smart-HTTP v0 git server (bare repo `data/git/class.git`), branch-per-task policy, protected `main`, per-student push dedupe |
| Gatekeeper | Serialised merge queue + sandbox worktree: identity → scope → merge → syntax → build → tests → AI review → main → deploy (with deadline, retries, process registry) |
| Deploy | Immutable `data/live/<sha>-<ts>/` directories, health check, atomic pointer swap, live byte-verification, history, rollback with pointer restore |
| Agents | Main agent (goal → tasks), Manager agent (recap + new tasks), Tester/reviewer agent (blocker-only diff review), AI helper (student-triggered draft) — each with deterministic fallback when no LLM is configured |
| Dashboard | No-framework web app: sprint ring timer, phase pills, task board with filter, leaderboard, live preview iframe, activity feed, badges, kudos, podium, countdown toasts, keyboard shortcuts, deploy history + rollback, rejected-card diagnostics, orange mission-control theme |
| Student tooling | `template/` zero-dependency app skeleton, zero-dep `scripts/build.mjs`, `vibe.mjs` CLI (start, submit, submit --dry-run, status, whoami, release, brief, tasks, history, help, --json), 46 template tests |
| Security | Teacher token (timing-safe), student tokens via git Basic auth, rate limits (login/join/helper), scope + size + binary + protected-path bans, secret-redacted logs, documented threat model (`docs/SECURITY.md`) |
| Robustness | 220 completed improvement items in 10 waves: stale-submission cleanup, monotonic student ids, truthful 409/404 responses, log rotation with backoff, atomic writers cleaning tmp files, WS backpressure and payload cap, child-process cleanup, shutdown deadline, proxy-aware client IP, and more |
| Process | Persistent cron improvement loop (audit → implement 5 → queue 10 → verify → tick → commit), full test runs before every commit |
| Docs | README, CONTRACT, SYNC-STRATEGY, QUICKSTART, API, SECURITY, SWARM_PROMPT, IMPROVEMENTS, TEMPLATE_AGENTS, `.env.example` |

---

## 3. Part I — The business

### 3.1 The problem

AI coding classes are usually taught one laptop at a time: no shared codebase, no shared URL, no shared outcome. The available alternatives each break down:

- **GitHub org + PRs + Actions** needs accounts, tokens, permissions, install day and CI billing — the class never gets started.
- **A shared repo without a gate** breaks instantly: one broken push takes the demo down, two agents edit the same file, a stray commit lands on `main`.
- **Tool-specific workflows** exclude half the room — students use Claude Code, Codex, Cursor, Antigravity, Hermes or plain vim.
- **Manual review and marking** turn every sprint into admin work for the teacher.

The skill that matters — shipping small, scoped, reviewed changes in parallel — has no practice arena.

### 3.2 The product and its value proposition

VibeClass turns the classroom itself into the engineering pipeline:

1. **One class, one codebase, one live URL.** No accounts, no per-student repos, no install day.
2. **Any tool that speaks git and HTTP works.** Git is the universal interface; the clone URL carries the student token, so commits and pushes need no login.
3. **One bad push can never break the class.** Students can only write branches; `main` and the live app only ever see code that passed every gate.
4. **It is a real pipeline.** Branches, a protected trunk, a merge queue, an immutable deploy with rollback — the same patterns real teams use, compressed into a 10-minute sprint.

### 3.3 Users and roles

| Role | Who / what | What it does |
|---|---|---|
| Teacher | Human, in the dashboard (PIN → teacher token) | Sets the goal, reviews/edits planned tasks, starts/pauses/extends/ends sprints, adjusts duration / autoNext / aiReview, runs the manager review, rolls back a deploy, resets the session, kicks students, exports grades |
| Main agent | `server/agents/main-agent.js` | Decomposes the goal into 3–8 tasks with allowedFiles globs, acceptance criteria, points and difficulty; LLM when configured, deterministic heuristic otherwise — always returns usable tasks |
| Students | Humans in the room, each with a student token + clone URL | Claim exactly one task per sprint, implement it in their own IDE/agent inside `allowedFiles`, build + test locally, run `node vibe.mjs submit` |
| Sub-agents | Anything a student spawns, or the platform's AI helper (`POST /api/tasks/:id/spawn-helper`) | Draft the feature on the student's own branch inside the task scope; every helper commit goes through the same gate |
| Manager agents | `server/agents/manager-agent.js` at sprint end / review | Read what merged, write the sprint recap (summary, kudos, tips) and plan 2–4 new tasks that continue the goal |
| Tester / reviewer agent | `server/agents/tester-agent.js` inside the gate | AI review of the diff against acceptance criteria: flags real blockers, never style nits; heuristic auto-approve with no LLM |
| Gatekeeper | `server/merge-queue.js` + `sandbox.js` + `deploy.js` | The deterministic gate: serial merge queue, scope/syntax/build/test checks in a sandbox worktree, atomic deploy with health check and rollback |

### 3.4 How a class session runs (the business journey)

**Teacher, 5 minutes:** install, set `TEACHER_PIN`, `npm start`, open the dashboard, sign in, paste the goal, press **Decompose with Main Agent**, press **Start sprint**.

**Student, 60 seconds:** open the dashboard → type a name → Join → copy the clone command → `git clone` → `node vibe.mjs start --task N` → edit only the files in `TASK.md` → `node scripts/build.mjs && node --test test/` → `node vibe.mjs submit -m "feat: …"` → `node vibe.mjs status`.

**The sprint lifecycle:**

| Phase | Purpose |
|---|---|
| lobby | Teacher signs in, goal → tasks (editable), students join |
| sprint (default 10:00) | Claims allowed, pushes gated live, points awarded on merge |
| freeze (20 s grace) | No new claims; queued submissions drain; stragglers released or rejected cleanly |
| review | Manager agents write the recap and plan the next tasks; full test audit runs |
| between (short break) | autoNext optionally starts the next sprint, carrying the goal forward |

The server clock is authoritative (`serverNow`); every browser derives its timer from it.

### 3.5 Differentiation

Partial analogues exist (GitHub Classroom, coding playgrounds, chat-based AI classrooms), but none combines: one shared live app, any student tool, automatic task decomposition, **deterministic agent gatekeeping**, 10-minute sprints and a public artifact per session.

### 3.6 Use cases and business-model options

**Use cases:** university/college CS and AI courses, coding bootcamps, corporate "vibe coding" workshops, hackathons and internal agent-building days, K-12 enrichment labs, and hybrid/remote sessions via a tunnel.

**Model options (to validate — not yet revenue):**

- Open-source core (public repo, community adoption, consulting/workshops attached).
- Paid hosted or facilitated workshops per cohort.
- Institutional licence: white-label, SSO, multi-room, managed hosting.
- Natural paid add-ons: multi-room hosting, persistent cross-session projects, LMS gradebook integration, SSO, TLS/managed deploy.

**Adoption path:** run one free class → publish the shipped app + recap → convert to a department licence or workshop contract.

**Honest risk:** scope creep into a "GitHub replacement". The product is deliberately a single-room classroom tool.

### 3.7 Deployment and requirements

- One machine with **Node 24** (>= 22 in `engines`), two npm packages.
- LAN: `npm start`, open `http://<teacher-ip>:4321`; firewall allow on Private networks.
- Remote/hybrid: an outbound tunnel (e.g. `cloudflared`) exposes the same port over HTTPS.
- No database, no build step, no CDN: all runtime state is files under `data/`.

### 3.8 Risks, limitations and honest caveats

- The server is plain HTTP and designed for a **trusted classroom LAN**; the threat model and every unprotected surface are documented in `docs/SECURITY.md`.
- The teacher PIN is a short numeric PIN (rate-limited, not lockout-hardened).
- Student tokens are bearer credentials embedded in clone URLs and `.git/config`.
- LLM features (if configured) send class content to the configured provider; with no provider configured nothing leaves the machine.
- Revenue and market claims are unvalidated hypotheses.

---

## 4. Part II — The technical implementation

### 4.1 Stack and repository layout

```text
vibeclass/
  server/            Node 24 ESM server
    index.js         boot, static mounts, ws upgrade, shutdown
    config.js        env parsing (PORT, HOST, DATA_DIR, LLM_*, limits)
    routes.js        30 REST routes, table-driven, 405/OPTIONS, static gzip
    state.js         state.json store, atomic persist, backups, sanitise
    auth.js          join, names, tokens, timing-safe checks, ids, colours
    sprints.js       phase machine, timers, freeze cleanup, review, cooldowns
    events.js        WebSocket hub, broadcast, backpressure
    git-server.js    smart-HTTP v0, push detection, branch policy, dedupe
    merge-queue.js   serial gate queue, scope rules, persistence
    sandbox.js       queue worktree, runCmd/build/tests/syntaxCheck, gc
    deploy.js        immutable deploys, pointer, history, rollback, serveLive
    logger.js        redacted logging, rotation, retry backoff, pending cap
    ratelimit.js     token buckets + pruneExpired
    reset-demo.js    wipe runtime state safely
    gate/            pre-receive hook, static middleware, process registry
    agents/          llm.js, main-agent.js, manager-agent.js, tester-agent.js, helper-agent.js
  web/               Dashboard (no build step, no CDN): index.html, app.js, style.css
  template/          The app the class builds
    index.html  src/main.js  src/styles.css  src/features/{clock,notes}.{js,css}
    scripts/build.mjs    zero-dep build → dist/ + manifest
    vibe.mjs             student CLI
    test/                46 node:test tests
  docs/              CONTRACT, SYNC-STRATEGY, QUICKSTART, API, SECURITY, IMPROVEMENTS, SWARM_PROMPT, TEMPLATE_AGENTS
  test/              integration suites (e2e, git-server, review, docs guard, wave3…wave19)
  data/              runtime state (gitignored): state.json, pin.txt, queue.json, git/class.git, live/, work/, server.log
```

**Measured size (snapshot `b129a79`):**

| Area | Lines | Notes |
|---|---|---|
| server/ (incl. agents 2,052 and gate 537) | 9,611 | Node 24 ESM |
| web/ dashboard | 5,926 | plain HTML/CSS/JS |
| test/ root integration suites | 5,223 | node:test |
| template/src + template/test | 1,294 | app skeleton + 46 tests |
| template/vibe.mjs + scripts/build.mjs | (in production total) | zero dependencies |
| **Production total** | **17,647** | server + web + template source/CLI/scripts |
| **All JS/MJS/CSS/HTML** | **23,574** across 64 files | incl. tests |

### 4.2 Architecture overview

```text
Teacher browser ─┐                                  ┌─ Students browser
 (PIN → token)   │                                  │  (join → token → clone URL)
                 ▼                                  ▼
        Dashboard  http://<host>:4321/  (web/)  ◀── REST /api/*  +  WebSocket /ws?token=
                 │
        VibeClass server (server/index.js)
          routes · state (data/state.json) · auth · sprints · events · agents/*
                 │                       │                      │
      smart-HTTP git /git/class.git   merge queue (serial)   deploy
                 ▼                       ▼                      ▼
        bare repo data/git/class.git ─▶ sandbox worktree ─▶ data/live/<sha>-<ts>/ + current.json
        main (protected) · task-N-…     scope→syntax→build→tests→AI review→main    /live/ preview
```

**Request path.** `server/index.js` boots: loads config, initialises the state store and the bare git repo, mounts static middleware for the dashboard and `/live/`, registers API routes, attaches the WebSocket hub and the git handler, and installs signal handlers for graceful shutdown.

**Components:**

| Component | Responsibility |
|---|---|
| `server/config.js` | Single source of configuration from env: port/host, data dir, sprint defaults, student cap, LLM tiers, gate deadlines/retries, trust-proxy, log knobs |
| `server/routes.js` | Table-driven REST (30 routes), auth extraction, JSON body limits, rate-limit buckets, request logging, 405/OPTIONS `Allow`, SPA fallback with asset 404 |
| `server/state.js` | `state.json` as the single source of truth with sanitisation, schema version (`stateVersion`), atomic persist and `.bak1..3` rotation, retry on transient read errors, quarantine only on genuine corruption |
| `server/auth.js` | Join flow, name sanitising (NFC, control chars, 32-char cap, duplicate suffix with a random fallback), monotonic student ids, token minting, timing-safe teacher token comparison, non-colliding colour palette |
| `server/sprints.js` | Phase machine (lobby → sprint → freeze → review → between), authoritative clock, pause/resume/extend/end with truthful 409s, freeze cleanup, manager review trigger with cooldown, autoNext, reset |
| `server/events.js` | WebSocket hub: role resolution (student token → student; teacher token → teacher; else spectator), snapshot diff/flush throttling, broadcast with backpressure caps (skip ≥ 1 MiB, drop ≥ 8 MiB), `maxPayload` 64 KiB, `evictStudent`, `sendDecision` |
| `server/git-server.js` | Smart-HTTP v0 `git http-backend` bridge (de-chunked CGI), Basic auth with `sid:token`, receive-pack buffering and `main` protection (403), push detection → task ownership → submission handler, dedupe keyed `studentId+branch+sha`, abort handling, 64 MB output cap → 502 |
| `server/merge-queue.js` | Serial gate queue persisted in `queue.json`; scope rules (`allowedFiles`, protected paths, size caps, dot-segment and secret bans), retry with backoff, one-line reasons, job history |
| `server/sandbox.js` | Shared queue worktree on `origin/main`, `runCmd` with timeout/kill, `runBuild`, `runTests` (explicit file list, "no tests found" passes), `syntaxCheck` pool of 4, diff extraction, GC of stale work dirs |
| `server/deploy.js` | Immutable deploy dirs, dist validation, live byte-verification, atomic pointer swap, deploy history, rollback with health check + pointer restore, `serveLive` with caching + 304, pruning |
| `server/logger.js` | Line logging with secret redaction (URL userinfo, Bearer/Basic, token/pin/password fields), 5 MB rotation with 60 s retry backoff, pending-write cap |
| `server/ratelimit.js` | Token buckets for login/join/helper, bounded maps with `pruneExpired` |
| `server/agents/llm.js` | LLM client with main/fast tiers, `hermes` CLI fallback, strict timeouts that kill the child (incl. `taskkill /T /F` on Windows) |
| `server/agents/*.js` | Main (planning), manager (recap + next tasks), tester (diff review), helper (draft feature) — each with heuristic fallback |
| `web/app.js` | Dashboard state machine: REST + WS merge, timers from `serverNow`, board/filter, leaderboard, badges, kudos, podium, toasts, shortcuts, deploy history, rollback, brief modal, celebration |
| `template/*` | The class app skeleton + student CLI + build script + tests |

### 4.3 Data model and state

Everything lives under `data/` (gitignored):

| Path | Contents |
|---|---|
| `state.json` (+ `.bak1..3`) | session (id, title, goal, phase, sprint config, teacher PIN, `_teacherToken`), students (id, name, colour, points, completed, helpers, badges, kudos, online), tasks (id, title, description, allowedFiles, criteria, points, difficulty, status, claimedBy, submission, history), activity, counters, `stateVersion` |
| `pin.txt` | Generated teacher PIN (mode 0600) when no env PIN is given |
| `queue.json` | Persisted gate queue jobs |
| `git/class.git` | Bare repository: `main` (protected) + `task-<id>-<slug>` branches |
| `live/<sha>-<ts>/` + `current.json` + `history.json` | Immutable deploy directories, the live pointer, and the deploy history used for rollback |
| `work/` | Sandbox worktrees (gate queue + temporary helper/seed dirs, pruned when stale) |
| `server.log` (+ `.1`) | Request and event log, redacted and rotated at 5 MB |

**State invariants enforced in code:**

- A student can hold at most one task; a task has at most one claimant (claim is atomic inside `mutate()`).
- Student ids are monotonic (`counters.student`) and are never recycled after a kick.
- A task returned to `backlog` (kick, release, freeze cleanup) clears `task.submission` so the next claimer never inherits a previous sha/verdict.
- Public snapshots never include tokens, the PIN or the teacher token; per-task submission history is stripped from `/api/state`.
- `resetSession()` clears tasks, points, badges, kudos and cooldowns, and keeps students/tokens by design.

### 4.4 Synchronisation strategy (the architectural core)

**Options considered** (full analysis in `docs/SYNC-STRATEGY.md`):

| Option | Why not chosen |
|---|---|
| A — shared live editor (CRDT, Figma/Omniverse style) | Heavy, browser-only, doesn't fit IDE/agent workflows, conflict resolution on arbitrary edits is fragile |
| B — GitHub org + protected main + PRs + Actions | Needs accounts, tokens, install day, CI billing; external dependency in a classroom |
| C — patch files uploaded over HTTP (Gerrit-style) | Works, but every tool must be wrapped; no real branches, no real git |
| **D — self-hosted smart-HTTP git bare repo + merge queue** | **Chosen**: works offline on a LAN, no accounts, every IDE/agent already speaks git |

**Design:**

- `data/git/class.git` is a bare repo served by `git http-backend` through a hand-written smart-HTTP v0 handler (chunked CGI bodies are de-chunked in `server/git-server.js`).
- Authentication is HTTP Basic with `studentId:token`; wrong credentials get `401`.
- **Branch-per-task:** students may only write `task-<id>-<slug>`. A direct push to `main` is rejected: receive-pack is buffered, `main` is restored (or deleted if it did not exist) and the client gets `403 Direct pushes to main are not allowed.`
- The clone URL carries the token (`http://<id>:<token>@host:port/git/class.git`) so pushes work non-interactively from any tool.
- **Every git invocation runs with `-c credential.helper=` and `GIT_TERMINAL_PROMPT=0`.** This was the real fix for the "git hangs" failure: on Windows, Git Credential Manager opened a GUI account picker that never returns in a non-interactive IDE/agent run.
- A push to a task branch is detected server-side, matched to the task whose `claimedBy` equals the pusher, and handed to the merge queue as a submission. Duplicate deliveries are suppressed with a `studentId|branch|sha` dedupe key (released again if the handler throws).
- Client aborts kill the git child process; backend output above 64 MB kills it and answers 502 instead of truncating.

**Why one bad push cannot break the class:** wrong scope → rejected at scope check; broken syntax/build/tests → rejected before merge; hung agent → killed at the step or absolute deadline; two students on the same file → scope globs keep `allowedFiles` disjoint; rogue push to `main` → 403 and restore; failed deploy → `main` rolled back and live pointer restored.

### 4.5 The gate pipeline (nine steps, one push at a time)

Every submission is processed serially by the merge queue in a sandbox worktree (never a student's clone):

| Step | Check | On failure |
|---|---|---|
| 1 Identity & claim | Branch → task; `claimedBy` must be the pusher; submission sha must match the branch head | rejected with one-line reason |
| 2 Scope | Every changed file matches the task's `allowedFiles` globs; protected paths (`AGENTS.md`, `vibe.mjs`, `scripts/`, `package*.json`, `index.html`, `src/main.js`) rejected even if a glob matches; no dot-segments; `.env`/`.env.*`/`*.pem`/`*.key`/`*.p12`/`*.pfx` banned; ≤ 25 files; ≤ 300 KB; no binaries | rejected, reason shown on the task card |
| 3 Merge | Clean merge onto current `origin/main` in the queue worktree | rejected |
| 4 Syntax | `node --check` on changed JS with a pool of 4 concurrent processes | rejected with file + message |
| 5 Build | `node scripts/build.mjs` (zero-dependency build → `dist/` + manifest) | rejected with build output |
| 6 Tests | `node --test test/` with explicit file list and a 30 s step timeout; no test files = pass | rejected with failing test output |
| 7 AI review | Tester agent diff review against acceptance criteria — blockers only, confidence ≥ 0.6; heuristic auto-approve without LLM; can be turned off (`aiReview`) | rejected with the blocker |
| 8 Merge to `main` | Only the queue writes `main` | retry/abort |
| 9 Deploy | Fresh `data/live/<sha>-<ts>/`, dist health check (`dist/index.html` + `dist/manifest.js`), atomic pointer swap, live byte-verification; on failure `main` is rolled back and the pointer restored | deploy failure surfaces on `/api/health` and in the job record |

**Operational hardening of the gate:** an absolute deadline (`VC_GATE_DEADLINE_MS`, 150 s default), per-step timeouts, 3 retries with base backoff (`VC_GATE_RETRY_BASE_MS`), a process registry that kills orphaned children, post-switch byte comparison, and a one-line human reason for every rejection. When `drain()` times out with a job still running, freeze cleanup skips stragglers and the health audit is recorded as `{ ok: null, skipped: true }` instead of contradicting the in-flight job.

### 4.6 Deploys, live preview and rollback

- Each successful merge builds into a **new immutable directory** `data/live/<sha>-<ts>/`. `data/live/current.json` is the single pointer.
- The deploy is health-checked **before** the pointer swap and byte-verified **after** it.
- `history.json` lists deploys; `GET /api/live/history` exposes current + history to the dashboard.
- `POST /api/teacher/rollback { sha }` supports exact or unique-prefix shas, health-checks the target, verifies it is actually being served, and restores the previous pointer/history on failure; failures map to 404 (not found) or 409 (ambiguous prefix / health / verification).
- `/live/` serves the current deploy with immutable caching (`ETag`, `304`, gzip), and unknown asset paths return a real 404 instead of the SPA.
- Old deploy directories are pruned; the current pointer target and history entries are never removed.

### 4.7 Sprint mechanics

- Phases: `lobby → sprint → freeze → review → between` (→ next sprint when `autoNext`).
- Duration default 10:00 (`SPRINT_SEC`), freeze grace 20 s.
- Controls: start, pause, resume, extend, end — serialised inside `mutate()`, each answering a truthful `409` when the action does not apply in the current phase.
- Freeze: no new claims; queued submissions drain; stragglers (`submitted`/`gating`) are only cleaned up when the drain actually completed; claimed-but-unsubmitted tasks go back to `backlog` with their submission cleared.
- Review: the manager agent writes the recap (summary, kudos, tips) and plans 2–4 new tasks; a test audit runs on the queue worktree; manual `POST /api/teacher/review` has an in-flight guard and a 30 s cooldown (`409` + `Retry-After`).
- Gamification: points per merged task, badges (`first_merge`, `centurion`, `speed_demon`, `clean_gate`, `streak`, …), kudos 0–50 per student, podium + `sprint_mvp`, tie-aware ranks.

### 4.8 AI agents and LLM configuration

| Agent | Input | Output | Fallback |
|---|---|---|---|
| Main | Goal text | 3–8 tasks: title, description, `allowedFiles`, acceptance criteria, points, difficulty | Deterministic heuristic planner (always returns usable tasks) |
| Manager | Merged work + open tasks + goal | Recap (summary, kudos, tips) + 2–4 follow-on tasks | Deterministic recap + heuristic tasks |
| Tester / reviewer | Diff + task criteria | Blockers only (broken exports, unmet criteria, XSS, out-of-scope edits) with confidence | Heuristic auto-approve |
| Helper | Task brief + repo file list + sample feature | Draft files inside `allowedFiles` | `LLM_UNAVAILABLE` (helper reports it) |

- Config: `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY`, optional fast tier `LLM_FAST_*`; a local `hermes` CLI path when no HTTP provider is set; `LLM_DISABLED=1` forces heuristics.
- `GET /api/health` reports the LLM tier status (config-only, no probe).
- Helper output validation: no absolute paths, no `..`, no NUL, must match `allowedFiles`, not a protected path; 15 files / 300 KB cap; `node --check` on generated JS; helper commits go through the normal gate; one call per student per 90 s (cooldown released on any failure).
- Hard rule: the deterministic gate is the only authority. AI accelerates planning and review; it never decides what merges.

### 4.9 API surface (30 routes)

| Group | Routes |
|---|---|
| Public | `GET /api/health`, `/api/state`, `/api/tasks` (filters `status`, `owner`), `/api/leaderboard`, `/api/students/:id`, `/api/live/history`, `GET /api/tasks/:id/brief`, `POST /api/join` |
| Student (token) | `GET /api/me`, `POST /api/tasks/:id/claim`, `POST /api/tasks/:id/release`, `POST /api/tasks/:id/spawn-helper` |
| Teacher (teacher token) | `POST /api/teacher/login`, `/teacher/goal`, `/teacher/tasks`, `DELETE /teacher/tasks/:id`, `/teacher/tasks/:id/release`, `POST /teacher/sprint/{start,pause,resume,extend,end}`, `/teacher/config`, `/teacher/review`, `/teacher/rollback`, `/teacher/reset`, `GET /teacher/queue`, `GET /teacher/export` (JSON or `?format=csv`), `POST /teacher/students/:id/{kick,kudos}` |
| Git | `/git/class.git/*` (smart-HTTP: `info/refs`, `git-upload-pack`, `git-receive-pack`) |
| Live preview | `/live/` (dashboard iframe) |
| WebSocket | `/ws?token=` (student token → student; teacher token → teacher; none → spectator) |

Cross-cutting: JSON body limits, token buckets (`login` 10 burst / 0.2 s refill, `join` 10 / 0.5 s, `helper` 1 per 90 s), `TRUST_PROXY=1` honours `X-Forwarded-For`, 405/OPTIONS with `Allow` (and `HEAD` whenever `GET` is allowed), `Cache-Control: no-store` on live briefs, generic 5xx with a logged `request_failed` event.

### 4.10 Dashboard and experience

`web/` is plain HTML/CSS/JS with no framework, no build step and no CDN, served with gzip and ETag:

- Sprint status card: ring timer driven by `serverNow`, phase pill, gate/live status.
- Task board: backlog / claimed / merged columns, filter box, task cards with difficulty, points, file tags, status, rejected-card diagnostics (attempt, sha, failed step, "Copy feedback").
- Leaderboard: points, badge counts, kudos; student profile modal.
- Live preview iframe (`/live/`) plus a deploy history panel with teacher rollback.
- Activity feed, toast notifications (60 s and 30 s countdown), keyboard shortcuts + help modal, merge celebration banner, podium / sprint MVP.
- Theme: vibrant orange mission-control palette (`--accent: #ff7a1a`, warm amber panels, phase-dependent accent palettes) while preserving semantic green/red/yellow for good/bad/warn.

### 4.11 Student tooling

- `template/` is the shared app skeleton: `index.html`, `src/main.js` (feature loader with per-feature error boundaries), `src/styles.css`, sample features `clock` and `notes`.
- `scripts/build.mjs` is a zero-dependency build: validates every feature (`id`, `title`, `mount`), copies/concatenates into `dist/`, writes `dist/manifest.js` and `dist/manifest.json`.
- `template/test/` ships 46 `node:test` tests (contract, manifest, features, CLI helpers) so the gate's test step has real work on day one.
- `vibe.mjs` CLI: `start --task N` (claim, write `TASK.md`, check out `task-N-slug`), `submit [-m …] [--dry-run]`, `status`, `whoami`, `release`, `brief [--json]`, `tasks`, `history`, `help <cmd>`, `--json` output. Every git command runs with `-c credential.helper=` and `GIT_TERMINAL_PROMPT=0`. `--dry-run` mirrors the gate's scope rules, including dotfile and secret bans.

### 4.12 Security model

| Protected | How |
|---|---|
| Teacher actions | Teacher token (32 hex, timing-safe compare), only issued by `POST /api/teacher/login` with the PIN; rate-limited |
| Student secrets | Public snapshot and WS messages exclude tokens, PIN and teacher token |
| Git push | Basic auth `studentId:token`; only the task's `claimedBy` may push its branch |
| `main` | Direct pushes rejected 403 and restored |
| What reaches `main` / `/live/` | The full nine-step gate |
| Deploy | Fresh dir, health check, atomic pointer, live verification, rollback |
| Helper output | Path validation, allowedFiles scope, protected-path ban, size cap, syntax check |
| Crash containment | Route wrapper turns throws into JSON 5xx |
| Logs | Secret redaction, rotation, no PIN |

**Documented as NOT protected** (see `docs/SECURITY.md`): plain HTTP, bearer tokens in clone URLs and `.git/config`, weak numeric PIN, plaintext `data/state.json`, shared repository (branches are not private), public read-only endpoints by design, open join (rate-limited + capped), `0.0.0.0` default bind, no per-student browser isolation, LLM data flow when a provider is configured.

### 4.13 Reliability and robustness work (selected highlights)

The project ran a persistent improvement loop with 220 completed items. Representative fixes that shape the system:

- **State integrity:** monotonic student ids (never recycled after kick); stale `submission` cleared on kick/release/freeze cleanup; atomic writers remove `*.tmp` on failure; `readPointer` keeps the last good pointer on transient read errors; state read retries before quarantining.
- **Truthful API:** `sprint/end` returns 409 in phases where nothing ends; rollback maps not-found → 404, conflict → 409; review has a cooldown 409; 405 answers carry `Allow` (with `HEAD` for `GET`); OPTIONS preflight → 204.
- **Gate/git safety:** per-student push dedupe `studentId|branch|sha` (released on handler error); exact/unique-prefix rollback sha; pre-receive fails closed when it cannot measure push size; client-abort kills the git child; >64 MB backend output → 502; `gitExec`/`runCmd` timeout timers unref'd.
- **Resilience:** WebSocket `maxPayload` 64 KiB (close 1009); broadcast backpressure (skip ≥ 1 MiB, drop ≥ 8 MiB); kick evicts the student's sockets (code 4001); log rotation with 60 s retry backoff and pending-write cap; shutdown deadline held across `flushLogs`.
- **DoS hygiene:** `syntaxCheck` pool of 4; `pruneExpired` for helper cooldowns; stale work-dir pruning; helper cooldown released on validation errors; `X-Forwarded-For` behind proxies (`TRUST_PROXY=1`); `Host` header validation for clone URLs.
- **UX correctness:** `fetchBriefText` and `api()` timeouts via `AbortController`; health panel renders "skipped" audits; student-401 no longer logs the teacher out; deploy history + rollback UI.

### 4.14 Testing and verification

| Suite | What it covers | Last result |
|---|---|---|
| `test/e2e.test.mjs` | Join → claim → push → gate → merge → live; reject path; sprint flow (real server on a temp data dir) | pass (part of root suite) |
| `test/git-server.test.mjs` | Git auth 401s, clone ok, branch policy, main protection | pass |
| `test/review.test.mjs` | Manager/tester agent behaviour and heuristics | pass |
| `test/docs.test.mjs` | Docs↔API route drift guard, doc links | pass |
| `test/wave3…wave19.test.mjs` | One file per improvement wave: real behavioural tests for each fix (e.g. WS 70 KiB frame → close 1009; fake git backend killed on abort; 70 MB stdout → 502; hung hermes probe killed; hung-child kill; corrupt `current.json` warns once; log rotation cooldown; rollback 404/409; palette reuse) | pass |
| `template/test/` | 46 node:test tests: contract, manifest, sample features, CLI helpers | 46/46 |
| Root total | `npm test` (`node --test test/`) | 92 pass / 0 fail (last full run, commit `a31747c`); `test/wave19.test.mjs` 5/5 on `b129a79` |

**Testing approach:** every test is self-contained — it builds a temp `VC_DATA_DIR`, boots its own server on an ephemeral port, and exercises real HTTP/WS/git behaviour. No mocks of the system under test. `data/` and port 4321 are never touched by tests. Because `node --test test/` runs all files in one process (shared module cache, shared `CONFIG`), data-dir-dependent probes run in child processes with their own `VC_DATA_DIR`.

**Process:** each improvement wave = audit → implement five items → add a wave test file → `node --check` → targeted test → full `npm test` → tick items → commit. Commits: 24 from `22dcf33` (MVP) to `b129a79`.

### 4.15 Operations and configuration

- `npm start` / `npm run dev` → `server/index.js`; `npm test`, `npm run test:e2e`, `npm run test:git`, `npm run reset-demo`.
- Key environment variables (all in `.env.example`): `PORT`, `HOST`, `TEACHER_PIN`, `VC_DATA_DIR` (alias `VIBECLASS_DATA_DIR`), `VC_MAX_STUDENTS`, `SPRINT_SEC`, `LLM_BASE_URL`/`LLM_MODEL`/`LLM_API_KEY`/`LLM_FAST_*`/`LLM_DISABLED`, `TRUST_PROXY`, `VC_GATE_DEADLINE_MS`, `VC_GATE_MAX_ATTEMPTS`, `VC_GATE_RETRY_BASE_MS`, `VC_LOG_ROTATE_RETRY_MS`, `VC_LOG_MAX_PENDING`.
- Graceful shutdown: SIGINT/SIGTERM stop the sprint timers, kill gate children through the process registry, flush logs within a hard deadline.
- `data/` is gitignored; `npm run reset-demo` wipes runtime state after confirming no server is listening.

---

## 5. Part III — Change log and improvement waves

`docs/IMPROVEMENTS.md` holds 226 numbered items. 220 are done; 6 are open (one blocked, five queued).

| Section | Items | Done | Theme |
|---|---|---|---|
| R — Server correctness & robustness | 1–25 | 25 | auth, state, routes, timeouts, error containment |
| G — Git & gate pipeline | 26–40 | 15 | git transport, branch policy, gate steps, deploy |
| S — Sprint + manager review | 41–48 | 8 | phase truthfulness, freeze, review |
| D — Dashboard & fun UX | 49–65 | 17 | board, timers, leaderboard, badges, toasts |
| C — Student CLI + template | 66–78 | 12 (1 open: #66) | vibe.mjs, build, tests, AGENTS.md |
| O — Ops, docs, security | 79–88 | 10 | logs, limits, docs, `.env` |
| P — Performance | 89–100 | 12 | gzip/ETag, caching, throttles, worktrees |
| Wave 2 — web / server / gate / CLI | 101–136 | 36 | badges, kudos, profiles, deploy history + rollback UI, gate deadline/retry/live-verify, CLI tasks/history/json/help, 36 new items |
| Wave 3 — audit | 137–146 | 10 | name dedupe, timing-safe tokens, health detail, task filters, export, route drift guard, prune, tie ranks |
| Wave 4 — audit | 147–156 | 10 | gate guards, off-sprint push, sprint control serialisation, OPTIONS 204, rollback verify, log rotation, orange theme |
| Wave 5 — audit | 157–166 | 10 | monotonic ids, truthful sprint/end, kick evicts WS, push dedupe, exact rollback sha, gate-busy audit skip, helper cooldown, deploy dir cleanup, review cooldown, logger retry |
| Wave 6 — audit | 167–176 | 10 | freeze stragglers, dedupe release, tmp cleanup, rollback 404/409, palette reuse, stale submission, owner filter, TRUST_PROXY, health badge, no-tests pass |
| Wave 7 — audit | 177–186 | 10 | log details + redaction, freeze submission clear, queue tmp, health badge, dry-run parity, static cache drop, live sha exact match, student-401, reset-demo cleanup, queue warn |
| Wave 8 — audit | 187–196 | 10 | serveLive 405, orphan submission, CSV formula guard, interrupted review recovery, recap ranks, kill hung probe, Allow HEAD, gc seed, NFC names, gzip;q=0 |
| Wave 9 — audit | 197–216 | 20 | ws maxPayload, git abort kill, 502 on >64 MB, Allow header, pre-receive fail-closed, deploy warn, log backoff, Host validation, syntax pool, api timeout, HEAD 304, surrogate names, pointer cache, ws backpressure, asset 404, closeWs reset, state retry, log cap, name fallback, live failure log |
| Wave 10 — audit | 217–226 | 5 (5 open) | brief fetch timeout, timers unref'd, pointer on read error, shutdown deadline, toast timer (open), pruneExpired default (open), stale state response (open), pre-receive id ambiguity (open), brief Cache-Control (open) |

**Commit timeline (24 commits):**

| Commit | Summary |
|---|---|
| `22dcf33` | MVP: server, gate, agents, template, dashboard shell, docs; e2e verified |
| `6ec6990` | checkpoint: gate/git rewrite, web dashboard, docs, security+ratelimit+logger |
| `e5cba60` | server-core correctness, sprint review, ops/docs (items 1–25, 41–48, 79–88, 99–100) |
| `fec5e2d` | gate pipeline + perf (26–40, 89–98), web dashboard (49–65), CLI/template/tests (67–78, 85–86) |
| `c3026b5` | docs: tick 89–98 |
| `8dd7696` | docs: stage TEMPLATE_AGENTS.md (item 66 blocked) |
| `02a1c19` | wave 2: badges+kudos+profiles, deploy history+rollback UI, gate deadline/retry/live-verify, CLI, 36 items |
| `7039fc4` → `d197627` | waves 3–4 (137–156): filters, export, guards, theme |
| `5c927fd` → `ac1848d` | waves 4–6 (152–176): OPTIONS, rollback verify, ids, WS evict, freeze, review cooldown |
| `a83d20a` → `3f039b0` | waves 7–8 (177–196) |
| `6d8264f`, `3cfdf7a`, `8ef23e3`, `8a820b8`, `a31747c`, `b129a79` | waves 8–10 (182–221): git/WS hardening, static caching, deploy pointer, shutdown, tests |

**Persistent improvement loop:** a cron job (`vibeclass-improvement-loop`, every 2 hours) audits the code, implements the next five items, appends ten new audit items, verifies with `node --check` + a new wave test + full `npm test`, ticks the backlog and commits. It never touches `data/`, port 4321, or pushes.

---

## 6. Open items and roadmap

**Open backlog (6):**

- **#66** — `template/AGENTS.md` content is staged at `docs/TEMPLATE_AGENTS.md`; the write to `template/AGENTS.md` is blocked by the protected-file guard and needs a manual `cp docs/TEMPLATE_AGENTS.md template/AGENTS.md`.
- **#222** — toast `mouseleave` starts a new dismiss timer without clearing the previous one.
- **#223** — `pruneExpired(map, now, maxAgeMs = 0)` default wipes every entry; reject a non-positive window.
- **#224** — `refreshState()` can apply an out-of-order `/api/state` response; guard with a request sequence number.
- **#225** — pre-receive `findStudent()` matches on id OR name; `REMOTE_USER` is always the id — match on id only.
- **#226** — `GET /api/tasks/:id/brief` should send `Cache-Control: no-store`.

**Product roadmap (candidates):**

- Multi-room / multi-class support; cross-session projects so a class continues across weeks.
- Teacher analytics (per-student progress, merge times, rejection reasons) and a mobile-friendly board.
- Per-deploy preview links (not just the current live deploy).
- Optional institutional features: SSO, TLS/managed hosting, audit log for teacher actions, PIN rotation UX.
- Go-to-market: three pilot classes, capture shipped apps and teacher time saved, then decide open-source vs hosted vs workshop model.

---

## 7. Key files index

| File | What it is |
|---|---|
| `README.md` | Product overview, architecture, roles, sprint lifecycle, quickstart |
| `docs/QUICKSTART.md` | Teacher 5-minute setup + student 60-second start |
| `docs/API.md` | Every HTTP endpoint, auth, sample `curl`, status codes, WebSocket |
| `docs/SECURITY.md` | Threat model, what is and is not protected, teacher checklist |
| `docs/SYNC-STRATEGY.md` | Why smart-HTTP git + merge queue, failure-mode analysis |
| `docs/CONTRACT.md` | Internal build contract: state shape, module APIs, template/feature contract |
| `docs/IMPROVEMENTS.md` | The 226-item improvement backlog with per-item notes |
| `docs/SWARM_PROMPT.md` | Tick specification for the persistent improvement loop |
| `docs/TEMPLATE_AGENTS.md` | Content for the student template's `AGENTS.md` (item 66) |
| `.env.example` | Every supported environment variable |
| `server/routes.js` | The 30-route REST table and handlers |
| `server/merge-queue.js` | The serial gate: scope rules, retries, reasons |
| `server/sandbox.js` | Worktree sandbox: runCmd, build, tests, syntax pool, gc |
| `server/deploy.js` | Immutable deploys, pointer, history, rollback, serveLive |
| `server/git-server.js` | Smart-HTTP v0 git bridge, push detection, branch policy |
| `server/sprints.js` | Phase machine, timers, freeze cleanup, review, reset |
| `server/agents/` | LLM client and the four agents |
| `web/app.js` | Dashboard logic |
| `web/style.css` | Orange mission-control theme (design tokens at the top) |
| `template/vibe.mjs` | Student CLI |
| `template/scripts/build.mjs` | Zero-dependency build |
| `test/wave*.test.mjs` | Per-wave behavioural tests |

---

## 8. Glossary

| Term | Meaning |
|---|---|
| Task | A small unit of work with a title, description, `allowedFiles` globs, acceptance criteria and points |
| Claim | A student taking ownership of exactly one task for the sprint |
| Gate | The deterministic pipeline (merge queue + sandbox + deploy) every submission passes |
| Freeze | 20 s grace phase at sprint end: no new claims, queued submissions drain |
| Deploy | An immutable directory under `data/live/` plus the pointer that makes it live |
| Rollback | Teacher action that points the live URL at a previous deploy after health verification |
| Live preview | `/live/` — what the class has actually shipped |
| Helper | The platform AI that drafts a feature on a student's own task branch |
| Snapshot | The sanitised state sent to browsers over REST/WebSocket (no secrets) |
| Wave | A batch of improvement items (audit → implement five → test → tick → commit) |

---

## 9. Quick start

```bash
npm install
TEACHER_PIN=246810 npm start        # → http://localhost:4321

# student
git -c credential.helper= clone http://s1:<token>@<host>:4321/git/class.git class-app
cd class-app
node vibe.mjs start --task 1
node scripts/build.mjs && node --test test/
node vibe.mjs submit --dry-run
node vibe.mjs submit -m "feat: my task"
node vibe.mjs status
```
