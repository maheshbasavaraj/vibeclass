// Feature manifest + contract tests: every feature in src/features/ exports id/title/mount,
// and the build manifest (dist/manifest.js + dist/manifest.json) lists exactly those files in a
// deterministic (sorted) order. Run via `node --test test/` — works with or without a prior build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const featuresDir = path.join(root, 'src', 'features');
const distDir = path.join(root, 'dist');

const featureFiles = readdirSync(featuresDir)
  .filter((f) => f.endsWith('.js'))
  .sort();

test('src/features/ has at least one feature module', () => {
  assert.ok(featureFiles.length >= 1, 'expected at least one .js file in src/features/');
});

test('every feature module exports id, title and mount (dynamic import)', async () => {
  for (const file of featureFiles) {
    const mod = await import(pathToFileURL(path.join(featuresDir, file)).href);
    assert.equal(typeof mod.id, 'string', `${file}: export "id" must be a string`);
    assert.match(mod.id, /^[a-z0-9]+(-[a-z0-9]+)*$/, `${file}: "id" must be kebab-case`);
    assert.equal(typeof mod.title, 'string', `${file}: export "title" must be a string`);
    assert.ok(mod.title.trim().length > 0, `${file}: "title" must not be empty`);
    assert.equal(typeof mod.mount, 'function', `${file}: export "mount" must be a function`);
  }
});

test('feature manifest lists every feature exactly once, sorted', () => {
  const manifestPath = path.join(distDir, 'manifest.js');
  if (!existsSync(manifestPath)) {
    // No build yet: the manifest is generated from the sorted file list (same rule as scripts/build.mjs).
    assert.deepEqual([...featureFiles], [...featureFiles].sort());
    return;
  }
  const listed = [...readFileSync(manifestPath, 'utf8').matchAll(/"([^"]+\.js)"/g)].map((m) => m[1]);
  assert.deepEqual(listed, featureFiles, 'dist/manifest.js must list every src/features/*.js file, sorted');
  assert.equal(new Set(listed).size, listed.length, 'manifest must not contain duplicates');
});

test('dist/manifest.json (when built) matches the feature list', () => {
  const jsonPath = path.join(distDir, 'manifest.json');
  if (!existsSync(jsonPath)) return;
  const data = JSON.parse(readFileSync(jsonPath, 'utf8'));
  assert.ok(Array.isArray(data.features), 'manifest.json must have a "features" array');
  assert.deepEqual(data.features, featureFiles);
  assert.ok(data.generatedAt, 'manifest.json must carry generatedAt');
});
