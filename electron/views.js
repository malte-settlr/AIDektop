'use strict';

const { WebContentsView, shell, session } = require('electron');

const PARTITION = 'persist:aidektop-web';

/**
 * Manages the two embedded Chromium views that live on top of the renderer:
 *   - 'pr'      → the GitHub pull-request page (center column, top)
 *   - 'preview' → the Vercel deployment (right column)
 *
 * WebContentsView is a real browser context, so X-Frame-Options/CSP
 * frame-ancestors (which block iframes) do not apply — github.com and
 * vercel.app render fully, with login cookies persisted in PARTITION.
 *
 * The renderer owns the layout: it measures its placeholder surfaces and
 * reports pixel rects (or null → hide). `suspended` hides everything while
 * a modal is open or a divider is being dragged, because these views are
 * always stacked above the renderer DOM.
 */
class ViewManager {
  constructor(win, { onNav }) {
    this.win = win;
    this.onNav = onNav;
    this.suspended = false;
    this.views = {};
    this.bounds = { pr: null, preview: null };
    this.urls = { pr: null, preview: null };

    const ses = session.fromPartition(PARTITION);
    // Present as plain Chrome so embedded sites don't flag an embedded browser
    ses.setUserAgent(
      ses
        .getUserAgent()
        .replace(/\sElectron\/[\d.]+/i, '')
        .replace(/\saidektop\/[\d.]+/i, '')
        .replace(/\sAI Workspace\/[\d.]+/i, '')
    );
    ses.setPermissionRequestHandler((_wc, permission, cb) => {
      cb(['fullscreen', 'clipboard-sanitized-write'].includes(permission));
    });

    for (const name of ['pr', 'preview']) this.#createView(name);
  }

  #createView(name) {
    const view = new WebContentsView({
      webPreferences: {
        partition: PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    view.setVisible(false);
    view.setBackgroundColor?.('#10151d');
    try {
      view.setBorderRadius?.(10);
    } catch {
      // not available on this platform/version — cosmetic only
    }
    this.win.contentView.addChildView(view);
    this.views[name] = view;

    const wc = view.webContents;
    wc.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });

    const report = () => {
      if (wc.isDestroyed()) return;
      this.onNav(name, {
        url: wc.getURL(),
        title: wc.getTitle(),
        loading: wc.isLoading(),
        canGoBack: this.#nav(wc, 'canGoBack'),
        canGoForward: this.#nav(wc, 'canGoForward'),
      });
    };
    for (const evt of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'page-title-updated']) {
      wc.on(evt, report);
    }
    wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      if (isMainFrame && code !== -3) {
        this.onNav(name, { url, title: '', loading: false, error: `${desc} (${code})`, canGoBack: this.#nav(wc, 'canGoBack'), canGoForward: this.#nav(wc, 'canGoForward') });
      }
    });
  }

  #nav(wc, method) {
    try {
      if (wc.navigationHistory?.[method]) return wc.navigationHistory[method]();
      return wc[method]?.() ?? false;
    } catch {
      return false;
    }
  }

  setBounds(name, rect) {
    this.bounds[name] = rect;
    this.#apply(name);
  }

  setSuspended(suspended) {
    this.suspended = !!suspended;
    for (const name of Object.keys(this.views)) this.#apply(name);
  }

  #apply(name) {
    const view = this.views[name];
    const rect = this.bounds[name];
    if (!view) return;
    if (!rect || this.suspended || !this.urls[name]) {
      view.setVisible(false);
      return;
    }
    view.setBounds({
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.max(0, Math.round(rect.width)),
      height: Math.max(0, Math.round(rect.height)),
    });
    view.setVisible(true);
  }

  load(name, url) {
    if (!url) return this.clear(name);
    if (this.urls[name] === url) return;
    this.urls[name] = url;
    this.views[name].webContents.loadURL(url).catch(() => {});
    this.#apply(name);
  }

  clear(name) {
    if (!this.urls[name]) return;
    this.urls[name] = null;
    this.views[name].webContents.loadURL('about:blank').catch(() => {});
    this.#apply(name);
    this.onNav(name, { url: '', title: '', loading: false, canGoBack: false, canGoForward: false });
  }

  currentUrl(name) {
    return this.urls[name];
  }

  cmd(name, action) {
    const view = this.views[name];
    if (!view) return;
    const wc = view.webContents;
    switch (action) {
      case 'reload':
        if (this.urls[name]) wc.reload();
        break;
      case 'back':
        if (wc.navigationHistory?.goBack) wc.navigationHistory.goBack();
        else wc.goBack?.();
        break;
      case 'forward':
        if (wc.navigationHistory?.goForward) wc.navigationHistory.goForward();
        else wc.goForward?.();
        break;
      case 'external': {
        const url = wc.getURL() || this.urls[name];
        if (url && /^https?:/i.test(url)) shell.openExternal(url);
        break;
      }
      case 'devtools':
        wc.openDevTools({ mode: 'detach' });
        break;
    }
  }

  destroy() {
    for (const name of Object.keys(this.views)) {
      try {
        this.win.contentView.removeChildView(this.views[name]);
        this.views[name].webContents.close?.();
      } catch {
        // window teardown
      }
    }
    this.views = {};
  }
}

module.exports = ViewManager;
