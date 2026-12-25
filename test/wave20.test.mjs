// Wave 20 audit items (222-226):
//   222 web/app.js showToast() mouseleave clears the previous dismiss timer before re-arming
//   223 ratelimit.js pruneExpired() rejects a missing / non-positive maxAgeMs
//   224 web/app.js refreshState() drops an out-of-order /api/state response
//   225 pre-receive findStudent() + git-server processPushLog() match on student id only
//   226 GET /api/tasks/:id/brief sends Cache-Control: no-store
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { api, startServer, ROOT } from './_helpers.mjs';
import { pruneExpired } from '../server/ratelimit.js';

function tmpDir(prefix) {
  const d = fs.mkdtempSync(path.join(ROOT, '.tmp-' + prefix));
  test.after(() => {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {}
  });
  return d;
}

/** Extract a top-level (async) function declaration from a source file by name. */
function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name}() not found`);
  const declStart = src.slice(Math.max(0, start - 6), start) === 'async ' ? start - 6 : start;
  let parens = 0;
  let i = src.indexOf('(', start);
  for (; i < src.length; i += 1) {
    if (src[i] === '(') parens += 1;
    else if (src[i] === ')') {
      parens -= 1;
      if (parens === 0) break;
    }
  }
  let depth = 0;
  let inBody = false;
  for (let j = src.indexOf('{', i); j < src.length; j += 1) {
    if (src[j] === '{') {
      depth += 1;
      inBody = true;
    } else if (src[j] === '}') {
      depth -= 1;
      if (inBody && depth === 0) return src.slice(declStart, j + 1);
    }
  }
  throw new Error(`could not extract ${name}()`);
}

// ---------------------------------------------------------------------------
// item 222: toast mouseleave clears the previous dismiss timer
// ---------------------------------------------------------------------------
test('showToast mouseleave clears the previous timer before re-arming (item 222)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8');
  const body = extractFn(src, 'showToast');

  // Fake clock + fake timers so we can count live (un-cleared) dismiss timers.
  let now = 1_000_000;
  let nextId = 1;
  const timers = new Map();
  const D = { now: () => now };
  const fakeSetTimeout = (fn, ms) => {
    const id = nextId;
    nextId += 1;
    timers.set(id, { fn, ms, cleared: false });
    return id;
  };
  const fakeClearTimeout = (id) => {
    const t = timers.get(id);
    if (t) t.cleared = true;
  };
  const live = () => [...timers.values()].filter((t) => !t.cleared);

  const makeNode = (tag, props, ...children) => ({
    tag,
    props: props || {},
    children: children.flat(),
    dataset: {},
    listeners: {},
    classList: { add() {}, toggle() {} },
    isConnected: true,
    addEventListener(ev, fn) {
      this.listeners[ev] = fn;
    },
    remove() {
      this.isConnected = false;
    },
  });
  const dom = {
    toasts: {
      children: [],
      append(c) {
        this.children.push(c);
      },
      get firstElementChild() {
        return this.children[0];
      },
    },
  };
  const dismissed = [];
  const showToast = new Function(
    'h', 'dom', 'normalizeLevel', 'recentToasts', 'dismissToast', 'setTimeout', 'clearTimeout', 'Date',
    `${body}; return showToast;`,
  )(makeNode, dom, (l) => l, new Map(), (el) => dismissed.push(el), fakeSetTimeout, fakeClearTimeout, D);

  showToast('hello there', 'info', { dedupe: false });
  assert.equal(dom.toasts.children.length, 1);
  const el = dom.toasts.children[0];
  assert.equal(typeof el.listeners.mouseenter, 'function');
  assert.equal(typeof el.listeners.mouseleave, 'function');
  assert.equal(live().length, 1, 'one dismiss timer armed on show');

  // Hover, then leave twice (leave during exit / repeated pointer-leave events).
  now += 500;
  el.listeners.mouseenter();
  assert.equal(live().length, 0, 'hover pauses the dismiss timer');
  now += 500;
  el.listeners.mouseleave();
  assert.equal(live().length, 1);
  now += 100;
  el.listeners.mouseleave();
  assert.equal(live().length, 1, 're-arming must clear the previous timer (no leaked second timer)');

  const t = live()[0];
  assert.ok(t.ms >= 800 && t.ms <= 4200, `delay stays within bounds (${t.ms}ms)`);
  t.fn();
  assert.equal(dismissed.length, 1);
  assert.equal(dismissed[0], el);
});

// ---------------------------------------------------------------------------
// item 223: pruneExpired requires a positive window
// ---------------------------------------------------------------------------
test('pruneExpired throws on a missing or non-positive window and still prunes with 90000 (item 223)', () => {
  const now = 1_000_000;
  const seed = () => new Map([['old', now - 200_000], ['fresh', now - 1_000]]);

  assert.throws(() => pruneExpired(seed(), now), TypeError, 'missing maxAgeMs throws');
  assert.throws(() => pruneExpired(seed(), now, 0), TypeError, 'zero window throws');
  assert.throws(() => pruneExpired(seed(), now, -5), TypeError, 'negative window throws');
  assert.throws(() => pruneExpired(seed(), now, NaN), TypeError, 'NaN window throws');
  assert.throws(() => pruneExpired(seed(), now, '90000'), TypeError, 'string window throws');

  // The helper cooldown caller passes 90000 — old entries go, fresh entries stay.
  const m = seed();
  assert.equal(pruneExpired(m, now, 90_000), 1);
  assert.deepEqual([...m.keys()], ['fresh']);

  // A bare call must not wipe the map.
  const bare = seed();
  assert.throws(() => pruneExpired(bare, now), TypeError);
  assert.equal(bare.size, 2, 'a bare call leaves the map untouched');
});

// ---------------------------------------------------------------------------
// item 224: refreshState drops an out-of-order response
// ---------------------------------------------------------------------------
test('refreshState ignores an older /api/state response that arrives after a newer one (item 224)', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'web/app.js'), 'utf8');
  const body = extractFn(src, 'refreshState');
  const applied = [];
  const pending = [];
  const apiStub = () => new Promise((resolve) => pending.push(resolve));
  const stateFetch = { issued: 0, applied: 0 };
  const refreshState = new Function('api', 'applyState', 'stateFetch', `${body}; return refreshState;`)(
    apiStub,
    (d) => applied.push(d.rev),
    stateFetch,
  );

  const p1 = refreshState(); // request 1 — will answer last, with stale state
  const p2 = refreshState(); // request 2 — answers first, with fresh state
  assert.equal(pending.length, 2);
  pending[1]({ rev: 2, tasks: [] });
  await p2;
  pending[0]({ rev: 1, tasks: [] });
  await p1;

  assert.deepEqual(applied, [2], 'the stale (older) response is dropped, not applied on top');
  assert.equal(stateFetch.applied, 2);

  // A later, newer request still applies.
  const p3 = refreshState();
  pending[2]({ rev: 3 });
  await p3;
  assert.deepEqual(applied, [2, 3]);

  // Non-object payloads are neither applied nor recorded as applied.
  const p4 = refreshState();
  pending[3](null);
  await p4;
  assert.deepEqual(applied, [2, 3]);
  assert.equal(stateFetch.applied, 3);
});

// ---------------------------------------------------------------------------
// item 225: student lookup matches id only
// ---------------------------------------------------------------------------
test('pre-receive findStudent matches on student id only, not display name (item 225)', () => {
  const pre = fs.readFileSync(path.join(ROOT, 'server/gate/pre-receive.mjs'), 'utf8');
  const body = extractFn(pre, 'findStudent');
  const findStudent = new Function(`${body}; return findStudent;`)();

  // Student s1's display name is "s2" — the old name fallback attributed s2's push to s1.
  const state = {
    students: {
      s1: { id: 's1', name: 's2' },
      s2: { id: 's2', name: 'Alice' },
    },
  };
  assert.equal(findStudent(state, 's1').id, 's1');
  assert.equal(findStudent(state, 's2').id, 's2', 'id lookup wins over another student\'s matching name');
  assert.equal(findStudent(state, 'Alice'), null, 'a display name alone never resolves');
  assert.equal(findStudent(state, ''), null);
  assert.equal(findStudent(null, 's1'), null);

  // git-server's push-log attribution must use the same id-only rule.
  const gs = fs.readFileSync(path.join(ROOT, 'server/git-server.js'), 'utf8');
  assert.match(gs, /students\.find\(\(s\) => s\.id === user\)/, 'processPushLog matches students by id');
  assert.ok(!/s\.name === user\b/.test(gs), 'processPushLog must not match on the display name');
  assert.ok(!/s\.name === remoteUser\b/.test(pre), 'findStudent must not match on the display name');
});

// ---------------------------------------------------------------------------
// item 226: task brief is sent no-store
// ---------------------------------------------------------------------------
test('GET /api/tasks/:id/brief is sent with Cache-Control: no-store (item 226)', { timeout: 120000 }, async () => {
  const server = await startServer();
  test.after(() => {
    try {
      server.stop();
    } catch {}
  });

  const login = await api(server, 'POST', '/api/teacher/login', { body: { pin: '1234' } });
  assert.equal(login.status, 200, `teacher login failed: ${login.text}`);
  const teacher = login.data.token;

  const made = await api(server, 'POST', '/api/teacher/tasks', {
    teacher,
    body: { title: 'Wave20 brief task', allowedFiles: ['src/features/clock.js'], points: 10, difficulty: 'easy' },
  });
  assert.equal(made.status, 200, `create task failed: ${made.text}`);
  const id = made.data.task.id;

  const brief = await api(server, 'GET', `/api/tasks/${id}/brief`, { headers: { accept: 'text/plain' } });
  assert.equal(brief.status, 200, `brief failed: ${brief.text}`);
  assert.match(brief.headers.get('cache-control') || '', /no-store/i, 'brief must be no-store');
  assert.match(brief.text, /Wave20 brief task/);
  assert.match(brief.text, /src\/features\/clock\.js/);

  // The teacher edit is reflected on the very next brief read.
  const edited = await api(server, 'PATCH', `/api/teacher/tasks/${id}`, {
    teacher,
    body: { description: 'Updated description for the brief' },
  });
  if (edited.status === 200) {
    const brief2 = await api(server, 'GET', `/api/tasks/${id}/brief`, { headers: { accept: 'text/plain' } });
    assert.match(brief2.text, /Updated description for the brief/);
    assert.match(brief2.headers.get('cache-control') || '', /no-store/i);
  }
});
