'use strict';

/* AI Workspace — renderer shell.
 * Owns the wireframe layout. The two embedded Chromium views (PR + preview)
 * are positioned by the main process over #pr-surface / #preview-surface,
 * using the pixel rects this file reports. */

const api = window.aidektop;

const $ = (id) => document.getElementById(id);

const el = {
  crumb: $('crumb'),
  syncStatus: $('sync-status'),
  projCount: $('proj-count'),
  projectList: $('project-list'),
  connGithub: $('conn-github'),
  connClaude: $('conn-claude'),
  rateInfo: $('rate-info'),
  prSurface: $('pr-surface'),
  prPlaceholder: $('pr-placeholder'),
  prUrl: $('pr-url'),
  prLoading: $('pr-loading'),
  prBack: $('pr-back'),
  prForward: $('pr-forward'),
  previewSurface: $('preview-surface'),
  previewPlaceholder: $('preview-placeholder'),
  previewStatus: $('preview-status'),
  previewLoading: $('preview-loading'),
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

const state = {
  settings: null,
  data: null,
  selectedKey: null,
  selectedPr: null,
  nav: { pr: null, preview: null },
  chat: { chatKey: null, messages: [], streaming: false },
  modalOpen: false,
  dragging: false,
};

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

/* minimal markdown → HTML (code fences, inline code, bold, links, lists) */
function md(text) {
  const blocks = [];
  let t = String(text).replace(/```(\w*)\n?([\s\S]*?)(```|$)/g, (_m, _lang, code) => {
    blocks.push(`<pre><code>${esc(code.replace(/\n$/, ''))}</code></pre>`);
    return `\u0000${blocks.length - 1}\u0000`;
  });
  t = esc(t);
  t = t.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  t = t.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
  t = t.replace(/\[([^\]]+)\]\((https?:[^\s)]+)\)/g, (_m, label, url) => `<a href="#" data-href="${esc(url)}">${label}</a>`);
  t = t.replace(/(^|[\s(])((?:https?:\/\/)[^\s<>"')]+)/g, (_m, pre, url) => `${pre}<a href="#" data-href="${esc(url)}">${url}</a>`);
  t = t.replace(/^[-*] (.*)$/gm, '• $1');
  const html = t
    .split(/\n{2,}/)
    .map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`)
    .join('');
  return html.replace(/\u0000(\d+)\u0000/g, (_m, i) => blocks[Number(i)] || '');
}

/* ─────────────────────────── webview bounds reporting ───────────────────── */

let boundsRaf = 0;
function scheduleBounds() {
  if (boundsRaf) return;
  boundsRaf = requestAnimationFrame(() => {
    boundsRaf = 0;
    reportBounds();
  });
}

function rectOf(surface) {
  const r = surface.getBoundingClientRect();
  return { x: r.x + 1, y: r.y + 1, width: r.width - 2, height: r.height - 2 };
}

function reportBounds() {
  const showPr = !!state.selectedPr;
  const showPreview = !!state.selectedPr?.preview?.url;
  api.reportBounds({
    pr: showPr ? rectOf(el.prSurface) : null,
    preview: showPreview ? rectOf(el.previewSurface) : null,
  });
}

function updateSuspend() {
  api.suspendWebviews(state.modalOpen || state.dragging);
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

async function selectPR(key) {
  const pr = findPr(key);
  if (!pr) return;
  state.selectedKey = key;
  state.selectedPr = pr;
  localStorage.setItem('aidektop.selected', key);
  renderSidebar();
  renderContext();
  scheduleBounds();
  await api.selectPR(key);
  await loadChatHistory();
}

function renderContext() {
  const pr = state.selectedPr;
  if (!pr) {
    el.crumb.innerHTML = '';
    el.chatContext.textContent = '';
    el.previewStatus.textContent = '';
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
    el.previewStatus.title = '';
  } else if (p.state === 'failed') {
    el.previewStatus.classList.add('bad');
    el.previewStatus.textContent = '▲ failed';
    el.previewStatus.title = '';
  } else {
    el.previewStatus.textContent = '▲ no deployment';
    el.previewStatus.title = '';
  }

  renderPreviewPlaceholder(p);
  renderPrPlaceholder();
}

function renderPrPlaceholder() {
  const pr = state.selectedPr;
  el.prPlaceholder.innerHTML = pr
    ? `<div class="ph-icon">⌛</div><div class="ph-title">Loading pull request…</div><div class="ph-sub">${esc(pr.htmlUrl)}</div>`
    : `<div class="ph-icon">⌥</div><div class="ph-title">No project selected</div><div class="ph-sub">Pick a pull request from the left to load it here.</div>`;
}

function renderPreviewPlaceholder(p) {
  if (!state.selectedPr || !p || p.state === 'none') {
    el.previewPlaceholder.innerHTML = `
      <div class="ph-icon">▲</div>
      <div class="ph-title">No preview yet</div>
      <div class="ph-sub">The latest Vercel deployment of the selected PR appears here automatically.</div>`;
    return;
  }
  if (p.state === 'ready') {
    el.previewPlaceholder.innerHTML = `
      <div class="ph-icon">▲</div>
      <div class="ph-title">Opening preview…</div>
      <div class="ph-sub">${esc(p.url || '')}</div>`;
    return;
  }
  if (p.state === 'building') {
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

/* ───────────────────────────────── projects feed ────────────────────────── */

let lastSyncAt = null;
let lastSyncError = null;

function handleProjects(payload) {
  state.data = payload;
  lastSyncAt = payload.generatedAt || Date.now();

  el.connGithub.className = `conn-dot ${payload.error ? 'err' : payload.configured ? '' : 'off'}`;
  el.rateInfo.textContent = payload.rateLimit ? `${payload.rateLimit.remaining} left` : '';
  updateSyncLabel();

  if (payload.error && payload.error !== lastSyncError) toast('GitHub sync problem', payload.error, 'bad');
  lastSyncError = payload.error || null;

  // refresh the selected PR object from the new payload
  if (state.selectedKey) {
    const fresh = findPr(state.selectedKey);
    if (fresh) {
      const hadPreview = !!state.selectedPr?.preview?.url;
      state.selectedPr = fresh;
      renderContext();
      if (!hadPreview && fresh.preview?.url) scheduleBounds();
    } else {
      state.selectedPr = null;
      state.selectedKey = null;
      renderContext();
      scheduleBounds();
    }
  }

  renderSidebar();

  // initial auto-selection: restore last, else first Claude PR, else first PR
  if (!state.selectedKey && payload.configured) {
    const saved = localStorage.getItem('aidektop.selected');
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

/* ───────────────────────────────── navigation ───────────────────────────── */

function handleNav({ which, url, loading, canGoBack, canGoForward, error }) {
  state.nav[which] = { url, loading, error };
  if (which === 'pr') {
    el.prUrl.textContent = url && url !== 'about:blank' ? url : '';
    el.prUrl.title = url || '';
    el.prLoading.classList.toggle('hidden', !loading);
    el.prBack.disabled = !canGoBack;
    el.prForward.disabled = !canGoForward;
    if (error) {
      el.prPlaceholder.innerHTML = `<div class="ph-icon">⚠️</div><div class="ph-title">Couldn't load page</div><div class="ph-sub">${esc(error)} — ${esc(url || '')}</div>`;
    }
  } else if (which === 'preview') {
    el.previewLoading.classList.toggle('hidden', !loading);
    if (error) {
      el.previewPlaceholder.innerHTML = `<div class="ph-icon">⚠️</div><div class="ph-title">Couldn't load preview</div><div class="ph-sub">${esc(error)} — ${esc(url || '')}</div>`;
    }
  }
}

/* ─────────────────────────────────── chat ───────────────────────────────── */

let streamBuf = '';
let streamRaf = 0;

async function loadChatHistory() {
  const { chatKey, messages } = await api.chatHistory();
  state.chat = { chatKey, messages: messages.map((m) => ({ ...m })), streaming: false };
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
        return `<div class="msg ${cls}"><span class="who">${who}</span><div class="bubble${stream ? ' streaming' : ''}">${md(m.content)}</div></div>`;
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
  const trimmed = text.trim();
  if (!trimmed || state.chat.streaming) return;
  const res = await api.chatSend(trimmed, includeDiff);
  if (!res.ok && res.error) {
    state.chat.messages.push({ role: 'assistant', content: res.error, error: true });
    renderChat();
  }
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
  el.chatStop.addEventListener('click', () => api.chatStop());
  $('chat-clear').addEventListener('click', async () => {
    await api.chatClear();
    await loadChatHistory();
  });
  $('chat-summarize').addEventListener('click', () => {
    sendChat('Summarize this pull request: what changed, why it matters, and any risks or things I should review carefully.', true);
  });
  el.chatLog.addEventListener('click', (e) => {
    const a = e.target.closest('a[data-href]');
    if (a) {
      e.preventDefault();
      api.openExternal(a.dataset.href);
    }
  });

  api.onChatStarted(({ chatKey, userMessage }) => {
    if (chatKey !== state.chat.chatKey) return;
    streamBuf = '';
    state.chat.messages.push({ role: 'user', content: userMessage });
    state.chat.messages.push({ role: 'assistant', content: '' });
    state.chat.streaming = true;
    renderChat();
  });
  api.onChatDelta(({ chatKey, text }) => {
    if (chatKey !== state.chat.chatKey) return;
    appendStream(text);
  });
  api.onChatDone(({ chatKey, error, aborted }) => {
    if (chatKey !== state.chat.chatKey) return;
    state.chat.streaming = false;
    if (streamRaf) {
      cancelAnimationFrame(streamRaf);
      streamRaf = 0;
    }
    const last = state.chat.messages[state.chat.messages.length - 1];
    if (last?.role === 'assistant') {
      last.content = streamBuf || last.content;
      if (!last.content && aborted) state.chat.messages.pop();
      if (error) {
        last.content = last.content ? `${last.content}\n\n⚠️ ${error}` : `⚠️ ${error}`;
        last.error = !streamBuf;
      }
    }
    streamBuf = '';
    renderChat();
  });
}

function autoGrow() {
  el.chatInput.style.height = 'auto';
  el.chatInput.style.height = `${Math.min(el.chatInput.scrollHeight, 130)}px`;
}

/* ─────────────────────────────────── toasts ─────────────────────────────── */

function toast(title, sub, kind = 'ok') {
  const t = document.createElement('div');
  t.className = 'toast';
  if (kind === 'bad') t.style.borderLeftColor = 'var(--red)';
  t.innerHTML = `<div class="t-title">${esc(title)}</div>${sub ? `<div class="t-sub">${esc(sub)}</div>` : ''}`;
  el.toasts.appendChild(t);
  setTimeout(() => t.classList.add('fade'), 5200);
  setTimeout(() => t.remove(), 5800);
}

/* ────────────────────────────────── dividers ────────────────────────────── */

function setupDividers() {
  const vDiv = $('v-divider');
  const hDiv = $('h-divider');

  const saved = JSON.parse(localStorage.getItem('aidektop.layout') || '{}');
  if (saved.rightW) el.main.style.setProperty('--right-w', `${saved.rightW}px`);
  if (saved.prH) el.center.style.setProperty('--pr-h', `${saved.prH}px`);

  const saveLayout = () => {
    localStorage.setItem(
      'aidektop.layout',
      JSON.stringify({
        rightW: el.right.getBoundingClientRect().width,
        prH: el.prSurface.getBoundingClientRect().height,
      })
    );
  };

  const startDrag = (divider, onMove) => (e) => {
    e.preventDefault();
    state.dragging = true;
    document.body.classList.add('dragging');
    divider.classList.add('active');
    updateSuspend();
    divider.setPointerCapture(e.pointerId);

    const move = (ev) => onMove(ev);
    const up = (ev) => {
      divider.releasePointerCapture(ev.pointerId);
      divider.removeEventListener('pointermove', move);
      divider.removeEventListener('pointerup', up);
      state.dragging = false;
      document.body.classList.remove('dragging');
      divider.classList.remove('active');
      saveLayout();
      updateSuspend();
      scheduleBounds();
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

  window.addEventListener('resize', scheduleBounds);
  new ResizeObserver(scheduleBounds).observe(el.prSurface);
  new ResizeObserver(scheduleBounds).observe(el.previewSurface);
}

/* ─────────────────────────────── settings modal ─────────────────────────── */

function openSettings(onboarding = false) {
  state.modalOpen = true;
  updateSuspend();
  el.onboardingNote.classList.toggle('hidden', !onboarding);
  $('set-github').value = state.settings.githubToken || '';
  $('set-anthropic').value = state.settings.anthropicApiKey || '';
  $('set-repos').value = (state.settings.repos || []).join('\n');
  $('set-model').value = state.settings.claudeModel || 'claude-sonnet-5';
  $('set-poll').value = state.settings.pollSeconds || 45;
  el.modalStatus.textContent = '';
  el.modalBackdrop.classList.remove('hidden');
  setTimeout(() => $(onboarding ? 'set-github' : 'set-github').focus(), 50);
}

function closeSettings() {
  state.modalOpen = false;
  el.modalBackdrop.classList.add('hidden');
  updateSuspend();
  scheduleBounds();
}

function bindSettings() {
  $('btn-settings').addEventListener('click', () => openSettings(!state.settings?.githubToken));
  $('modal-close').addEventListener('click', closeSettings);
  el.modalBackdrop.addEventListener('mousedown', (e) => {
    if (e.target === el.modalBackdrop) closeSettings();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.modalOpen) closeSettings();
  });

  $('modal-save').addEventListener('click', async () => {
    const patch = {
      githubToken: $('set-github').value,
      anthropicApiKey: $('set-anthropic').value,
      repos: $('set-repos').value.split('\n').map((r) => r.trim()).filter(Boolean),
      claudeModel: $('set-model').value,
      pollSeconds: Number($('set-poll').value) || 45,
    };
    state.settings = await api.saveSettings(patch);
    updateConnDots();
    el.modalStatus.textContent = 'Saved ✓ — syncing…';
    setTimeout(closeSettings, 700);
  });

  document.querySelectorAll('a[data-external]').forEach((a) => {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      api.openExternal(a.getAttribute('href'));
    });
  });

  api.onOpenSettings(() => openSettings(!state.settings?.githubToken));
}

function updateConnDots() {
  el.connClaude.className = `conn-dot ${state.settings?.anthropicApiKey ? '' : 'off'}`;
  if (!state.settings?.githubToken) el.connGithub.className = 'conn-dot off';
}

/* ────────────────────────────────── toolbar ─────────────────────────────── */

function bindToolbars() {
  $('btn-refresh').addEventListener('click', () => api.refreshProjects());
  $('pr-back').addEventListener('click', () => api.viewCmd('pr', 'back'));
  $('pr-forward').addEventListener('click', () => api.viewCmd('pr', 'forward'));
  $('pr-reload').addEventListener('click', () => api.viewCmd('pr', 'reload'));
  $('pr-external').addEventListener('click', () => api.viewCmd('pr', 'external'));
  $('preview-reload').addEventListener('click', () => api.viewCmd('preview', 'reload'));
  $('preview-external').addEventListener('click', () => api.viewCmd('preview', 'external'));
}

/* ─────────────────────────────────── init ───────────────────────────────── */

(async function init() {
  state.settings = await api.getSettings();

  setupDividers();
  bindChat();
  bindSettings();
  bindToolbars();
  updateConnDots();

  api.onProjects(handleProjects);
  api.onNav(handleNav);
  api.onPreviewUpdated(({ key, sha, title, background }) => {
    toast(
      '▲ New preview deployed',
      `${title || key}${sha ? ` · ${sha}` : ''}${background ? ' (background project)' : ''}`
    );
  });

  renderContext();
  scheduleBounds();

  if (!state.settings.githubToken) {
    openSettings(true);
  }
})();
