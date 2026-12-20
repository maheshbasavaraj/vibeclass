# Code Synchronisation Strategy — how every student, on any IDE, gets their work into one shared repo without breaking anything

This document records the options we evaluated, how real software teams solve the same problem, the failure modes we expect in a classroom, and the exact design VibeClass ships.

## 1. The problem

- 20–40 students in one room, each using a different tool: Claude Code, Codex, Antigravity, Hermes, Cursor, VS Code, plain vim.
- Nobody installs an IDE plugin, nobody learns a new editor. The only universal interface every one of those tools speaks is **Git** and **HTTP**.
- All of them write into the **same application**, which is **live** in front of the class the whole time.
- A single broken push must never take the app down, and two students must never corrupt the same file by accident.
- A 10-minute sprint means integration has to be automatic and fast (seconds, not minutes).

## 2. How real companies solve this

| Pattern | Where it is used | What we borrow |
|---|---|---|
| Trunk-based development, short-lived feature branches | Google, Meta, most SaaS teams | Every task is its own branch off `main`, merged within minutes |
| Protected main branch + required status checks | GitHub branch protection, GitLab | Nobody writes `main` directly; only the gate lands commits |
| CI gate before merge (build + tests) | Every CI system (GitHub Actions, Jenkins, Buildkite) | Deterministic gates: scope → syntax → build → tests |
| Merge queue / serialised integration | GitHub merge queue, Uber's submit queue, Gerrit submit queue | One candidate merged at a time; the queue absorbs concurrency |
| Patch-based review (Gerrit, Phabricator) | Android, Chromium | Review comments + verdict returned to the author; author pushes a new patchset (force-with-lease) |
| File ownership / CODEOWNERS / locked plan files | Swarm Coordinator "plan with locked files" | Every task declares its `allowedFiles` globs; out-of-scope changes are rejected automatically |
| Immutable deploys + atomic pointer swap | Netlify, Vercel, Kubernetes rollouts | Each merge builds into a fresh folder; a pointer switches; last-good is kept for rollback |
| Locking / leases for tasks | Any issue tracker, Google's Critique | Claim is atomic; one student → one task, one task → one student |

None of the surveyed off-the-shelf projects (ICE — collaborative IDE with its own git server; stoolap/collab — Claude Code worktrees + MCP; GoogleCloudLabs/swarm-coordinator — Antigravity plugin; Class-Vibe — closed product) is a ≥70 % fit: they assume a single IDE, a single agent runtime, or a browser-only editor. We reuse their **patterns** (protected main, merge queue, file locks, lease-based claims) and build a thin, dependency-light system.

## 3. Sync options considered

### Option A — Shared live editor (CRDT, like Omniverse/Figma)
Everyone edits the same document via WebSocket + Yjs.
- ❌ Students want to use *their own* IDE and agents, not our editor.
- ❌ Agent frameworks write files on disk; bridging them into a CRDT is fragile.
- ❌ One bad CRDT state breaks everyone.
- Verdict: rejected as the sync mechanism (still used for the live *view* of the app).

### Option B — GitHub organisation + protected `main` + PRs + Actions
The "real company" way.
- ✅ Familiar, audited, great UI.
- ❌ Every student needs a GitHub account, org membership, 2FA and email verification — 10 minutes of dead time before a 10-minute sprint.
- ❌ Rate limits, webhook latency, network dependence, GitHub Classroom being sunset.
- ❌ Teachers can't easily control per-task gate policy or run custom AI reviewers.
- Verdict: great as an optional **mirror / publish** target, too much friction as the real-time bus.

### Option C — Patch files uploaded over HTTP (Gerrit-style, no git server)
Students produce a diff, upload via CLI.
- ✅ Simple server.
- ❌ Not actually "good management of code": no branches, no history, no `git pull` to get classmates' work, and any agent that only understands git can't participate.
- Verdict: rejected.

### Option D — Self-hosted **smart-HTTP Git server** (bare repo) + **merge queue**
Students clone from the platform, work in any IDE, commit on their task branch, `git push`. The platform never lets anyone write `main`; a single serialised gate integrates.
- ✅ Git is the universal protocol; every IDE and agent supports clone/commit/push.
- ✅ Standard git semantics (rebase, branches, force-with-lease, history).
- ✅ No accounts, no third party, works on LAN, offline from the internet.
- ✅ Robust by construction: bad code lives on a branch; `main` and the live app only ever see code that passed every gate.
- ✅ One source of truth; anyone can `git pull` the integrated app.
- ⚠️ Needs auth on push → solved with per-student token inside the clone URL (Basic auth).
- ⚠️ Race conditions → solved by serialised merge queue + task claims.
- Verdict: **chosen**.

## 4. The VibeClass design

```
Student IDE/agent ──git push (token auth)──▶ branch task-<id>-<slug> in bare repo
                                                    │
                                          push detected (ref scan)
                                                    ▼
                         ┌──────────── serialised merge queue ────────────┐
                         │ 1. identity + claim still valid                │
                         │ 2. scope: every changed file matches task globs│
                         │ 3. merge cleanly onto current main (worktree)  │
                         │ 4. syntax check (node --check)                 │
                         │ 5. build (node scripts/build.mjs)              │
                         │ 6. tests (node --test)                         │
                         │ 7. AI reviewer agent (blockers only)           │
                         │ 8. push merge commit to main (fast-forward)    │
                         │ 9. deploy to new dir + health check + swap     │
                         └───────────────────────┬────────────────────────┘
                                    approve ────────┴──────── reject (main untouched)
                                       │                       │
                              live app reloads        feedback + checks to student
```

### Why each failure mode cannot break the class

| Failure | Handling |
|---|---|
| Two students push at the same instant | Both branches are accepted; the queue merges them one after another against the newest `main`. |
| Merge conflict | Detected in the queue worktree; rejected with "rebase on origin/main and push again". `main` untouched. |
| Build or test failure | Gate stops before merge; reason + output shown on the task card. |
| Student edits a file they don't own | Scope gate rejects the push (paths listed). |
| Student pushes directly to `main` | HTTP git handler refuses / restores `main`; only the queue writes `main` via the internal bare-repo path. |
| Broken deploy | Built into a fresh directory, health-checked, only then does the pointer swap; failure rolls `main` back to the previous sha. |
| Network blip / laptop dies | Last deployed build keeps serving; student re-pushes (`--force-with-lease`). |
| Late push after freeze | Queued submissions drain during the 20 s grace; stragglers are told to push next sprint. |
| Duplicate task picking | Claim is atomic under a single store lock: one student ↔ one active task. |
| AI reviewer is slow/unavailable | Deterministic gates already passed; reviewer is skipped and marked "auto-approved" — never a hang. |
| Two features render badly together | Each feature mounts inside its own error boundary in the app shell; the AI reviewer checks the suite's exports and tests. |
| Student agent touches tools/config | Repo contains only the app; no scripts/CI secrets live in the clone. |

### Why the clone URL carries the token

`http://<studentId>:<token>@<host>:<port>/git/class.git`

- Works in every git client without credential prompts, including agents that run `git push` non-interactively.
- The git HTTP handler reads the Basic-auth password, resolves the student, and knows **who** pushed **which** branch — no extra metadata needed.
- Direct push to `main` is reverted/refused, so the token can only ever create a task branch.
- Tokens are classroom-scoped (they die with the session), not real credentials.

### What a student actually types

```bash
git clone http://s1:TOKEN@HOST:4321/git/class.git class-app
cd class-app
node vibe.mjs start --task 3      # claims task, writes TASK.md, checks out task-3-...
# ... any IDE / any agent edits only the allowed files ...
node vibe.mjs submit -m "add todo widget"
```

Or with no local tooling at all: click **Get AI helper** on the task card and the platform's student sub-agent drafts the feature on their branch and runs it through the same gate.

## 5. Tasks, sprints, roles

- **Teacher (main agent)** sets the goal; the main agent decomposes it into non-overlapping tasks with explicit file globs, acceptance criteria and points.
- **Students** claim exactly one task per sprint and may only spawn **sub-agents** inside that scope. A student's push can only ever touch their task's files.
- **Sprint = 10 minutes**: `sprint → freeze (20 s grace) → review (manager agents + full test audit) → between (20 s) → next sprint`. Server clock is authoritative; every client derives its timer from `serverNow`.
- **Manager agents** run at the end of each sprint: summary, kudos, tips, and 2–4 new tasks that continue the goal without duplicating anything already merged.
- **Testing agents** run continuously (queue gates) and at freeze (full health audit on `main` + AI review summary).
- **Leaderboard** shows who picked what, live status, points and medals.

## 6. Non-negotiables enforced in code

1. `main` only changes through the merge queue.
2. A rejected push never changes what the class sees.
3. One student, one active task; one task, one owner.
4. Every student action is a branch in the shared git repo — nothing is hidden in a private database.
5. The live app is always the last build that passed every check; rollback is one click.

## 7. Git transport: smart-HTTP protocol v0 only

- The server speaks smart-HTTP through `git http-backend` CGI and pins **protocol v0**:
  the client's `Git-Protocol` header is never forwarded, every server-side git process runs
  with `protocol.version=0` (`GIT_CONFIG_COUNT/KEY_0/VALUE_0`) and `GIT_PROTOCOL=""`.
- Why: v0's ref advertisement + capability list is what every git/flavour and every Windows
  build (2.20 → 2.56) negotiates identically; v2 would require `ls-refs`/`fetch` command
  handling through the CGI path with no benefit at classroom scale (one small repo).
- Hooks are thin sh hooks that `exec` Node (`server/gate/pre-receive.mjs`):
  `main` accepts only the gate's own push (`VC_GATE_PUSH=1`, set solely by
  `server/merge-queue.js` and stripped from every HTTP push), task branches are
  `task-<id>-<slug>` and writable only by the student holding that task, and every push is
  capped at 64 changed files / 2 MB of changed content.
- Deploys: `data/live/current.json` is the single pointer; `/live/` serves `index.html`
  as `no-store` and versioned assets (`/live/<sha>/...` or `?v=<sha>`) as
  `public, max-age=31536000, immutable` with gzip + ETag; deploy health-checks the built
  output before switching the pointer and rolls main back if the deploy fails.
