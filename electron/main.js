'use strict';

const path = require('path');
const { app, BrowserWindow, ipcMain, Menu, shell } = require('electron');
const Store = require('./store');
const GitHub = require('../web/shared/github-core');
const { streamChat, buildSystem } = require('../web/shared/claude-core');
const ViewManager = require('./views');

// Software rendering in headless/VM environments (smoke tests, CI)
if (process.platform === 'linux') app.disableHardwareAcceleration();

const SMOKE = !!process.env.AIDEKTOP_SMOKE;

let win = null;
let views = null;
let github = null;
let pollTimer = null;
let polling = false;
let lastPayload = null;
let selectedKey = null;
let chatAbort = null;
const lastDeployKeyByPr = new Map();

let store;
let chats;

const send = (channel, data) => {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
};

const findPr = (key) => {
  for (const repo of lastPayload?.repos || []) {
    for (const pr of repo.prs || []) if (pr.key === key) return pr;
  }
  return null;
};

/* ---------------------------------- polling ---------------------------------- */

async function pollNow(forceSelected = false) {
  if (polling) return;
  polling = true;
  try {
    const s = store.data;
    if (!s.githubToken || !s.repos.length) {
      lastPayload = { configured: false, repos: [], rateLimit: null, generatedAt: Date.now() };
      send('projects:data', lastPayload);
      return;
    }
    if (!github || github.token !== s.githubToken) github = new GitHub(s.githubToken);
    const payload = await github.pollRepos(s.repos, {
      selectedKey,
      ttlMs: (s.enrichTtlSeconds || 150) * 1000,
      forceSelected,
    });
    payload.configured = true;
    payload.generatedAt = Date.now();
    lastPayload = payload;
    handlePreviewAutoUpdate(payload);
    send('projects:data', payload);
  } catch (err) {
    send('projects:data', {
      configured: true,
      error: String(err.message || err),
      repos: lastPayload?.repos || [],
      rateLimit: github?.rateLimit || null,
      generatedAt: Date.now(),
    });
  } finally {
    polling = false;
  }
}

function restartPollTimer() {
  if (pollTimer) clearInterval(pollTimer);
  const seconds = Math.max(15, Number(store.data.pollSeconds) || 45);
  pollTimer = setInterval(() => pollNow(false), seconds * 1000);
  pollTimer.unref?.(); // Electron's app lifecycle owns process lifetime, not this timer
}

/**
 * The right column follows Vercel: whenever the selected PR gets a *new*
 * deployment (new deployKey), reload/relocate the preview view and toast.
 */
function handlePreviewAutoUpdate(payload) {
  for (const repo of payload.repos || []) {
    for (const pr of repo.prs || []) {
      const prev = lastDeployKeyByPr.has(pr.key) ? lastDeployKeyByPr.get(pr.key) : undefined;
      const cur = pr.preview?.deployKey || null;
      lastDeployKeyByPr.set(pr.key, cur);
      if (!cur || cur === prev) continue;
      if (pr.key === selectedKey) {
        if (pr.preview.url && pr.preview.url !== views.currentUrl('preview')) {
          views.load('preview', pr.preview.url);
        } else {
          views.cmd('preview', 'reload');
        }
        // prev === undefined means first sighting after app launch — no toast
        if (prev !== undefined) {
          send('preview:updated', { key: pr.key, url: pr.preview.url, sha: pr.headShaShort, title: pr.title });
        }
      } else if (prev !== undefined) {
        send('preview:updated', { key: pr.key, url: pr.preview.url, sha: pr.headShaShort, title: pr.title, background: true });
      }
    }
  }
}

/* ----------------------------------- window ---------------------------------- */

function createWindow() {
  win = new BrowserWindow({
    width: 1680,
    height: 1050,
    minWidth: 1180,
    minHeight: 700,
    fullscreen: !SMOKE && !process.env.AIDEKTOP_WINDOWED,
    show: false,
    backgroundColor: '#0a0d12',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    trafficLightPosition: { x: 18, y: 16 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  views = new ViewManager(win, {
    onNav: (which, nav) => send('view:nav', { which, ...nav }),
  });

  win.on('ready-to-show', () => win.show());
  win.on('closed', () => {
    views?.destroy();
    views = null;
    win = null;
  });

  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  if (SMOKE) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        console.log('SMOKE_OK');
        app.exit(0);
      }, 2000);
    });
    setTimeout(() => {
      console.error('SMOKE_TIMEOUT');
      app.exit(1);
    }, 30000).unref();
  }
}

/* ---------------------------------- app menu --------------------------------- */

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac
      ? [{
          label: app.name,
          submenu: [
            { role: 'about' },
            { type: 'separator' },
            { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => send('ui:open-settings', {}) },
            { type: 'separator' },
            { role: 'hide' },
            { role: 'hideOthers' },
            { role: 'unhide' },
            { type: 'separator' },
            { role: 'quit' },
          ],
        }]
      : []),
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { label: 'Reload PR View', accelerator: 'CmdOrCtrl+R', click: () => views?.cmd('pr', 'reload') },
        { label: 'Reload Preview', accelerator: 'CmdOrCtrl+Shift+R', click: () => views?.cmd('preview', 'reload') },
        { label: 'Sync Projects Now', accelerator: 'CmdOrCtrl+Shift+S', click: () => pollNow(true) },
        { type: 'separator' },
        ...(!isMac ? [{ label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => send('ui:open-settings', {}) }, { type: 'separator' }] : []),
        { role: 'togglefullscreen' },
        { type: 'separator' },
        { label: 'Developer', submenu: [
          { label: 'Shell DevTools', accelerator: 'CmdOrCtrl+Alt+I', click: () => win?.webContents.openDevTools({ mode: 'detach' }) },
          { label: 'PR View DevTools', click: () => views?.cmd('pr', 'devtools') },
          { label: 'Preview DevTools', click: () => views?.cmd('preview', 'devtools') },
        ] },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ------------------------------------- IPC ----------------------------------- */

function registerIpc() {
  ipcMain.handle('settings:get', () => store.data);

  ipcMain.handle('settings:save', (_e, patch) => {
    const clean = {};
    if (typeof patch.githubToken === 'string') clean.githubToken = patch.githubToken.trim();
    if (typeof patch.anthropicApiKey === 'string') clean.anthropicApiKey = patch.anthropicApiKey.trim();
    if (typeof patch.claudeModel === 'string') clean.claudeModel = patch.claudeModel.trim();
    if (Array.isArray(patch.repos)) {
      clean.repos = patch.repos
        .map((r) => String(r).trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, ''))
        .filter((r) => /^[\w.-]+\/[\w.-]+$/.test(r));
    }
    if (patch.pollSeconds != null) clean.pollSeconds = Math.max(15, Number(patch.pollSeconds) || 45);
    store.set(clean);
    restartPollTimer();
    pollNow(true);
    return store.data;
  });

  ipcMain.handle('projects:refresh', () => {
    pollNow(true);
    return { ok: true };
  });

  ipcMain.handle('pr:select', (_e, key) => {
    const pr = findPr(key);
    if (!pr) return { ok: false };
    selectedKey = key;
    views.load('pr', pr.htmlUrl);
    if (pr.preview?.url) views.load('preview', pr.preview.url);
    else views.clear('preview');
    pollNow(true);
    return { ok: true, pr };
  });

  ipcMain.on('layout:bounds', (_e, b) => {
    if (!views) return;
    views.setBounds('pr', b?.pr || null);
    views.setBounds('preview', b?.preview || null);
  });

  ipcMain.on('ui:suspend-webviews', (_e, suspended) => views?.setSuspended(suspended));

  ipcMain.handle('view:cmd', (_e, { which, cmd }) => {
    if (['pr', 'preview'].includes(which) && ['reload', 'back', 'forward', 'external', 'devtools'].includes(cmd)) {
      views?.cmd(which, cmd);
    }
    return { ok: true };
  });

  ipcMain.handle('open:external', (_e, url) => {
    if (typeof url === 'string' && /^https?:/i.test(url)) shell.openExternal(url);
    return { ok: true };
  });

  /* ------------------------------- chat ------------------------------- */

  const chatKeyFor = () => selectedKey || '_global';

  ipcMain.handle('chat:history', () => ({
    chatKey: chatKeyFor(),
    messages: (chats.data[chatKeyFor()] || []).map(({ role, content, display }) => ({ role, content: display || content })),
  }));

  ipcMain.handle('chat:clear', () => {
    delete chats.data[chatKeyFor()];
    chats.save();
    return { ok: true };
  });

  ipcMain.handle('chat:stop', () => {
    chatAbort?.abort();
    return { ok: true };
  });

  ipcMain.handle('chat:send', async (_e, { text, includeDiff }) => {
    const s = store.data;
    if (!s.anthropicApiKey) {
      return { ok: false, error: 'Add your Claude API key in Settings (⌘,) to enable chat.' };
    }
    const trimmed = String(text || '').trim();
    if (!trimmed) return { ok: false, error: 'Empty message' };

    const pr = selectedKey ? findPr(selectedKey) : null;
    const chatKey = chatKeyFor();
    const history = chats.data[chatKey] || (chats.data[chatKey] = []);

    let content = trimmed;
    let display = null;
    if (includeDiff && pr && github) {
      try {
        const diff = await github.prDiff(pr.owner, pr.name, pr.number);
        content = `${trimmed}\n\nHere is the current diff of PR #${pr.number} (${pr.repo}):\n\n\`\`\`diff\n${diff}\n\`\`\``;
        display = `${trimmed}\n\n📎 PR diff attached`;
      } catch (err) {
        display = `${trimmed}\n\n⚠️ Could not fetch the diff: ${err.message}`;
      }
    }
    history.push({ role: 'user', content, ...(display ? { display } : {}) });
    chats.save();

    chatAbort?.abort();
    const abort = (chatAbort = new AbortController());
    send('chat:started', { chatKey, userMessage: display || content });

    let partial = '';
    streamChat({
      apiKey: s.anthropicApiKey,
      model: s.claudeModel || 'claude-sonnet-5',
      system: buildSystem(pr),
      messages: history.slice(-24).map(({ role, content: c }) => ({ role, content: c })),
      signal: abort.signal,
      onDelta: (t) => {
        partial += t;
        send('chat:delta', { chatKey, text: t });
      },
    })
      .then((full) => {
        history.push({ role: 'assistant', content: full });
        chats.save();
        send('chat:done', { chatKey });
      })
      .catch((err) => {
        const aborted = err?.name === 'AbortError';
        if (aborted && partial) {
          history.push({ role: 'assistant', content: partial });
          chats.save();
        }
        send('chat:done', { chatKey, aborted, error: aborted ? null : String(err.message || err) });
      });

    return { ok: true, chatKey };
  });
}

/* ----------------------------------- lifecycle ------------------------------- */

app.whenReady().then(() => {
  store = new Store('settings.json', {
    githubToken: '',
    anthropicApiKey: '',
    claudeModel: 'claude-sonnet-5',
    repos: [],
    pollSeconds: 45,
    enrichTtlSeconds: 150,
  });
  chats = new Store('chats.json', {});

  registerIpc();
  buildMenu();
  createWindow();
  restartPollTimer();
  pollNow(true);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' || SMOKE) app.quit();
});
