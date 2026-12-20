// Test entry point shim.
// Node 24's test runner no longer expands a bare directory argument, so `node --test test/`
// resolves this index.js and runs it as the test file. It imports every sibling *.test.mjs,
// which makes `node --test test/` behave exactly as documented in AGENTS.md.
// (`node --test "test/*.test.mjs"` and bare `node --test` also work, directly.)
import { readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const dir = path.dirname(fileURLToPath(import.meta.url));
const files = readdirSync(dir)
  .filter((f) => f.endsWith('.test.mjs'))
  .sort();

for (const file of files) {
  await import(pathToFileURL(path.join(dir, file)).href);
}
