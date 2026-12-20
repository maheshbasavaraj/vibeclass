// Test entry point shim.
// Node 24's test runner does not expand a bare directory argument (`node --test test/`
// tries to load `test` as a module), so it resolves this index.js instead. Importing every
// sibling *.test.mjs here makes `npm test` (`node --test test/`) run the whole suite.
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
