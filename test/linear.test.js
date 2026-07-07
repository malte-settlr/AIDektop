'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const Linear = require('../web/shared/linear-core');

let calls;

function gqlResponse(data, { status = 200, errors } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({ ...(data !== undefined ? { data } : {}), ...(errors ? { errors } : {}) }),
  };
}

beforeEach(() => {
  calls = [];
});

test('issueRefFrom finds identifiers in branch names and titles', () => {
  assert.equal(Linear.issueRefFrom('malte/eng-123-fix-thing'), 'ENG-123');
  assert.equal(Linear.issueRefFrom('feature/no-ref', 'Fix crash (ABC-42)'), 'ABC-42');
  assert.equal(Linear.issueRefFrom('claude/ai-workspace-mac-app-n0hbg3'), null);
  assert.equal(Linear.issueRefFrom('main', 'plain title'), null);
});

test('personal API keys are sent raw, OAuth tokens as Bearer', () => {
  assert.equal(new Linear('lin_api_abc').authHeader(), 'lin_api_abc');
  assert.equal(new Linear('oauth_xyz').authHeader(), 'Bearer oauth_xyz');
});

test('myIssues queries assigned issues and maps state colors', async () => {
  global.fetch = async (url, opts) => {
    calls.push({ url, headers: opts.headers, body: JSON.parse(opts.body) });
    return gqlResponse({
      viewer: {
        assignedIssues: {
          nodes: [
            {
              id: 'u1',
              identifier: 'ENG-123',
              title: 'Fix onboarding crash',
              url: 'https://linear.app/acme/issue/ENG-123',
              branchName: 'malte/eng-123-fix-onboarding-crash',
              updatedAt: '2026-07-06T00:00:00Z',
              state: { name: 'In Progress', color: '#f2c94c', type: 'started' },
              project: { name: 'Mobile' },
            },
          ],
        },
      },
    });
  };
  const l = new Linear('lin_api_k');
  const issues = await l.myIssues(10);
  assert.equal(calls[0].url, 'https://api.linear.app/graphql');
  assert.equal(calls[0].headers.Authorization, 'lin_api_k');
  assert.match(calls[0].body.query, /assignedIssues/);
  assert.equal(issues[0].identifier, 'ENG-123');
  assert.equal(issues[0].state.color, '#f2c94c');
  assert.equal(issues[0].project, 'Mobile');
});

test('issue() caches results and returns null for unknown identifiers', async () => {
  let hits = 0;
  global.fetch = async () => {
    hits++;
    return gqlResponse(undefined, { errors: [{ message: 'Entity not found' }] });
  };
  const l = new Linear('lin_api_k');
  assert.equal(await l.issue('ZZZ-999'), null);
  assert.equal(await l.issue('zzz-999'), null); // cached (case-insensitive)
  assert.equal(hits, 1);
});

test('gql surfaces GraphQL errors with the message', async () => {
  global.fetch = async () => gqlResponse(undefined, { errors: [{ message: 'rate limited' }] });
  const l = new Linear('lin_api_k');
  await assert.rejects(l.viewer(), /Linear API 200: rate limited/);
});
