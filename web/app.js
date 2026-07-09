'use strict';

/* AI Workspace — web version.
 * Wireframe 1a in the browser, wired to the tools' real APIs:
 *  - GitHub: OAuth sign-in (via /api/auth/github) or PAT; REST called directly
 *  - Cursor: Background Agents API key, proxied through same-origin /api/cursor
 *    (api.cursor.com has no CORS) — powers the agent console + pipeline states
 *  - Linear: OAuth sign-in (via /api/auth/linear) or personal key; GraphQL
 *    called directly (CORS-enabled) — my issues + PR↔issue linking
 * The Vercel preview is an <iframe> that follows new deployments. */

/* global GitHubCore, LinearCore, CursorCore */

const $ = (id) => document.getElementById(id);

const el = {
  crumb: $('crumb'),
  syncStatus: $('sync-status'),
  projCount: $('proj-count'),
  projectList: $('project-list'),
  connGithub: $('conn-github'),
  connVercel: $('conn-vercel'),
  connCursor: $('conn-cursor'),
  connLinear: $('conn-linear'),
  rateInfo: $('rate-info'),
  prPanel: $('pr-panel'),
  prLoading: $('pr-loading'),
  prpTabs: $('prp-tabs'),
  prSurface: $('pr-surface'),
  previewPlaceholder: $('preview-placeholder'),
  previewFrame: $('preview-frame'),
  previewStatus: $('preview-status'),
  agentStatus: $('agent-status'),
  agentOpen: $('agent-open'),
  chatContext: $('chat-context'),
  chatLog: $('chat-log'),
  chatInput: $('chat-input'),
  chatSend: $('chat-send'),
  composer: $('composer'),
  toasts: $('toasts'),
  modalBackdrop: $('modal-backdrop'),
  modalStatus: $('modal-status'),
  onboardingNote: $('onboarding-note'),
  main: $('main'),
  center: $('center'),
  right: $('right'),
};

const LS = {
  settings: 'aidektop.web.settings',
  selected: 'aidektop.web.selected',
  layout: 'aidektop.web.layout',
};

const readLS = (key, fallback) => {
  try {
    return { ...fallback, ...JSON.parse(localStorage.getItem(key) || 'null') };
  } catch {
    return { ...fallback };
  }
};

const state = {
  settings: readLS(LS.settings, {
    githubToken: '',
    vercelToken: '',
    vercelTeamId: '',
    cursorKey: '',
    linearToken: '',
    repos: [],
    pollSeconds: 45,
    enrichTtlSeconds: 150,
  }),
  health: { githubOAuth: false, linearOAuth: false, vercelOAuth: false },
  data: null,
  agents: [],
  issues: [],
  providerErr: { github: null, cursor: null, linear: null, vercel: null },
  selectedKey: null,
  selectedPr: null,
  activeTab: 'overview',
  console: { agentId: null, convo: [], pending: [], busy: false },
  modalOpen: false,
};

let gh = null;
let cursor = null;
let linear = null;
let vercel = null;
let pollTimer = null;
let polling = false;
const lastDeployKeyByPr = new Map();
const lastAgentStatus = new Map();
const panelCache = new Map();

/* ────────────────────────────────── helpers ─────────────────────────────── */

const esc = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function timeAgo(iso) {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${Math.floor(s)}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url || '';
  }
}

function findPr(key) {
  for (const repo of state.data?.repos || []) {
    for (const pr of repo.prs || []) if (pr.key === key) return pr;
  }
  return null;
}

/* minimal markdown → HTML (code fences, inline code, bold, links, images, lists) */
function md(text) {
  const blocks = [];
  let t = String(text).replace(/```(\w*)\n?([\s\S]*?)(```|$)/g, (_m, _lang, code) => {
    blocks.push(`<pre><code>${esc(code.replace(/\n$/, ''))}</code></pre>`);
    return `@@CB${blocks.length - 1}@@`;
  });
  t = esc(t);
  t = t.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  t = t.replace(/^#{1,4} (.*)$/gm, '<b>$1</b>');
  t = t.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  t = t.replace(/!\[([^\]]*)\]\((https?:[^\s)]+)\)/g, (_m, alt, url) => `<img src="${esc(url)}" alt="${esc(alt)}" loading="lazy">`);
  t = t.replace(/\[([^\]]+)\]\((https?:[^\s)]+)\)/g, (_m, label, url) => `<a href="${esc(url)}" target="_blank" rel="noreferrer">${label}</a>`);
  t = t.replace(/(^|[\s(])((?:https?:\/\/)[^\s<>"')]+)/g, (_m, pre, url) => `${pre}<a href="${esc(url)}" target="_blank" rel="noreferrer">${url}</a>`);
  t = t.replace(/^[-*] (.*)$/gm, '• $1');
  const html = t
    .split(/\n{2,}/)
    .map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`)
    .join('');
  return html.replace(/@@CB(\d+)@@/g, (_m, i) => blocks[Number(i)] || '');
}

function toast(title, sub, kind = 'ok') {
  const t = document.createElement('div');
  t.className = 'toast';
  if (kind === 'bad') t.style.borderLeftColor = 'var(--red)';
  t.innerHTML = `<div class="t-title">${esc(title)}</div>${sub ? `<div class="t-sub">${esc(sub)}</div>` : ''}`;
  el.toasts.appendChild(t);
  setTimeout(() => t.classList.add('fade'), 5200);
  setTimeout(() => t.remove(), 5800);
}

/* ─────────────────────────────────── polling ────────────────────────────── */

let lastSyncAt = null;
const lastErrToast = { github: null, cursor: null, linear: null, vercel: null };

function clients() {
  const s = state.settings;
  if (s.githubToken && (!gh || gh.token !== s.githubToken)) gh = new GitHubCore(s.githubToken);
  if (!s.githubToken) gh = null;
  if (s.cursorKey && (!cursor || cursor.key !== s.cursorKey)) cursor = new CursorCore(s.cursorKey);
  if (!s.cursorKey) cursor = null;
  if (s.linearToken && (!linear || linear.token !== s.linearToken)) linear = new LinearCore(s.linearToken);
  if (!s.linearToken) linear = null;
  if (s.vercelToken && (!vercel || vercel.token !== s.vercelToken || vercel.teamId !== (s.vercelTeamId || ''))) {
    vercel = new VercelCore(s.vercelToken, { teamId: s.vercelTeamId || '' });
  }
  if (!s.vercelToken) vercel = null;
}

async function pollNow() {
  if (polling) return;
  polling = true;
  try {
    clients();
    const s = state.settings;
    const configured = !!(s.githubToken && s.repos.length);

    const [ghRes, agentsRes, issuesRes] = await Promise.allSettled([
      configured
        ? gh.pollRepos(s.repos, { selectedKey: state.selectedKey, ttlMs: (s.enrichTtlSeconds || 150) * 1000 })
        : Promise.resolve(null),
      cursor ? cursor.listAgents() : Promise.resolve(null),
      linear ? linear.myIssues() : Promise.resolve(null),
    ]);

    state.providerErr.github = ghRes.status === 'rejected' ? ghRes.reason?.message || 'GitHub error' : null;
    state.providerErr.cursor = agentsRes.status === 'rejected' ? agentsRes.reason?.message || 'Cursor error' : null;
    state.providerErr.linear = issuesRes.status === 'rejected' ? issuesRes.reason?.message || 'Linear error' : null;

    state.agents = agentsRes.status === 'fulfilled' && agentsRes.value ? agentsRes.value.filter(Boolean) : state.agents;
    state.issues = issuesRes.status === 'fulfilled' && issuesRes.value ? issuesRes.value : state.issues;

    const payload =
      ghRes.status === 'fulfilled' && ghRes.value
        ? { ...ghRes.value, configured: true }
        : { configured, repos: state.data?.repos || [], rateLimit: gh?.rateLimit || null, error: state.providerErr.github };
    payload.generatedAt = Date.now();

    decoratePrs(payload);
    await enhanceVercelPreviews(payload);
    handlePreviewAutoUpdate(payload);
    handleAgentTransitions();
    handleProjects(payload);
    await refreshConsole();
  } finally {
    polling = false;
  }
}

/**
 * When Vercel is connected, override each PR's preview with the deployment
 * state + URL straight from Vercel's API (more reliable than the GitHub-derived
 * guess). PRs with no linked Vercel project keep their GitHub-based preview.
 */
async function enhanceVercelPreviews(payload) {
  if (!vercel) {
    state.providerErr.vercel = null;
    return;
  }
  let err = null;
  for (const repo of payload.repos || []) {
    for (const pr of repo.prs || []) {
      try {
        const vp = await vercel.previewForPr(pr);
        if (vp && vp.state !== 'none') {
          pr.preview = { state: vp.state, url: vp.url, deployKey: vp.deployKey };
          pr.vercelProject = vp.projectName;
        }
      } catch (e) {
        err = e.message || 'Vercel error'; // usually auth/global — stop hammering
        break;
      }
    }
    if (err) break;
  }
  state.providerErr.vercel = err;
}

/** Attach the matching Cursor agent + linked Linear issue to every PR. */
function decoratePrs(payload) {
  for (const repo of payload.repos || []) {
    for (const pr of repo.prs || []) {
      pr.agent = CursorCore.agentForPr(state.agents, pr);
      pr.linearRef = LinearCore.issueRefFrom(pr.branch, pr.title);
      pr.linearIssue = pr.linearRef
        ? state.issues.find((i) => i.identifier === pr.linearRef) || pr.linearIssue || null
        : null;
    }
  }
}

function restartPollTimer() {
  if (pollTimer) clearInterval(pollTimer);
  const seconds = Math.max(15, Number(state.settings.pollSeconds) || 45);
  pollTimer = setInterval(() => {
    if (!document.hidden) pollNow();
  }, seconds * 1000);
}

function handleProjects(payload) {
  state.data = payload;
  lastSyncAt = payload.generatedAt || Date.now();

  el.connGithub.className = `conn-dot ${state.providerErr.github ? 'err' : state.settings.githubToken ? '' : 'off'}`;
  el.connVercel.className = `conn-dot ${state.providerErr.vercel ? 'err' : state.settings.vercelToken ? '' : 'off'}`;
  el.connCursor.className = `conn-dot ${state.providerErr.cursor ? 'err' : state.settings.cursorKey ? '' : 'off'}`;
  el.connLinear.className = `conn-dot ${state.providerErr.linear ? 'err' : state.settings.linearToken ? '' : 'off'}`;
  el.rateInfo.textContent = payload.rateLimit ? `${payload.rateLimit.remaining} left` : '';
  updateSyncLabel();

  for (const [prov, label] of [['github', 'GitHub'], ['vercel', 'Vercel'], ['cursor', 'Cursor'], ['linear', 'Linear']]) {
    const err = state.providerErr[prov];
    if (err && err !== lastErrToast[prov]) toast(`${label} sync problem`, err, 'bad');
    lastErrToast[prov] = err;
  }

  if (state.selectedKey) {
    const fresh = findPr(state.selectedKey);
    if (fresh) {
      const shaChanged = state.selectedPr && fresh.headSha !== state.selectedPr.headSha;
      state.selectedPr = fresh;
      renderContext();
      if (shaChanged) renderPanel();
      if (fresh.linearRef && !fresh.linearIssue) resolveLinkedIssue(fresh);
    } else {
      state.selectedPr = null;
      state.selectedKey = null;
      renderContext();
      renderPanel();
    }
  }

  renderSidebar();

  if (!state.selectedKey && payload.configured) {
    const saved = localStorage.getItem(LS.selected);
    let pick = saved && findPr(saved) ? saved : null;
    if (!pick) {
      const all = (payload.repos || []).flatMap((r) => r.prs || []);
      pick = (all.find((pr) => pr.agent) || all[0])?.key || null;
    }
    if (pick) selectPR(pick);
  }
}

async function resolveLinkedIssue(pr) {
  if (!linear || !pr.linearRef) return;
  const issue = await linear.issue(pr.linearRef);
  if (issue && state.selectedPr?.key === pr.key) {
    pr.linearIssue = issue;
    renderSidebar();
    if (state.activeTab === 'overview') renderPanel();
  }
}

function updateSyncLabel() {
  if (!lastSyncAt) return;
  el.syncStatus.textContent = `synced ${timeAgo(new Date(lastSyncAt).toISOString())}`;
}
setInterval(updateSyncLabel, 5000);

/* ─────────────── preview auto-update + agent transitions ────────────────── */

function handlePreviewAutoUpdate(payload) {
  for (const repo of payload.repos || []) {
    for (const pr of repo.prs || []) {
      const prev = lastDeployKeyByPr.has(pr.key) ? lastDeployKeyByPr.get(pr.key) : undefined;
      const cur = pr.preview?.deployKey || null;
      lastDeployKeyByPr.set(pr.key, cur);
      if (!cur || cur === prev) continue;
      if (pr.key === state.selectedKey) {
        loadPreviewFrame(pr.preview.url);
        if (prev !== undefined) toast('▲ New preview deployed', `${pr.title} · ${pr.headShaShort}`);
      } else if (prev !== undefined) {
        toast('▲ New preview deployed', `${pr.title} · ${pr.headShaShort} (background project)`);
      }
    }
  }
}

function handleAgentTransitions() {
  for (const a of state.agents) {
    const prev = lastAgentStatus.get(a.id);
    lastAgentStatus.set(a.id, a.status);
    if (prev === undefined || prev === a.status) continue;
    if (a.status === 'done') toast('◇ Cursor agent finished', a.name || a.branchName || a.id);
    else if (a.status === 'error') toast('◇ Cursor agent failed', a.name || a.branchName || a.id, 'bad');
  }
}

function loadPreviewFrame(url) {
  if (!url) {
    el.previewFrame.classList.add('hidden');
    el.previewFrame.removeAttribute('src');
    return;
  }
  const fresh = el.previewFrame.cloneNode(false);
  fresh.classList.remove('hidden');
  fresh.src = url;
  el.previewFrame.replaceWith(fresh);
  el.previewFrame = fresh;
}

/* ─────────────────────────────────── sidebar ────────────────────────────── */

function pill(cls, label, { pulse = false, title = '' } = {}) {
  return `<span class="pill ${cls}" title="${esc(title)}"><span class="dot${pulse ? ' pulse' : ''}"></span>${esc(label)}</span>`;
}

function pillsFor(pr) {
  const pills = [];
  if (pr.agent) {
    const a = pr.agent;
    if (a.status === 'working' || a.status === 'starting') pills.push(pill('claude', 'Cursor · working', { pulse: true, title: a.name }));
    else if (a.status === 'error') pills.push(pill('bad', 'Cursor ✗', { title: a.name }));
    else pills.push(pill('claude', 'Cursor ✓', { title: a.name }));
  } else if (/^(claude|cursor|agent)\//i.test(pr.branch)) {
    pills.push(pill('claude', 'agent', { title: 'Agent-created branch' }));
  } else if (pr.draft) {
    pills.push(pill('', 'draft'));
  }

  const c = pr.checks || { state: 'none' };
  if (c.state === 'running') pills.push(pill('warn', `CI ${c.passed + c.failed}/${c.total}`, { pulse: true, title: `${c.running} checks running` }));
  else if (c.state === 'failed') pills.push(pill('bad', `CI ✗ ${c.failed}`, { title: `${c.failed} of ${c.total} checks failed` }));
  else if (c.state === 'passed') pills.push(pill('ok', 'CI ✓', { title: `${c.passed} checks passed` }));
  else pills.push(pill('', 'CI —', { title: 'No checks reported yet' }));

  const p = pr.preview || { state: 'none' };
  if (p.state === 'ready') pills.push(pill('ok', '▲ ready', { title: p.url || '' }));
  else if (p.state === 'building') pills.push(pill('warn', '▲ building', { pulse: true, title: 'Vercel deployment in progress' }));
  else if (p.state === 'failed') pills.push(pill('bad', '▲ failed', { title: 'Vercel deployment failed' }));
  else pills.push(pill('', '▲ —', { title: 'No Vercel deployment' }));

  if (pr.review === 'approved') pills.push(pill('ok', '✓ approved'));
  else if (pr.review === 'changes') pills.push(pill('bad', '± changes'));
  else if (pr.review === 'commented') pills.push(pill('info', '💬 review'));

  if (pr.linearRef) pills.push(pill('info', pr.linearRef, { title: pr.linearIssue ? `${pr.linearIssue.title} — ${pr.linearIssue.state.name}` : 'Linked Linear issue' }));

  return pills.join('');
}

function agentRowHtml(a) {
  const sub = [a.repoFullName, a.branchName || a.sourceRef].filter(Boolean).join(' · ');
  return `
    <button class="agent-row" data-agent="${esc(a.id)}" title="${esc(a.summary || a.name)}">
      <span class="row-dot ${a.status}"></span>
      <span class="row-main">
        <span class="row-title">${esc(a.name || a.summary || a.id)}</span>
        <span class="row-sub">${esc(sub || a.status)}</span>
      </span>
      <span class="row-id">${esc(a.status)}</span>
    </button>`;
}

/* CSP blocks style="" attributes — colors are applied via CSSOM after render */
function applyDotColors(root) {
  for (const dot of root.querySelectorAll('[data-dot-color]')) dot.style.background = dot.dataset.dotColor;
}

function issueRowHtml(i) {
  return `
    <button class="issue-row" data-issue="${esc(i.url)}" title="${esc(i.title)}">
      <span class="row-dot" data-dot-color="${esc(i.state.color)}"></span>
      <span class="row-main">
        <span class="row-title">${esc(i.title)}</span>
        <span class="row-sub">${esc(i.state.name)}${i.project ? ` · ${esc(i.project)}` : ''}</span>
      </span>
      <span class="row-id">${esc(i.identifier)}</span>
    </button>`;
}

function renderSidebar() {
  const data = state.data;
  if (!data) return;
  const s = state.settings;

  let html = '';
  let total = 0;

  if (!data.configured) {
    html += `
      <div class="side-empty">
        Connect GitHub to see your projects, pull requests and live states here.<br><br>
        <button class="link-btn" id="side-open-settings">Open Connections →</button>
      </div>`;
  } else {
    html += (data.repos || [])
      .map((repo) => {
        const prs = repo.prs || [];
        total += prs.length;
        const cards = prs
          .map((pr) => {
            const active = pr.key === state.selectedKey ? ' active' : '';
            return `
              <button class="pr-card${active}" data-key="${esc(pr.key)}">
                <div class="pr-title">${esc(pr.title)}</div>
                <div class="pr-meta">#${pr.number} · <span class="branch">${esc(pr.branch)}</span> · ${timeAgo(pr.updatedAt)}</div>
                <div class="pill-row">${pillsFor(pr)}</div>
              </button>`;
          })
          .join('');
        return `
          <div class="repo-group">
            <div class="repo-label" title="${esc(repo.fullName)}">▸ ${esc(repo.fullName)}${repo.error ? ` <span class="err">· ${esc(repo.error)}</span>` : ''}</div>
            ${cards || (repo.error ? '' : '<div class="repo-empty">no open PRs</div>')}
          </div>`;
      })
      .join('');
  }

  if (s.cursorKey) {
    const agents = state.agents.slice(0, 8);
    html += `<div class="side-sub">◇ Cursor agents</div>`;
    html += agents.length
      ? agents.map(agentRowHtml).join('')
      : `<div class="repo-empty">${state.providerErr.cursor ? esc(state.providerErr.cursor) : 'no agents yet'}</div>`;
  }

  if (s.linearToken) {
    const issues = state.issues.slice(0, 8);
    html += `<div class="side-sub">◐ Linear · my issues</div>`;
    html += issues.length
      ? issues.map(issueRowHtml).join('')
      : `<div class="repo-empty">${state.providerErr.linear ? esc(state.providerErr.linear) : 'no open issues'}</div>`;
  }

  el.projectList.innerHTML = html || '<div class="side-empty">Nothing connected yet.</div>';
  applyDotColors(el.projectList);
  el.projCount.textContent = total ? String(total) : '';

  $('side-open-settings')?.addEventListener('click', () => openSettings(true));
  for (const card of el.projectList.querySelectorAll('.pr-card')) {
    card.addEventListener('click', () => selectPR(card.dataset.key));
  }
  for (const row of el.projectList.querySelectorAll('.agent-row')) {
    row.addEventListener('click', () => {
      const a = state.agents.find((x) => x.id === row.dataset.agent);
      if (!a) return;
      const pr = (state.data?.repos || []).flatMap((r) => r.prs || []).find((p) => p.agent?.id === a.id);
      if (pr) selectPR(pr.key);
      else if (a.prUrl || a.url) window.open(a.prUrl || a.url, '_blank', 'noreferrer');
    });
  }
  for (const row of el.projectList.querySelectorAll('.issue-row')) {
    row.addEventListener('click', () => window.open(row.dataset.issue, '_blank', 'noreferrer'));
  }
}

/* ─────────────────────────────── selection / context ────────────────────── */

function selectPR(key) {
  const pr = findPr(key);
  if (!pr) return;
  state.selectedKey = key;
  state.selectedPr = pr;
  localStorage.setItem(LS.selected, key);
  renderSidebar();
  renderContext();
  renderPanel();
  state.console = { agentId: pr.agent?.id || null, convo: [], pending: [], busy: false };
  renderConsole();
  refreshConsole();
  if (pr.linearRef && !pr.linearIssue) resolveLinkedIssue(pr);
  loadPreviewFrame(pr.preview?.url || null);
}

function renderContext() {
  const pr = state.selectedPr;
  if (!pr) {
    el.crumb.innerHTML = '';
    el.chatContext.textContent = '';
    el.previewStatus.textContent = '';
    renderPreviewPlaceholder(null);
    return;
  }
  el.crumb.innerHTML = `<b>${esc(pr.repo)}</b> · #${pr.number} · ${esc(pr.title)}`;
  el.chatContext.textContent = `PR #${pr.number} · ${pr.branch}`;
  el.chatContext.title = pr.title;

  const p = pr.preview || { state: 'none' };
  el.previewStatus.className = 'chip';
  if (p.state === 'ready') {
    el.previewStatus.classList.add('ok');
    el.previewStatus.textContent = `▲ ${hostOf(p.url)}`;
    el.previewStatus.title = p.url;
  } else if (p.state === 'building') {
    el.previewStatus.classList.add('warn');
    el.previewStatus.textContent = '▲ building…';
  } else if (p.state === 'failed') {
    el.previewStatus.classList.add('bad');
    el.previewStatus.textContent = '▲ failed';
  } else {
    el.previewStatus.textContent = '▲ no deployment';
  }
  renderPreviewPlaceholder(p);
}

function renderPreviewPlaceholder(p) {
  const hasFrame = !!(p && p.state === 'ready' && p.url);
  el.previewPlaceholder.classList.toggle('hidden', hasFrame);
  if (hasFrame) return;
  if (!state.selectedPr || !p || p.state === 'none') {
    el.previewPlaceholder.innerHTML = `
      <div class="ph-icon">▲</div>
      <div class="ph-title">No preview yet</div>
      <div class="ph-sub">The latest Vercel deployment of the selected PR appears here automatically.</div>`;
  } else if (p.state === 'building') {
    el.previewPlaceholder.innerHTML = `
      <div class="ph-icon">▲</div>
      <div class="ph-title">Deployment building…</div>
      <div class="ph-sub">Vercel is deploying the newest commit. This pane refreshes on its own when it's ready.</div>
      <div class="ph-badge warn">building</div>`;
  } else if (p.state === 'failed') {
    el.previewPlaceholder.innerHTML = `
      <div class="ph-icon">▲</div>
      <div class="ph-title">Deployment failed</div>
      <div class="ph-sub">Check the Vercel dashboard or the PR checks for the build log.</div>
      <div class="ph-badge bad">failed</div>`;
  }
}

/* ─────────────────────────────── native PR panel ────────────────────────── */

async function renderPanel() {
  const pr = state.selectedPr;
  if (!pr) {
    el.prPanel.innerHTML = `
      <div class="placeholder">
        <div class="ph-icon">⌥</div>
        <div class="ph-title">No project selected</div>
        <div class="ph-sub">Pick a pull request from the left to load it here.</div>
      </div>`;
    return;
  }

  const cacheKey = `${pr.key}@${pr.headSha}`;
  if (!panelCache.has(cacheKey)) panelCache.set(cacheKey, {});
  const cache = panelCache.get(cacheKey);
  const tab = state.activeTab;
  el.prLoading.classList.remove('hidden');

  const linkedIssue = pr.linearIssue
    ? `<div class="prp-section">
        <div class="prp-section-title">Linked Linear issue</div>
        <div class="check-row">
          <span class="row-dot" data-dot-color="${esc(pr.linearIssue.state.color)}"></span>
          <span class="check-name"><b>${esc(pr.linearIssue.identifier)}</b> · ${esc(pr.linearIssue.title)}</span>
          <span class="check-conc">${esc(pr.linearIssue.state.name)}</span>
          <a class="mini-btn" href="${esc(pr.linearIssue.url)}" target="_blank" rel="noreferrer">open ↗</a>
        </div>
      </div>`
    : pr.linearRef
      ? `<div class="prp-section">
          <div class="prp-section-title">Linked Linear issue</div>
          <div class="prp-empty">${esc(pr.linearRef)} ${state.settings.linearToken ? '(loading…)' : '(connect Linear to resolve)'}</div>
        </div>`
      : '';

  const head = `
    <div class="prp-head">
      <div class="prp-title">${esc(pr.title)} <span class="prp-num">#${pr.number}</span></div>
      <div class="prp-sub">
        <span><b>${esc(pr.author)}</b> wants to merge</span>
        <span class="branch-chip">${esc(pr.branch)}</span> →
        <span class="branch-chip">${esc(pr.baseBranch)}</span>
        ${pr.draft ? '<span class="chip warn">draft</span>' : ''}
        <span>· updated ${timeAgo(pr.updatedAt)}</span>
      </div>
      <div class="pill-row">${pillsFor(pr)}</div>
    </div>`;

  let body = '';
  try {
    if (tab === 'overview') {
      if (!cache.detail) cache.detail = await gh.api(`/repos/${pr.owner}/${pr.name}/pulls/${pr.number}`);
      if (!cache.checkRuns) {
        cache.checkRuns = (await gh.api(`/repos/${pr.owner}/${pr.name}/commits/${pr.headSha}/check-runs?per_page=50`).catch(() => null))?.check_runs || [];
      }
      const d = cache.detail;
      const checksHtml = cache.checkRuns.length
        ? cache.checkRuns
            .map((r) => {
              const done = r.status === 'completed';
              const ok = done && ['success', 'neutral', 'skipped'].includes(r.conclusion);
              const ico = !done ? '<span class="check-ico run">●</span>' : ok ? '<span class="check-ico ok">✓</span>' : '<span class="check-ico bad">✗</span>';
              return `<div class="check-row">${ico}<span class="check-name">${esc(r.name)}</span><span class="check-conc">${esc(done ? r.conclusion : r.status)}</span></div>`;
            })
            .join('')
        : '<div class="prp-empty">No checks reported.</div>';
      body = `
        <div class="prp-section">
          <div class="stat-row">
            <div class="stat-chip"><b>${d.changed_files ?? '–'}</b>files changed</div>
            <div class="stat-chip"><b class="plus">+${d.additions ?? 0}</b>additions</div>
            <div class="stat-chip"><b class="minus">−${d.deletions ?? 0}</b>deletions</div>
            <div class="stat-chip"><b>${esc(pr.headShaShort)}</b>head commit</div>
          </div>
        </div>
        ${linkedIssue}
        <div class="prp-section">
          <div class="prp-section-title">Description</div>
          <div class="prp-desc">${d.body ? md(d.body) : '<span class="prp-empty">No description provided.</span>'}</div>
        </div>
        <div class="prp-section">
          <div class="prp-section-title">Checks</div>
          ${checksHtml}
        </div>`;
    } else if (tab === 'diff') {
      if (cache.diff == null) cache.diff = await gh.prDiff(pr.owner, pr.name, pr.number, 120000);
      body = `
        <div class="prp-section">
          <div class="diff-wrap">${renderDiff(cache.diff)}</div>
          ${cache.diff.includes('truncated at') ? '<div class="diff-note">Large diff truncated — use "Open on GitHub" for the full view.</div>' : ''}
        </div>`;
    } else if (tab === 'activity') {
      if (!cache.comments) {
        cache.comments = await gh.api(`/repos/${pr.owner}/${pr.name}/issues/${pr.number}/comments?per_page=50`).catch(() => []);
      }
      body = cache.comments.length
        ? cache.comments
            .map((c) => {
              const bot = /\[bot\]$/.test(c.user?.login || '');
              return `
                <div class="comment">
                  <div class="c-head"><b>${esc(c.user?.login || 'unknown')}</b>${bot ? '<span class="bot-tag">bot</span>' : ''}<span>· ${timeAgo(c.created_at)}</span></div>
                  <div class="c-body">${md(c.body || '')}</div>
                </div>`;
            })
            .join('')
        : '<div class="prp-empty pad">No comments yet.</div>';
      body = `<div class="prp-section">${body}</div>`;
    }
  } catch (err) {
    body = `<div class="prp-section"><div class="prp-empty">Couldn't load this tab: ${esc(err.message)}</div></div>`;
  }

  el.prLoading.classList.add('hidden');
  if (state.selectedPr?.key !== pr.key || state.activeTab !== tab) return;
  el.prPanel.innerHTML = `${head}<div class="prp-body">${body}</div>`;
  applyDotColors(el.prPanel);
}

function renderDiff(diffText) {
  const out = [];
  for (const line of String(diffText).split('\n')) {
    let cls = 'ctx';
    let text = line;
    if (line.startsWith('diff --git')) {
      cls = 'file';
      const m = line.match(/ b\/(.*)$/);
      text = m ? m[1] : line;
    } else if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('index ')) cls = 'meta';
    else if (line.startsWith('@@')) cls = 'hunk';
    else if (line.startsWith('+')) cls = 'add';
    else if (line.startsWith('-')) cls = 'del';
    out.push(`<div class="d-line ${cls}">${esc(text) || ' '}</div>`);
  }
  return out.join('');
}

/* ─────────────────────────── Cursor agent console ───────────────────────── */

/** Sync the console with the selected PR's agent: status chip + conversation. */
async function refreshConsole() {
  const pr = state.selectedPr;
  const agent = pr?.agent || null;

  if (agent && state.console.agentId !== agent.id) {
    state.console = { agentId: agent.id, convo: [], pending: [], busy: false };
  }
  if (!agent && state.console.agentId) {
    state.console = { agentId: null, convo: [], pending: [], busy: false };
  }
  renderConsole();

  if (agent && cursor) {
    try {
      const convo = await cursor.conversation(agent.id);
      if (state.console.agentId === agent.id) {
        // drop optimistic followups that now appear in the server conversation
        state.console.pending = state.console.pending.filter(
          (p) => !convo.some((m) => m.role === 'user' && m.text === p.text)
        );
        state.console.convo = convo;
        renderConsole();
      }
    } catch {
      // conversation may not be available while the agent is starting
    }
  }
}

function agentStatusChip(agent) {
  el.agentStatus.className = 'chip';
  el.agentOpen.classList.toggle('hidden', !(agent && (agent.url || agent.prUrl)));
  if (!agent) {
    el.agentStatus.textContent = state.settings.cursorKey ? 'no agent on this branch' : '';
    return;
  }
  if (agent.status === 'working' || agent.status === 'starting') {
    el.agentStatus.classList.add('warn');
    el.agentStatus.textContent = `◇ ${agent.status}…`;
  } else if (agent.status === 'done') {
    el.agentStatus.classList.add('ok');
    el.agentStatus.textContent = '◇ finished';
  } else if (agent.status === 'error') {
    el.agentStatus.classList.add('bad');
    el.agentStatus.textContent = '◇ failed';
  } else {
    el.agentStatus.textContent = `◇ ${agent.status}`;
  }
}

function renderConsole() {
  const pr = state.selectedPr;
  const agent = pr?.agent || null;
  agentStatusChip(agent);

  if (!state.settings.cursorKey) {
    el.chatLog.innerHTML = `
      <div class="launch-hint">
        <b>Connect Cursor</b> to drive background agents from here.<br>
        Add your API key in ⚙ Connections — created at cursor.com/dashboard → Integrations.
      </div>`;
    el.chatInput.placeholder = 'Connect Cursor in Settings first…';
    return;
  }

  if (!pr) {
    el.chatLog.innerHTML = `<div class="chat-empty">Select a project to see its Cursor agent — or launch one on a PR branch.</div>`;
    el.chatInput.placeholder = 'Select a project first…';
    return;
  }

  if (!agent) {
    el.chatLog.innerHTML = `
      <div class="launch-hint">
        No Cursor agent is working on <b>${esc(pr.branch)}</b> yet.<br>
        Describe a task below and press ⏎ — it launches a background agent on
        <b>${esc(pr.repo)}</b>@<b>${esc(pr.branch)}</b> that pushes commits to this PR.
      </div>`;
    el.chatInput.placeholder = `Launch a Cursor agent on ${pr.branch}…  (⏎ to launch)`;
    return;
  }

  el.chatInput.placeholder = 'Send a follow-up to this agent…  (⏎ send · ⇧⏎ newline)';
  const messages = [...state.console.convo, ...state.console.pending.map((p) => ({ role: 'user', text: p.text, pending: true }))];
  if (!messages.length) {
    el.chatLog.innerHTML = `
      <div class="chat-empty">${agent.summary ? md(agent.summary) : `Agent <b>${esc(agent.name || agent.id)}</b> is ${esc(agent.status)} — conversation will appear here.`}</div>`;
    return;
  }
  el.chatLog.innerHTML = messages
    .map((m) => {
      const who = m.role === 'user' ? 'You' : 'Cursor';
      const cls = m.role === 'user' ? 'user' : 'assistant';
      return `<div class="msg ${cls}"><span class="who ${cls === 'assistant' ? 'cursor' : ''}">${who}${m.pending ? ' · sending…' : ''}</span><div class="bubble">${md(m.text)}</div></div>`;
    })
    .join('');
  el.chatLog.scrollTop = el.chatLog.scrollHeight;
}

async function sendConsole(text) {
  const trimmed = String(text || '').trim();
  const pr = state.selectedPr;
  if (!trimmed || !pr || state.console.busy) return;
  if (!cursor) {
    openSettings(false);
    return;
  }
  const agent = pr.agent;
  state.console.busy = true;
  el.chatSend.disabled = true;
  try {
    if (agent) {
      state.console.pending.push({ text: trimmed });
      renderConsole();
      await cursor.followup(agent.id, trimmed);
      setTimeout(() => refreshConsole(), 1500);
    } else {
      const launched = await cursor.launch({
        repository: `https://github.com/${pr.repo}`,
        ref: pr.branch,
        prompt: trimmed,
      });
      toast('◇ Cursor agent launched', `${pr.repo}@${pr.branch}`);
      if (launched?.id) {
        state.agents = [launched, ...state.agents];
        pr.agent = launched;
        state.console = { agentId: launched.id, convo: [], pending: [{ text: trimmed }], busy: false };
      }
      renderSidebar();
      renderConsole();
      pollNow();
    }
  } catch (err) {
    toast('Cursor request failed', err.message, 'bad');
  } finally {
    state.console.busy = false;
    el.chatSend.disabled = false;
  }
}

function bindConsole() {
  el.composer.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = el.chatInput.value;
    el.chatInput.value = '';
    autoGrow();
    sendConsole(text);
  });
  el.chatInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      el.composer.requestSubmit();
    }
  });
  el.chatInput.addEventListener('input', autoGrow);
  el.agentOpen.addEventListener('click', () => {
    const a = state.selectedPr?.agent;
    if (a && (a.url || a.prUrl)) window.open(a.url || a.prUrl, '_blank', 'noreferrer');
  });
}

function autoGrow() {
  el.chatInput.style.height = 'auto';
  el.chatInput.style.height = `${Math.min(el.chatInput.scrollHeight, 130)}px`;
}

/* ────────────────────────────────── dividers ────────────────────────────── */

function setupDividers() {
  const vDiv = $('v-divider');
  const hDiv = $('h-divider');

  const saved = readLS(LS.layout, {});
  if (saved.rightW) el.main.style.setProperty('--right-w', `${saved.rightW}px`);
  if (saved.prH) el.center.style.setProperty('--pr-h', `${saved.prH}px`);

  const saveLayout = () => {
    localStorage.setItem(
      LS.layout,
      JSON.stringify({
        rightW: el.right.getBoundingClientRect().width,
        prH: el.prSurface.getBoundingClientRect().height,
      })
    );
  };

  const startDrag = (divider, onMove) => (e) => {
    e.preventDefault();
    document.body.classList.add('dragging');
    divider.classList.add('active');
    divider.setPointerCapture(e.pointerId);
    const move = (ev) => onMove(ev);
    const up = (ev) => {
      divider.releasePointerCapture(ev.pointerId);
      divider.removeEventListener('pointermove', move);
      divider.removeEventListener('pointerup', up);
      document.body.classList.remove('dragging');
      divider.classList.remove('active');
      saveLayout();
    };
    divider.addEventListener('pointermove', move);
    divider.addEventListener('pointerup', up);
  };

  vDiv.addEventListener(
    'pointerdown',
    startDrag(vDiv, (e) => {
      const min = 340;
      const max = window.innerWidth - 276 - 460;
      const w = Math.min(Math.max(window.innerWidth - e.clientX - 3, min), Math.max(min, max));
      el.main.style.setProperty('--right-w', `${w}px`);
    })
  );

  hDiv.addEventListener(
    'pointerdown',
    startDrag(hDiv, (e) => {
      const top = el.prSurface.getBoundingClientRect().top;
      const centerRect = el.center.getBoundingClientRect();
      const min = 140;
      const max = centerRect.height - 250;
      const h = Math.min(Math.max(e.clientY - top - 3, min), Math.max(min, max));
      el.center.style.setProperty('--pr-h', `${h}px`);
    })
  );
}

/* ─────────────────────────────── settings modal ─────────────────────────── */

async function fetchHealth() {
  try {
    const res = await fetch('/api/health');
    if (!res.ok) throw new Error(`health ${res.status}`);
    state.health = await res.json();
  } catch {
    // no /api server — pure static hosting (or file://). Sign-in flows and the
    // Cursor proxy need the server; tokens pasted by hand still work fully.
    state.health = { ok: false, githubOAuth: false, githubClientId: null, linearOAuth: false, cursorProxy: false };
  }
}

async function showIdentities() {
  const s = state.settings;
  const set = (id, text, ok = true) => {
    const chip = $(id);
    chip.className = `chip ${ok ? 'ok' : 'bad'}`;
    chip.textContent = text;
  };
  if (s.githubToken && gh) {
    gh.api('/user').then((u) => set('gh-identity', `connected as ${u.login}`)).catch((e) => set('gh-identity', e.message, false));
  } else $('gh-identity').textContent = '';
  if (s.vercelToken && vercel) {
    vercel.user().then((u) => set('vercel-identity', `connected as ${u.username || u.email || 'account'}`)).catch((e) => set('vercel-identity', e.message, false));
  } else $('vercel-identity').textContent = '';
  if (s.cursorKey && cursor) {
    cursor.me().then((m) => set('cursor-identity', `connected as ${m.userEmail || m.apiKeyName || 'key active'}`)).catch((e) => set('cursor-identity', e.message, false));
  } else $('cursor-identity').textContent = '';
  if (s.linearToken && linear) {
    linear.viewer().then((v) => set('linear-identity', `connected as ${v.name}`)).catch((e) => set('linear-identity', e.message, false));
  } else $('linear-identity').textContent = '';
}

function openSettings(onboarding = false) {
  state.modalOpen = true;
  el.onboardingNote.classList.toggle('hidden', !onboarding);

  // "Continue with GitHub" shows when an /api server exists: redirect OAuth
  // when it has a secret, otherwise the secret-less Device Flow (client id only).
  const apiAvailable = state.health.ok !== false;
  $('gh-signin').classList.toggle('hidden', !apiAvailable);
  $('gh-noapi').classList.toggle('hidden', apiAvailable);
  $('cursor-noapi').classList.toggle('hidden', state.health.cursorProxy !== false);
  $('linear-signin').classList.toggle('hidden', !state.health.linearOAuth);
  // Vercel: OAuth button when configured; its API always needs the /api proxy
  $('vercel-signin').classList.toggle('hidden', !state.health.vercelOAuth);
  $('vercel-noapi').classList.toggle('hidden', apiAvailable);
  const needsClientId = apiAvailable && !state.health.githubOAuth && !state.health.githubClientId;
  $('gh-clientid-box').classList.toggle('hidden', !needsClientId);
  $('set-gh-clientid').value = state.settings.githubClientId || '';
  // without a server the pasted-token path is the only one — surface it
  document.querySelector('#modal-backdrop .advanced')?.toggleAttribute('open', !apiAvailable);

  $('set-github').value = state.settings.githubToken || '';
  $('set-vercel').value = state.settings.vercelToken || '';
  $('set-cursor').value = state.settings.cursorKey || '';
  $('set-linear').value = state.settings.linearToken || '';
  $('set-repos').value = (state.settings.repos || []).join('\n');
  $('set-poll').value = state.settings.pollSeconds || 45;
  el.modalStatus.textContent = '';
  el.modalBackdrop.classList.remove('hidden');
  clients();
  showIdentities();
}

function closeSettings() {
  state.modalOpen = false;
  deviceStop();
  el.modalBackdrop.classList.add('hidden');
}

/* ── GitHub Device Flow: login on github.com's own device page, where the
      browser's existing session makes it a single click. No secret involved. ── */

const device = { timer: null, deviceCode: null, interval: 5, clientId: null };

function deviceStop() {
  if (device.timer) clearTimeout(device.timer);
  device.timer = null;
  device.deviceCode = null;
  $('gh-device').classList.add('hidden');
  $('gh-signin').disabled = false;
}

async function deviceStart() {
  const typed = $('set-gh-clientid').value.trim();
  const clientId = state.health.githubClientId || typed || state.settings.githubClientId;
  if (!clientId) {
    $('gh-clientid-box').classList.remove('hidden');
    $('set-gh-clientid').focus();
    return;
  }
  if (typed && typed !== state.settings.githubClientId) {
    state.settings.githubClientId = typed;
    localStorage.setItem(LS.settings, JSON.stringify(state.settings));
  }
  device.clientId = clientId;
  $('gh-signin').disabled = true;
  try {
    const res = await fetch('/api/auth/github/device/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ clientId }),
    });
    const data = await res.json();
    if (!res.ok || !data.device_code) {
      throw new Error(data.hint || data.error_description || data.error || 'device flow unavailable');
    }
    device.deviceCode = data.device_code;
    device.interval = Math.max(5, Number(data.interval) || 5);
    $('gh-device-code').textContent = data.user_code || '';
    $('gh-device-open').dataset.url = data.verification_uri || 'https://github.com/login/device';
    const st = $('gh-device-status');
    st.className = 'field-hint device-waiting';
    st.textContent = "Waiting for you to authorize on github.com — you're already signed in there, so it's one click.";
    $('gh-device').classList.remove('hidden');
    devicePoll();
  } catch (err) {
    toast('GitHub sign-in failed', err.message, 'bad');
    deviceStop();
  }
}

function devicePoll() {
  if (!device.deviceCode) return;
  device.timer = setTimeout(async () => {
    if (!device.deviceCode) return;
    try {
      const res = await fetch('/api/auth/github/device/poll', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceCode: device.deviceCode, clientId: device.clientId }),
      });
      const data = await res.json();
      if (data.access_token) {
        state.settings.githubToken = data.access_token;
        state.settings.githubAuthMode = 'oauth-device';
        localStorage.setItem(LS.settings, JSON.stringify(state.settings));
        clients();
        $('set-github').value = data.access_token;
        const st = $('gh-device-status');
        st.className = 'field-hint device-ok';
        st.textContent = 'Connected ✓';
        toast(' GitHub connected', 'Signed in via your existing github.com session');
        showIdentities();
        restartPollTimer();
        pollNow();
        setTimeout(deviceStop, 1200);
        return;
      }
      if (data.error === 'slow_down') device.interval += 5;
      else if (data.error && data.error !== 'authorization_pending') {
        throw new Error(data.error_description || data.error);
      }
      devicePoll();
    } catch (err) {
      toast('GitHub sign-in failed', err.message, 'bad');
      deviceStop();
    }
  }, device.interval * 1000);
}

function bindSettings() {
  $('btn-settings').addEventListener('click', () => openSettings(!state.settings.githubToken));
  $('modal-close').addEventListener('click', closeSettings);
  el.modalBackdrop.addEventListener('mousedown', (e) => {
    if (e.target === el.modalBackdrop) closeSettings();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.modalOpen) closeSettings();
    if ((e.metaKey || e.ctrlKey) && e.key === ',') {
      e.preventDefault();
      openSettings(!state.settings.githubToken);
    }
  });

  $('gh-signin').addEventListener('click', () => {
    if (state.health.githubOAuth) location.href = '/api/auth/github/start';
    else deviceStart();
  });
  $('gh-device-open').addEventListener('click', (e) => {
    window.open(e.currentTarget.dataset.url || 'https://github.com/login/device', '_blank', 'noreferrer');
  });
  $('gh-device-copy').addEventListener('click', () => {
    navigator.clipboard?.writeText($('gh-device-code').textContent).catch(() => {});
  });
  $('gh-device-cancel').addEventListener('click', deviceStop);
  $('linear-signin').addEventListener('click', () => {
    location.href = '/api/auth/linear/start';
  });
  $('vercel-signin').addEventListener('click', () => {
    location.href = '/api/auth/vercel/start';
  });
  $('vercel-open').addEventListener('click', () => {
    window.open('https://vercel.com/account/tokens', '_blank', 'noreferrer');
    $('set-vercel').focus();
  });
  $('cursor-open').addEventListener('click', () => {
    window.open('https://cursor.com/dashboard', '_blank', 'noreferrer');
    $('set-cursor').focus();
  });
  $('linear-open').addEventListener('click', () => {
    window.open('https://linear.app/settings/api', '_blank', 'noreferrer');
    $('set-linear').focus();
  });

  $('modal-save').addEventListener('click', () => {
    state.settings = {
      ...state.settings,
      githubToken: $('set-github').value.trim(),
      githubClientId: $('set-gh-clientid').value.trim(),
      vercelToken: $('set-vercel').value.trim(),
      cursorKey: $('set-cursor').value.trim(),
      linearToken: $('set-linear').value.trim(),
      repos: $('set-repos').value
        .split('\n')
        .map((r) => r.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, ''))
        .filter((r) => /^[\w.-]+\/[\w.-]+$/.test(r)),
      pollSeconds: Math.max(15, Number($('set-poll').value) || 45),
    };
    localStorage.setItem(LS.settings, JSON.stringify(state.settings));
    clients();
    restartPollTimer();
    pollNow();
    renderConsole();
    el.modalStatus.textContent = 'Saved ✓ — syncing…';
    setTimeout(closeSettings, 700);
  });
}

/* ────────────────────────────────── toolbar ─────────────────────────────── */

function bindToolbars() {
  $('btn-refresh').addEventListener('click', () => pollNow());
  $('btn-fullscreen').addEventListener('click', () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen();
  });
  $('pr-external').addEventListener('click', () => {
    if (state.selectedPr) window.open(state.selectedPr.htmlUrl, '_blank', 'noreferrer');
  });
  $('preview-reload').addEventListener('click', () => {
    const url = state.selectedPr?.preview?.url;
    if (url) loadPreviewFrame(url);
  });
  $('preview-external').addEventListener('click', () => {
    const url = state.selectedPr?.preview?.url;
    if (url) window.open(url, '_blank', 'noreferrer');
  });
  el.prpTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('.prp-tab');
    if (!btn) return;
    state.activeTab = btn.dataset.tab;
    for (const t of el.prpTabs.querySelectorAll('.prp-tab')) t.classList.toggle('active', t === btn);
    renderPanel();
  });
}

/* ─────────────────────────────────── init ───────────────────────────────── */

(async function init() {
  setupDividers();
  bindConsole();
  bindSettings();
  bindToolbars();
  renderContext();
  renderPanel();
  renderConsole();

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) pollNow();
  });

  await fetchHealth();
  clients();
  restartPollTimer();

  if (!state.settings.githubToken) {
    handleProjects({ configured: false, repos: [], rateLimit: null, generatedAt: Date.now() });
    openSettings(true);
  } else {
    pollNow();
  }
})();
