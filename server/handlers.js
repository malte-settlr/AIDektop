'use strict';

const crypto = require('crypto');

/**
 * Framework-free API handlers, shared by:
 *   - server.js        (local dev:  npm run web)
 *   - api/*.js         (Vercel serverless functions)
 *
 * Routes:
 *   GET  /api/health                      → which providers are configured
 *   GET  /api/auth/github/start           → redirect to GitHub OAuth authorize
 *   GET  /api/auth/github/callback        → code→token exchange (client secret
 *                                           lives here), hand token to the SPA
 *   GET  /api/auth/linear/start           → redirect to Linear OAuth authorize
 *   GET  /api/auth/linear/callback        → code→token exchange, hand to SPA
 *   ANY  /api/cursor/v0/*                 → same-origin proxy to api.cursor.com
 *                                           (their API has no CORS; the browser
 *                                           can't call it directly)
 *
 * OAuth apps are configured via env vars:
 *   GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET   (callback: <origin>/api/auth/github/callback)
 *   LINEAR_CLIENT_ID / LINEAR_CLIENT_SECRET   (callback: <origin>/api/auth/linear/callback)
 *   CURSOR_API_KEY  (optional server-side default for the proxy)
 *
 * The token handoff: the callback responds with a tiny same-origin page that
 * merges the token into the SPA's localStorage settings and redirects to /web/.
 */

const STATE_COOKIE = 'aidektop_oauth_state';

const html = (body, status = 200) => ({
  status,
  headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  body,
});

const json = (obj, status = 200) => ({
  status,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  body: JSON.stringify(obj),
});

const redirect = (location, extraHeaders = {}) => ({
  status: 302,
  headers: { location, ...extraHeaders },
  body: '',
});

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** Callback page that stores the token in the SPA's localStorage and returns to it. */
function tokenHandoffPage(patch) {
  return html(`<!DOCTYPE html><meta charset="utf-8"><title>Signing in…</title>
<body style="background:#0a0d12;color:#8b98ab;font-family:-apple-system,sans-serif;display:grid;place-items:center;height:100vh;margin:0">
<div>Signing in…</div>
<script>
  try {
    const KEY = 'aidektop.web.settings';
    const s = JSON.parse(localStorage.getItem(KEY) || '{}');
    Object.assign(s, ${JSON.stringify(patch)});
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch (e) {}
  location.replace('/web/');
</script></body>`);
}

function errorPage(provider, message) {
  return html(`<!DOCTYPE html><meta charset="utf-8"><title>Sign-in failed</title>
<body style="background:#0a0d12;color:#e8eef7;font-family:-apple-system,sans-serif;display:grid;place-items:center;height:100vh;margin:0">
<div style="max-width:420px;text-align:center">
  <div style="font-size:17px;font-weight:700;margin-bottom:8px">${provider} sign-in failed</div>
  <div style="color:#8b98ab;font-size:13px;line-height:1.6">${String(message).replace(/</g, '&lt;')}</div>
  <div style="margin-top:16px"><a href="/web/" style="color:#5ea0ff">← back to AI Workspace</a></div>
</div></body>`, 400);
}

/* ───────────────────────────── provider configs ─────────────────────────── */

const PROVIDERS = {
  github: {
    label: 'GitHub',
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    scope: 'repo read:user',
    settingsKey: 'githubToken',
    clientId: (env) => env.GITHUB_CLIENT_ID,
    clientSecret: (env) => env.GITHUB_CLIENT_SECRET,
    authorizeParams: () => ({}),
    async exchange({ env, code, redirectUri }) {
      const res = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          client_id: env.GITHUB_CLIENT_ID,
          client_secret: env.GITHUB_CLIENT_SECRET,
          code,
          redirect_uri: redirectUri,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.access_token) {
        throw new Error(data.error_description || data.error || `token exchange failed (${res.status})`);
      }
      return { token: data.access_token, patch: {} };
    },
  },
  linear: {
    label: 'Linear',
    authorizeUrl: 'https://linear.app/oauth/authorize',
    tokenUrl: 'https://api.linear.app/oauth/token',
    scope: 'read',
    settingsKey: 'linearToken',
    clientId: (env) => env.LINEAR_CLIENT_ID,
    clientSecret: (env) => env.LINEAR_CLIENT_SECRET,
    authorizeParams: () => ({ response_type: 'code', prompt: 'consent' }),
    async exchange({ env, code, redirectUri }) {
      const form = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: env.LINEAR_CLIENT_ID,
        client_secret: env.LINEAR_CLIENT_SECRET,
        redirect_uri: redirectUri,
        code,
      });
      const res = await fetch('https://api.linear.app/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.access_token) {
        throw new Error(data.error_description || data.error || `token exchange failed (${res.status})`);
      }
      return { token: data.access_token, patch: {} };
    },
  },
  vercel: {
    label: 'Vercel',
    // "Sign in with Vercel" — OAuth 2.0 (https://vercel.com/docs/sign-in-with-vercel)
    authorizeUrl: 'https://vercel.com/oauth/authorize',
    tokenUrl: 'https://api.vercel.com/v2/oauth/access_token',
    scope: '', // Vercel scopes are set on the integration, not per-request
    settingsKey: 'vercelToken',
    clientId: (env) => env.VERCEL_CLIENT_ID,
    clientSecret: (env) => env.VERCEL_CLIENT_SECRET,
    authorizeParams: () => ({}),
    async exchange({ env, code, redirectUri }) {
      const form = new URLSearchParams({
        client_id: env.VERCEL_CLIENT_ID,
        client_secret: env.VERCEL_CLIENT_SECRET,
        code,
        redirect_uri: redirectUri,
      });
      const res = await fetch('https://api.vercel.com/v2/oauth/access_token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: form.toString(),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.access_token) {
        throw new Error(data.error_description || data.error || `token exchange failed (${res.status})`);
      }
      // team_id is non-null when installed on a Vercel team; the API needs it
      // appended as ?teamId= on every request, so carry it into settings too
      return { token: data.access_token, patch: { vercelTeamId: data.team_id || '' } };
    },
  },
};

function providerConfigured(name, env) {
  const p = PROVIDERS[name];
  return !!(p && p.clientId(env) && p.clientSecret(env));
}

/* ──────────────────────────────── handlers ──────────────────────────────── */

async function authStart(name, { env, origin }) {
  const p = PROVIDERS[name];
  if (!providerConfigured(name, env)) {
    return json(
      {
        error: `${p.label} OAuth is not configured on this deployment`,
        hint: `Set ${name.toUpperCase()}_CLIENT_ID and ${name.toUpperCase()}_CLIENT_SECRET (callback URL: ${origin}/api/auth/${name}/callback), or paste a token manually in Settings.`,
      },
      501
    );
  }
  const state = crypto.randomBytes(16).toString('hex');
  const params = new URLSearchParams({
    client_id: p.clientId(env),
    redirect_uri: `${origin}/api/auth/${name}/callback`,
    ...(p.scope ? { scope: p.scope } : {}),
    state,
    ...p.authorizeParams(),
  });
  return redirect(`${p.authorizeUrl}?${params}`, {
    'set-cookie': `${STATE_COOKIE}=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600`,
  });
}

async function authCallback(name, { env, origin, query, cookies }) {
  const p = PROVIDERS[name];
  if (query.error) return errorPage(p.label, query.error_description || query.error);
  if (!query.code) return errorPage(p.label, 'Missing authorization code.');
  if (!query.state || query.state !== cookies[STATE_COOKIE]) {
    return errorPage(p.label, 'State mismatch — please try signing in again.');
  }
  try {
    const { token, patch } = await p.exchange({ env, code: query.code, redirectUri: `${origin}/api/auth/${name}/callback` });
    return tokenHandoffPage({ [p.settingsKey]: token, [`${name}AuthMode`]: 'oauth', ...patch });
  } catch (err) {
    return errorPage(p.label, err.message);
  }
}

/**
 * GitHub OAuth Device Flow relay — the "quick actual login".
 *
 * Needs only a public client_id (no secret): the user confirms a short code
 * on github.com's own device page, where their existing browser session is
 * already signed in, so it's typically a single click. GitHub's device
 * endpoints have no CORS, hence this same-origin relay.
 *
 *   start → POST github.com/login/device/code        {client_id, scope}
 *   poll  → POST github.com/login/oauth/access_token {client_id, device_code, grant_type}
 */
async function githubDevice(step, { env, payload }) {
  const clientId = payload.clientId || env.GITHUB_CLIENT_ID;
  if (!clientId) {
    return json(
      {
        error: 'no_client_id',
        hint: 'Set GITHUB_CLIENT_ID on the server or paste an OAuth app client ID (with Device Flow enabled) in Settings — no secret needed.',
      },
      501
    );
  }
  const url = step === 'start' ? 'https://github.com/login/device/code' : 'https://github.com/login/oauth/access_token';
  const body =
    step === 'start'
      ? { client_id: clientId, scope: 'repo read:user' }
      : { client_id: clientId, device_code: payload.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' };
  if (step === 'poll' && !payload.deviceCode) return json({ error: 'deviceCode required' }, 400);

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  // pass GitHub's response through verbatim — the client handles
  // authorization_pending / slow_down / expired_token itself
  return json(data, res.ok ? 200 : res.status);
}

/** Same-origin proxy to api.cursor.com (which has no CORS). Only /v0/* passes. */
async function cursorProxy({ env, method, path, query, headers, body }) {
  if (!/^v0\/[\w\-./?=&%]*$/.test(path) || path.includes('..')) {
    return json({ error: 'Only /v0/* is proxied' }, 400);
  }
  if (!['GET', 'POST', 'DELETE'].includes(method)) return json({ error: 'Method not allowed' }, 405);

  const auth = headers.authorization || (env.CURSOR_API_KEY ? `Bearer ${env.CURSOR_API_KEY}` : null);
  if (!auth) return json({ error: 'No Cursor API key — add one in Settings' }, 401);

  const qs = query && Object.keys(query).length ? `?${new URLSearchParams(query)}` : '';
  const res = await fetch(`https://api.cursor.com/${path}${qs}`, {
    method,
    headers: {
      Authorization: auth,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: { 'content-type': res.headers.get('content-type') || 'application/json', 'cache-control': 'no-store' },
    body: text,
  };
}

/**
 * Same-origin read proxy to api.vercel.com. Vercel's API isn't CORS-enabled,
 * and its OAuth token shouldn't be exposed to the page — so the browser sends
 * the token in the Authorization header and this relay forwards GETs to
 * versioned endpoints (/v6/deployments, /v9/projects, /v2/user, …).
 */
async function vercelProxy({ env, method, path, query, headers }) {
  if (!/^v\d+\/[\w\-./]*$/.test(path) || path.includes('..')) {
    return json({ error: 'Only versioned /vN/* paths are proxied' }, 400);
  }
  if (method !== 'GET') return json({ error: 'Only GET is proxied' }, 405);

  const auth = headers.authorization || (env.VERCEL_TOKEN ? `Bearer ${env.VERCEL_TOKEN}` : null);
  if (!auth) return json({ error: 'No Vercel token — sign in first' }, 401);

  const qs = query && Object.keys(query).length ? `?${new URLSearchParams(query)}` : '';
  const res = await fetch(`https://api.vercel.com/${path}${qs}`, {
    method: 'GET',
    headers: { Authorization: auth },
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: { 'content-type': res.headers.get('content-type') || 'application/json', 'cache-control': 'no-store' },
    body: text,
  };
}

/**
 * Route an /api request. Returns {status, headers, body} or null when the
 * path is not an API route (the caller then serves static files).
 */
async function handleApi(pathname, { env = process.env, origin, method = 'GET', query = {}, headers = {}, body = null } = {}) {
  const cookies = parseCookies(headers.cookie);

  if (pathname === '/api/health') {
    return json({
      ok: true,
      githubOAuth: providerConfigured('github', env),
      // the client id is public by design — with it alone, Device Flow works
      // (no secret anywhere); the secret never leaves the server
      githubClientId: env.GITHUB_CLIENT_ID || null,
      linearOAuth: providerConfigured('linear', env),
      vercelOAuth: providerConfigured('vercel', env),
      cursorProxy: true,
      serverCursorKey: !!env.CURSOR_API_KEY,
    });
  }

  const device = pathname.match(/^\/api\/auth\/github\/device\/(start|poll)$/);
  if (device) {
    if (method !== 'POST') return json({ error: 'POST only' }, 405);
    let payload = {};
    try {
      payload = body ? JSON.parse(body) : {};
    } catch {
      return json({ error: 'Invalid JSON body' }, 400);
    }
    return githubDevice(device[1], { env, payload });
  }

  const auth = pathname.match(/^\/api\/auth\/(github|linear|vercel)\/(start|callback)$/);
  if (auth) {
    const [, name, step] = auth;
    return step === 'start'
      ? authStart(name, { env, origin })
      : authCallback(name, { env, origin, query, cookies });
  }

  const cursor = pathname.match(/^\/api\/cursor\/(.*)$/);
  if (cursor) {
    return cursorProxy({ env, method, path: cursor[1], query, headers, body });
  }

  const vercel = pathname.match(/^\/api\/vercel\/(.*)$/);
  if (vercel) {
    return vercelProxy({ env, method, path: vercel[1], query, headers });
  }

  if (pathname.startsWith('/api/')) return json({ error: 'Not found' }, 404);
  return null;
}

module.exports = { handleApi, providerConfigured };
