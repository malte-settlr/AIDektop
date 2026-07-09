'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert');
const { handleApi } = require('../server/handlers');

const ORIGIN = 'https://workspace.example.com';
const ENV_FULL = {
  GITHUB_CLIENT_ID: 'ghid',
  GITHUB_CLIENT_SECRET: 'ghsecret',
  LINEAR_CLIENT_ID: 'linid',
  LINEAR_CLIENT_SECRET: 'linsecret',
  VERCEL_CLIENT_ID: 'vcid',
  VERCEL_CLIENT_SECRET: 'vcsecret',
  CURSOR_API_KEY: 'server-cursor-key',
};

let fetches;

beforeEach(() => {
  fetches = [];
});

test('health reports which providers are configured', async () => {
  const empty = await handleApi('/api/health', { env: {}, origin: ORIGIN });
  assert.deepEqual(JSON.parse(empty.body), {
    ok: true,
    githubOAuth: false,
    githubClientId: null,
    linearOAuth: false,
    vercelOAuth: false,
    cursorProxy: true,
    serverCursorKey: false,
  });

  const full = await handleApi('/api/health', { env: ENV_FULL, origin: ORIGIN });
  const body = JSON.parse(full.body);
  assert.equal(body.githubOAuth, true);
  assert.equal(body.linearOAuth, true);
  assert.equal(body.vercelOAuth, true);
  assert.equal(body.serverCursorKey, true);
});

test('oauth start 501s without config, redirects with state cookie when configured', async () => {
  const bare = await handleApi('/api/auth/github/start', { env: {}, origin: ORIGIN });
  assert.equal(bare.status, 501);
  assert.match(JSON.parse(bare.body).hint, /GITHUB_CLIENT_ID/);

  const out = await handleApi('/api/auth/github/start', { env: ENV_FULL, origin: ORIGIN });
  assert.equal(out.status, 302);
  const loc = new URL(out.headers.location);
  assert.equal(loc.origin + loc.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(loc.searchParams.get('client_id'), 'ghid');
  assert.equal(loc.searchParams.get('redirect_uri'), `${ORIGIN}/api/auth/github/callback`);
  const state = loc.searchParams.get('state');
  assert.ok(state?.length >= 16);
  assert.match(out.headers['set-cookie'], new RegExp(`aidektop_oauth_state=${state}`));
});

test('github callback rejects state mismatch and exchanges the code on success', async () => {
  const mismatch = await handleApi('/api/auth/github/callback', {
    env: ENV_FULL,
    origin: ORIGIN,
    query: { code: 'c', state: 'wrong' },
    headers: { cookie: 'aidektop_oauth_state=right' },
  });
  assert.equal(mismatch.status, 400);
  assert.match(mismatch.body, /State mismatch/);

  global.fetch = async (url, opts) => {
    fetches.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 200, json: async () => ({ access_token: 'gho_token123' }) };
  };
  const ok = await handleApi('/api/auth/github/callback', {
    env: ENV_FULL,
    origin: ORIGIN,
    query: { code: 'thecode', state: 'right' },
    headers: { cookie: 'aidektop_oauth_state=right' },
  });
  assert.equal(ok.status, 200);
  assert.equal(fetches[0].url, 'https://github.com/login/oauth/access_token');
  assert.equal(fetches[0].body.code, 'thecode');
  assert.match(ok.body, /"githubToken":"gho_token123"/);
  assert.match(ok.body, /location\.replace\('\/web\/'\)/);
});

test('linear callback posts form-encoded exchange', async () => {
  global.fetch = async (url, opts) => {
    fetches.push({ url, body: opts.body, contentType: opts.headers['content-type'] });
    return { ok: true, status: 200, json: async () => ({ access_token: 'lin_oauth_tok' }) };
  };
  const ok = await handleApi('/api/auth/linear/callback', {
    env: ENV_FULL,
    origin: ORIGIN,
    query: { code: 'lcode', state: 's1' },
    headers: { cookie: 'aidektop_oauth_state=s1' },
  });
  assert.equal(fetches[0].url, 'https://api.linear.app/oauth/token');
  assert.equal(fetches[0].contentType, 'application/x-www-form-urlencoded');
  assert.match(fetches[0].body, /grant_type=authorization_code/);
  assert.match(fetches[0].body, /code=lcode/);
  assert.match(ok.body, /"linearToken":"lin_oauth_tok"/);
});

test('health exposes the public client id but never the secret', async () => {
  const out = await handleApi('/api/health', { env: ENV_FULL, origin: ORIGIN });
  const body = JSON.parse(out.body);
  assert.equal(body.githubClientId, 'ghid');
  assert.ok(!out.body.includes('ghsecret'));
});

test('github device flow relays start and poll with client id only', async () => {
  global.fetch = async (url, opts) => {
    fetches.push({ url, body: JSON.parse(opts.body) });
    if (/device\/code/.test(url)) {
      return { ok: true, status: 200, json: async () => ({ device_code: 'dc1', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', interval: 5, expires_in: 900 }) };
    }
    return { ok: true, status: 200, json: async () => ({ error: 'authorization_pending' }) };
  };

  const noId = await handleApi('/api/auth/github/device/start', { env: {}, origin: ORIGIN, method: 'POST', body: '{}' });
  assert.equal(noId.status, 501);

  const start = await handleApi('/api/auth/github/device/start', {
    env: {},
    origin: ORIGIN,
    method: 'POST',
    body: JSON.stringify({ clientId: 'user-supplied-id' }),
  });
  assert.equal(JSON.parse(start.body).user_code, 'ABCD-1234');
  assert.equal(fetches[0].url, 'https://github.com/login/device/code');
  assert.equal(fetches[0].body.client_id, 'user-supplied-id');

  const poll = await handleApi('/api/auth/github/device/poll', {
    env: ENV_FULL,
    origin: ORIGIN,
    method: 'POST',
    body: JSON.stringify({ deviceCode: 'dc1' }),
  });
  assert.equal(JSON.parse(poll.body).error, 'authorization_pending');
  assert.equal(fetches[1].body.grant_type, 'urn:ietf:params:oauth:grant-type:device_code');
  assert.equal(fetches[1].body.client_id, 'ghid'); // env id used when none supplied

  const badPoll = await handleApi('/api/auth/github/device/poll', { env: ENV_FULL, origin: ORIGIN, method: 'POST', body: '{}' });
  assert.equal(badPoll.status, 400);
});

test('vercel callback exchanges the code and carries team_id into settings', async () => {
  global.fetch = async (url, opts) => {
    fetches.push({ url, body: opts.body, contentType: opts.headers['content-type'] });
    return { ok: true, status: 200, json: async () => ({ access_token: 'vc_tok', team_id: 'team_abc' }) };
  };
  const ok = await handleApi('/api/auth/vercel/callback', {
    env: ENV_FULL,
    origin: ORIGIN,
    query: { code: 'vcode', state: 's9' },
    headers: { cookie: 'aidektop_oauth_state=s9' },
  });
  assert.equal(fetches[0].url, 'https://api.vercel.com/v2/oauth/access_token');
  assert.equal(fetches[0].contentType, 'application/x-www-form-urlencoded');
  assert.match(fetches[0].body, /code=vcode/);
  assert.match(ok.body, /"vercelToken":"vc_tok"/);
  assert.match(ok.body, /"vercelTeamId":"team_abc"/);
});

test('vercel authorize omits the empty scope param', async () => {
  const out = await handleApi('/api/auth/vercel/start', { env: ENV_FULL, origin: ORIGIN });
  assert.equal(out.status, 302);
  const loc = new URL(out.headers.location);
  assert.equal(loc.origin + loc.pathname, 'https://vercel.com/oauth/authorize');
  assert.equal(loc.searchParams.get('client_id'), 'vcid');
  assert.equal(loc.searchParams.has('scope'), false);
});

test('vercel proxy forwards GET vN paths with the token and teamId', async () => {
  global.fetch = async (url, opts) => {
    fetches.push({ url, auth: opts.headers.Authorization });
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => '{"user":{}}' };
  };

  const bad = await handleApi('/api/vercel/oauth/token', { env: ENV_FULL, origin: ORIGIN, method: 'GET', headers: {} });
  assert.equal(bad.status, 400); // not a versioned path

  const wrongMethod = await handleApi('/api/vercel/v2/user', { env: ENV_FULL, origin: ORIGIN, method: 'POST', headers: { authorization: 'Bearer t' } });
  assert.equal(wrongMethod.status, 405);

  const noTok = await handleApi('/api/vercel/v2/user', { env: {}, origin: ORIGIN, method: 'GET', headers: {} });
  assert.equal(noTok.status, 401);

  const ok = await handleApi('/api/vercel/v6/deployments', {
    env: ENV_FULL,
    origin: ORIGIN,
    method: 'GET',
    query: { projectId: 'p1', teamId: 'team_abc' },
    headers: { authorization: 'Bearer vc_tok' },
  });
  assert.equal(ok.status, 200);
  assert.equal(fetches[0].url, 'https://api.vercel.com/v6/deployments?projectId=p1&teamId=team_abc');
  assert.equal(fetches[0].auth, 'Bearer vc_tok');
});

test('cursor proxy forwards only /v0/*, preferring the caller key over env', async () => {
  global.fetch = async (url, opts) => {
    fetches.push({ url, auth: opts.headers.Authorization });
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => '{"agents":[]}' };
  };

  const bad = await handleApi('/api/cursor/v1/evil', { env: ENV_FULL, origin: ORIGIN, method: 'GET', headers: {} });
  assert.equal(bad.status, 400);

  const traversal = await handleApi('/api/cursor/v0/../secrets', { env: ENV_FULL, origin: ORIGIN, method: 'GET', headers: {} });
  assert.equal(traversal.status, 400);

  const withUserKey = await handleApi('/api/cursor/v0/agents', {
    env: ENV_FULL,
    origin: ORIGIN,
    method: 'GET',
    query: { limit: '5' },
    headers: { authorization: 'Bearer user-key' },
  });
  assert.equal(withUserKey.status, 200);
  assert.equal(fetches[0].url, 'https://api.cursor.com/v0/agents?limit=5');
  assert.equal(fetches[0].auth, 'Bearer user-key');

  await handleApi('/api/cursor/v0/me', { env: ENV_FULL, origin: ORIGIN, method: 'GET', headers: {} });
  assert.equal(fetches[1].auth, 'Bearer server-cursor-key');

  const noKey = await handleApi('/api/cursor/v0/me', { env: {}, origin: ORIGIN, method: 'GET', headers: {} });
  assert.equal(noKey.status, 401);
});

test('unknown api routes 404, non-api paths fall through to static', async () => {
  const missing = await handleApi('/api/nope', { env: {}, origin: ORIGIN });
  assert.equal(missing.status, 404);
  assert.equal(await handleApi('/web/index.html', { env: {}, origin: ORIGIN }), null);
});
