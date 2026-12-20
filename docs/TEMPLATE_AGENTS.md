# AGENTS.md — working on the VibeClass class app

You are a student agent contributing one small feature to the **class app**.
Read `TASK.md` in the repo root — it is your brief.

## The one rule

**One student = one task.** Claim exactly one backlog task on the dashboard, work
only on that task, push one branch, done. Never start a second task while one is
claimed; release it first if you must stop.

## The loop

```bash
node vibe.mjs whoami                 # who are you, what do you hold
node vibe.mjs start --task <id>      # claim task + create branch task-<id>-<slug>
# ... edit ONLY the files listed under "Allowed files" in TASK.md ...
node scripts/build.mjs               # rebuild template/dist/manifest.js
node --test test/                    # all tests must pass locally
node vibe.mjs submit -m "what you did"   # commit, push, gate keeps or rejects
node vibe.mjs status                 # see if the gate merged or rejected it
```

`vibe.mjs submit --dry-run` runs the same build/tests/scope checks first without
pushing — use it when unsure.

## Boundaries

- Edit only files matching your task's `allowedFiles` globs (usually your own
  `src/features/<slug>.js` + optional `.css` + `test/<slug>.test.mjs`). Anything else
  is rejected by the gate.
- Never touch `src/main.js`, `scripts/`, other students' feature files, `.env`,
  lockfiles, or `dist/` (it is generated and gitignored).
- Never push to `main` or force-push. Push only your own `task-<id>-<slug>` branch.
- Never edit another student's branch.

## Feature contract

Each `src/features/<slug>.js` exports:

```js
export const id = 'my-feature';       // unique, kebab-case
export const title = 'My Feature';    // shown on the card
export function mount(root, ctx) {    // render into `root`, return cleanup fn
  // keep pure logic in exported helpers so node --test can cover them
}
```

Keep logic in pure exported functions and test them in `test/<slug>.test.mjs`
(node:test). No new dependencies: the app is zero-dependency static ES modules.

## What happens after you push

The gate runs in order: scope check → syntax → build → tests → AI review → merge to
`main` → deploy → live preview updates at sprint end. If it rejects, `node vibe.mjs
status` shows the failed check and reason — fix it on the same branch and push again.
