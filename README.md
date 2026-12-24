# VibeClass

**A single-room classroom cockpit where a whole class — and its AI agents — builds one real web app together in 10-minute sprints.**

The teacher types a goal. A *main agent* breaks it into small, non-overlapping tasks with explicit `allowedFiles` globs, acceptance criteria and points. Students claim a task from the live dashboard, open **any** IDE or coding agent (Claude Code, Codex, Cursor, Antigravity, Hermes, vim…), implement it inside the allowed files, and push their task branch to the built-in git server. A serialised **gate** checks scope → syntax → build → tests → AI review, merges it onto `main`, rebuilds and swaps the **live preview** in seconds — or rejects it with a clear reason and leaves the live app untouched.

Everything is visible on one projector dashboard: task board, timer, leaderboard, live preview, activity feed.

---

## Why it exists

- **One class, one codebase, one live URL.** No GitHub accounts, no per-student repos, no install day.
- **Any tool that speaks git and HTTP works.** Git is the universal interface; the clone URL carries the student's token, so commits and pushes need no login.
- **One bad push can never break the class.** Students can only ever write branches; `main` and the live app only ever see code that passed every gate.
- **It is a real pipeline.** Branches, a protected trunk, a merge queue, an immutable deploy with rollback — the same patterns real teams use, compressed into a 10-minute sprint.

---

## Architecture

```text
                       ┌──────────────────────────────────────────────┐
  Teacher (browser) ──▶│  Dashboard  http://<host>:4321/              │◀── Students (browser)
  PIN → teacher token  │  web/index.html + web/app.js + web/style.css │    join → token → clone URL
                       └───────────────┬──────────────────────────────┘
                                       │ REST /api/*  +  WebSocket /ws?token=
                       ┌───────────────▼──────────────────────────────┐
                       │  VibeClass server (server/index.js)          │
                       │   routes.js · state.js (data/state.json)     │
                       │   auth.js · sprints.js · events.js           │
                       │   agents/  main · manager · tester · helper  │
                       └───┬───────────────┬───────────────┬──────────┘
          smart-HTTP git   │               │ merge queue   │ deploy
          /git/class.git   │               │ (serial)      │
                           ▼               ▼               ▼
             ┌────────────────────┐  ┌──────────────┐  ┌──────────────────────┐
  Student ──▶│ bare repo          │  │ sandbox      │  │ data/live/<sha>-<ts>/│
  IDE/agent  │ data/git/class.git │──▶│ worktree on  │  │ + current.json ptr   │
  git push   │  main (protected)  │  │ origin/main  │  │ health check, swap   │
  task-N-…   │  task-N-slug ──────┼──▶│ scope        │  │ /live/ serves latest │
             │                    │  │ syntax       │  │ rollback to previous │
             │                    │  │ build        │  └──────────▲───────────┘
             │                    │  │ tests        │             │ on approve
             │                    │  │ AI review    │─────────────┘
             │                    │  └──────────────┘
             └────────────────────┘
```

Mermaid version of the same flow:

```mermaid
flowchart LR
  T[Teacher + main agent] -->|goal → tasks| S[(state.json)]
  St[Student IDE / agent] -->|git push task-N-slug| G[(bare repo class.git)]
  G -->|push detected| Q[merge queue]
  Q -->|scope · syntax · build · tests · AI review| Q
  Q -->|approve: merge to main| G
  Q -->|deploy + health check| L[/live/ preview/]
  Q -->|reject: reason + checks| S
  S -->|REST + WS| D[Dashboard]
  L --> D
  M[Manager agents at sprint end] -->|review + new tasks| S
  S --> T
  S --> St
```

### The gate (every push, one at a time)

```text
push task-N-slug ─▶ 1 identity/claim  ─▶ 2 scope (allowedFiles)  ─▶ 3 merge onto main
                 ─▶ 4 node --check    ─▶ 5 scripts/build.mjs     ─▶ 6 node --test test/
                 ─▶ 7 AI reviewer (blockers only)                 ─▶ 8 push main
                 ─▶ 9 deploy to fresh dir + health check + swap pointer
```

Approve → `main` advances, points are awarded, the live preview reloads. Reject → `main` is untouched, the student sees the reason and failed checks in `node vibe.mjs status` and pushes a fix.

---

## Roles

| Role | Who / what | What it does |
|---|---|---|
| **Teacher** | Human, in the dashboard (PIN → teacher token) | Sets the goal, reviews/edits planned tasks, starts/pauses/extends/ends sprints, adjusts duration / `autoNext` / `aiReview`, runs the manager review, rolls back a deploy, resets the session. |
| **Main agent** | `server/agents/main-agent.js` | Decomposes the teacher's goal into 3–8 tasks with `allowedFiles` globs, acceptance criteria, points and difficulty. Uses an LLM when one is configured, otherwise a deterministic heuristic — always returns usable tasks. |
| **Students** | Humans in the room, each with a student token + clone URL | Claim exactly one task per sprint (`node vibe.mjs start --task N`), implement it in their own IDE/agent inside `allowedFiles`, build + test locally, `node vibe.mjs submit`. |
| **Sub-agents** | Anything a student spawns (their own coding agent, or the platform's **AI helper**: `POST /api/tasks/:id/spawn-helper`, exposed on the task card when the dashboard offers it) | Draft the feature on the student's own branch inside the task scope. A helper commit goes through the exact same gate. |
| **Manager agents** | `server/agents/manager-agent.js`, run at sprint end / review phase | Read what merged, write the sprint recap (summary, kudos, tips) and plan 2–4 new tasks that continue the goal without duplicating anything. |
| **Tester / reviewer agent** | `server/agents/tester-agent.js` (inside the gate) | AI review of the diff against the task's acceptance criteria: flags real blockers (broken exports, unmet criteria, XSS, out-of-scope edits) — nits don't block. Falls back to a heuristic auto-approve when no LLM is available. |
| **Gatekeeper** | `server/merge-queue.js` + `server/sandbox.js` + `server/deploy.js` | The deterministic gate: serial merge queue, scope/syntax/build/test checks in a sandbox worktree, atomic deploy with health check and rollback. Nothing reaches `main` or `/live/` without passing it. |

---

## Sprint lifecycle

```text
lobby ──(teacher starts)──▶ sprint (default 10:00)
                               │  claims allowed · pushes gated
                               ▼
                            freeze (20 s grace: no new claims, queued submissions drain)
                               │  stragglers rejected, claimed-but-unsubmitted tasks released
                               ▼
                            review (manager agents: recap + new tasks, full test audit)
                               ▼
                            between (short break) ──autoNext?──▶ next sprint
```

The server clock is authoritative (`serverNow`); every browser derives its timer from it.

---

## Quickstart

**Teacher (5 min):** install, set `TEACHER_PIN`, `npm start`, open `http://localhost:4321`, click **Teacher sign in** → enter the PIN → **Unlock controls**, paste a goal → **✨ Decompose with Main Agent**, press **▶ Start sprint**.

```bash
npm install
TEACHER_PIN=246810 npm start        # git-bash; Windows cmd: set TEACHER_PIN=246810 && npm start
# → VibeClass running at http://localhost:4321
```

**Student (60 sec):** open the dashboard on the class machine (e.g. `http://192.168.1.24:4321`), type your name → **Join**, copy the clone command it shows, then:

```bash
git -c credential.helper= clone http://s7:<token>@192.168.1.24:4321/git/class.git class-app
cd class-app
node vibe.mjs start --task 3          # claim task #3, write TASK.md, check out task-3-<slug>
# … edit ONLY the files listed in TASK.md (your IDE or agent; read AGENTS.md first) …
node scripts/build.mjs && node --test test/
node vibe.mjs submit --dry-run        # scope + build + tests, no commit/push
node vibe.mjs submit -m "feat: todo widget"
node vibe.mjs status                  # watch the gate
```

Full walkthroughs: [docs/QUICKSTART.md](docs/QUICKSTART.md).

**Scripts & env:** `npm start` / `npm run dev` (server), `npm test` (`node --test test/`, self-contained integration suites on temp data dirs and free ports), `npm run test:e2e`, `npm run test:git`, `npm run reset-demo` (wipes `data/` runtime state after confirming no server is listening on the port). No `TEACHER_PIN` set? The first run generates a random 6-digit PIN, saves it to `data/pin.txt` and prints it once. All env vars (`PORT`, `HOST`, `TEACHER_PIN`, `VC_DATA_DIR`, `VC_MAX_STUDENTS`, `LLM_*`, …) are documented in [`.env.example`](.env.example).

---

## Repository layout

```text
vibeclass/
  server/                 Node 24 ESM server: routes, state, auth, git smart-HTTP, sprints, gate (sandbox, merge-queue, deploy), agents
  web/                    Dashboard (no build step, no CDN): index.html, app.js, style.css
  template/               The app the class builds — zero-dependency static ES modules
    index.html  src/main.js  src/styles.css  src/features/{clock,notes}.js
    scripts/build.mjs     Zero-dep build → dist/ (validates features, writes manifest.js/.json)
    vibe.mjs              Student CLI (start, submit, status, whoami, release, brief, help)
    AGENTS.md             Rules for student AI agents
    test/                 node:test suite (contract, manifest, sample features, CLI helpers)
  docs/                   CONTRACT, SYNC-STRATEGY, QUICKSTART, API, SECURITY, IMPROVEMENTS
  test/                   Integration tests (e2e + git-server suites, self-contained temp data dirs)
  .env.example            Every supported env var with comments
  data/                   Runtime state (gitignored): state.json (+ .bak1..3), pin.txt, queue.json, git/class.git, live/, work/
```

Requirements: **Node 24** (ESM everywhere). Runtime deps: `express` and `ws` in the root; the `template/` app and CLI have **zero** dependencies. Templates and CLI run on plain Node built-ins; no build step for `web/`.

---

## Documentation

- [docs/QUICKSTART.md](docs/QUICKSTART.md) — teacher 5-minute setup + student 60-second start
- [docs/API.md](docs/API.md) — every HTTP endpoint, auth header, and sample `curl`
- [docs/SECURITY.md](docs/SECURITY.md) — tokens in URLs, the teacher PIN, LAN exposure, what is **not** protected
- [docs/SYNC-STRATEGY.md](docs/SYNC-STRATEGY.md) — why smart-HTTP git + merge queue, and how every failure mode is contained
- [docs/CONTRACT.md](docs/CONTRACT.md) — internal build contract: state shape, module APIs, template/feature contract
- [docs/IMPROVEMENTS.md](docs/IMPROVEMENTS.md) — the improvement backlog (226 items, 10 waves)
- [docs/reports/](docs/reports/) — full business + technical project report (`.md`, `.docx`), 19-slide overview deck (`.pptx`) and a 5-minute narrated briefing (`.mp3` + script)
