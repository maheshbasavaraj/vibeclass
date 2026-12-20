# VibeClass Security Notes

VibeClass is a **classroom tool for a trusted local network**. It is built to be safe *for a live class* — one broken or misbehaving student push cannot take down the app or corrupt another student's work — not to be hardened against attackers on the internet.

Read this before putting it on a network you don't control, and before you show the teacher terminal on a projector.

- [Threat model in one paragraph](#threat-model-in-one-paragraph)
- [What IS protected](#what-is-protected)
- [What is NOT protected](#what-is-not-protected)
- [Tokens in URLs and `credential.helper`](#tokens-in-urls-and-credentialhelper)
- [Teacher PIN and teacher token](#teacher-pin-and-teacher-token)
- [LAN exposure](#lan-exposure)
- [LLM data flow](#llm-data-flow)
- [Checklist for the teacher](#checklist-for-the-teacher)

---

## Threat model in one paragraph

Everyone in the room is on the same Wi-Fi, sees the same dashboard, and is meant to be able to join, view the app, claim tasks and push code. The dangerous failure modes are **accidental**: a student agent edits the wrong file, a push breaks the build, two students touch the same file, a non-interactive agent hangs on a credential prompt, someone accidentally pushes to `main`. Those are contained in code (scope gate, serial merge queue, protected `main`, immutable deploy + rollback, `-c credential.helper=`). A motivated student on the LAN *can* read the public state, join as anyone, brute-force the PIN, or reuse a classmate's clone URL — see below.

---

## What IS protected

| Area | Protection |
|---|---|
| **Teacher actions** | Every `/api/teacher/*` route requires the teacher token (`x-teacher-token` or `Authorization: Bearer`). The token is 32 random hex chars, created lazily, stored in `data/state.json` (`session._teacherToken`), and only ever handed out by `POST /api/teacher/login` with the correct PIN. Token comparison is timing-safe. |
| **Student secrets in the public snapshot** | `GET /api/state` and WebSocket `state` messages send students as `{id, name, color, points, completed, helpers, online}` — **no tokens**. The session object in the snapshot exposes only `id, title, goal, createdAt, sprint` — **no `teacherPin`, no `_teacherToken`**. |
| **Git push** | `/git/class.git/*` requires HTTP Basic auth where the password is a valid student token; anything else gets `401`. Only the student who claimed a task (`task.claimedBy === student.id`) may push its branch; pushes from other tokens are logged and ignored. |
| **`main` branch** | Students can never write `main` through the HTTP git handler: receive-pack is buffered, and if `refs/heads/main` moved it is restored (or deleted if it did not exist before) and the response is `403 Direct pushes to main are not allowed.` Only the server-side merge queue writes `main`, from the sandbox worktree. |
| **What code can reach `main` / `/live/`** | The serial merge queue re-checks task ownership and submission sha, then runs: scope (every changed file must match `allowedFiles`; protected paths `AGENTS.md`, `vibe.mjs`, `scripts/`, `package*.json`, `index.html`, `src/main.js` are rejected even if a glob matches; ≤ 25 files, ≤ 300 KB, no binaries), clean merge onto current `main`, `node --check`, `node scripts/build.mjs`, `node --test test/`, optional AI review (blockers only). A rejected push never changes `main` or the live preview. |
| **Deploy** | Each merge builds into a fresh `data/live/<sha>-<ts>/` directory, health-checks it (`dist/index.html` + `dist/manifest.js`) before atomically swapping the pointer, keeps previous deploys for rollback, and rolls `main` back if deploy fails. |
| **AI helper output** | `POST /api/tasks/:id/spawn-helper` validates every generated path (no absolute paths, no `..`, no NUL, must match `allowedFiles`, not a protected path), caps output at 15 files / 300 KB, `node --check`s generated JS, and pushes only to the student's own task branch — where the normal gate still applies. One helper call per student per 90 s. |
| **Feature isolation in the browser** | `src/main.js` mounts each feature inside its own error boundary (try/catch around import + `mount`); a feature that throws shows an inline error card and the rest of the app keeps rendering. `build.mjs` refuses features without `id`/`title`/`mount`. |
| **Filesystem scope of the server** | Runtime data lives in `data/` (gitignored). The gate works in its own sandbox worktree, never in a student's clone. The template/clone contains no secrets or server config. |
| **Crash containment** | Route handlers are wrapped so a throw becomes a JSON `5xx`, not a dead process. |

---

## What is NOT protected

Be explicit about these when you decide where to run VibeClass.

1. **Everything is plain HTTP.** The dashboard, API, git and `/live/` are served over unencrypted HTTP. Student tokens, the teacher token and the teacher PIN travel in clear text on the LAN and can be captured by anyone doing ARP spoofing / passive Wi-Fi capture on the same network. There is no TLS in the server; put it behind an HTTPS reverse proxy if the network is not trusted.
2. **Tokens are in URLs and in `.git/config`.** The clone URL is `http://<studentId>:<token>@host:port/git/class.git`. That token is stored in the clone's `.git/config`, prints in `git remote -v`, appears in shell history, in any screen share/screenshot of the join screen, and in the arguments of processes/curl commands that use the URL. `GET` endpoints also accept `?token=` (used by `vibe.mjs`) so tokens can show up in logs/proxies.
3. **Tokens are bearer credentials that never expire.** Anyone who has a student's clone URL can act as that student: claim/release tasks, push to their branch, use their AI helper quota. Tokens are only invalidated by `POST /api/teacher/students/:id/kick` (removes the student) or by wiping `data/state.json`. `POST /api/teacher/reset` clears tasks/points but **keeps students and their tokens**.
4. **All students share one repository.** Any valid student token can clone/fetch the whole class repo (every task branch, including classmates' in-progress work). This is by design (GitHub-style branches), but it means branches are not private.
5. **The teacher PIN is weak by construction.**
   - It is a short numeric PIN. If `TEACHER_PIN` is not set and no PIN is persisted, the server generates a random 6-digit PIN, writes it to `data/pin.txt` (mode `0600`) and prints it **once** on the boot that generated it; later boots print only that the PIN is unchanged (they never echo the value).
   - `POST /api/teacher/login` is rate-limited per client IP (burst 10, refill 0.2/s ≈ one attempt every 5 s after the burst) and returns `429` with `Retry-After`. That slows but does not stop a patient LAN attacker: a 6-digit PIN is still brute-forceable in minutes-to-hours, and all clients behind one NAT share the bucket (a class can hit the limit collectively).
   - The PIN is stored in plaintext in `data/state.json` and is sent as plaintext JSON.
   - The PIN and the boot log line (`Teacher PIN: …`, printed once) are visible to anyone who saw the server terminal, can read `data/`, or has `data/pin.txt`.
6. **The teacher token is a browser credential.** It lives in the dashboard's `localStorage` (`vc_teacher`) and is sent as a header/query. Anyone with access to the unlocked browser (or who reads that storage) has full teacher control: plan/delete tasks, start/end sprints, rollback deploys, reset the session, kick students.
7. **Read-only data is public.** `GET /api/state` (student names, points, the goal, tasks, activity feed), `GET /api/health`, `GET /api/tasks`, `GET /api/leaderboard`, `GET /api/tasks/:id/brief`, the dashboard, `/live/` and spectator WebSocket connections (`/ws` without a token) require **no authentication**. That is intentional for a projector, but it means anyone on the network can watch the class.
8. **Joining is open-ish.** `POST /api/join` has no approval step and no invite code beyond knowing the URL. It is rate-limited per client IP (burst 10, refill 0.5/s) and capped at `VC_MAX_STUDENTS` (default 80; `429 Class is full`) so a single device cannot flood the roster, but anyone on the LAN (or the internet if port 4321 is reachable) can still join with a fresh IP/name and claim tasks or spend AI-helper quota. Names are sanitised (control chars stripped, whitespace collapsed, 2–32 chars) and duplicates get a numeric suffix, but nothing stops sockpuppets.
9. **The server binds `0.0.0.0` by default.** Every laptop on the LAN — and anyone who reaches the machine through a VPN, bridged network or port-forward — can hit the API. Set `HOST=127.0.0.1` to restrict to the teacher machine (then students cannot reach it).
10. **No per-student isolation in the browser app.** The deployed class app is one page: features from different students run in the same JS context. A malicious or buggy feature *that gets through the gate* can read anything the page can (fetch `/api/state`, read localStorage of the `/live/` origin, etc.). The reviewer agent and scope gate reduce this, they don't eliminate it.
11. **At-rest data is plaintext.** `data/state.json` holds the teacher PIN, the teacher token and every student token. `data/pin.txt` holds the PIN. Protect the data directory; it is gitignored, so it does not end up in the repo.
12. **Logs are redacted but not a security log.** Request lines record method, path-without-query, status and ms (`server.log`, append stops at 5 MB); event lines pass through a redactor that strips URL userinfo, `Bearer`/`Basic` values and token/pin/password fields, and the teacher PIN is never written there. There is no per-IP forensic audit trail and `logRequest` does not record client IPs or User-Agents. Activity is capped (~300 entries, last 80 in the snapshot) and is not a security log either.
13. **Destructive teacher actions are only PIN-protected.** `reset`, `rollback`, `kick`, deleting tasks, ending sprints — all rely solely on the teacher token.
14. **LLM features send class content off the machine.** See below.

---

## Tokens in URLs and `credential.helper`

Why the clone URL carries the token: git smart-HTTP needs an auth mechanism that works non-interactively in every IDE and agent. Embedding the token as the Basic-auth password means `git push` just works, and the server can tell **who** pushed **which** branch from the request alone.

What `-c credential.helper=` does:

- The clone command shown on the join screen is `git -c credential.helper= clone http://<id>:<token>@host:port/git/class.git`.
- `-c credential.helper=` disables *all* configured credential helpers for that command. On Windows this stops **Git Credential Manager** from popping its GUI account picker — which in a non-interactive run (an IDE agent, a script, a CI step) waits forever for a click and hangs the command.
- It also stops git from *storing* the URL's token in Windows Credential Manager / macOS Keychain.
- `template/vibe.mjs` runs **every** git command with `-c credential.helper=` and `GIT_TERMINAL_PROMPT=0`, and on `start` also sets `credential.helper` to the empty string in the clone's local config. Never call git in that repo without it.
- If a student's agent runs bare `git push`, the URL still authenticates; the risk is the hang/prompt, not a leak beyond what `.git/config` already holds.

Limits: the token is still in `.git/config` and in any shell history where the clone command was typed. Treat a clone URL like a password — don't paste it into chat tools or issue trackers.

---

## Teacher PIN and teacher token

- **Source of the PIN**, in order: `TEACHER_PIN` env var → value persisted in `data/state.json` (`session.teacherPin`) → a random 6-digit PIN generated on first run and written to `data/pin.txt` (mode `0600` where supported).
- The generated PIN is printed to the console **once** (on the run that generated it); later boots print only "unchanged — see data/pin.txt or TEACHER_PIN". `data/pin.txt` is plaintext. Don't screen-share the terminal on first boot.
- **Login**: `POST /api/teacher/login { "pin": "…" }` → `{ token }`. Timing-safe comparison, rate-limited per client IP (burst 10, refill 0.2/s, `429` + `Retry-After`), but no lockout and no increasing delay. Choose a non-default PIN (at least 6 digits, not `1234`/`0000`/a birthday) via `TEACHER_PIN` when you start the server.
- **Teacher token**: 32 hex chars, minted lazily and stored in `data/state.json` as `session._teacherToken`. It is stable across restarts (so browsers stay logged in until you press **Exit teacher** or clear `localStorage`). Treat it as the master key; changing the PIN does **not** rotate an already-issued teacher token — delete `session._teacherToken` from `data/state.json` while the server is stopped (or use a fresh data dir) to rotate.
- Teacher auth accepts `x-teacher-token` or `Authorization: Bearer <token>`. A student token is never a teacher token.

---

## LAN exposure

- Default bind: `HOST=0.0.0.0`, `PORT=4321`. Open `http://<teacher-ip>:4321` from any device on the same network.
- This exposes: the dashboard, the whole `/api/*` surface (public + token-protected), the git server, and `/live/`. On a café/hotel network, or if the port is forwarded from the internet, that is reachable by strangers — and the PIN brute-force and open join become real problems.
- Firewall: when Node first listens, Windows Defender Firewall asks. Allow it for **Private networks** only.
- Recommended: run on a dedicated hotspot / classroom VLAN. Do not port-forward 4321 to the internet. If you must expose it, put it behind a TLS-terminating reverse proxy and accept that the PIN/join/token issues above remain.
- To restrict to the teacher laptop only (no student access): `HOST=127.0.0.1 npm start`.
- WebSocket `/ws` accepts `?token=`; without a valid token the connection is a read-only spectator. Anyone on the LAN can open a spectator socket.
- The dashboard is served from the same origin as the API and `/git`; there is no CORS allowance for other origins, but because auth is bearer-token based (not cookies), CSRF is not the main risk — token theft is.

---

## LLM data flow

VibeClass uses an LLM (if configured) for four jobs: goal decomposition (main agent), sprint review + new tasks (manager agent), the AI review gate (tester agent), and the AI helper drafts. Prompts include the teacher's goal, task descriptions, file lists, code diffs/samples and — for the helper — the repo file list and a sample feature. That content leaves the room and goes to the configured provider (`LLM_BASE_URL` / `LLM_MODEL` / `LLM_API_KEY`, optional fast tier `LLM_FAST_*`), or to the local `hermes` CLI if no HTTP provider is set. API keys are never logged. With no provider configured, all four fall back to deterministic heuristics (or the helper reports `LLM_UNAVAILABLE`) and nothing leaves the machine (`LLM_DISABLED=1` forces this).

Don't put secrets in the goal, task descriptions, or code you push to a class repo.

---

## Checklist for the teacher

- [ ] Start with a deliberate PIN: `TEACHER_PIN=<6+ digits, not 1234> npm start`. Never leave the default/sample PIN on a network you don't own.
- [ ] Run on a trusted LAN / hotspot; allow the firewall only on **Private** networks; never port-forward 4321 to the internet.
- [ ] Don't project or screen-share the server terminal (it prints the PIN) or the join screen (it shows a tokenised clone URL).
- [ ] Treat clone URLs as passwords. If one leaks, `kick` and re-join that student (`POST /api/teacher/students/:id/kick` invalidates their token; `reset` does **not**).
- [ ] To rotate the teacher token, stop the server and remove `session._teacherToken` from `data/state.json` (or start from a fresh `data/` directory).
- [ ] Protect `data/` — `state.json` and `pin.txt` hold every secret in plaintext.
- [ ] Remember `/api/state`, the dashboard, `/live/` and spectator WebSockets are public to the network by design.
- [ ] Expect the AI helper to send diffs/snippets to your configured LLM provider; leave it unconfigured (heuristic mode) for offline/private sessions.
