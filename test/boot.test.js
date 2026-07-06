'use strict';

/* Boots electron/main.js under plain Node with a mocked `electron` module.
 * Verifies the exact startup path `npm start` takes — window + view creation,
 * IPC registration, first poll — and drives the core IPC handlers end-to-end.
 * (The real Electron binary can't run in CI containers without a display.) */

const { test, before } = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const Module = require('module');

/* ────────────────────────────── electron mock ───────────────────────────── */

const sent = []; // webContents.send captures
const ipc = { handlers: new Map(), listeners: new Map() };
const viewLog = [];

class FakeWebContents {
  constructor(tag) {
    this.tag = tag;
    this._events = {};
    this.navigationHistory = {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: () => {},
      goForward: () => {},
    };
  }
  on(evt, fn) { (this._events[evt] = this._events[evt] || []).push(fn); }
  once(evt, fn) { this.on(evt, fn); }
  send(channel, data) { sent.push({ channel, data }); }
  setWindowOpenHandler() {}
  loadURL(url) { viewLog.push([this.tag, 'loadURL', url]); return Promise.resolve(); }
  reload() { viewLog.push([this.tag, 'reload']); }
  getURL() { return this._url || ''; }
  getTitle() { return ''; }
  isLoading() { return false; }
  isDestroyed() { return false; }
  openDevTools() {}
  close() {}
}

class FakeView {
  constructor({ webPreferences } = {}) {
    this.webPreferences = webPreferences;
    this.webContents = new FakeWebContents('view');
    this.visible = null;
    this.bounds = null;
  }
  setVisible(v) { this.visible = v; viewLog.push(['view', 'setVisible', v]); }
  setBounds(b) { this.bounds = b; viewLog.push(['view', 'setBounds', b]); }
  setBackgroundColor() {}
  setBorderRadius() {}
}

class FakeWindow {
  constructor(opts) {
    this.opts = opts;
    this.webContents = new FakeWebContents('shell');
    this.contentView = {
      children: [],
      addChildView: (v) => this.contentView.children.push(v),
      removeChildView: () => {},
    };
    FakeWindow.instances.push(this);
  }
  static instances = [];
  static getAllWindows() { return FakeWindow.instances; }
  on() {}
  show() {}
  isDestroyed() { return false; }
  loadFile(p) { this.loadedFile = p; return Promise.resolve(); }
}

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'aidektop-boot-'));

const electronMock = {
  app: {
    name: 'AI Workspace',
    whenReady: () => Promise.resolve(),
    on: () => {},
    exit: () => {},
    quit: () => {},
    getPath: () => userData,
    disableHardwareAcceleration: () => {},
  },
  BrowserWindow: FakeWindow,
  WebContentsView: FakeView,
  ipcMain: {
    handle: (name, fn) => ipc.handlers.set(name, fn),
    on: (name, fn) => ipc.listeners.set(name, fn),
  },
  Menu: { buildFromTemplate: (t) => t, setApplicationMenu: () => {} },
  shell: { openExternal: () => {} },
  session: {
    fromPartition: () => ({
      getUserAgent: () => 'Mozilla/5.0 Chrome/140.0 Electron/43.0.0',
      setUserAgent: () => {},
      setPermissionRequestHandler: () => {},
    }),
  },
};

const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return electronMock;
  return origLoad.call(this, request, ...rest);
};

/* GitHub API stub for the poll triggered by settings:save */
const PR_FIXTURE = {
  number: 7,
  title: 'Boot test PR',
  draft: false,
  html_url: 'https://github.com/acme/app/pull/7',
  updated_at: '2026-07-06T05:00:00Z',
  created_at: '2026-07-05T05:00:00Z',
  user: { login: 'malte', avatar_url: '' },
  body: '',
  head: { ref: 'claude/boot-test', sha: 'abc123' },
  base: { ref: 'main' },
};

global.fetch = async (url) => {
  const u = String(url);
  const body = u.includes('/pulls?state=open')
    ? [PR_FIXTURE]
    : u.includes('/check-runs')
      ? { check_runs: [] }
      : u.includes('/status')
        ? { statuses: [] }
        : []; // reviews, deployments, comments
  return {
    ok: true,
    status: 200,
    headers: { get: (k) => (k.toLowerCase() === 'x-ratelimit-remaining' ? '4999' : k.toLowerCase() === 'x-ratelimit-limit' ? '5000' : null) },
    json: async () => body,
    text: async () => '',
  };
};

const invoke = (name, payload) => ipc.handlers.get(name)(null, payload);
const emit = (name, payload) => ipc.listeners.get(name)(null, payload);
const flush = () => new Promise((r) => setTimeout(r, 30));

/* ─────────────────────────────────── tests ──────────────────────────────── */

before(async () => {
  require('../electron/main.js');
  await flush(); // let whenReady + first poll settle
});

test('startup creates the window, both webviews, and all IPC endpoints', () => {
  assert.equal(FakeWindow.instances.length, 1);
  const win = FakeWindow.instances[0];
  assert.match(win.loadedFile, /renderer[\\/]index\.html$/);
  assert.equal(win.contentView.children.length, 2); // pr + preview views
  for (const name of ['settings:get', 'settings:save', 'projects:refresh', 'pr:select', 'view:cmd', 'open:external', 'chat:send', 'chat:stop', 'chat:clear', 'chat:history']) {
    assert.ok(ipc.handlers.has(name), `missing invoke handler ${name}`);
  }
  for (const name of ['layout:bounds', 'ui:suspend-webviews']) {
    assert.ok(ipc.listeners.has(name), `missing listener ${name}`);
  }
});

test('first poll without configuration reports configured:false', () => {
  const msg = sent.find((m) => m.channel === 'projects:data');
  assert.ok(msg, 'no projects:data sent on boot');
  assert.equal(msg.data.configured, false);
});

test('settings:save cleans input, persists, and triggers a configured poll', async () => {
  const saved = await invoke('settings:save', {
    githubToken: '  token123  ',
    repos: ['https://github.com/acme/app.git', 'not a repo', 'acme/web'],
    pollSeconds: 5,
  });
  assert.equal(saved.githubToken, 'token123');
  assert.deepEqual(saved.repos, ['acme/app', 'acme/web']);
  assert.equal(saved.pollSeconds, 15); // clamped to minimum
  await flush();
  const msg = sent.filter((m) => m.channel === 'projects:data').pop();
  assert.equal(msg.data.configured, true);
  assert.equal(msg.data.repos.length, 2);
  assert.equal(msg.data.repos[0].prs[0].key, 'acme/app#7');
  assert.ok(fs.existsSync(path.join(userData, 'settings.json')));
});

test('settings:get round-trips the stored settings', async () => {
  const s = await invoke('settings:get');
  assert.equal(s.githubToken, 'token123');
});

test('pr:select rejects unknown keys', async () => {
  assert.deepEqual(await invoke('pr:select', 'acme/app#999'), { ok: false });
});

test('pr:select loads the PR page into the embedded view', async () => {
  const res = await invoke('pr:select', 'acme/app#7');
  assert.equal(res.ok, true);
  assert.equal(res.pr.key, 'acme/app#7');
  assert.ok(
    viewLog.some(([, op, url]) => op === 'loadURL' && url === PR_FIXTURE.html_url),
    'PR html_url was not loaded into a WebContentsView'
  );
  await flush(); // let the selection-triggered poll settle
});

test('layout:bounds positions the loaded view; suspend hides it', () => {
  viewLog.length = 0;
  emit('layout:bounds', { pr: { x: 300, y: 50, width: 800, height: 500 }, preview: null });
  assert.ok(
    viewLog.some(([, op, b]) => op === 'setBounds' && b && b.width === 800 && b.height === 500),
    'bounds were not applied to the PR view'
  );
  emit('ui:suspend-webviews', true);
  assert.deepEqual(viewLog.filter(([, op]) => op === 'setVisible').pop(), ['view', 'setVisible', false]);
  emit('ui:suspend-webviews', false);
});

test('view:cmd accepts only known view/command pairs', async () => {
  assert.deepEqual(await invoke('view:cmd', { which: 'pr', cmd: 'reload' }), { ok: true });
  assert.deepEqual(await invoke('view:cmd', { which: 'evil', cmd: 'devtools' }), { ok: true }); // ignored, no throw
});

test('chat:send without an API key returns a settings hint instead of throwing', async () => {
  const res = await invoke('chat:send', { text: 'hello', includeDiff: false });
  assert.equal(res.ok, false);
  assert.match(res.error, /Settings/);
});

test('chat history starts empty and clears cleanly', async () => {
  const h = await invoke('chat:history');
  assert.deepEqual(h.messages, []);
  assert.deepEqual(await invoke('chat:clear'), { ok: true });
});
