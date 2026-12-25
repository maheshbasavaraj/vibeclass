# VibeClass — 100-point improvement backlog

Generated after the first verified end-to-end run (claim → implement → submit → gate → merge a5e7a43 → /live/ served). Tick items here as they land; each line is one shippable change.

## R — Server correctness & robustness (1-25)

- [x] 1. Add GET /api/tasks (state.tasks snapshot) — dashboard and external agents currently 404.
- [x] 2. Add GET /api/leaderboard sorted by points + merged count.
- [x] 3. Join: sanitize + length-cap student names (trim, strip control chars, 2-32 chars, dedupe).
- [x] 4. Join: cap total students (e.g. 80) and reject with clean 429 when full.
- [x] 5. Rate-limit join + claim + submit endpoints per IP/token (simple token bucket).
- [x] 6. Body-size + content-type guard on every POST (reject >256KB, non-JSON).
- [x] 7. Unknown /api/* route returns JSON 404 (already does) + method mismatch returns 405 JSON.
- [x] 8. Wrap every route handler in an async error trap so a throw never kills the process.
- [x] 9. State file: write atomic tmp+rename; keep last 3 backups; recover from corrupt state.json.
- [x] 10. Persist merge queue (pending jobs) to data/queue.json so restart resumes pending gates.
- [x] 11. Serialize queue drain across restarts: on boot re-enqueue pending jobs and mark running ones failed.
- [x] 12. Graceful shutdown: SIGINT/SIGTERM -> stop timers, finalize state, exit 0.
- [x] 13. Global uncaughtException / unhandledRejection handlers that log and keep serving.
- [x] 14. WS heartbeat (ping/pong every 25s) to drop dead peers; auto-free sockets on error.
- [x] 15. WS broadcast throttle/coalesce (≤10 Hz) and skip identical snapshots.
- [x] 16. /api/health detail: uptime, queue depth, live sha, sprint phase, student count, memory MB.
- [x] 17. Sprint timer: guard against double-start, clamp extend to <= 3600s, never negative remaining.
- [x] 18. Sprint end -> review always produces a reviewSummary even with no LLM (heuristic).
- [x] 19. autoNext loop: never start a new sprint when there are 0 backlog tasks and 0 students (avoid infinite churn).
- [x] 20. Task state machine: validate transitions (backlog→claimed→submitted→gating→merged|rejected) centrally.
- [x] 21. Claim race: verify single active task per student inside one mutate(); reject stale token.
- [x] 22. Release endpoint: only owner or teacher; release during any phase; log history entry.
- [x] 23. Task delete: refuse when claimed/merged; log reason.
- [x] 24. Structured request log (method, path, status, ms) to server.log, no secrets.
- [x] 25. Secret hygiene: never log tokens/PIN; redact Authorization in logs.

## G — Git & gate pipeline (26-40)

- [x] 26. Force smart-HTTP protocol v0 (done — keep) and note it in SYNC docs.
- [x] 27. Handle receive-pack failures: always respond and drain queue even when git child exits non-zero.
- [x] 28. Reject pushes to main from students (pre-receive hook) with clear message.
- [x] 29. Reject pushes to branches not matching task-<id>-<slug> for that student's claimed task.
- [x] 30. Enforce max commit size (files <= 64, total <= 2MB) in the pre-receive hook.
- [x] 31. Gate scope check: normalize paths, block path traversal and dotfiles (.git, .env).
- [x] 32. Gate build/test timeout per step (30s) and kill runaway child processes.
- [x] 33. Gate: verify worktree base == current main before merge; rebase or reject with clear reason.
- [x] 34. Gate: run on fresh worktree (already) + remove worktree on all exit paths.
- [x] 35. Reviewer: heuristic fallback summary (changed files, tests ok) when LLM disabled.
- [x] 36. Reviewer LLM prompt: include task acceptance criteria and diff stat, cap prompt to 12k chars.
- [x] 37. LLM provider chain: try fast tier -> main tier -> hermes CLI -> heuristic, record which was used.
- [x] 38. Deploy: health-check new dist (index.html+manifest.js+feature files) before switching pointer (done — verify).
- [x] 39. Deploy rollback on health failure + expose /api/live/history.
- [x] 40. Queue fairness: FIFO with per-student one at a time; dedupe repeated submissions of same sha.

## S — Sprint + manager review (41-48)

- [x] 41. Manager review: generate 2-3 new tasks per sprint from remaining goal + merged features, avoid duplicates.
- [x] 42. Manager review: carry over rejected tasks to backlog with reason.
- [x] 43. Sprint phase transitions emit fun system toasts (freeze, review, break, go) + sound cue names.
- [x] 44. Review summary persisted in state.session.lastReview for dashboard recap panel.
- [x] 45. Sprint recap: per-sprint merged count, points awarded, top student.
- [x] 46. Pause/resume adjusts endsAt correctly; extend adds to endsAt.
- [x] 47. Break phase optional; breakSec=0 skips straight to next sprint.
- [x] 48. Sprint number increments only on real start; reset clears everything cleanly.

## D — Dashboard & fun UX (49-65)

- [x] 49. Implement web/app.js: connect /api/state + WS, render everything in index.html.
- [x] 50. Implement web/style.css: full dark arcade theme matching index.html classes.
- [x] 51. Join overlay: name form, POST /api/join, show clone command + copy button.
- [x] 52. Student view: my task card, claim/release buttons, TASK brief modal, submit instructions.
- [x] 53. Task board columns (backlog/claimed/submitted/gating/merged/rejected) with points + owner chips.
- [x] 54. Leaderboard with rank, points, merged count, active task, you-highlight.
- [x] 55. Live preview iframe with sha badge, reload on merge, open-in-tab.
- [x] 56. Activity feed (last 40 events) with levels/time.
- [x] 57. Sprint ring timer driven by serverNow offset, phase colors.
- [x] 58. Toasts for WS toast events + sound blips + confetti on merge.
- [x] 59. Teacher control deck: PIN modal, goal decompose, manual task add, start/pause/resume/extend/end/review/rollback/reset.
- [x] 60. Teacher: config duration/aiReview/autoNext; students list with kick.
- [x] 61. Command modal with per-task git/vibe instructions + copy-all.
- [x] 62. Reconnect banner + full state refetch after WS reconnect.
- [x] 63. Accessibility: aria-live on toasts, focus trap modals, prefers-reduced-motion disables confetti.
- [x] 64. Sound toggle persisted in localStorage.
- [x] 65. Responsive layout for projector 1280px+ and laptop 1024px.

## C — Student CLI + template (66-78)

- [ ] 66. Add template/AGENTS.md (currently referenced by TASK.md but missing). **BLOCKED**: write to any `AGENTS.md` is refused by the Hermes protected-file guard — content is staged at `docs/TEMPLATE_AGENTS.md`; create with `cp docs/TEMPLATE_AGENTS.md template/AGENTS.md` and tick this.
- [x] 67. vibe.mjs: `whoami` command (student id, points, active task).
- [x] 68. vibe.mjs: `release` command to give back the claimed task.
- [x] 69. vibe.mjs: `submit --dry-run` runs build+tests+scope locally before push.
- [x] 70. vibe.mjs: `submit` auto-runs build? No — warn if dist stale; run build+tests first.
- [x] 71. vibe.mjs: local scope pre-check against task.allowedFiles before committing.
- [x] 72. vibe.mjs: `status --json` machine-readable for agents.
- [x] 73. vibe.mjs: never call git without credential.helper= (done — keep).
- [x] 74. template main.js: per-feature error boundary (try/catch mount) so one broken feature never blanks app.
- [x] 75. template main.js: feature registry from manifest, deterministic order, mount/cleanup contract.
- [x] 76. template build: minify not needed; add sourcemap-free banner + manifest.json (done — verify).
- [x] 77. template test: add smoke test that manifest loads and each feature exports id/title/mount.
- [x] 78. template: .gitignore dist/ (students shouldn't commit build output).

## O — Ops, docs, security (79-88)

- [x] 79. README.md: what it is, quickstart, architecture diagram, roles, links to docs.
- [x] 80. docs/QUICKSTART.md: teacher 5-minute setup + student 60-second start.
- [x] 81. docs/API.md: every endpoint with auth + sample curl.
- [x] 82. docs/SECURITY.md: tokens, PIN, LAN exposure, what is NOT protected.
- [x] 83. package.json scripts: start, dev, test, test:e2e, reset-demo.
- [x] 84. Add npm test script that runs node --test test/.
- [x] 85. test/e2e.test.mjs: full flow claim→push→gate→deploy→live (self-contained, temp data dir).
- [x] 86. test/git-server.test.mjs: auth 401, clone, push, bad token.
- [x] 87. TEACHER_PIN: generate random PIN on first run and print once (env override respected).
- [x] 88. Add .env.example with PORT, TEACHER_PIN, LLM_* vars.

## P — Performance (second loop) (89-100)

- [x] 89. gzip static assets in web/ and /live/ (small, zero-dep zlib).
- [x] 90. ETag + Cache-Control immutable for hashed /live/<sha>/ assets, no-store for index.html.
- [x] 91. /live/ serve via current.json cached in memory, fs.stat cache.
- [x] 92. WS: send compact state diff? No — keep snapshot but strip history from tasks in broadcast.
- [x] 93. Throttle broadcastState to max 10/s with trailing flush.
- [x] 94. Cache publicSnapshot serialization per mutate version (dirty flag).
- [x] 95. Avoid re-reading state.json per request — keep in-memory with version counter.
- [x] 96. Queue: parallelize syntax check per file (Promise.all).
- [x] 97. Sandbox: reuse worktree dirs, git gc periodically on class.git.
- [x] 98. Deploy: keep only last 10 live dirs, prune older asynchronously.
- [x] 99. Activity list capped 300 (done) — cap tasks.history per task to 50.
- [x] 100. Startup: lazy-load agents modules; measure & log boot times per init step.

## Wave 2 — Web dashboard (101-108)

- [x] 101. Deploy History panel fed by `GET /api/live/history` (commit, relative time, task title, LIVE tag) with a teacher-only "↩ Roll back" per older entry (`POST /api/teacher/rollback`).
- [x] 102. Header "Roll back last deploy" is history-aware — target comes from the real deploy history, not only merged-task derivation.
- [x] 103. Rejected task cards show the failure inline: reason, `attempt · sha · age`, per-check name + ms + detail text, blocker issues with file, reviewer summary.
- [x] 104. "📋 Copy feedback" button on my rejected task copies a paste-ready brief (task, branch, attempt/sha, reason, pass/FAIL checks, issues, fix command).
- [x] 105. Sprint countdown warnings: toast at ≤60s and toast + emoji burst at ≤30s, re-armed on resume/extend/new sprint.
- [x] 106. Keyboard shortcuts (`?`, `m`, `t`, `j`, `l`, `r`, `Esc`) plus a "⌨" help modal; inert while typing or when a dialog is open.
- [x] 107. Personal merge celebration: when my task flips to merged while watching, tailored toast with points + confetti/merge blip (once per task).
- [x] 108. Wave-2 CSS uses theme tokens only, is reduced-motion safe, and stays overflow-free at 1100px and 1440px.

## Wave 2 — Server core & gamification (109-117)

- [x] 109. Per-student achievement badges (`first_merge`, `hat_trick`, `centurion`, `speed_demon`, `clean_gate`, `bounce_back`, `streak`, `helper_squad`) evaluated in `mutate()`, stored on the student, activity-logged and toasted.
- [x] 110. Snapshot additions are additive only: `students[].badges/badgeCount`, `leaderboard[].badges/badgeCount`, `badgeCatalog`, `kudos` (secrets still stripped).
- [x] 111. `GET /api/me` returns earned badges, the catalog and `badgeProgress` (nearest unearned badges with current/target).
- [x] 112. `GET /api/students/:id` profile: rank, badges + progress, merged tasks (sha, attempt, claim→merge ms), active task, kudos (404 unknown, 405 wrong method).
- [x] 113. `GET /api/teacher/queue`: pending/running gate jobs with position, sha, branch, task, student, waitMs plus in-flight submitted/gating tasks.
- [x] 114. `POST /api/teacher/students/:id/kudos`: shout-out with optional bonus points clamped 0–50 → `state.kudos`, activity, toast.
- [x] 115. Sprint review recap carries a podium (top 3), merge timings/attempts, a heuristic kudos fallback and awards a once-per-sprint `sprint_mvp` badge.
- [x] 116. State load, snapshot, `makeTask` and `addActivity` clamp/validate every field (points, strings, enums, unknown owners released to backlog, shapes).
- [x] 117. `resetSession()` clears badges and kudos, and the WS state signature includes `kudos` so kudos-only changes broadcast.

## Wave 2 — Gate / git / deploy (118-123)

- [x] 118. Shared child-process registry (`server/gate/proc-registry.js`) — timeouts and server exit kill the whole process tree instead of leaking git/node children.
- [x] 119. Absolute gate deadline (`VC_GATE_DEADLINE_MS`, default 150s) clamping every step timeout and rejecting overruns with a one-line reason.
- [x] 120. Retry unexpected gate-job errors with exponential backoff (300/600/1200ms, max 3) and reject the submission after the last attempt instead of leaving it stuck in `gating`.
- [x] 121. Post-switch live HTTP verification: fetch `/live/index.html`, `/live/manifest.js` and a versioned feature asset through the server and byte-compare; restore pointer/history and delete the dir on mismatch.
- [x] 122. Gate diff processing capped by keeping the head: `git diff` killed at 40k chars, at most 20k chars returned with a truncation marker.
- [x] 123. Every gate rejection reason is a single clean line naming the failing check, and submissions record `failedCheck` + total `gateMs` alongside per-step `checks[].ms`.

## Wave 2 — Student CLI, template, tests, docs (124-136)

- [x] 124. `vibe.mjs tasks [--all] [--json]` board view (phase, id, title, points, difficulty, branch, `yours`).
- [x] 125. `vibe.mjs history [--limit N] [--json]` latest gate result per task (attempt, sha, verdict, reason, failed checks, hints, checks) + active-task timeline.
- [x] 126. Rejected `vibe.mjs status` prints a "What to do next" block mapping each failed check to a fix hint with the exact local command; `--json` carries `failedChecks` + `hints`.
- [x] 127. `vibe.mjs submit --json` emits one machine-readable object (scope/build/tests, commit/push, hints); CLI errors are `{ ok:false, error, hint }` with exit 1.
- [x] 128. `vibe.mjs help <command>` renders a page per command (usage, options, JSON shape, exit codes); unknown command lists valid names and exits 1.
- [x] 129. `vibe.mjs release [--task <id>] --json` returns `{ ok, taskId, status:'backlog', released, base }`.
- [x] 130. Generated `TASK.md` includes a `## Never edit` protected list, allowed-file globs as backticked entries, trimmed acceptance checklist and scope-rule paragraph.
- [x] 131. 16 new edge-case unit tests (parseRemoteUrl colons/percent-encoding/https, globMatch `**`/`?`/metacharacters, scopeViolations, payload shapes, hint mapping, help coverage).
- [x] 132. `formatAgo` no longer renders "ago" for `null` / `''` timestamps.
- [x] 133. End-to-end teacher review flow test (`test/review.test.mjs`): merge → end sprint → freeze grace → health audit → review recap + MVP badge → phase `between` → sprint 2.
- [x] 134. Docs↔CLI drift guard (`test/docs.test.mjs`) fails if QUICKSTART stops documenting any command/flags or rejection hints.
- [x] 135. `docs/QUICKSTART.md` updated for the new commands/flags (`tasks`, `history`, `help <cmd>`, `--json`, `--dry-run`, rejection hints, troubleshooting rows).
- [x] 136. Test helper hardening: `Connection: close` removes the keep-alive ECONNRESET flake; spawned servers are unref'd + killed by an exit hook so `node --test test/` exits cleanly (~96s, 9/9).

## Wave 3 — Audit pass after #136 (137-146)

- [x] 137. Join name dedupe can collide at the 32-char cap (`"<32-char name> 2"` gets sliced back to the same name): `uniqueStudentName()` reserves suffix room, loops until free, exported + unit-tested. (done: server/auth.js, test/wave3.test.mjs)
- [x] 138. Teacher WebSocket token is compared with `===` in `events.resolveRole`: compare via timing-safe `isTeacherToken()` from `auth.js`. (done: server/auth.js, server/events.js, test/wave3.test.mjs)
- [x] 139. `GET /api/health` reports LLM tier availability (`disabled/main/fast` from config, no probe), `stateVersion`, limits (`maxStudents`, body KB) and node version so ops can tell heuristic-only mode apart. (done: server/routes.js, docs/API.md, test/wave3.test.mjs)
- [x] 140. `GET /api/tasks` accepts `?status=<enum>` and `?owner=<studentId|name>` filters (validated, 400 on unknown status) and returns `total` + applied `filters`. (done: server/routes.js, docs/API.md, test/wave3.test.mjs)
- [x] 141. `GET /api/teacher/export` (teacher-only): JSON or `?format=csv` results export — per-student points, merged tasks/points, badges, kudos, active task — for grading; never includes tokens. (done: server/routes.js, docs/API.md, test/wave3.test.mjs)
- [x] 142. Docs drift guard: `docs/API.md` covers every route in `API_ROUTE_TABLE` (incl. `/api/students/:id`, `/api/live/history`, `/api/teacher/queue`, kudos, export) and `test/docs.test.mjs` fails when a route is undocumented. (done: test/docs.test.mjs)
- [x] 143. Task board filter box: search tasks by title/owner/status and reclaim vertical space when filtering; persists while typing (no re-render stomping the input). (done: web/index.html, web/app.js, web/style.css — verified in a real browser on a temp server)
- [x] 144. Prune stale `data/work/helper-*` / `seed-*` worktree dirs older than 1h on boot (crashed helper runs currently leak them); exported `pruneStaleWorkDirs()` + unit test. (done: server/state.js, test/wave4.test.mjs)
- [x] 145. Tie-aware competition ranks: snapshot leaderboard rows carry `rank` (equal points+completed share a rank), `/api/leaderboard` and the dashboard use it instead of array index. (done: server/state.js, server/routes.js, web/app.js, test/wave4.test.mjs)
- [x] 146. `vibe.mjs brief --json` emits the parsed TASK.md block as machine-readable JSON (task id, title, branch, allowed files, acceptance, workflow lines) for agents. (done: template/vibe.mjs, docs/QUICKSTART.md, test/wave4.test.mjs)

## Wave 4 — Audit pass after #146 (147-156)

- [x] 147. Teacher force-release (`POST /api/teacher/tasks/:id/release`) refuses while the task is `submitted`/`gating` (409) — releasing mid-gate could merge + deploy to main while the task state is reset to backlog. (done: server/routes.js, docs/API.md, test/wave5.test.mjs)
- [x] 148. Teacher kick (`POST /api/teacher/students/:id/kick`) refuses while the student has a task `submitted`/`gating` (409 naming the task) — same gate-vs-state divergence as #147. (done: server/routes.js, docs/API.md, test/wave5.test.mjs)
- [x] 149. Push outside a running sprint records the rejected submission but keeps the task `claimed` (no stuck `rejected` state in lobby/between/review where no freeze-end cleanup runs). (done: server/routes.js, test/wave5.test.mjs)
- [x] 150. `POST /api/teacher/sprint/{pause,resume,extend}` run inside `mutate()` (serialized + persisted) and report truthfully: 409 + reason when nothing applies, `{paused,phase,remainingMs}` / `{resumed,phase,endsAt}` / `{extended,addedSec,phase}` on success. (done: server/sprints.js, server/routes.js, docs/API.md, test/wave5.test.mjs)
- [x] 151. 5xx errors are answered with generic `Internal server error` and logged via `logEvent('error', 'request_failed …')` (no internal paths/messages leaked to HTTP clients); 4xx messages preserved. (done: server/routes.js `apiErrorHandler`, test/wave5.test.mjs)
- [x] 152. `OPTIONS` on a known API route answers `204` with the `Allow` header instead of `405` (the 405 `Allow` already advertises OPTIONS). (done: server/routes.js, test/wave6.test.mjs)
- [x] 153. `deploy.rollback()` runs the same dist health check as `deploy()` (index.html + manifest.js + feature files) before switching the pointer, and leaves the pointer untouched on failure. (done: server/deploy.js, test/wave6.test.mjs)
- [x] 154. `.env.example` documents `VC_GATE_DEADLINE_MS`, `VC_GATE_MAX_ATTEMPTS`, `VC_GATE_RETRY_BASE_MS` and the `VIBECLASS_DATA_DIR` alias. (done: .env.example, test/wave6.test.mjs)
- [x] 155. `spawn-helper` keeps `helperLastRun` entries forever — prune entries older than the cooldown so long sessions don't retain every student id forever. (done: server/ratelimit.js `pruneExpired`, server/routes.js, test/wave6.test.mjs)
- [x] 156. Logger rotation: when `data/server.log` reaches the 5MB cap, rotate it to `server.log.1` and start a fresh file instead of silently dropping all further log lines. (done: server/logger.js, test/wave6.test.mjs)

## Wave 5 — Audit pass after #156 (157-166)

- [x] 157. Student ids are recycled after a kick: `createStudent` derived `nextId` from the max existing student id, so a new joiner could inherit the kicked student's id — and with it their merged-task attribution on `/api/students/:id` and the grading export. Persist a monotonic `counters.student`, migrate it from existing ids on load, and keep it across `resetSession`. (done: server/auth.js, server/state.js, server/sprints.js, test/wave7.test.mjs)
- [x] 158. `POST /api/teacher/sprint/end` returned `{ ok:true }` in every phase and mutated nothing outside `sprint`; it now returns `409` naming the current phase when no sprint is running (consistent with pause/resume/extend, #150). (done: server/sprints.js, server/routes.js, docs/API.md, test/wave7.test.mjs)
- [x] 159. Teacher kick left the kicked student's dashboard WebSocket open: the socket kept its student role, still counted as `online`, and kept receiving toasts/state. `events.evictStudent(id)` closes those sockets (code 4001) and the kick response reports `{ ok:true, evicted }`. (done: server/events.js, server/routes.js, docs/API.md, test/wave7.test.mjs)
- [x] 160. `notifyBranchPush` deduped on sha alone, so a second student (or another branch) pushing the identical commit was silently dropped; the dedupe key is now `studentId|branch|sha`. (done: server/git-server.js, test/wave7.test.mjs)
- [x] 161. `deploy.rollback(sha)` accepted a full history sha with arbitrary trailing junk (`key.startsWith(e.sha)`) and picked the first of several prefix matches; now exact sha wins, otherwise only an unambiguous prefix matches (`ambiguous sha prefix` otherwise). (done: server/deploy.js, test/wave7.test.mjs)
- [x] 162. `onFreezeEnd` runs `runHealthAudit()` on the shared queue worktree even when `drain()` timed out with a gate job still running — `ensureQueueWorktree` can reset files under that job. Skip the audit (record `health: { ok:null, skipped:true }`) while a gate job is in flight or the drain timed out. (done: server/merge-queue.js `isGateBusy()`, server/sprints.js `drainGateQueue()`, test/wave8.test.mjs)
- [x] 163. `spawn-helper` cooldown is only cleared when the helper *throws*; a 422/502 validation response still leaves the 90s cooldown set, locking out a student whose helper produced nothing usable. Release the cooldown on those responses too. (done: server/routes.js `helperOk`/`finally`, docs/API.md, test/wave8.test.mjs)
- [x] 164. `deploy()` catch path only removes the new dist dir when `index.html` is missing, so a partial dir that does contain `index.html` stays on disk after a failed deploy; remove it unless it is the current pointer target or listed in history. (done: server/deploy.js, test/wave8.test.mjs)
- [x] 165. `POST /api/teacher/review` can be triggered repeatedly at any time; each call re-runs the manager review and appends activity. Add a short cooldown (409 with retry-after) or return the cached last review while one just finished. (done: server/sprints.js `triggerManagerReview`/`REVIEW_COOLDOWN_MS`, server/routes.js 409 + `Retry-After`, docs/API.md, test/wave8.test.mjs)
- [x] 166. `logger.js` sets `fileDisabled = true` permanently on any synchronous write error (e.g. a transient Windows lock); retry file logging on the next line, warning once on stderr instead of going silent for the rest of the process. (done: server/logger.js `warnFileError` on sync + async write errors, test/wave8.test.mjs)

## Wave 6 — Audit pass after #166 (167-176)

- [x] 167. `onFreezeEnd` still runs the straggler cleanup (`submitted`/`gating` tasks with no verdict → `backlog` + `verdict:'rejected'`) when `drainGateQueue()` timed out — a gate job that is still running then finishes and marks the same task `merged`, so task state and deploy history diverge. Skip the straggler mutate when the queue is busy (or only touch tasks with no job in the queue). (done: server/sprints.js `applyFreezeCleanup(state, drainInfo)` only drops stragglers when `drained`, test/wave9.test.mjs)
- [x] 168. `notifyBranchPush` records the `studentId|branch|sha` dedupe key *before* calling the submission handler; when the handler throws the key stays for 120 s, so a resend of that same push is silently dropped instead of retried. Delete the key when the handler fails. (done: server/git-server.js catch deletes `pushKey`, test/wave9.test.mjs)
- [x] 169. Atomic writers leak `*.tmp` files when the final rename fails (e.g. `state.json` locked by a backup tool): `deploy.writeJsonAtomic` leaves `current.json.<pid>.<ts>.tmp` / `history.json...tmp`, and `state.persist()` leaves `state.json.<pid>.<hex>.tmp` — nothing ever removes them. Remove the tmp file in a catch and rethrow. (done: server/deploy.js `writeJsonAtomic`, server/state.js `persist`, test/wave9.test.mjs)
- [x] 170. `POST /api/teacher/rollback` answers HTTP 200 with `{ ok:false, error }` for every failure (`no deploy found`, `ambiguous sha prefix`, `live verification failed`), so scripts/curl cannot branch on status; the dashboard already checks `res.ok`. Return 404 for an unknown deploy and 409 for the ambiguous / verification failures, keeping the body shape. (done: server/deploy.js `code` field, server/routes.js 404/409, docs/API.md, test/wave9.test.mjs)
- [x] 171. `createStudent` picks `PALETTE[existing.length % PALETTE.length]`, so after a kick the next joiner reuses the color of a student still in the session (the comment claims "first palette color not already in heavy use"). Choose the first palette color not used by any current student, falling back to modulo. (done: server/auth.js, test/wave9.test.mjs)
- [x] 172. Kick's fallback path force-sets `task.status='backlog'; task.claimedBy=null` when `transitionTask` refuses, but leaves `task.submission` (`sha`, `verdict`, `reason`) and its history intact — the next claimer can then be judged against the previous student's submission. Clear `submission` (and record a history entry) whenever a task goes back to `backlog` by kick/release. (done: server/routes.js kick+release clear submission, test/wave10.test.mjs)
- [x] 173. `GET /api/tasks?owner=<name>` resolves names against *current* students only, so the merged tasks of a kicked student cannot be filtered by name any more (only by id, and the dashboard no longer shows that id). Resolve the owner against task `claimedBy` + history names too, or document id-only for departed students. (done: server/routes.js owner filter + task history, test/wave10.test.mjs)
- [x] 174. `clientIp()` ignores `X-Forwarded-For`, so behind the reverse proxy (Render/nginx) every student shares one `tlogin:`/`join:` rate-limit bucket and the teacher gets `429` after a handful of logins. Honour the left-most `X-Forwarded-For` entry only when `TRUST_PROXY=1` is set (keep the socket address otherwise — XFF is client-spoofable). (done: server/config.js `trustProxy`, server/routes.js clientIp, .env.example, docs/API.md, test/wave10.test.mjs)
- [x] 175. The dashboard's health panel renders nothing when the audit record is `{ ok:null, skipped:true }` (item 162) — a skipped audit looks identical to a healthy one. Show "health audit skipped (gate busy)" from the `health.skipped`/`reason` fields in `auditLines()`. (done: web/app.js auditLines, test/wave10.test.mjs)
- [x] 176. `runTests()` in the gate falls back to bare `node --test` when `collectTestFiles()` finds no test files, which walks `node_modules/` and can blow the 30 s step timeout on a student repo with no tests. Treat "no test files" as `{ ok:true, out:'no tests found' }` instead of discovering files at random. (done: server/sandbox.js runTests, test/wave10.test.mjs)

## Wave 7 — Audit pass after #176 (177-186)

- [x] 177. `logEvent(level, msg, details)` silently dropped the structured details object that ~13 call sites (git-server, merge-queue) pass as a 3rd arg — auth failures, gate errors and shas never reached the log. Serialise the details (JSON, newline-stripped, 900-char cap) into the line, and run the whole line through `redactSecrets` (incl. a JSON-shape rule for `"token":"…"`), which previously covered only the message. (done: server/logger.js `logEvent`/`redactSecrets`, test/wave11.test.mjs)
- [x] 178. `applyFreezeCleanup()` returned carried-over/rejected tasks to `backlog` without clearing `task.submission` — the next claimer inherited the previous student's sha/verdict/attempt count (same class as #172, missed in sprints.js). Clear `submission` in both branches; the turn-in stays recorded in `task.history`. (done: server/sprints.js `applyFreezeCleanup`, test/wave9.test.mjs + test/wave11.test.mjs)
- [x] 179. `persistQueue()` left `queue.json.<pid>.tmp` behind when the write or rename failed. Remove the tmp file in the catch and rethrow nothing (log + continue); exported for the unit test. (done: server/merge-queue.js `persistQueue`, test/wave11.test.mjs)
- [x] 180. The dashboard health badge read `error` for a `{ ok:null, skipped:true }` audit record (item 162) — `auditLines()` was fixed in #175 but the badge was not. Render `skipped` (warn style) from `hdata.skipped`. (done: web/app.js `renderHealth`, test/wave11.test.mjs)
- [x] 181. `scopeViolations()` in `template/vibe.mjs` lacked the gate's `hasDotSegment` / `.env*` / `.pem|.key|.p12|.pfx` bans (server `merge-queue.js` `isForbidden`), so `vibe submit --dry-run` passed dotfiles and key files the gate would reject later. Mirror both checks in `isForbiddenPath()`. (done: template/vibe.mjs `hasDotSegment`/`isForbiddenPath`, test/wave11.test.mjs)
- [x] 182. `server/gate/static.js` `loadCached()`: a cached file that grows past `MAX_ENTRY_BYTES` (or whose mtime changes while non-cacheable) leaves the OLD entry in `fileCache` while `cacheBytes` still counts it — the entry is never served (stat mismatch) but is re-read and re-gzipped on every request and inflates the budget until LRU eviction. `fileCache.delete(abs)` + subtract its bytes when the fresh entry is not cacheable. (done: server/gate/static.js `loadCached`/`staticCacheBytes`, test/wave12.test.mjs)
- [x] 183. `server/deploy.js` `matchesLiveSha()` accepts any 4-char prefix (`v.length < 4`) and `v.startsWith(liveSha)` (a segment longer than the sha), so `/live/ab12/…` or `/live/<sha>junk/…` gets `Cache-Control: immutable` and is treated as a versioned asset path; require exact equality or an unambiguous prefix of at least 8 chars of the live sha. (done: server/deploy.js `shaMatchesLive`, test/wave12.test.mjs)
- [x] 184. `web/app.js` `api()` calls `teacherExpired()` on ANY 401 when a teacher token is attached, so a student-token 401 (stale `me.token`, e.g. kicked student) wipes the teacher session, closes the panel and opens the PIN modal. Only treat the 401 as a teacher expiry when the request carried no student token or the response says the teacher token is invalid. (done: web/app.js `api`, test/wave12.test.mjs)
- [x] 185. `server/reset-demo.js` only removes the exact names in `targets` plus `state.json.*`; rotated logs (`server.log.1`), `queue.json.<pid>.tmp`, and other `*.tmp`/`*.bak` files in data/ survive a reset. Extend the `present` filter to `queue.json.`/`server.log.` prefixed leftovers and `*.tmp`. (done: server/reset-demo.js `present` filter, test/wave12.test.mjs)
- [x] 186. `server/merge-queue.js` `readQueueFile()` swallows every error and returns `[]`, so a corrupt/unreadable `queue.json` silently drops all pending gate jobs at boot with no log line. Log a warn (`queue_read_failed`, with the error) when the file exists but cannot be parsed (keep returning `[]`, and keep quiet when the file is simply absent). (done: server/merge-queue.js `readQueueFile`, test/wave12.test.mjs)

## Wave 8 — Audit pass after #186 (187-196)

- [x] 187. `server/deploy.js` `serveLive()` checked the deploy pointer before the HTTP method, so a `POST`/`PUT` to `/live/...` answered `200` with the "not deployed yet" fallback HTML instead of `405`. Move the method check (with `Allow: GET, HEAD`) ahead of the fallback. (done: server/deploy.js `serveLive`, test/wave13.test.mjs)
- [x] 188. `server/state.js` `sanitizeState()` releases a task whose `claimedBy` student no longer exists (`status → backlog`, owner cleared) but kept `task.submission` — the next claimer inherited the gone student's sha/verdict/attempt (same class as #172/#178, in the load-time sanitiser). Clear `submission` and record a `released` history entry. (done: server/state.js `sanitizeState`, test/wave13.test.mjs)
- [x] 189. `server/routes.js` `csvCell()` only did RFC-4180 quoting, so a student name or kudos reason starting with `=`, `+`, `-`, `@`, tab or CR was exported as a live spreadsheet formula (CSV injection) in `/api/teacher/export?format=csv`. Prefix such cells with `'`. (done: server/routes.js `csvCell`, test/wave13.test.mjs)
- [x] 190. A crash/restart while `sprint.phase === 'review'` left the class stuck: `tick()` ignores `review`, `startSprint()` answers `409 Manager review is in progress`, and the in-process review promise is gone. `initSprints()` now recovers a persisted `review` phase to `between` (break timer when `autoNext`, activity entry) via exported `recoverInterruptedReview()`. (done: server/sprints.js `recoverInterruptedReview`/`initSprints`, test/wave13.test.mjs)
- [x] 191. `server/sprints.js` `computeSprintRecap()` numbered podium entries `1,2,3` by array index, so two students tied on points+tasks showed as 1 and 2 (the leaderboard uses competition ranks from #145). Share the rank for ties (`1,1,3`) and export the function for tests. (done: server/sprints.js `computeSprintRecap`, test/wave13.test.mjs)
- [x] 192. `server/agents/llm.js` `runHermesArgv()` resolves `{ found:false }` on its timeout without killing the spawned `hermes --version` child, leaving an orphan process behind on a hung CLI probe (unlike `runHermes()`, which kills on timeout). (done: server/agents/llm.js `runHermesArgv` timeout kill, test/wave14.test.mjs)
- [x] 193. `server/routes.js` the API 405 fallback builds `Allow` from `API_ROUTES` only, so `GET` routes advertise `GET, OPTIONS` although Express answers `HEAD` too — add `HEAD` whenever `GET` is allowed. (done: server/routes.js API 405 fallback, test/wave14.test.mjs)
- [x] 194. `server/sandbox.js` `maybeRunGc()` initialises `gcLastAt = 0`, so `now - gcLastAt < minIntervalMs` is false at boot and gc runs on the very first gate job regardless of `minJobs` — seed the timestamp at module load so `minJobs` is honoured for a fresh process. (done: server/sandbox.js `gcLastAt` seed, test/wave14.test.mjs)
- [x] 195. `server/auth.js` `sanitizeName()` does not Unicode-normalise, so `José` (NFC) and `Jose´` (NFD combining accent) pass as different names for the same student, splitting leaderboard/owner lookup rows — normalise to NFC before the length cap. (done: server/auth.js `sanitizeName` `.normalize('NFC')`, test/wave14.test.mjs)
- [x] 196. `server/gate/static.js` `acceptsGzip()` matches `/\bgzip\b/` regardless of `q=`, so `Accept-Encoding: gzip;q=0` (explicitly not acceptable) still gets a gzipped body and an ETag the client cannot verify — respect `q=0`. (done: server/gate/static.js `acceptsGzip` q-value parser, test/wave14.test.mjs)

## Wave 9 — Audit pass after #196 (197-206)

- [x] 197. `server/events.js` builds the `WebSocketServer` without `maxPayload` (ws default 100 MiB), so a client can make the server buffer a giant frame in memory before the 4096-char check in `handleConnection` — set `maxPayload: 64 * 1024` so oversized frames are rejected with close code 1009.
- [x] 198. `server/git-server.js` `handleGit()` spawns `git http-backend` with a 120 s timeout but never reacts to the client going away: if the browser/git aborts mid-request the child keeps running and buffering up to 64 MB until the timeout — kill the child (and unregister it) when `res` closes before a response was sent.
- [x] 199. `server/git-server.js` `handleGit()` silently drops `child.stdout` chunks once 64 MB is reached and then still parses the truncated CGI output and answers `200`, handing the git client a corrupt pack — kill the child and answer `502` when the cap is exceeded.
- [x] 200. `server/git-server.js` `handleGit()` answers `405 Method not allowed` for non-GET/POST methods with no `Allow` header (unlike the API 405 fixed in #193) — set `Allow: GET, POST`.
- [x] 201. `server/gate/pre-receive.mjs` `totalBytes()` returns `0` when `git ls-tree -r -l` fails, so a push whose size cannot be computed silently bypasses the 2 MB per-push cap — fail closed with a clear rejection message instead of returning 0.
- [x] 202. `server/deploy.js` `readJson()` swallows every parse/read error and returns the fallback, so a corrupt `current.json`/`history.json` makes `/live/` quietly show "Not deployed yet" with no server-side clue — log a warn (`deploy_read_failed`, path + error) when the file exists but cannot be parsed.
- [x] 203. `server/logger.js` `appendLine()` checks the size on every line and, once `server.log` reaches the 5 MB cap, retries `rmSync` + `renameSync` on every single append when rotation fails (e.g. Windows file lock) — after a failed rotation, skip further rotation attempts for 60 s instead of paying two sync fs calls per line.
- [x] 204. `server/routes.js` `requestHost()` interpolates the raw `Host` header into the returned `cloneUrl` / `cloneCommand` / `webUrl`, so a malformed or hostile `Host` (spaces, quotes, CR/LF, slashes) ends up in the copy-paste clone command — validate `host[:port]` and fall back to `localhost:<port>` when it does not match.
- [x] 205. `server/sandbox.js` `syntaxCheck()` runs `node --check` for every changed JS file through `Promise.all`, spawning one process per file with no concurrency cap (a 200-file diff spawns 200 node processes at once) — cap the pool (e.g. 4 at a time).
- [x] 206. `web/app.js` `api()` calls `fetch` with no timeout, so a half-open connection leaves the login button/spinner waiting forever with no error — add an `AbortController` timeout (default 20 s, overridable via `opts.timeoutMs`) and throw a clear "Request timed out" error.
- [x] 207. `server/gate/static.js` `serveFile()` only answers `304 Not Modified` for `GET`, so a conditional `HEAD` (`If-None-Match`) gets `200` with a `Content-Length` while `GET` gets `304` — RFC 9110 says HEAD is GET without a body; let HEAD revalidate to `304` too.
- [x] 208. `server/auth.js` `sanitizeName()` caps with `.slice(0, 32)` on UTF-16 units, so a 32-unit name ending in an emoji is cut mid surrogate pair and the stored name ends in a lone high surrogate (renders as a replacement glyph, messy JSON) — drop the orphaned half.
- [x] 209. `server/deploy.js` `readPointer()` treats *any* `statSync` error as "nothing deployed" and caches `null` for the TTL, so a transient `EBUSY`/`EACCES` (backup tool holding `current.json` on Windows) blanks `/live/` to the fallback page with no log — keep the last cached pointer on non-ENOENT errors and warn once (`deploy_stat_failed`).
- [x] 210. `server/events.js` `broadcast()` sends to every OPEN socket with no backpressure check: a frozen tab (lid closed, paused debugger) stops reading and ws buffers snapshot after snapshot at up to 10 Hz until memory runs out — skip sockets past 1 MiB `bufferedAmount` and terminate those past 8 MiB.
- [x] 211. `server/routes.js` SPA fallback serves `index.html` with `200` for *any* unknown path, so a missing asset like `/main.jss` comes back as HTML and the browser fails with "Unexpected token '<'" — answer `404` for extension-bearing paths that are not `.html`.
- [x] 212. `server/events.js` `closeWs()` leaves `lastStateSig` / `lastFlushAt` set from the previous instance, so after a re-attach the first `broadcastState()` for an unchanged snapshot is suppressed and the first flush is throttled by the stale timestamp — reset both.
- [x] 213. `server/state.js` `readStateFile()` maps every non-ENOENT read error to `null`, which `initStore()` interprets as *corrupt*: a transient `EBUSY`/`EACCES` at boot renames a healthy `state.json` to `state.json.bad.<ts>` and silently restores an **older** backup — log the read error and fail/retry instead of quarantining a file it could not read.
- [x] 214. `server/logger.js` `pendingWrites` is an unbounded `Set`: when file writes stall (disk full, locked file) every log line adds a promise that never settles, so memory grows for as long as the stall lasts — cap the in-flight appends and drop-with-one-warning beyond the cap.
- [x] 215. `server/auth.js` `uniqueStudentName()` gives up after 9998 numbered attempts and returns the colliding `base` name, producing two students with the same display name in the roster/leaderboard — fall back to a random-tagged name that is checked against the taken set.
- [x] 216. `server/routes.js` the `/live` mount swallows every `serveLive` failure with `.catch(() => 404 "Live preview is not available yet")`: a broken `deploy.js` import or a throw inside `serveLive` leaves no server-side clue (same class as #202) — log it (`live_route_failed`) before answering.

## Wave 10 — Audit pass after #216 (217-226)

- [x] 217. `web/app.js` `fetchBriefText()` calls `fetch()` raw with no timeout, so a half-open connection leaves the TASK brief modal spinning forever (item 206 only fixed `api()`) — wrap it in an `AbortController` (8 s default, `timeoutMs` override), clear the timer in `finally`; the caller already falls back to `composeBrief()`. (done: web/app.js, test/wave19.test.mjs)
- [x] 218. `server/git-server.js` `gitExec()` arms a `setTimeout` for the git timeout that is never `unref()`ed, so a pending git command's timeout timer holds the event loop open through shutdown — `timer.unref()` (exported `gitExec` for the test). (done: server/git-server.js, test/wave19.test.mjs)
- [x] 219. `server/sandbox.js` `runCmd()` arms the same kind of non-`unref`ed timeout timer for every gate step — `timer.unref()`; the spawned child itself still keeps the loop alive while it runs. (done: server/sandbox.js, test/wave19.test.mjs)
- [x] 220. `server/deploy.js` `readPointer()` caches `value: null` for the TTL when `current.json` changed but `readJson()` hit a transient read error (EACCES/EISDIR — Windows lock), blanking `/live/` to the fallback page — return a `DEPLOY_READ_ERROR` sentinel (`keepOnReadError`, corrupt JSON / ENOENT still fall back) and keep the previous pointer, retrying on the next call. (done: server/deploy.js, test/wave19.test.mjs)
- [x] 221. `server/index.js` shutdown clears the 4 s `deadline` **before** `await flushLogs()` and the timer was `unref()`ed, so a stalled log append makes shutdown hang forever — clear the deadline only after `flushLogs()` and keep it ref'd as a hard stop. (done: server/index.js, test/wave19.test.mjs)
- [x] 222. `web/app.js` toast `mouseleave` starts a new dismiss timer without clearing the previous one: a quick enter→leave→enter→leave leaves two timers running, so the toast dismisses at the wrong time (and the second timeout leaks past removal) — clear `timer` in `mouseleave` before re-arming. (done: web/app.js showToast mouseleave clears the previous timer; test/wave20.test.mjs)
- [x] 223. `server/ratelimit.js` `pruneExpired(map, now, maxAgeMs = 0)` defaults to 0, which deletes **every** entry on a bare `pruneExpired(map)` call (the default makes the function wipe instead of prune) — reject a missing/non-positive `maxAgeMs` (throw TypeError) or default to a real window, and keep the `helperLastRun` caller passing 90000. (done: server/ratelimit.js pruneExpired throws TypeError without a positive maxAgeMs; test/wave20.test.mjs)
- [x] 224. `web/app.js` `refreshState()` applies whatever response arrives last: WS open + manual refresh + teacher action fire overlapping `/api/state` fetches, so an older slow response overwrites a newer snapshot (state visibly jumps backwards, e.g. a merge reverts for a second) — guard with a request sequence number and drop out-of-order responses. (done: web/app.js refreshState request sequencing; test/wave20.test.mjs)
- [x] 225. `server/gate/pre-receive.mjs` `findStudent()` matches `s.id === remoteUser || s.name === remoteUser`, and `git-server.js` `processPushLog()` matches `s.name === user || s.id === user` — `REMOTE_USER` is always the student id, so a student whose display name equals another student's id (`s2`) gets the wrong student's ownership check (legitimate push rejected / wrong task) — match on id only. (done: server/gate/pre-receive.mjs findStudent + server/git-server.js processPushLog match on id only; test/wave20.test.mjs)
- [x] 226. `GET /api/tasks/:id/brief` is generated live from state but sent without `Cache-Control` (and no `Vary`), so a browser/proxy may cache an outdated brief after the teacher edits the task description or allowed files — send `Cache-Control: no-store`. (done: server/routes.js brief sends Cache-Control: no-store; test/wave20.test.mjs)


## Wave 11 — Audit pass after #226 (227-236)

- [ ] 227. `web/app.js` `handleWsMessage()` applies a WS `state` snapshot with a bare `applyState(data)`, which does not touch the `stateFetch` sequence from item 224: a `/api/state` response already in flight when the WS snapshot arrives still resolves afterwards and overwrites the newer snapshot (224 only ordered REST-vs-REST). Record the applied generation from the WS path too (or share one state epoch) so any fetch issued before the WS snapshot is dropped.
- [ ] 228. `web/app.js` `boot()` applies its `/api/state` response via `applyState(stRes.value)` directly instead of `refreshState()`, so the sequencing guard is bypassed on the very first paint: the WebSocket can connect and deliver a newer snapshot, then the slower boot response overwrites it. Route boot through the guarded path.
- [ ] 229. `web/app.js` `setInterval(tick, 250)` repaints the ring timer four times a second even while the tab is hidden (the projector laptop keeps the dashboard open all lesson) and background tabs throttle the interval so the ring visibly stalls — skip the work while `document.hidden` and re-render once on `visibilitychange`.
- [ ] 230. `server/routes.js` `POST /teacher/students/:id/kudos` reads `Number(b.points)`, so `points: true` awards 1 point and `points: [10]` awards 10 — require `typeof b.points === 'number'` and return 400 for anything else.
- [ ] 231. `server/routes.js` `POST /teacher/sprint/extend` reads `Number(req.body.sec)`: `sec: true` extends by 1 s and `sec: [60]` extends by 60 s — require a numeric type and answer 400 otherwise.
- [ ] 232. `server/routes.js` `POST /teacher/config` silently ignores invalid `durationSec` / `breakSec` values (out of range, NaN, wrong type) and still answers 200 with the old value, so the dashboard reports success for a change that never happened — return 400 naming the offending field.
- [ ] 233. `web/app.js` `api()` sets `err.timeout` when the AbortController fires, but no caller distinguishes it: a timed-out `/api/state` refresh surfaces exactly like a 500. Surface a "server slow to answer" notice for timeouts in `refreshState()` / `boot()` instead of a generic failure.
- [ ] 234. `server/git-server.js` `sendAuthChallenge()` tells the student to use "your student name + token", but git Basic auth is `studentId:token` (e.g. `s1:<token>`) and lookups are id-only since item 225 — a student following the hint gets a 401 loop. Say "student id + token".
- [ ] 235. `server/state.js` `makeTask()` accepts any `allowedFiles` strings, so `['**']` or `['*']` passes validation, and `isForbidden()` lets an explicit glob override `FORBIDDEN_PREFIXES` / `FORBIDDEN_EXACT` — one catch-all task disables the protected-path guard for `AGENTS.md`, `scripts/`, `package.json`, `src/main.js`. Reject catch-all globs, absolute paths and `..` segments at task creation, and keep protected paths non-overridable.
- [ ] 236. `web/app.js` `loadDeployHistory()` discards a refresh when one is already in flight (`if (historyLoading && !force) return`), so an `onWsDeploy()` that arrives mid-load is never reflected and the deploy list stays stale until the next teacher action — coalesce into one re-run after the in-flight fetch instead of dropping the request.
