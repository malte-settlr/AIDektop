'use strict';

/* AI Workspace — web version.
 * Same wireframe as the Mac app, but everything runs in the browser:
 *  - GitHub + Claude APIs are called directly from the page (CORS-enabled)
 *  - the PR pane is rendered natively from the API (github.com can't be iframed)
 *  - the Vercel preview is a real <iframe> (previews usually allow embedding)
 * Settings and chat history live in localStorage. */

/* global GitHubCore, ClaudeCore */

const $ = (id) => document.getElementById(id);

const el = {
  crumb: $('crumb'),
  syncStatus: $('sync-status'),
  projCount: $('proj-count'),
  projectList: $('project-list'),
  connGithub: $('conn-github'),
  connClaude: $('conn-claude'),
  rateInfo: $('rate-info'),
  prPanel: $('pr-panel'),
  prLoading: $('pr-loading'),
  prpTabs: $('prp-tabs'),
  prSurface: $('pr-surface'),
  previewSurface: $('preview-surface'),
  previewPlaceholder: $('preview-placeholder'),
  previewFrame: $('preview-frame'),
  previewStatus: $('preview-status'),
  chatContext: $('chat-context'),
  chatLog: $('chat-log'),
  chatInput: $('chat-input'),
  chatSend: $('chat-send'),
  chatStop: $('chat-stop'),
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
  chats: 'aidektop.web.chats',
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
    anthropicApiKey: '',
    claudeModel: 'claude-sonnet-5',
    repos: [],
    pollSeconds: 45,
    enrichTtlSeconds: 150,
  }),
  data: null,
  selectedKey: null,
  selectedPr: null,
  activeTab: 'overview',
  chat: { chatKey: null, messages: [], streaming: false },
  modalOpen: false,
};

let gh = null;
let pollTimer = null;
let polling = false;
let chatAbort = null;
const lastDeployKeyByPr = new Map();
const panelCache = new Map(); // `${key}@${sha}` -> { detail, checks, comments, diff }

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
    return `\u0000${blocks.length - 1}\u0000`;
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
  return html.replace(/\u0000(\d+)\u0000/g, (_m, i) => blocks[Number(i)] || '');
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
let lastSyncError = null;

async function pollNow() {
  if (polling) return;
  polling = true;
  try {
    const s = state.settings;
    if (!s.githubToken || !s.repos.length) {
      handleProjects({ configured: false, repos: [], rateLimit: null, generatedAt: Date.now() });
      return;
    }
    if (!gh || gh.token !== s.githubToken) gh = new GitHubCore(s.githubToken);
    const payload = await gh.pollRepos(s.repos, {
      selectedKey: state.selectedKey,
      ttlMs: (s.enrichTtlSeconds || 150) * 1000,
    });
    payload.configured = true;
    payload.generatedAt = Date.now();
    handlePreviewAutoUpdate(payload);
    handleProjects(payload);
  } catch (err) {
    handleProjects({
      configured: true,
      error: String(err.message || err),
      repos: state.data?.repos || [],
      rateLimit: gh?.rateLimit || null,
      generatedAt: Date.now(),
    });
  } finally {
    polling = false;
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

  el.connGithub.className = `conn-dot ${payload.error ? 'err' : payload.configured ? '' : 'off'}`;
  el.rateInfo.textContent = payload.rateLimit ? `${payload.rateLimit.remaining} left` : '';
  updateSyncLabel();

  if (payload.error && payload.error !== lastSyncError) toast('GitHub sync problem', payload.error, 'bad');
  lastSyncError = payload.error || null;

  if (state.selectedKey) {
    const fresh = findPr(state.selectedKey);
    if (fresh) {
      const shaChanged = state.selectedPr && fresh.headSha !== state.selectedPr.headSha;
      state.selectedPr = fresh;
      renderContext();
      if (shaChanged) renderPanel(); // new commits → refresh the PR panel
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
      pick = (all.find((pr) => pr.claude?.involved) || all[0])?.key || null;
    }
    if (pick) selectPR(pick);
  }
}

function updateSyncLabel() {
  if (!lastSyncAt) return;
  el.syncStatus.textContent = `synced ${timeAgo(new Date(lastSyncAt).toISOString())}`;
}
setInterval(updateSyncLabel, 5000);

/* ─────────────── preview auto-update (new Vercel deployments) ───────────── */

function handlePreviewAutoUpdate(payload) {
  for (const repo of payload.repos || []) {
    for (const pr of repo.prs || []) {
      const prev = lastDeployKeyByPr.has(pr.key) ? lastDeployKeyByPr.get(pr.key) : undefined;
      const cur = pr.preview?.deployKey || null;
      lastDeployKeyByPr.set(pr.key, cur);
      if (!cur || cur === prev) continue;
      if (pr.key === state.selectedKey) {
        loadPreviewFrame(pr.preview.url);
        if (prev !== undefined) {
          toast('▲ New preview deployed', `${pr.title} · ${pr.headShaShort}`);
        }
      } else if (prev !== undefined) {
        toast('▲ New preview deployed', `${pr.title} · ${pr.headShaShort} (background project)`);
      }
    }
  }
}

function loadPreviewFrame(url) {
  if (!url) {
    el.previewFrame.classList.add('hidden');
    el.previewFrame.removeAttribute('src');
    return;
  }
  // recreate the iframe to force a clean reload even for identical URLs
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
  if (pr.claude?.involved) {
    pills.push(
      pr.claude.state === 'working'
        ? pill('claude', 'Claude · working', { pulse: true, title: 'Claude Code session in progress (draft PR)' })
        : pill('claude', 'Claude ✓', { title: 'Built by a Claude Code session' })
    );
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

  return pills.join('');
}

function renderSidebar() {
  const data = state.data;
  if (!data) return;

  if (!data.configured) {
    el.projectList.innerHTML = `
      <div class="side-empty">
        Connect GitHub to see your projects, pull requests and live states here.<br><br>
        <button class="link-btn" id="side-open-settings">Open Settings →</button>
      </div>`;
    $('side-open-settings')?.addEventListener('click', () => openSettings(true));
    el.projCount.textContent = '';
    return;
  }

  let total = 0;
  const groups = (data.repos || []).map((repo) => {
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
  });

  el.projectList.innerHTML =
    groups.join('') ||
    '<div class="side-empty">No repositories configured yet.<br><br><button class="link-btn" id="side-open-settings">Open Settings →</button></div>';
  $('side-open-settings')?.addEventListener('click', () => openSettings(false));
  el.projCount.textContent = total ? String(total) : '';

  for (const card of el.projectList.querySelectorAll('.pr-card')) {
    card.addEventListener('click', () => selectPR(card.dataset.key));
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
  loadChatHistory();
  updatePreviewOnSelect(pr);
}

function updatePreviewOnSelect(pr) {
  if (pr.preview?.url) loadPreviewFrame(pr.preview.url);
  else loadPreviewFrame(null);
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
  el.chatContext.textContent = `PR #${pr.number} · ${pr.repo}`;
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

async function panelData(pr) {
  const cacheKey = `${pr.key}@${pr.headSha}`;
  if (!panelCache.has(cacheKey)) panelCache.set(cacheKey, {});
  return { cacheKey, cache: panelCache.get(cacheKey) };
}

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

  const { cache } = await panelData(pr);
  const tab = state.activeTab;
  el.prLoading.classList.remove('hidden');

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
      if (!cache.detail) {
        cache.detail = await gh.api(`/repos/${pr.owner}/${pr.name}/pulls/${pr.number}`);
      }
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
        <div class="prp-section">
          <div class="prp-section-title">Description</div>
          <div class="prp-desc">${d.body ? md(d.body) : '<span class="prp-empty">No description provided.</span>'}</div>
        </div>
        <div class="prp-section">
          <div class="prp-section-title">Checks</div>
          ${checksHtml}
        </div>`;
    } else if (tab === 'diff') {
      if (cache.diff == null) {
        cache.diff = await gh.prDiff(pr.owner, pr.name, pr.number, 120000);
      }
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
        : '<div class="prp-empty" style="padding:8px 2px">No comments yet.</div>';
      body = `<div class="prp-section">${body}</div>`;
    }
  } catch (err) {
    body = `<div class="prp-section"><div class="prp-empty">Couldn't load this tab: ${esc(err.message)}</div></div>`;
  }

  el.prLoading.classList.add('hidden');
  // the selection may have changed while we were fetching
  if (state.selectedPr?.key !== pr.key || state.activeTab !== tab) return;
  el.prPanel.innerHTML = `${head}<div class="prp-body">${body}</div>`;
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

/* ─────────────────────────────────── chat ───────────────────────────────── */

let streamBuf = '';
let streamRaf = 0;

const chatKeyFor = () => state.selectedKey || '_global';

function readChats() {
  try {
    return JSON.parse(localStorage.getItem(LS.chats) || '{}');
  } catch {
    return {};
  }
}

function persistChat(chatKey, messages) {
  const all = readChats();
  all[chatKey] = messages.slice(-40).map(({ role, content, display }) => ({ role, content, ...(display ? { display } : {}) }));
  const keys = Object.keys(all);
  if (keys.length > 25) delete all[keys[0]];
  localStorage.setItem(LS.chats, JSON.stringify(all));
}

function loadChatHistory() {
  const chatKey = chatKeyFor();
  const messages = (readChats()[chatKey] || []).map((m) => ({ ...m }));
  state.chat = { chatKey, messages, streaming: false };
  renderChat();
}

function chatAtBottom() {
  return el.chatLog.scrollHeight - el.chatLog.scrollTop - el.chatLog.clientHeight < 60;
}

function renderChat() {
  const { messages, streaming } = state.chat;
  if (!messages.length) {
    el.chatLog.innerHTML = `<div class="chat-empty">Ask Claude about the selected project — it knows the PR, branch, CI and preview state.<br>Try <b>Summarize PR</b> to get a diff-aware overview.</div>`;
  } else {
    el.chatLog.innerHTML = messages
      .map((m, i) => {
        const last = i === messages.length - 1;
        const cls = m.role === 'user' ? 'user' : m.error ? 'assistant error' : 'assistant';
        const who = m.role === 'user' ? 'You' : 'Claude';
        const stream = streaming && last && m.role === 'assistant' && !m.error;
        return `<div class="msg ${cls}"><span class="who">${who}</span><div class="bubble${stream ? ' streaming' : ''}">${md(m.display || m.content)}</div></div>`;
      })
      .join('');
  }
  el.chatLog.scrollTop = el.chatLog.scrollHeight;
  el.chatSend.classList.toggle('hidden', streaming);
  el.chatStop.classList.toggle('hidden', !streaming);
}

function appendStream(text) {
  streamBuf += text;
  if (streamRaf) return;
  streamRaf = requestAnimationFrame(() => {
    streamRaf = 0;
    if (!state.chat.streaming) return; // stream already finalized — the final renderChat owns the DOM
    const last = state.chat.messages[state.chat.messages.length - 1];
    if (!last || last.role !== 'assistant') return;
    last.content = streamBuf;
    const bubble = el.chatLog.querySelector('.msg:last-child .bubble');
    const stick = chatAtBottom();
    if (bubble) bubble.innerHTML = md(last.content);
    if (stick) el.chatLog.scrollTop = el.chatLog.scrollHeight;
  });
}

async function sendChat(text, includeDiff = false) {
  const trimmed = String(text || '').trim();
  if (!trimmed || state.chat.streaming) return;
  const s = state.settings;
  if (!s.anthropicApiKey) {
    state.chat.messages.push({ role: 'assistant', content: 'Add your Claude API key in Settings (⚙) to enable chat.', error: true });
    renderChat();
    return;
  }

  const pr = state.selectedPr;
  const chatKey = chatKeyFor();
  const messages = state.chat.messages;

  let content = trimmed;
  let display = null;
  if (includeDiff && pr && gh) {
    try {
      const diff = await gh.prDiff(pr.owner, pr.name, pr.number);
      content = `${trimmed}\n\nHere is the current diff of PR #${pr.number} (${pr.repo}):\n\n\`\`\`diff\n${diff}\n\`\`\``;
      display = `${trimmed}\n\n📎 PR diff attached`;
    } catch (err) {
      display = `${trimmed}\n\n⚠️ Could not fetch the diff: ${err.message}`;
    }
  }

  messages.push({ role: 'user', content, ...(display ? { display } : {}) });
  messages.push({ role: 'assistant', content: '' });
  state.chat.streaming = true;
  streamBuf = '';
  renderChat();

  chatAbort?.abort();
  chatAbort = new AbortController();

  try {
    const full = await ClaudeCore.streamChat({
      apiKey: s.anthropicApiKey,
      model: s.claudeModel || 'claude-sonnet-5',
      system: ClaudeCore.buildSystem(pr),
      messages: messages.slice(0, -1).slice(-24).map(({ role, content: c }) => ({ role, content: c })),
      signal: chatAbort.signal,
      onDelta: appendStream,
    });
    messages[messages.length - 1].content = full;
  } catch (err) {
    const last = messages[messages.length - 1];
    if (err?.name === 'AbortError') {
      if (streamBuf) last.content = streamBuf;
      else messages.pop();
    } else {
      last.content = last.content ? `${last.content}\n\n⚠️ ${err.message}` : `⚠️ ${err.message}`;
      last.error = !streamBuf;
    }
  }
  state.chat.streaming = false;
  if (streamRaf) {
    cancelAnimationFrame(streamRaf);
    streamRaf = 0;
  }
  streamBuf = '';
  if (chatKey === chatKeyFor()) renderChat();
  persistChat(chatKey, messages);
}

function bindChat() {
  el.composer.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = el.chatInput.value;
    el.chatInput.value = '';
    autoGrow();
    sendChat(text);
  });
  el.chatInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      el.composer.requestSubmit();
    }
  });
  el.chatInput.addEventListener('input', autoGrow);
  el.chatStop.addEventListener('click', () => chatAbort?.abort());
  $('chat-clear').addEventListener('click', () => {
    persistChat(chatKeyFor(), []);
    loadChatHistory();
  });
  $('chat-summarize').addEventListener('click', () => {
    sendChat('Summarize this pull request: what changed, why it matters, and any risks or things I should review carefully.', true);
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

function openSettings(onboarding = false) {
  state.modalOpen = true;
  el.onboardingNote.classList.toggle('hidden', !onboarding);
  $('set-github').value = state.settings.githubToken || '';
  $('set-anthropic').value = state.settings.anthropicApiKey || '';
  $('set-repos').value = (state.settings.repos || []).join('\n');
  $('set-model').value = state.settings.claudeModel || 'claude-sonnet-5';
  $('set-poll').value = state.settings.pollSeconds || 45;
  el.modalStatus.textContent = '';
  el.modalBackdrop.classList.remove('hidden');
  setTimeout(() => $('set-github').focus(), 50);
}

function closeSettings() {
  state.modalOpen = false;
  el.modalBackdrop.classList.add('hidden');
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

  $('modal-save').addEventListener('click', () => {
    state.settings = {
      ...state.settings,
      githubToken: $('set-github').value.trim(),
      anthropicApiKey: $('set-anthropic').value.trim(),
      repos: $('set-repos').value
        .split('\n')
        .map((r) => r.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, ''))
        .filter((r) => /^[\w.-]+\/[\w.-]+$/.test(r)),
      claudeModel: $('set-model').value,
      pollSeconds: Math.max(15, Number($('set-poll').value) || 45),
    };
    localStorage.setItem(LS.settings, JSON.stringify(state.settings));
    updateConnDots();
    restartPollTimer();
    pollNow();
    el.modalStatus.textContent = 'Saved ✓ — syncing…';
    setTimeout(closeSettings, 700);
  });
}

function updateConnDots() {
  el.connClaude.className = `conn-dot ${state.settings.anthropicApiKey ? '' : 'off'}`;
  if (!state.settings.githubToken) el.connGithub.className = 'conn-dot off';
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

(function init() {
  setupDividers();
  bindChat();
  bindSettings();
  bindToolbars();
  updateConnDots();
  renderContext();
  renderPanel();
  loadChatHistory();

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) pollNow();
  });

  restartPollTimer();
  if (!state.settings.githubToken) {
    handleProjects({ configured: false, repos: [], rateLimit: null, generatedAt: Date.now() });
    openSettings(true);
  } else {
    pollNow();
  }
})();
