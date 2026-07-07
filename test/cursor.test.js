'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const Cursor = require('../web/shared/cursor-core');

let calls;

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

beforeEach(() => {
  calls = [];
});

test('normalizes agent statuses to the pipeline vocabulary', () => {
  assert.equal(Cursor.normalizeStatus('CREATING'), 'starting');
  assert.equal(Cursor.normalizeStatus('PENDING'), 'starting');
  assert.equal(Cursor.normalizeStatus('RUNNING'), 'working');
  assert.equal(Cursor.normalizeStatus('FINISHED'), 'done');
  assert.equal(Cursor.normalizeStatus('ERROR'), 'error');
  assert.equal(Cursor.normalizeStatus('EXPIRED'), 'expired');
  assert.equal(Cursor.normalizeStatus(undefined), 'unknown');
});

test('normalizeAgent extracts the repo full name and target fields', () => {
  const a = Cursor.normalizeAgent({
    id: 'bc_1',
    name: 'Fix flaky test',
    status: 'RUNNING',
    source: { repository: 'https://github.com/acme/app.git', ref: 'main' },
    target: { branchName: 'cursor/fix-flaky', prUrl: 'https://github.com/acme/app/pull/9', url: 'https://cursor.com/agents/bc_1' },
    createdAt: '2026-07-06T00:00:00Z',
  });
  assert.equal(a.repoFullName, 'acme/app');
  assert.equal(a.status, 'working');
  assert.equal(a.branchName, 'cursor/fix-flaky');
  assert.equal(a.prUrl, 'https://github.com/acme/app/pull/9');
});

test('agentForPr matches by PR url, then branch, then source ref', () => {
  const pr = { htmlUrl: 'https://github.com/acme/app/pull/9', branch: 'cursor/fix-flaky', repo: 'acme/app' };
  const byUrl = { id: '1', prUrl: pr.htmlUrl, branchName: 'other', repoFullName: 'acme/app', sourceRef: '' };
  const byBranch = { id: '2', prUrl: '', branchName: 'cursor/fix-flaky', repoFullName: 'acme/app', sourceRef: '' };
  const bySourceRef = { id: '3', prUrl: '', branchName: '', repoFullName: 'acme/app', sourceRef: 'cursor/fix-flaky' };
  const unrelated = { id: '4', prUrl: '', branchName: 'main', repoFullName: 'other/repo', sourceRef: '' };

  assert.equal(Cursor.agentForPr([unrelated, byBranch, byUrl], pr).id, '1');
  assert.equal(Cursor.agentForPr([unrelated, byBranch], pr).id, '2');
  assert.equal(Cursor.agentForPr([unrelated, bySourceRef], pr).id, '3');
  assert.equal(Cursor.agentForPr([unrelated], pr), null);
});

test('listAgents hits /v0/agents with the API key and maps results', async () => {
  global.fetch = async (url, opts) => {
    calls.push({ url, opts });
    return jsonResponse({ agents: [{ id: 'bc_1', status: 'FINISHED', source: { repository: 'https://github.com/a/b' }, target: {} }] });
  };
  const c = new Cursor('key123');
  const agents = await c.listAgents(5);
  assert.equal(calls[0].url, 'https://api.cursor.com/v0/agents?limit=5');
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer key123');
  assert.equal(agents[0].status, 'done');
  assert.equal(agents[0].repoFullName, 'a/b');
});

test('launch posts prompt + source and returns the normalized agent', async () => {
  global.fetch = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    return jsonResponse({ id: 'bc_9', status: 'CREATING', source: { repository: 'https://github.com/a/b', ref: 'claude/x' }, target: {} });
  };
  const c = new Cursor('k');
  const agent = await c.launch({ repository: 'https://github.com/a/b', ref: 'claude/x', prompt: 'Fix the tests' });
  assert.equal(calls[0].url, 'https://api.cursor.com/v0/agents');
  assert.deepEqual(calls[0].body, {
    prompt: { text: 'Fix the tests' },
    source: { repository: 'https://github.com/a/b', ref: 'claude/x' },
  });
  assert.equal(agent.status, 'starting');
});

test('conversation maps message types to chat roles', async () => {
  global.fetch = async () =>
    jsonResponse({
      messages: [
        { id: 'm1', type: 'user_message', text: 'Do the thing' },
        { id: 'm2', type: 'assistant_message', text: 'Done — pushed 2 commits.' },
        { id: 'm3', type: 'assistant_message', text: '' },
      ],
    });
  const c = new Cursor('k');
  const convo = await c.conversation('bc_1');
  assert.deepEqual(convo, [
    { id: 'm1', role: 'user', text: 'Do the thing' },
    { id: 'm2', role: 'assistant', text: 'Done — pushed 2 commits.' },
  ]);
});

test('surfaces API errors with status and message', async () => {
  global.fetch = async () => jsonResponse({ error: { message: 'invalid api key' } }, 401);
  const c = new Cursor('bad');
  await assert.rejects(c.me(), /Cursor API 401: invalid api key/);
});
