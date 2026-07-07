'use strict';

/**
 * Local dev server for the web app:  npm run web  →  http://localhost:5173/web/
 *
 * Serves the repo as static files and mounts the same /api handlers that run
 * as Vercel functions in production (server/handlers.js): GitHub/Linear OAuth
 * and the Cursor API proxy. No dependencies.
 *
 * Env vars (optional, enable "Sign in with …" buttons):
 *   GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET
 *   LINEAR_CLIENT_ID / LINEAR_CLIENT_SECRET
 *   CURSOR_API_KEY (server-side default for the proxy)
 * Also read from a local .env.local file (KEY=VALUE lines).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { handleApi } = require('./server/handlers');

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 5173;

// merge .env.local into process.env (dev convenience, never committed)
try {
  for (const line of fs.readFileSync(path.join(ROOT, '.env.local'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {
  // no .env.local — fine
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || `localhost:${PORT}`}`);

  // ── API routes ──
  if (url.pathname.startsWith('/api/')) {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const out = await handleApi(url.pathname, {
        env: process.env,
        origin: `http://${req.headers.host || `localhost:${PORT}`}`,
        method: req.method,
        query: Object.fromEntries(url.searchParams),
        headers: req.headers,
        body: body || null,
      });
      res.writeHead(out.status, out.headers);
      return res.end(out.body);
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ── static files ──
  if (url.pathname === '/') {
    res.writeHead(302, { location: '/web/' });
    return res.end();
  }
  let file = path.normalize(path.join(ROOT, decodeURIComponent(url.pathname)));
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || /node_modules|\.git|\.env/.test(file)) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    return res.end('Not found');
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

server.listen(PORT, () => {
  console.log(`AI Workspace (web) → http://localhost:${PORT}/web/`);
  console.log(
    `OAuth: GitHub ${process.env.GITHUB_CLIENT_ID ? 'configured' : 'not configured'}, Linear ${process.env.LINEAR_CLIENT_ID ? 'configured' : 'not configured'} · Cursor proxy active`
  );
});
