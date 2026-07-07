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

Two flavors share one engine (`shared/`):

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
  - **Vercel** — the right column follows GitHub's Deployments API and reloads the preview
    iframe whenever a new deployment for the selected PR goes live.
- **`electron/` + `renderer/` — the native Mac app** (earlier iteration, still maintained):
  embeds the real github.com PR page in a `WebContentsView` and uses a Claude API chat.
  `npm start` / `npm run dist`.

## Run the web app

```bash
npm run web        # → http://localhost:5173/web/   (no dependencies, no build step)
```

`server.js` serves the static app **and** the `/api` routes (OAuth + Cursor proxy).
Deploying to Vercel works out of the box: the repo is a static site and `api/` becomes
serverless functions running the same handlers.

### Enable the "Sign in with …" buttons (optional)

Without any configuration the app works with pasted tokens. To get real OAuth sign-in,
create OAuth apps and set env vars (locally in `.env.local`, on Vercel in project settings):

| Provider | Create the app at | Callback URL | Env vars |
|---|---|---|---|
| GitHub | github.com/settings/developers → OAuth Apps | `<origin>/api/auth/github/callback` | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` |
| Linear | linear.app/settings/api → OAuth applications | `<origin>/api/auth/linear/callback` | `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET` |

Cursor needs no OAuth app — paste an API key from **cursor.com/dashboard → Integrations**
into ⚙ Connections (optionally set `CURSOR_API_KEY` server-side as a shared default).

The buttons appear automatically when `/api/health` reports the provider as configured.
Tokens land in the browser's localStorage; GitHub/Linear are called directly from the page,
Cursor through the same-origin proxy. Nothing is stored server-side.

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

- `shared/github-core.js` — REST polling + state derivation + Vercel preview discovery
  (Deployments API → vercel[bot] comment → commit status), SHA-scoped enrichment cache.
- `shared/cursor-core.js` — Background Agents client + agent↔PR matching.
- `shared/linear-core.js` — GraphQL client, my-issues, identifier extraction.
- `server/handlers.js` — framework-free `/api` router (OAuth flows, Cursor proxy, health);
  `server.js` mounts it locally, `api/**` re-export it as Vercel functions.
- `web/` — the shell UI (sidebar, PR panel with Overview/Diff/Activity, agent console,
  preview iframe, connections modal). Vanilla JS/CSS, strict CSP.
- `electron/`, `renderer/` — the native Mac app variant.

## Tests

```bash
npm test           # 37 node:test cases, no network
```

Covers GitHub state derivation and all Vercel-discovery paths, Cursor agent
normalization/matching/launch payloads, Linear queries + identifier linking, the OAuth
handlers (state cookie, token exchange, 501-without-config), proxy path guarding, and a
full boot of the Electron main process under a mocked `electron` module.

## Design source

Built from the "AI Workspace Wireframes" Claude Design project (wireframe 1a). To iterate on
visuals against the design file from a Claude Code web session, share the project via Claude
Design's **Send to Claude Code Web**.
