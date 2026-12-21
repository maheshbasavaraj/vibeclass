# VibeClass Quickstart

Two paths: the **teacher** gets a classroom running in about 5 minutes; a **student** goes from zero to a pushed feature in about 60 seconds.

- [1. Teacher — 5-minute setup](#1-teacher--5-minute-setup)
- [2. Student — 60-second start](#2-student--60-second-start)
- [3. Run one sprint](#3-run-one-sprint)
- [4. Troubleshooting](#4-troubleshooting)

---

## 1. Teacher — 5-minute setup

### Prerequisites

- **Node 24** (Node ≥ 22 works; ESM everywhere). Check: `node --version`.
- Git on every machine that will push (students' laptops).
- A laptop on the same Wi-Fi/LAN as the students. No internet needed at runtime (an LLM key is optional).

### Step 1 — install (30 s)

```bash
cd "F:/AI Projects/vibeclass"
npm install            # only express + ws; the student app has zero dependencies
```

### Step 2 — choose the teacher PIN (10 s)

```bash
# git-bash / macOS / Linux
TEACHER_PIN=246810 npm start
```

```bat
:: Windows cmd
set TEACHER_PIN=246810 && npm start
```

```powershell
# PowerShell
$env:TEACHER_PIN="246810"; npm start
```

- If `TEACHER_PIN` is **not** set, the server uses the PIN persisted in `data/state.json`, or generates a random 6-digit PIN on the very first run, writes it to `data/pin.txt` (mode `0600`), and prints it **once** to the console (`Teacher PIN: 482913`). Later boots print only *"Teacher PIN: unchanged — see data/pin.txt or TEACHER_PIN (not printed again)"*; with `TEACHER_PIN` set they print that the env var is in use and never echo the value.
- `npm run dev` is the same as `npm start`. Other scripts: `npm test` (integration suite), `npm run test:e2e`, `npm run test:git`, `npm run reset-demo` (wipes the runtime data dir to a clean demo state; refuses while a server is listening on the port).
- All env vars are documented in `.env.example` (`PORT`, `HOST`, `PUBLIC_URL`, `TEACHER_PIN`, `SPRINT_SEC`, `VC_MAX_STUDENTS`, `VC_DATA_DIR`, `LLM_*`). Copy it to `.env` for reference — the server does not auto-load `.env`, so export the values in your shell (or your process manager).

### Step 3 — open the dashboard (10 s)

The server prints (first run with a generated PIN):

```text
VibeClass running at http://localhost:4321
Teacher PIN: 482913  (generated on first run — saved to data/pin.txt, printed once)
```

Open **http://localhost:4321** in a browser on the teacher laptop.

Port / host are configurable: `PORT=4321` (default), `HOST=0.0.0.0` (default — reachable on the LAN), `PUBLIC_URL` (optional, used for display links).

### Step 4 — log in as teacher (10 s)

1. On the join overlay, click **Teacher sign in** (bottom of the card).
2. Enter the PIN → **Unlock controls**.
3. The **Teacher Control Deck** appears at the top of the cockpit. The teacher token is kept in the browser (`localStorage: vc_teacher`) until you press **Exit teacher**.

### Step 5 — set the goal and plan tasks (2 min)

1. Type the goal in the *"What are we building today?"* box, e.g. `A study timer with flashcard decks and streak tracking`.
2. Press **✨ Decompose with Main Agent**. In a few seconds 3–8 tasks appear on the Task Board, each with a title, description, acceptance criteria, `allowedFiles` globs, difficulty and points. With no LLM configured the main agent uses its deterministic heuristic — it still produces sensible tasks.
3. Optional: **＋ Add task** to add a task by hand (title, description, acceptance criteria one per line, allowed files comma-separated, points, difficulty). Delete a backlog task if one is a duplicate.
4. Optional in the Teacher Control Deck: sprint duration (`durationSec`, default 600), `aiReview` toggle (LLM review inside the gate), `autoNext` toggle (auto-start the next sprint after the break).

### Step 6 — share the URL and start the sprint

1. Find the laptop's LAN IP (Windows: `ipconfig` → *IPv4 Address*, e.g. `192.168.1.24`). Students open **http://192.168.1.24:4321**.
2. Windows may pop a *Windows Defender Firewall* prompt the first time Node listens — allow it on **Private networks**, otherwise students cannot reach port 4321.
3. Press **▶ Start sprint**. The timer starts for everyone (`sprint → freeze → review → between`).

You're live. Students now join from their devices.

---

## 2. Student — 60-second start

1. **Open the dashboard**: `http://<teacher-ip>:4321` (the teacher writes it on the board, e.g. `http://192.168.1.24:4321`).
2. **Join**: type your name → **Enter the cockpit →**. The join screen shows your personal clone command.
3. **Copy the clone command** (it contains your student id and token):
   ```bash
   git -c credential.helper= clone http://s7:<your-token>@192.168.1.24:4321/git/class.git class-app
   ```
   The `-c credential.helper=` part is important on Windows: it stops Git Credential Manager from popping a GUI prompt that would hang agent/IDE commands. Keep using it (or let `vibe.mjs` do it) — it always disables the helper for you.
4. **Enter the repo and claim a task**:
   ```bash
   cd class-app
   node vibe.mjs tasks                  # see claimable backlog ids (--all for the whole board)
   node vibe.mjs start --task <id>      # id from the Task Board (backlog column)
   ```
   `tasks` prints the current phase, each task's id / title / points / difficulty and marks the one you already hold. `start` claims the task on the server, writes `TASK.md`, fetches `origin/main`, and checks out the branch `task-<id>-<slug>`.
5. **Implement it — inside the allowed files only**:
   - Read `TASK.md` (spec, acceptance criteria, the exact `allowedFiles` globs, and the *Never edit* list) and `AGENTS.md` (rules for student agents).
   - Use any editor or agent you like (Claude Code, Codex, Cursor, Antigravity, Hermes, vim…). Point it at `AGENTS.md` and `TASK.md`.
   - Only files matching `TASK.md`'s *Allowed files* may change. Never edit `src/main.js`, `index.html`, `scripts/`, `package.json`, `vibe.mjs`, `AGENTS.md`, or `dist/`.
   - Sample features to copy the pattern from: `src/features/clock.js`, `src/features/notes.js`; tests in `test/`.
6. **Build and test locally** until both are green:
   ```bash
   node scripts/build.mjs && node --test test/
   ```
7. **Check locally, then submit**:
   ```bash
   node vibe.mjs submit --dry-run                 # scope check + build + tests, no commit, no push
   node vibe.mjs submit -m "feat: add todo widget"
   ```
   `submit` runs the same checks again (abort on failure unless `--force`), commits everything, and pushes your branch to the gate. Add `--json` to either form to get one machine-readable object (`{ ok, scope, build, tests, pushed, hints, … }`, exit code 1 when a check fails) — handy for agents.
8. **Watch the gate**:
   ```bash
   node vibe.mjs status                           # verdict, reason, per-check results, next-step hints
   node vibe.mjs status --json                    # same + failedChecks + hints: [{ check, hint }]
   node vibe.mjs history                          # your recent gate results + the active task timeline
   ```
   Approved → your feature is merged and live in the preview. Rejected → `status` prints a **What to do next** block naming each failed check and the exact local command to re-run (e.g. `tests` → `node --test test/`, `merge` → `git rebase origin/main`), then fix, build/test, `submit` again. `status --json` has the same info as `failedChecks` and `hints`.

Useful at any time:

```bash
node vibe.mjs tasks [--all] [--json]  # task board: backlog + your task (phase printed first)
node vibe.mjs history [--limit N]     # latest gate result per task, newest first (+ --json)
node vibe.mjs whoami [--json]         # your id, name, points, merged count, active task
node vibe.mjs brief [--json]         # print TASK.md, or its parsed fields as JSON for agents
node vibe.mjs release [--json]        # give your claimed task back to the backlog (not while gating)
node vibe.mjs help                    # every command; `node vibe.mjs help submit` for one command
```

> No local tooling? The dashboard task card offers an **AI helper** that drafts the feature on your branch and sends it through the same gate (`POST /api/tasks/:id/spawn-helper`, 1 call per 90 s).

---

## 3. Run one sprint

| Phase | What happens | What you do |
|---|---|---|
| **sprint** (default 10:00) | Students claim backlog tasks (one active task each), code, push. Every push enters the gate immediately. | Claim early, push a small working feature first, iterate. |
| **freeze** (20 s grace) | No new claims. Pushes already queued keep draining; new pushes are rejected with *"Sprint is frozen — push again next sprint"*. | Stop pushing unless you already have one queued. |
| **review** | Manager agents write the sprint recap (summary, kudos, tips) and plan 2–4 follow-up tasks; full test audit runs. | Watch the **✨ Sprint Recap** panel. |
| **between** (break) | Short breather; with `autoNext` the next sprint starts automatically. Unsubmitted claimed tasks were released back to the backlog. | Pick your next task. |

Teacher controls: **⏸ Pause**, **▶ Resume**, **＋1 min**, **⏹ End now** (jumps to freeze), **🧑‍⚖️ Run manager review**, **↩ Rollback last deploy**, **♻ Reset session** (clears tasks/points, keeps students, back to lobby).

---

## 4. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `cannot reach VibeClass server at http://…` | Server not running, wrong IP, different Wi-Fi network, or firewall blocking port 4321. Try `curl http://<ip>:4321/api/health` from the student machine. |
| `Student token required` (401) | The clone URL lost its token (e.g. you cloned a sanitized URL). Re-join from the dashboard and use the fresh clone command. |
| `Tasks can only be claimed during a sprint` (409) | The sprint is in `lobby`, `freeze`, `review` or `between`. Wait for the teacher to start the next one. |
| `You already have an active task (#N …)` (409) | Submit or release it first: `node vibe.mjs submit` or `node vibe.mjs release`. |
| `current branch "main" is not a task branch` | You are on `main`. `node vibe.mjs start --task <id>` checks out your task branch. |
| `scope check failed` / gate rejects with *out of scope* | You changed a file that does not match `allowedFiles`. Revert it (`git checkout -- <file>` / delete it) and keep to the listed files. `node vibe.mjs tasks --all --json` and `TASK.md` list the exact globs. |
| Gate rejects — not sure what to fix | Run `node vibe.mjs status` (or `status --json`): the **What to do next** block names each failed check with the command to re-run locally. `node vibe.mjs history` shows earlier attempts. |
| `node vibe.mjs tasks` lists nothing claimable | No backlog tasks, or the phase is not `sprint` (the phase is printed on the first line). Try `--all`, wait for the next sprint review, or run `node vibe.mjs history` to see your own task. |
| Gate rejects: *merge conflict* | `main` moved. Run `git fetch origin && git rebase origin/main`, resolve conflicts, then `node vibe.mjs submit` again. |
| `push failed` with *Direct pushes to main are not allowed* | Push your task branch only: `node vibe.mjs submit` (it pushes `HEAD:task-<id>-<slug>`). |
| Build fails with *missing function export "mount"* | Every feature in `src/features/*.js` must export `id`, `title` and a `mount` function. |
| `node --test test/` shows 0 tests on your machine | Run it from the repo root (where `test/index.js` lives), not from inside `src/`. |
| Git Credential Manager window pops up / a command hangs | Always use `git -c credential.helper= …` or `node vibe.mjs …`. |
| AI helper: `cooling down` (429) | One helper run per student per 90 seconds. |
| AI helper: `unavailable right now (no LLM configured)` (503) | No LLM provider and no `hermes` CLI on the server. Keep coding manually. |
| `git push` rejected after the timer hit 0:00 | Sprint is frozen. Wait for the next sprint and submit then. |
| Port 4321 already in use | `PORT=4322 npm start` on the server (students then use `http://<ip>:4322`). |
| Forgot the teacher PIN | Read `data/pin.txt` on the server, or restart with `TEACHER_PIN=<new pin> npm start`. To start a completely fresh demo, stop the server and run `npm run reset-demo` (wipes state, git repo, previews; a new PIN is generated and printed once). |
| `Too many requests — try again in Ns` (429) | Per-IP/per-student rate limit (join, claim, release, helper, teacher login, git push). Wait for the `Retry-After` seconds. |

More: [README](../README.md) · [API](API.md) · [SECURITY](SECURITY.md) · [SYNC-STRATEGY](SYNC-STRATEGY.md)
