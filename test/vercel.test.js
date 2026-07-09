'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const Vercel = require('../web/shared/vercel-core');

let calls;

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

beforeEach(() => {
  calls = [];
});

test('normalizeState maps Vercel readyStates to the pipeline vocabulary', () => {
  assert.equal(Vercel.normalizeState('READY'), 'ready');
  assert.equal(Vercel.normalizeState('BUILDING'), 'building');
  assert.equal(Vercel.normalizeState('QUEUED'), 'building');
  assert.equal(Vercel.normalizeState('ERROR'), 'failed');
  assert.equal(Vercel.normalizeState('CANCELED'), 'none');
  assert.equal(Vercel.normalizeState(''), 'none');
});

test('appends teamId to every request when the token is team-scoped', async () => {
  global.fetch = async (url, opts) => {
    calls.push({ url, auth: opts.headers.Authorization });
    return jsonResponse({ user: { username: 'malte', email: 'm@x.com' } });
  };
  const v = new Vercel('vc_tok', { teamId: 'team_abc' });
  const u = await v.user();
  assert.equal(calls[0].url, 'https://api.vercel.com/v2/user?teamId=team_abc');
  assert.equal(calls[0].auth, 'Bearer vc_tok');
  assert.equal(u.username, 'malte');
});

test('personal (no team) requests omit teamId', async () => {
  global.fetch = async (url) => {
    calls.push(url);
    return jsonResponse({ user: { username: 'malte' } });
  };
  const v = new Vercel('vc_tok');
  await v.user();
  assert.equal(calls[0], 'https://api.vercel.com/v2/user');
});

test('previewForPr matches the GitHub-linked project and returns the newest branch deployment', async () => {
  global.fetch = async (url) => {
    calls.push(url);
    if (url.includes('/v9/projects')) {
      return jsonResponse({
        projects: [
          { id: 'prj_other', name: 'other', link: { type: 'github', org: 'acme', repo: 'other' } },
          { id: 'prj_app', name: 'app', link: { type: 'github', org: 'malte-settlr', repo: 'AIDektop' } },
        ],
      });
    }
    // deployments for prj_app
    return jsonResponse({
      deployments: [
        { uid: 'dpl_main', url: 'app-main.vercel.app', state: 'READY', meta: { githubCommitRef: 'main' } },
        { uid: 'dpl_feat2', url: 'app-feat-2.vercel.app', state: 'BUILDING', meta: { githubCommitRef: 'feature/x' } },
        { uid: 'dpl_feat1', url: 'app-feat-1.vercel.app', state: 'READY', meta: { githubCommitRef: 'feature/x' } },
      ],
    });
  };
  const v = new Vercel('vc_tok');
  const preview = await v.previewForPr({ repo: 'malte-settlr/AIDektop', branch: 'feature/x' });
  assert.equal(preview.projectId, 'prj_app');
  assert.equal(preview.state, 'building'); // newest on the branch
  assert.equal(preview.url, 'https://app-feat-2.vercel.app');
  assert.equal(preview.deployKey, 'vercel-dpl_feat2');
  assert.match(calls[1], /projectId=prj_app/);
});

test('previewForPr returns null when no project is linked to the repo', async () => {
  global.fetch = async () => jsonResponse({ projects: [] });
  const v = new Vercel('vc_tok');
  assert.equal(await v.previewForPr({ repo: 'x/y', branch: 'main' }), null);
});

test('projects are cached within the TTL', async () => {
  let hits = 0;
  global.fetch = async () => {
    hits++;
    return jsonResponse({ projects: [] });
  };
  const v = new Vercel('vc_tok');
  await v.projects();
  await v.projects();
  assert.equal(hits, 1);
});

test('surfaces API errors with status and message', async () => {
  global.fetch = async () => jsonResponse({ error: { message: 'forbidden' } }, 403);
  const v = new Vercel('bad');
  await assert.rejects(v.user(), /Vercel API 403: forbidden/);
});
