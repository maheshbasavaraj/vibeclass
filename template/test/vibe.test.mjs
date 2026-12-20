import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRemoteUrl, renderTaskMd } from '../vibe.mjs';

test('parseRemoteUrl extracts base and token from a class clone URL', () => {
  const r = parseRemoteUrl('http://s1:abc123def456@localhost:4321/git/class.git');
  assert.equal(r.base, 'http://localhost:4321');
  assert.equal(r.user, 's1');
  assert.equal(r.token, 'abc123def456');
  assert.equal(r.host, 'localhost:4321');
});

test('parseRemoteUrl handles LAN hosts, https and encoded passwords', () => {
  const lan = parseRemoteUrl('http://s12:deadbeef@192.168.1.24:4321/git/class.git');
  assert.equal(lan.base, 'http://192.168.1.24:4321');
  assert.equal(lan.token, 'deadbeef');

  const tls = parseRemoteUrl('https://s2:tok@class.example.com/git/class.git');
  assert.equal(tls.base, 'https://class.example.com');
  assert.equal(tls.token, 'tok');
});

test('parseRemoteUrl rejects URLs without credentials or wrong protocol', () => {
  assert.throws(() => parseRemoteUrl('http://localhost:4321/git/class.git'), /credentials/i);
  assert.throws(() => parseRemoteUrl('git@github.com:org/class.git'), /unrecognized|http/i);
  assert.throws(() => parseRemoteUrl('ssh://git@host/class.git'), /http/i);
  assert.throws(() => parseRemoteUrl(''), /no remote URL/i);
});

test('renderTaskMd includes title, description, acceptance, allowedFiles and branch', () => {
  const md = renderTaskMd({
    id: 3,
    title: 'Todo widget',
    description: 'Build a todo list.',
    acceptance: ['adds items', 'removes items'],
    allowedFiles: ['src/features/todo-*.js', 'test/todo-*.test.mjs'],
    branch: 'task-3-todo-widget',
    points: 20,
    difficulty: 'medium',
  });
  assert.match(md, /^# Task #3 — Todo widget/);
  assert.match(md, /Build a todo list\./);
  assert.match(md, /- \[ \] adds items/);
  assert.match(md, /`src\/features\/todo-\*\.js`/);
  assert.match(md, /`test\/todo-\*\.test\.mjs`/);
  assert.match(md, /task-3-todo-widget/);
});
