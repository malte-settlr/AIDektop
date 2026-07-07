'use strict';

const { handleApi } = require('./handlers');

/**
 * Adapter that turns any Vercel Node function invocation into a call to the
 * shared handleApi router. Every file under api/ re-exports this — the route
 * is derived from the request path, so the wrappers stay identical.
 */
module.exports = async (req, res) => {
  const proto = req.headers['x-forwarded-proto'] || 'https';
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const url = new URL(req.url, `${proto}://${host}`);

  let body = req.body ?? null;
  if (body && typeof body !== 'string') body = JSON.stringify(body);

  try {
    const out = await handleApi(url.pathname, {
      env: process.env,
      origin: `${proto}://${host}`,
      method: req.method,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      body,
    });
    res.statusCode = out.status;
    for (const [k, v] of Object.entries(out.headers || {})) res.setHeader(k, v);
    res.end(out.body);
  } catch (err) {
    res.statusCode = 500;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: err.message }));
  }
};
