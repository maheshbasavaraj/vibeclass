// Wave 3 audit items (137-141): name-dedupe cap, teacher-token helper, health detail,
// task filters, teacher export.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { api, startServer } from './_helpers.mjs';

// Point config.js at a throwaway data dir BEFORE importing any server module, so the
// in-process unit checks never touch the real data/ directory.
const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'vibeclass-unit-'));
process.env.VC_DATA_DIR = tmpData;
test.after(() => {
  try {
    fs.rmSync(tmpData, { recursive: true, force: true });
  } catch {}
});

const { uniqueStudentName, isTeacherToken, getTeacherToken, NAME_MAX } = await import('../server/auth.js');
const { initStore } = await import('../server/state.js');
await initStore();

test('isTeacherToken accepts only the real teacher token', () => {
  const tt = getTeacherToken();
  assert.equal(typeof tt, 'string');
  assert.ok(tt.length >= 16);
  assert.equal(isTeacherToken(tt), true);
  assert.equal(isTeacherToken('nope'), false);
  assert.equal(isTeacherToken(tt + 'x'), false);
  assert.equal(isTeacherToken(''), false);
  assert.equal(isTeacherToken(null), false);
});

test('uniqueStudentName keeps the dedupe suffix inside NAME_MAX', () => {
  const long = 'a'.repeat(NAME_MAX);
  const out = uniqueStudentName([long], long);
  assert.ok(out.length <= NAME_MAX, `length ${out.length} must stay <= ${NAME_MAX}`);
  assert.notEqual(out.toLowerCase(), long.toLowerCase());
  assert.ok(out.endsWith(' 2'), `expected " 2" suffix, got ${out}`);
  // second duplicate must take " 3", not collide with " 2"
  const third = uniqueStudentName([long, out], long);
  assert.ok(third.endsWith(' 3'));
  assert.ok(third.length <= NAME_MAX);
  // ordinary names keep the plain behaviour
  assert.equal(uniqueStudentName(['Asha'], 'Asha'), 'Asha 2');
  assert.equal(uniqueStudentName(['Asha'], 'Bob'), 'Bob');
});

test('wave 3 server: health detail, join dedupe, task filters, teacher export', async (t) => {
  const server = await startServer();
  t.after(async () => {
    await server.stop();
  });

  // --- item 139: /api/health detail -----------------------------------------
  const health = await api(server, 'GET', '/api/health');
  assert.equal(health.status, 200);
  assert.equal(typeof health.data.stateVersion, 'number');
  assert.ok(health.data.llm && typeof health.data.llm === 'object');
  assert.equal(health.data.llm.disabled, true, 'test server runs with LLM_DISABLED=1');
  assert.equal(health.data.llm.mode, 'disabled');
  assert.equal(health.data.limits.maxStudents, 80);
  assert.equal(health.data.limits.maxBodyKB, 256);
  assert.match(health.data.node, /^v\d+\./);

  // --- item 137: join dedupe at the 32-char cap ------------------------------
  const long = 'z'.repeat(NAME_MAX);
  const j1 = await api(server, 'POST', '/api/join', { body: { name: long } });
  const j2 = await api(server, 'POST', '/api/join', { body: { name: long } });
  assert.equal(j1.status, 200);
  assert.equal(j2.status, 200);
  assert.notEqual(j1.data.student.name.toLowerCase(), j2.data.student.name.toLowerCase());
  assert.ok(j2.data.student.name.length <= NAME_MAX);
  assert.ok(j2.data.student.name.endsWith(' 2'));
  const studentA = j1.data.student;
  const tokenA = j1.data.token;

  // --- item 140: /api/tasks filters -----------------------------------------
  const login = await api(server, 'POST', '/api/teacher/login', { body: { pin: '1234' } });
  assert.equal(login.status, 200);
  const TT = login.data.token;

  const mk = (title) => api(server, 'POST', '/api/teacher/tasks', { teacher: TT, body: { title } });
  const t1 = await mk('Alpha widget');
  const t2 = await mk('Beta widget');
  assert.equal(t1.status, 200);
  assert.equal(t2.status, 200);

  const all = await api(server, 'GET', '/api/tasks');
  assert.equal(all.status, 200);
  assert.equal(all.data.total, all.data.tasks.length);
  assert.equal(all.data.count, all.data.total);
  assert.deepEqual(all.data.filters, { status: null, owner: null });

  const backlog = await api(server, 'GET', '/api/tasks?status=backlog');
  assert.ok(backlog.data.tasks.every((x) => x.status === 'backlog'));
  assert.equal(backlog.data.count, backlog.data.tasks.length);
  assert.equal(backlog.data.filters.status, 'backlog');
  assert.equal(backlog.data.total, all.data.total);

  const bad = await api(server, 'GET', '/api/tasks?status=nonsense');
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /Unknown status filter/);

  // claim a task during a sprint, then filter by owner (id and name)
  const start = await api(server, 'POST', '/api/teacher/sprint/start', { teacher: TT });
  assert.equal(start.status, 200);
  const claim = await api(server, 'POST', `/api/tasks/${t1.data.task.id}/claim`, { token: tokenA });
  assert.equal(claim.status, 200);

  const mine = await api(server, 'GET', `/api/tasks?status=claimed&owner=${studentA.id}`);
  assert.equal(mine.status, 200);
  assert.equal(mine.data.count, 1);
  assert.equal(mine.data.tasks[0].id, t1.data.task.id);
  assert.equal(mine.data.filters.owner, studentA.id);

  const byName = await api(server, 'GET', `/api/tasks?owner=${encodeURIComponent(studentA.name)}`);
  assert.equal(byName.data.count, 1);
  assert.equal(byName.data.tasks[0].id, t1.data.task.id);

  const nobody = await api(server, 'GET', '/api/tasks?owner=s999');
  assert.equal(nobody.status, 200);
  assert.equal(nobody.data.count, 0);

  // --- item 141: /api/teacher/export ---------------------------------------
  const noAuth = await api(server, 'GET', '/api/teacher/export');
  assert.equal(noAuth.status, 401);

  const badFmt = await api(server, 'GET', '/api/teacher/export?format=xml', { teacher: TT });
  assert.equal(badFmt.status, 400);

  const exp = await api(server, 'GET', '/api/teacher/export', { teacher: TT });
  assert.equal(exp.status, 200);
  assert.equal(exp.data.totals.students, 2);
  assert.equal(exp.data.students.length, 2);
  const rowA = exp.data.students.find((r) => r.studentId === studentA.id);
  assert.ok(rowA);
  assert.equal(rowA.name, studentA.name);
  assert.equal(rowA.activeTask, 'Alpha widget');
  assert.equal(typeof rowA.points, 'number');
  assert.ok(!('token' in rowA) && !('teacherPin' in exp.data), 'export must never leak secrets');

  const csv = await api(server, 'GET', '/api/teacher/export?format=csv', { teacher: TT });
  assert.equal(csv.status, 200);
  assert.match(String(csv.headers.get('content-type')), /text\/csv/);
  assert.match(String(csv.headers.get('content-disposition')), /attachment; filename="vibeclass-results-.*\.csv"/);
  const lines = csv.text.trim().split(/\r?\n/);
  assert.equal(lines[0], 'studentId,name,points,mergedTasks,mergedPoints,completed,helpers,badges,activeTask,kudos,kudosPoints,joinedAt');
  assert.equal(lines.length, 3, 'header + 2 students');
  assert.ok(lines.some((l) => l.includes(studentA.id) && l.includes('Alpha widget')));
});
