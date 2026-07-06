# AI Workspace (AIDektop)

A fullscreen macOS cockpit for AI-assisted development, implementing **wireframe 1a** of the
AI Workspace design. One screen, three columns:

```
┌────────────┬──────────────────────────────┬──────────────────────────┐
│  PROJECTS  │  PULL REQUEST (embedded      │  LIVE PREVIEW (embedded  │
│            │  Chromium — github.com)      │  Chromium — Vercel)      │
│  PR tabs   ├──────────────────────────────┤                          │
│  w/ state  │  CLAUDE CHAT                 │  auto-reloads on every   │
│  pipeline  │  (Claude API, streaming)     │  new Vercel deployment   │
└────────────┴──────────────────────────────┴──────────────────────────┘
```

- **Left — project tabs.** Every open PR of your configured repos, with a live state
  pipeline derived from the GitHub API: `Claude working/done → CI → Vercel preview → review`.
  Claude Code sessions are detected from their `claude/*` branches and draft state.
- **Center — the PR itself.** The real github.com PR page, embedded. Below it, a chat panel
  talking to the Claude API, grounded with the selected PR's context (branch, CI, preview…).
  "Summarize PR" attaches the actual diff.
- **Right — live preview.** The PR's latest Vercel deployment. The app polls GitHub's
  Deployments API and **reloads this pane automatically whenever Vercel finishes a new
  deployment** for the selected PR (with a toast).

## Can web pages really be embedded?

Yes. The app is Electron; each web pane is a `WebContentsView` — a real Chromium browser
context, not an `<iframe>`. `X-Frame-Options`/`frame-ancestors` (which block iframes)
don't apply, so github.com and Vercel previews render fully. Sessions persist
(`persist:` partition), so you log in to GitHub once inside the app and stay logged in.
The chat deliberately uses the Claude API instead of embedding claude.ai — an API panel is
faster, keyboard-friendly, and immune to embedded-login/Cloudflare friction.

## Run it

```bash
npm install
npm start          # opens fullscreen; AIDEKTOP_WINDOWED=1 npm start for a window
```

First launch opens Settings (also ⌘,):

| Field | Notes |
|---|---|
| GitHub token | PAT with read access to repos, PRs, checks, deployments (classic `repo` scope works) |
| Repositories | one `owner/name` per line |
| Claude API key | from console.anthropic.com — powers the chat panel |
| Chat model / sync interval | defaults: Claude Sonnet 5, 45 s |

Both keys stay on your machine (`~/Library/Application Support/AI Workspace/settings.json`).

## Package a Mac app

```bash
npm run dist       # dmg + zip in dist/ via electron-builder
```

## How the pieces work

- `electron/main.js` — window, app menu, polling loop, preview auto-update, IPC.
- `electron/views.js` — the two `WebContentsView`s. The renderer measures its placeholder
  panes and reports pixel rects; the views are positioned on top. While a modal is open or
  a divider is dragged the views hide, since native views always stack above the DOM.
- `electron/github.js` — REST polling + state derivation. Vercel previews are discovered via
  the Deployments API (`environment_url`), falling back to the `vercel[bot]` "Visit Preview"
  comment, then legacy commit statuses. Enrichment is cached per head-SHA with a TTL so
  polling stays far inside the 5000 req/h rate limit; the selected PR is always fresh.
- `electron/claude.js` — Claude Messages API with SSE streaming; system prompt carries the
  selected PR's live state so answers are grounded in what's on screen.
- `renderer/` — the shell UI (sidebar, toolbars, chat, dividers, settings), vanilla JS/CSS.

New deployment detection: each poll compares the PR's `deployKey` (deployment id / comment id);
when it changes, the preview pane reloads and a toast appears — including for background
projects, so you see when *any* PR's preview goes live.

Keyboard: ⌘R reload PR pane · ⌘⇧R reload preview · ⌘⇧S sync now · ⌘, settings.

## Tests

```bash
npm test           # node:test — state derivation, Vercel discovery, SSE parsing (no network)
```

## Design source

Built from the "AI Workspace Wireframes" Claude Design project (wireframe 1a). To iterate on
visuals against the design file from a Claude Code web session, share the project via Claude
Design's **Send to Claude Code Web** (the design MCP needs an interactive login otherwise).
