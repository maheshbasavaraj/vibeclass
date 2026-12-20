// Docs ↔ CLI drift guard: the student quickstart must document every command the CLI
// exposes (including the wave-2 additions: tasks, history, per-command help, --json).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMAND_NAMES, HELP_TOPICS, renderHelp } from '../template/vibe.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const quickstart = fs.readFileSync(path.resolve(here, '..', 'docs', 'QUICKSTART.md'), 'utf8');

test('docs/QUICKSTART.md documents every vibe.mjs command and its flags', () => {
  assert.ok(quickstart.length > 1000, 'QUICKSTART.md looks truncated');
  for (const name of COMMAND_NAMES) {
    assert.ok(quickstart.includes(`vibe.mjs ${name}`), `QUICKSTART must show "node vibe.mjs ${name}"`);
    assert.ok(HELP_TOPICS[name].includes(`node vibe.mjs ${name}`), `help ${name} must show its usage`);
  }
  // New commands + flags the quickstart promises students.
  for (const snippet of [
    'vibe.mjs tasks',
    'tasks [--all] [--json]',
    'vibe.mjs history',
    'history [--limit N]',
    'submit --dry-run',
    'status --json',
    'release [--json]',
    'help submit',
  ]) {
    assert.ok(quickstart.includes(snippet), `QUICKSTART must document "${snippet}"`);
  }
  // The rejection-hints block students are told to look for.
  assert.ok(quickstart.includes('What to do next'), 'QUICKSTART must explain the status rejection hints');
  // The general help lists every command exactly once per row.
  const help = renderHelp();
  for (const name of COMMAND_NAMES) {
    assert.ok(help.includes(name), `help output must list ${name}`);
  }
});
