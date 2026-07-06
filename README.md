# AI Workspace (AIDektop)

A fullscreen cockpit for AI-assisted development, implementing **wireframe 1a** of the
AI Workspace design. One screen, three columns — available as a **native Mac app** and as a
**web app** that runs in any Chrome-like browser.

```
┌────────────┬──────────────────────────────┬──────────────────────────┐
│  PROJECTS  │  PULL REQUEST                │  LIVE PREVIEW (Vercel)   │
│            │                              │                          │
│  PR tabs   ├──────────────────────────────┤  auto-reloads on every   │
│  w/ state  │  CLAUDE CHAT                 │  new Vercel deployment   │
│  pipeline  │  (Claude API, streaming)     │                          │
└────────────┴──────────────────────────────┴──────────────────────────┘
```

- **Left — project tabs.** Every open PR of your configured repos, with a live state
  pipeline derived from the GitHub API: `Claude working/done → CI → Vercel preview → review`.
  Claude Code sessions are detected from their `claude/*` branches and draft state.
- **Center — the PR + chat.** The pull request itself, plus a chat panel talking to the
  Claude API, grounded with the selected PR's context (branch, CI, preview…).
  "Summarize PR" attaches the actual diff.
- **Right — live preview.** The PR's latest Vercel deployment. Both apps poll GitHub's
  Deployments API and **reload this pane automatically whenever Vercel finishes a new
  deployment** for the selected PR (with a toast).

## Two versions, one difference

| | `npm start` — Mac app (Electron) | `web/` — browser app |
|---|---|---|
| PR pane | the **real github.com page**, embedded | **native panel** rendered from the API (Overview / Diff / Activity tabs) |
| Why | `WebContentsView` is a real Chromium context — `X-Frame-Options` doesn't apply, logins persist | github.com refuses to be iframed, so the web app renders the PR itself |
| Vercel preview | embedded Chromium view | `<iframe>` (previews usually allow embedding¹) |
| Claude chat | Claude API from the main process | Claude API straight from the browser (CORS opt-in header) |
| Fullscreen | native macOS fullscreen | ⛶ button / F11 |
| Secrets | `settings.json` in Application Support | this browser's localStorage |

¹ If a preview refuses to render (deployment protection / custom `X-Frame-Options`), use ↗ to open it
in a tab — everything else keeps working.

Both share the same engine: `shared/github-core.js` (state derivation + Vercel discovery)
and `shared/claude-core.js` (streaming chat), unit-tested with `node:test`.

## Run the Mac app

```bash
npm install
npm start          # opens fullscreen; AIDEKTOP_WINDOWED=1 npm start for a window
npm run dist       # package a .dmg (electron-builder)
```

## Run the web app

```bash
npm run web        # serves the repo → open http://localhost:5173/web/
```

…or deploy the repository as a static site (Vercel/Netlify/Pages) and open `/web/`.
No build step, no server code — the browser talks to `api.github.com` and
`api.anthropic.com` directly.

## Configure (both apps, ⌘, or ⚙)

| Field | Notes |
|---|---|
| GitHub token | PAT with read access to repos, PRs, checks, deployments (classic `repo` scope works) |
| Repositories | one `owner/name` per line |
| Claude API key | from console.anthropic.com — powers the chat panel |
| Chat model / sync interval | defaults: Claude Sonnet 5, 45 s |

Keys never leave your machine/browser and are only sent to the two APIs above.

## How the pieces work

- `shared/github-core.js` — REST polling + state derivation. Vercel previews are discovered via
  the Deployments API (`environment_url`), falling back to the `vercel[bot]` "Visit Preview"
  comment, then legacy commit statuses. Enrichment is cached per head-SHA with a TTL so
  polling stays far inside the 5000 req/h rate limit; the selected PR is always fresh.
  New-deployment detection compares each PR's `deployKey` (deployment id / comment id) between
  polls — a change reloads the preview pane and toasts, even for background projects.
- `shared/claude-core.js` — Claude Messages API with SSE streaming; the system prompt carries
  the selected PR's live state so answers are grounded in what's on screen.
- `electron/main.js` + `electron/views.js` — window, menu, polling, and the two
  `WebContentsView`s: the renderer measures its placeholder panes and reports pixel rects;
  the views are positioned on top (and hide during modals/divider drags, since native views
  always stack above the DOM).
- `renderer/` — the Mac app's shell UI (sidebar, toolbars, chat, dividers, settings).
- `web/` — the browser shell: same layout and sidebar, native PR panel (description,
  checks, diff viewer, comments), Vercel iframe, localStorage settings.

Keyboard (Mac app): ⌘R reload PR pane · ⌘⇧R reload preview · ⌘⇧S sync now · ⌘, settings.

## Tests

```bash
npm test
```

`node:test` suites cover the state derivation and all three Vercel-discovery paths, Claude SSE
parsing, and a full boot of the Electron main process (window + views + IPC + select flow)
under a mocked `electron` module — no network, no binary needed.

## Design source

Built from the "AI Workspace Wireframes" Claude Design project (wireframe 1a). To iterate on
visuals against the design file from a Claude Code web session, share the project via Claude
Design's **Send to Claude Code Web** (the design MCP needs an interactive login otherwise).
