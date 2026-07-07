'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const GitHub = require('../web/shared/github-core');

/* Router-based fetch mock: maps URL substrings to JSON responses. */
let routes;
let calls;

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

global.fetch = async (url) => {
  calls.push(url);
  for (const [pattern, body] of routes) {
    if (url.includes(pattern)) {
      return typeof body === 'function' ? body(url) : jsonResponse(body, { headers: { 'x-ratelimit-remaining': '4980', 'x-ratelimit-limit': '5000' } });
    }
  }
  return jsonResponse({ message: 'Not Found' }, { status: 404 });
};

beforeEach(() => {
  routes = [];
  calls = [];
});

const basePr = {
  number: 7,
  title: 'Add workspace layout',
  draft: true,
  html_url: 'https://github.com/acme/app/pull/7',
  updated_at: '2026-07-06T05:00:00Z',
  created_at: '2026-07-05T05:00:00Z',
  user: { login: 'malte', avatar_url: '' },
  body: '🤖 Generated with Claude Code',
  head: { ref: 'claude/workspace-abc', sha: 'abc123def456' },
  base: { ref: 'main' },
};

test('derives claude/CI/preview/review pipeline states (deployments path)', async () => {
  routes = [
    ['/pulls?state=open', [basePr]],
    ['/check-runs', { check_runs: [
      { status: 'completed', conclusion: 'success' },
      { status: 'in_progress', conclusion: null },
    ] }],
    ['/commits/abc123def456/status', { statuses: [{ context: 'vercel', state: 'pending', id: 1 }] }],
    ['/pulls/7/reviews', []],
    ['/deployments/55/statuses', [{ state: 'success', environment_url: 'https://app-git-claude-workspace-acme.vercel.app' }]],
    ['/deployments?sha=abc123def456', [{ id: 55, environment: 'Preview' }]],
  ];
  const gh = new GitHub('token');
  const { repos, rateLimit } = await gh.pollRepos(['acme/app']);
  const pr = repos[0].prs[0];

  assert.equal(pr.key, 'acme/app#7');
  assert.equal(pr.claude.involved, true);
  assert.equal(pr.claude.state, 'working'); // draft PR → session in progress
  assert.equal(pr.checks.state, 'running');
  assert.equal(pr.checks.passed, 1);
  assert.equal(pr.checks.running, 1);
  assert.equal(pr.preview.state, 'ready');
  assert.equal(pr.preview.url, 'https://app-git-claude-workspace-acme.vercel.app');
  assert.equal(pr.preview.deployKey, 'deployment-55');
  assert.equal(pr.review, 'none');
  assert.equal(rateLimit.remaining, 4980);
});

test('falls back to vercel[bot] comment when no deployments exist', async () => {
  routes = [
    ['/pulls?state=open', [{ ...basePr, draft: false }]],
    ['/check-runs', { check_runs: [{ status: 'completed', conclusion: 'success' }] }],
    ['/commits/abc123def456/status', { statuses: [] }],
    ['/pulls/7/reviews', [{ user: { login: 'reviewer' }, state: 'APPROVED' }]],
    ['/deployments?sha=abc123def456', []],
    ['/issues/7/comments', [
      { id: 900, user: { login: 'vercel[bot]' }, body: 'Deployment ready!\n[Visit Preview](https://app-abc123-acme.vercel.app)' },
    ]],
  ];
  const gh = new GitHub('token');
  const { repos } = await gh.pollRepos(['acme/app']);
  const pr = repos[0].prs[0];

  assert.equal(pr.claude.state, 'done');
  assert.equal(pr.checks.state, 'passed');
  assert.equal(pr.preview.state, 'ready');
  assert.equal(pr.preview.url, 'https://app-abc123-acme.vercel.app');
  assert.match(pr.preview.deployKey, /^comment-900/);
  assert.equal(pr.review, 'approved');
});

test('reports building while a deployment has no success status', async () => {
  routes = [
    ['/pulls?state=open', [basePr]],
    ['/check-runs', { check_runs: [] }],
    ['/commits/abc123def456/status', { statuses: [] }],
    ['/pulls/7/reviews', []],
    ['/deployments/55/statuses', [{ state: 'in_progress' }]],
    ['/deployments?sha=abc123def456', [{ id: 55 }]],
  ];
  const gh = new GitHub('token');
  const { repos } = await gh.pollRepos(['acme/app']);
  const pr = repos[0].prs[0];
  assert.equal(pr.preview.state, 'building');
  assert.equal(pr.checks.state, 'none');
});

test('caches enrichment per head SHA within the TTL', async () => {
  routes = [
    ['/pulls?state=open', [basePr]],
    ['/check-runs', { check_runs: [] }],
    ['/commits/abc123def456/status', { statuses: [] }],
    ['/pulls/7/reviews', []],
    ['/deployments?sha=abc123def456', []],
    ['/issues/7/comments', []],
  ];
  const gh = new GitHub('token');
  await gh.pollRepos(['acme/app'], { ttlMs: 60000 });
  const callsAfterFirst = calls.length;
  await gh.pollRepos(['acme/app'], { ttlMs: 60000 });
  // second poll only re-lists PRs — enrichment came from cache
  assert.equal(calls.length, callsAfterFirst + 1);
});

test('surfaces per-repo errors without failing the poll', async () => {
  routes = [['/repos/acme/gone/pulls', (url) => jsonResponse({ message: 'Not Found' }, { status: 404 })]];
  const gh = new GitHub('token');
  const { repos } = await gh.pollRepos(['acme/gone', 'bad-format']);
  assert.match(repos[0].error, /404/);
  assert.equal(repos[1].error, 'Use the owner/name format');
});
