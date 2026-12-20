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
