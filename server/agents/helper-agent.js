// server/agents/helper-agent.js
// Helper Agent — student sub-agent codegen. Drafts a complete feature from a
// task (main module + optional CSS + optional node:test file) as strict JSON,
// validates every path against task.allowedFiles and the feature contract, and
// retries once. Throws Error('LLM_UNAVAILABLE: ...') when it cannot deliver.

const MAX_FILE_CHARS = 80000;
const MAX_TOTAL_CHARS = 200000;
const FORBIDDEN_PATTERNS = [
  /^AGENTS\.md$/i,
  /^vibe\.mjs$/i,
  /^package(-lock)?\.json$/i,
  /^scripts\//i,
  /^index\.html$/i,
  /^src\/main\.js$/i,
  /^src\/manifest\.js$/i,
  /^src\/styles\.css$/i,
  /^dist\//i,
  /^node_modules\//i,
  /^\.git\//i,
];

let llmModule;
async function getLlm() {
  if (llmModule !== undefined) return llmModule;
  try {
    const mod = await import('./llm.js');
    llmModule = mod && typeof mod.llmComplete === 'function' && typeof mod.extractJson === 'function' ? mod : null;
  } catch {
    llmModule = null;
  }
  return llmModule;
}

function unavailable() {
  return new Error(
    "LLM_UNAVAILABLE: The AI helper couldn't draft this feature right now. You can still build it yourself — open TASK.md, follow AGENTS.md, and push when your tests pass.",
  );
}

function clean(value, max = 400) {
  if (typeof value !== 'string') return '';
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max).trim() : flat;
}

function slugify(input) {
  let s = String(input ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
  s = s
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  if (s.length > 48) s = s.slice(0, 48).replace(/-+$/g, '');
  if (!s) return '';
  if (/^[0-9]/.test(s)) s = `f-${s}`;
  return s;
}

function defaultAllowed(slug) {
  return [`src/features/${slug}*.js`, `src/features/${slug}*.css`, `test/${slug}*.test.mjs`];
}

function taskSlug(task, allowed) {
  let s = '';
  if (typeof task.branch === 'string' && task.branch.trim()) {
    s = slugify(task.branch.trim().replace(/^task-\d+-/i, ''));
  }
  if (!s && typeof task.slug === 'string') s = slugify(task.slug);
  if (!s) {
    for (const g of allowed) {
      const m = /^src\/features\/([a-z0-9-]+?)(?:\*|\.js)/i.exec(String(g));
      if (m) {
        s = slugify(m[1]);
        break;
      }
    }
  }
  if (!s) s = slugify(task.title);
  return s || 'feature';
}

// Glob -> RegExp: `*` matches within a path segment, `**` crosses segments.
function globToRegExp(glob) {
  let re = '';
  const g = String(glob);
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        re += '.*';
        i++;
        if (g[i + 1] === '/') i++;
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

function normalizePath(rawPath) {
  if (typeof rawPath !== 'string') throw new Error('file path must be a string');
  let s = rawPath.trim();
  if (!s) throw new Error('empty file path');
  if (s.includes('\0')) throw new Error('invalid file path');
  if (s.includes('\\')) throw new Error(`invalid file path "${rawPath}" (use forward slashes)`);
  if (s.startsWith('/') || /^[A-Za-z]:/.test(s)) throw new Error(`absolute paths are not allowed: "${rawPath}"`);
  while (s.startsWith('./')) s = s.slice(2);
  if (s.includes('..')) throw new Error(`path traversal is not allowed: "${rawPath}"`);
  const parts = s.split('/');
  if (parts.some((seg) => seg === '' || seg === '.')) throw new Error(`invalid file path "${rawPath}"`);
  if (s.length > 200) throw new Error(`file path is too long: "${rawPath}"`);
  return s;
}

function isForbidden(path) {
  return FORBIDDEN_PATTERNS.some((re) => re.test(path));
}

function resolveRelative(fromPath, spec) {
  const stack = fromPath.split('/').slice(0, -1);
  for (const seg of spec.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (!stack.length) return null;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack.join('/');
}

function checkImports(path, content, files) {
  const specs = [];
  const patterns = [
    /(?:^|[\n;])\s*import\s+(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /(?:^|[\n;])\s*export\s+[^'";]*?\s+from\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(content)) !== null) specs.push(m[1]);
  }
  for (const spec of specs) {
    if (spec.startsWith('node:')) {
      if (!/^test\/.+\.test\.mjs$/.test(path)) {
        throw new Error(`only test files may import "${spec}" (in ${path})`);
      }
      continue;
    }
    if (!spec.startsWith('./') && !spec.startsWith('../')) {
      throw new Error(`import "${spec}" in ${path} is not allowed (no external packages, CDNs or cross-app imports)`);
    }
    const target = resolveRelative(path, spec);
    if (!target || !Object.prototype.hasOwnProperty.call(files, target)) {
      throw new Error(`import "${spec}" in ${path} does not resolve to a file generated for this task`);
    }
  }
}

function validateDraft(data, { slug, allowed }) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('response is not a JSON object');
  const rawFiles = data.files;
  if (!rawFiles || typeof rawFiles !== 'object' || Array.isArray(rawFiles)) {
    throw new Error('"files" must be an object mapping relative path to file content');
  }
  const globs = allowed.map(globToRegExp);
  const files = {};
  let total = 0;
  for (const [rawPath, content] of Object.entries(rawFiles)) {
    if (typeof content !== 'string') throw new Error(`content for ${String(rawPath)} must be a string`);
    const path = normalizePath(rawPath);
    if (isForbidden(path)) throw new Error(`file "${path}" is protected and cannot be modified by a task`);
    if (!globs.some((re) => re.test(path))) {
      throw new Error(`file "${path}" is not allowed — allowedFiles are: ${allowed.join(', ')}`);
    }
    if (!content.trim()) throw new Error(`file "${path}" is empty`);
    if (content.length > MAX_FILE_CHARS) throw new Error(`file "${path}" is too large`);
    total += content.length;
    if (total > MAX_TOTAL_CHARS) throw new Error('generated files are too large');
    files[path] = content.endsWith('\n') ? content : `${content}\n`;
  }

  const mainRe = globToRegExp(`src/features/${slug}*.js`);
  const mainKeys = Object.keys(files).filter((p) => /^src\/features\/[^/]+\.js$/.test(p) && mainRe.test(p));
  const exact = `src/features/${slug}.js`;
  const mainKey = mainKeys.includes(exact) ? exact : mainKeys[0];
  if (!mainKey) throw new Error(`missing the main feature module ${exact}`);
  const mainCode = files[mainKey];
  const hasId = /export\s+(?:const|let|var)\s+id\b/.test(mainCode) || /export\s*\{[^}]*\bid\b[^}]*\}/.test(mainCode);
  const hasTitle = /export\s+(?:const|let|var)\s+title\b/.test(mainCode) || /export\s*\{[^}]*\btitle\b[^}]*\}/.test(mainCode);
  const hasMount =
    /export\s+(?:async\s+)?function\s+mount\b/.test(mainCode) ||
    /export\s+(?:const|let|var)\s+mount\b/.test(mainCode) ||
    /export\s*\{[^}]*\bmount\b[^}]*\}/.test(mainCode);
  if (!hasId || !hasTitle || !hasMount) {
    throw new Error(`${mainKey} must export id, title and mount(root) as named exports`);
  }

  for (const [path, content] of Object.entries(files)) {
    if (/\.(js|mjs)$/.test(path)) {
      if (/\bfetch\s*\(|XMLHttpRequest|WebSocket\s*\(|sendBeacon\s*\(/.test(content)) {
        throw new Error(`${path} uses network APIs, which are not allowed`);
      }
      checkImports(path, content, files);
    } else if (path.endsWith('.css')) {
      if (/@import\b/i.test(content)) throw new Error(`${path} must not use @import`);
      if (/url\(\s*['"]?https?:/i.test(content)) throw new Error(`${path} must not load external URLs`);
    }
  }

  const notes = clean(typeof data.notes === 'string' ? data.notes : '', 1000);
  return { files, notes };
}

function summarizeTree(repoTree) {
  if (!repoTree) return '(not provided)';
  if (typeof repoTree === 'string') return repoTree.slice(0, 2500);
  if (Array.isArray(repoTree)) {
    return repoTree
      .slice(0, 80)
      .map((x) => (typeof x === 'string' ? x : (x && (x.path || x.file || x.name)) || ''))
      .filter(Boolean)
      .join('\n')
      .slice(0, 2500);
  }
  try {
    return JSON.stringify(repoTree).slice(0, 2500);
  } catch {
    return '(unreadable)';
  }
}

function summarizeSample(sample) {
  if (!sample) return '(none provided — follow the Feature Contract exactly)';
  const text = typeof sample === 'string' ? sample : (() => {
    try {
      return JSON.stringify(sample, null, 2);
    } catch {
      return '';
    }
  })();
  return text.slice(0, 6000);
}

const HELPER_SYSTEM_PROMPT = `You are the Helper Agent of VibeClass. You write ONE complete, working feature for a zero-dependency static ES-module class web app (vanilla JS; no npm packages, no network, no CDN, no build step beyond the existing script).

Follow the Feature Contract exactly:
1. Main module src/features/<slug>.js:
   - export const id = '<slug>';  (kebab-case, identical to the task slug)
   - export const title = '<Title>';
   - export function mount(root) { ... } — builds the UI with vanilla DOM APIs (document.createElement, textContent, addEventListener) inside root ONLY. No DOM access at module top level. No top-level await.
   - Export the logic as pure functions (e.g. addItem, computeScore) so a node:test file can import and test them without a DOM.
   - No imports from other features or app files. No fetch/XMLHttpRequest/WebSocket/CDN/external images or fonts. Use emoji or CSS art instead.
   - Never assign user-entered text to innerHTML; use textContent. Guard bad input so the UI never throws.
2. Optional styles src/features/<slug>.css: plain CSS rules only (the build concatenates it onto the app stylesheet). Prefix classes with the slug (e.g. .todo-list__row). No @import, no url(http...).
3. Tests test/<slug>.test.mjs: import test from 'node:test' and assert from 'node:assert/strict'; import the pure functions from '../src/features/<slug>.js'; write 3-6 meaningful tests. Never touch the DOM in tests.
4. Only create files matching the task's allowedFiles globs. Never touch index.html, src/main.js, src/styles.css, scripts/*, package.json, AGENTS.md, vibe.mjs.
5. Code must be complete, polished and self-contained: no TODOs, no placeholders, no pseudo-code. Keep it compact (roughly 80-250 lines of JS).

Return ONLY a strict JSON object — no markdown fences, no commentary:
{"files":{"src/features/<slug>.js":"<full file content>","src/features/<slug>.css":"<full css or omit>","test/<slug>.test.mjs":"<full test file or omit>"},"notes":"<1-2 sentences for the student: what was built and how to extend it>"}
Encode newlines inside JSON strings as \\n. Every value in "files" must be the complete text of that file.`;

function buildUserPrompt({ task, slug, allowed, sample, repoTree }) {
  const title = clean(task.title, 120) || slug;
  const description = clean(task.description, 700);
  const acceptance = (Array.isArray(task.acceptance) ? task.acceptance : typeof task.acceptance === 'string' ? [task.acceptance] : [])
    .map((a) => clean(a, 220))
    .filter(Boolean)
    .slice(0, 6);
  return [
    `Task: ${title} (slug: ${slug})`,
    `Description: ${description || '(see acceptance criteria)'}`,
    `Acceptance criteria:\n${acceptance.length ? acceptance.map((a) => `- ${a}`).join('\n') : '- The feature works as described and its pure logic is tested.'}`,
    `Allowed files (ONLY these globs): ${allowed.join(', ')}`,
    `Required main file: src/features/${slug}.js (id = '${slug}')`,
    `Existing repo files (for reference only):\n${summarizeTree(repoTree)}`,
    `Existing feature as style reference:\n${summarizeSample(sample)}`,
    `Return the JSON object now with files: src/features/${slug}.js (required), optional src/features/${slug}.css, optional test/${slug}.test.mjs.`,
  ].join('\n\n');
}

// ---------------------------------------------------------------------------
// draftFeature
// ---------------------------------------------------------------------------
export async function draftFeature({ task, repoTree, existingFeatureSample } = {}) {
  if (!task || typeof task !== 'object' || !clean(task.title, 120)) {
    throw new Error('draftFeature: a task with a title is required');
  }
  const allowed = (Array.isArray(task.allowedFiles) ? task.allowedFiles : []).filter((g) => typeof g === 'string' && g.trim()).map((g) => g.trim());
  const slug = taskSlug(task, allowed);
  const allowedGlobs = allowed.length ? allowed : defaultAllowed(slug);

  const mod = await getLlm();
  if (!mod) throw unavailable();
  try {
    if (typeof mod.llmAvailable === 'function' && !(await mod.llmAvailable())) throw unavailable();
  } catch (err) {
    if (err && typeof err.message === 'string' && err.message.startsWith('LLM_UNAVAILABLE')) throw err;
    throw unavailable();
  }

  const baseUser = buildUserPrompt({ task, slug, allowed: allowedGlobs, sample: existingFeatureSample, repoTree });
  let lastErr = 'no valid response';

  for (let attempt = 0; attempt < 2; attempt++) {
    const user =
      attempt === 0
        ? baseUser
        : `${baseUser}\n\nYour previous answer was rejected: ${lastErr}\nFix that problem and return ONLY the corrected strict JSON object (same schema, no markdown).`;
    let text;
    try {
      text = await mod.llmComplete({ system: HELPER_SYSTEM_PROMPT, user, timeoutMs: 90000, maxTokens: 6000, tier: 'fast' });
    } catch (err) {
      lastErr = `LLM call failed: ${err && err.message ? String(err.message) : String(err)}`;
      continue;
    }
    if (typeof text !== 'string' || !text.trim()) {
      lastErr = 'empty response';
      continue;
    }
    try {
      const data = mod.extractJson(text);
      const { files, notes } = validateDraft(data, { slug, allowed: allowedGlobs });
      return { files, notes, source: 'llm' };
    } catch (err) {
      lastErr = err && err.message ? String(err.message) : String(err);
    }
  }
  throw unavailable();
}
