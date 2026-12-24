# VibeClass — Audio Briefing Script

Hi. This is a briefing on VibeClass: what it is, what has been built, and how it works — from the business side and from the technical side.

**The problem.** AI coding classes are normally taught one laptop at a time. There is no shared codebase, no shared URL, and no shared outcome. Using GitHub organisations means accounts, install day and CI billing; a plain shared repo breaks the moment someone pushes broken code; and every student prefers a different tool. The teacher ends up doing admin instead of teaching.

**The product.** VibeClass is a single-room classroom cockpit where a whole class — and its AI agents — builds one real web app together in ten-minute sprints. The teacher types a goal. A main agent breaks it into small, non-overlapping tasks, each with allowed-file scopes, acceptance criteria and points. Each student claims exactly one task, builds it in any IDE or coding agent, and pushes a task branch to the platform's built-in git server. A serialised gate checks scope, syntax, build, tests and an AI review, merges the branch to main, rebuilds and swaps the live preview in seconds — or rejects it with a clear reason and leaves the live app untouched. Everything is visible on one projector dashboard: task board, timer, leaderboard, live preview and activity feed.

**The business case.** For the teacher, setup day disappears, planning and review are automated, and there is a live artifact to show at the end. For the institution, it runs on one laptop on the local network with no per-student seats and no cloud bill. For the student, it teaches the real workflow: scoped tasks, branch discipline, passing a gate, and reading rejection feedback. The model options are an open-source core, paid facilitated workshops, or an institutional licence with multi-room support and single sign-on — none of them validated yet, but the product is real and public.

**How it's built.** The stack is deliberately small: Node twenty-four, two npm dependencies — express and web sockets — and no build step anywhere. The server is about nine and a half thousand lines; the dashboard is plain HTML, CSS and JavaScript; the student template and its command-line tool have zero dependencies.

The architectural heart is synchronisation. Instead of GitHub or a shared editor, VibeClass serves its own git repository over smart HTTP. Students can only write task branches; main is protected and restored if anyone tries to push to it. Every git call runs with the credential helper disabled, which was the actual fix for the infamous "git hangs" problem with credential managers. A push is matched to the task its owner claimed, then queued.

The gate is nine deterministic steps, one push at a time, in a sandboxed worktree: identity and claim, scope checks, a clean merge, a syntax check, a build, the tests, an AI review that only flags real blockers, merging to main, and finally an immutable deploy with a health check and a live byte verification. If the deploy fails, main is rolled back and the pointer restored. The gate has a hard deadline, retries with backoff, and a process registry that kills runaway children.

AI is used where it helps — planning tasks, writing the end-of-sprint recap, reviewing diffs, and a student-triggered helper that drafts code — but every AI feature has a deterministic fallback, and AI never decides what merges. The tester agent is one optional step inside the deterministic pipeline.

There is also a security model documented in full: teacher tokens are compared timing-safely, student tokens travel as git basic auth, rate limits cover login, join and the helper, and the docs state plainly what is not protected — plain HTTP, tokens in clone URLs, and a numeric PIN — so a teacher can decide where to run it.

**How it is proven.** Around twenty-three and a half thousand lines of code across sixty-four files, written over twenty-four commits in five days. The root integration suite last passed ninety-two tests with zero failures, and the template suite passes forty-six. There are two hundred and twenty-six logged improvement items across ten waves, and two hundred and twenty are done — covering state integrity, truthful error codes, git and WebSocket hardening, log rotation, shutdown safety and accessibility. A background improvement loop audits the code every two hours, implements five items, adds a new audit wave, runs the tests and commits.

The backlog has six open items, including one blocked by a protected-file write guard, and the roadmap points at multi-room classes, cross-session projects, teacher analytics and institutional features.

That is VibeClass: one live URL, every student, any agent — build it, gate it, ship it, every ten minutes. Full detail is in the project report and the slide deck that accompany this briefing.
