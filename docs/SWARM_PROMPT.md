# VibeClass — persistent improvement loop

Self-contained prompt for a recurring Hermes cron job (`collab` profile) that keeps
grinding the VibeClass backlog without a human in the loop.

## What one tick does

1. `cd "F:/AI Projects/vibeclass"` and read `docs/IMPROVEMENTS.md`.
2. Pick the **next 5 unticked items** (in number order, skipping anything whose files
   are already dirty in `git status`). If fewer than 5 remain, pick what is left and
   if everything is ticked, do a fresh audit pass: re-read `server/`, `web/`,
   `template/` and look for the next 10 real improvements (correctness, robustness,
   fun, performance in that priority order) and append them to the list as items
   101+ before starting.
3. For each picked item: read the owning file(s), implement the change with a minimal
   diff, then verify — `node --check <file>` for syntax, and an actual behavioural
   check (curl the endpoint, run the unit test, load the page). Never claim done
   without a command output backing it.
4. Tick the item in `docs/IMPROVEMENTS.md` (`- [x]`) only after its verification
   passed; annotate with `(done: <file>/<test>)` when useful.
5. Run `node --check` on every touched file, then `npm test` if a `test/` suite
   exists. If something you touched broke, fix it before ticking.
6. `git add -A && git commit -m "loop: <short summary of ticked items>"` — never leave
   the tree uncommitted at end of tick.
7. Never touch `data/state.json` of a live classroom, never kill the server on 4321,
   and never push to a remote unless the user asked.

## Hard rules

- Robustness and error-freedom beat performance and new features.
- No cheats, no money hacks, no stat faking — real mechanisms only.
- LLM calls must stay optional: every code path falls back to a deterministic
  heuristic when `LLM_DISABLED=1` or no key is configured.
- Free/fast model tier (`LLM_FAST_*`) for simple jobs (decompose, summaries, helper);
  main tier for the gate reviewer.
- End the tick by reporting: items ticked, files changed, verification output, and the
  next 5 items queued.
