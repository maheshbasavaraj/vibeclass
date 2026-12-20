import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const featuresDir = path.resolve(here, '../src/features');

const files = readdirSync(featuresDir)
  .filter((f) => f.endsWith('.js'))
  .sort();

test('at least one feature exists', () => {
  assert.ok(files.length >= 1, 'expected at least one feature in src/features/');
});

for (const file of files) {
  test(`feature ${file} matches the contract`, async () => {
    const mod = await import(pathToFileURL(path.join(featuresDir, file)).href);

    assert.equal(typeof mod.id, 'string', `${file}: export "id" must be a string`);
    assert.match(mod.id, /^[a-z0-9]+(-[a-z0-9]+)*$/, `${file}: "id" must be kebab-case`);

    assert.equal(typeof mod.title, 'string', `${file}: export "title" must be a string`);
    assert.ok(mod.title.trim().length > 0, `${file}: "title" must not be empty`);

    // Importing must succeed in plain Node with no DOM (no top-level document/window access).
    assert.equal(typeof mod.mount, 'function', `${file}: export "mount" must be a function`);
  });
}

test('feature ids are unique', async () => {
  const ids = [];
  for (const file of files) {
    const mod = await import(pathToFileURL(path.join(featuresDir, file)).href);
    ids.push(mod.id);
  }
  assert.equal(new Set(ids).size, ids.length, `duplicate feature ids: ${ids.join(', ')}`);
});
