# AI Workspace (AIDektop)

A fullscreen cockpit for AI-assisted development, implementing **wireframe 1a** of the
AI Workspace design. One screen, three columns.

```
┌────────────┬──────────────────────────────┬──────────────────────────┐
│  PROJECTS  │  PULL REQUEST                │  LIVE PREVIEW (Vercel)   │
│  PR tabs   ├──────────────────────────────┤                          │
│  Cursor    │  CURSOR AGENT CONSOLE        │  auto-reloads on every   │
│  agents    │  (conversation, follow-ups,  │  new Vercel deployment   │
│  Linear    │   launch on a PR branch)     │                          │
└────────────┴──────────────────────────────┴──────────────────────────┘
```

Two flavors share one engine (`web/shared/`):

- **`web/` — the main app.** Runs in any Chrome-like browser, wired to each tool's real
  API and login method:
  - **GitHub** — "Sign in with GitHub" (OAuth, token exchange on the server) or a PAT.
    PRs, checks, reviews, deployments polled into a live state pipeline per project.
  - **Cursor** — the [Background Agents API](https://cursor.com/dashboard) with an API key
    (that *is* Cursor's integration auth; there is no end-user OAuth). The console shows the
    agent working on the selected PR's branch, its conversation, takes follow-ups, and can
    launch a new agent on the branch. `api.cursor.com` has no CORS, so calls go through the
    app's own `/api/cursor/*` proxy.
  - **Linear** — "Sign in with Linear" (OAuth) or a personal API key (`lin_api_…`).
    GraphQL is CORS-enabled and called directly: your open issues in the sidebar, and PRs
    are linked to issues via identifiers in branch names (`malte/eng-42-…` → ENG-42).
  - **Vercel** — "Sign in with Vercel" (OAuth) or an access token. When connected, the
    right column's preview state + URL come straight from Vercel's deployment API (project
    matched to the PR's GitHub repo, newest deployment on the branch) instead of being
    inferred from GitHub. Not connected? It still follows GitHub's Deployments API. Either
    way the preview iframe reloads whenever a new deployment goes live.
- **`electron/` + `renderer/` — the native Mac app** (earlier iteration, still maintained):
  embeds the real github.com PR page in a `WebContentsView` and uses a Claude API chat.
  `npm start` / `npm run dist`.

## Run the web app

```bash
npm run web        # → http://localhost:5173/web/   (no dependencies, no build step)
```

`server.js` serves the static app **and** the `/api` routes (OAuth + Cursor/Vercel proxies).
Deploying to Vercel works out of the box: import the repo (leave the root directory at
the repo root), the static files are served as-is and `api/` becomes serverless functions
running the same handlers.

`web/` is fully self-contained (its own styles + `web/shared/` scripts), so it also renders
correctly from any plain static host, a deploy rooted at `web/`, or even `file://` —
in those cases there is no `/api`, so the one-click sign-in and the Cursor agent console
are disabled with a hint, while pasted GitHub/Linear tokens keep everything else working.

### Signing in — how it uses the sessions Chrome already has

A web page can never read another site's cookies (same-origin policy), so the app can't
*silently* borrow your github.com session for API calls. But every login flow it offers
opens **the tool's own page in your browser**, where those existing sessions live — so
each sign-in is typically a single click, never a password:

- **GitHub — "Continue with GitHub".** Two modes, picked automatically:
  - **Device Flow (default, no secret anywhere):** the app shows a short code and opens
    `github.com/login/device` — you're already signed in there, so it's confirm-and-done.
    One-time setup: create an OAuth app (github.com/settings/applications/new), tick
    **Enable Device Flow**, and provide just its *client ID* — either paste it once in
    Settings or set `GITHUB_CLIENT_ID` on the server. No client secret is ever used.
  - **Redirect OAuth (1 click, zero typing):** if `GITHUB_CLIENT_ID` **and**
    `GITHUB_CLIENT_SECRET` are set (callback `<origin>/api/auth/github/callback`), the
    button does a classic authorize-redirect instead.
- **Linear — "Continue with Linear"** (redirect OAuth) when `LINEAR_CLIENT_ID`/`SECRET`
  are set (callback `<origin>/api/auth/linear/callback`); otherwise the card's button opens
  **linear.app/settings/api in your signed-in browser** to copy a personal key.
- **Vercel — "Continue with Vercel"** ([Sign in with Vercel](https://vercel.com/docs/sign-in-with-vercel),
  redirect OAuth) when `VERCEL_CLIENT_ID`/`SECRET` are set (register the integration at
  vercel.com/dashboard/integrations/console, callback `<origin>/api/auth/vercel/callback`);
  otherwise the card's button opens **vercel.com/account/tokens in your signed-in browser**
  to copy a token. The token exchange happens server-side (never in the page), and because
  Vercel's API isn't CORS-enabled all Vercel calls go through the same-origin `/api/vercel`
  proxy. Team installs are handled automatically (the `team_id` from the exchange is
  appended as `?teamId=` on every request).
- **Cursor** has no user OAuth — its real integration auth is an API key. The card's button
  opens **cursor.com/dashboard in your signed-in browser**; paste the key once. Optionally
  set `CURSOR_API_KEY` server-side as a shared default.

Env vars go in `.env.local` locally or Vercel project settings when deployed. Tokens land
in the browser's localStorage; GitHub/Linear are called directly from the page, while
Cursor and Vercel go through the same-origin `/api/cursor` and `/api/vercel` proxies.
Nothing is stored server-side.

And the panes themselves *do* ride on Chrome's sessions: the Vercel preview iframe (and
any links you open) use your existing logins — e.g. password-protected preview deployments
work once you've unlocked them in this browser.

## What the pipeline shows

Each PR card derives its state live from the APIs:

`Cursor working/done → CI running/passed/failed → ▲ preview building/ready → review → ENG-nn`

- Cursor state comes from matching background agents to the PR (agent's PR URL, branch, or
  source ref). Launch/follow up straight from the console pane.
- New-deployment detection compares each PR's deployment id between polls — a change
  reloads the preview pane and toasts, even for background projects.
- Linear linking uses the issue identifier embedded in branch names (Linear's own
  branch-naming convention) or the PR title.

## How it's organized

- `web/shared/github-core.js` — REST polling + state derivation + Vercel preview discovery
  (Deployments API → vercel[bot] comment → commit status), SHA-scoped enrichment cache.
- `web/shared/vercel-core.js` — REST client: identity, project↔repo matching, newest
  branch deployment → preview state/URL (same shape as the GitHub-derived preview).
- `web/shared/cursor-core.js` — Background Agents client + agent↔PR matching.
- `web/shared/linear-core.js` — GraphQL client, my-issues, identifier extraction.
- `server/handlers.js` — framework-free `/api` router (OAuth flows, Cursor proxy, health);
  `server.js` mounts it locally, `api/**` re-export it as Vercel functions.
- `web/` — the shell UI (sidebar, PR panel with Overview/Diff/Activity, agent console,
  preview iframe, connections modal). Vanilla JS/CSS, strict CSP.
- `electron/`, `renderer/` — the native Mac app variant.

## Tests

```bash
npm test           # 49 node:test cases, no network
```

Covers GitHub state derivation and all Vercel-discovery paths, Vercel client
(project↔repo matching, deployment state, teamId), Cursor agent normalization/matching/
launch payloads, Linear queries + identifier linking, the OAuth handlers for all three
providers (state cookie, token exchange incl. Vercel team_id, 501-without-config), the
GitHub/Vercel/Cursor proxy path guards, and a full boot of the Electron main process
under a mocked `electron` module.

## Design source

Built from the "AI Workspace Wireframes" Claude Design project (wireframe 1a). To iterate on
visuals against the design file from a Claude Code web session, share the project via Claude
Design's **Send to Claude Code Web**.
