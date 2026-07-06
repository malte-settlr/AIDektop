'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const listen = (channel) => (cb) => {
  const listener = (_e, data) => cb(data);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld('aidektop', {
  // settings
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (patch) => ipcRenderer.invoke('settings:save', patch),

  // projects / selection
  refreshProjects: () => ipcRenderer.invoke('projects:refresh'),
  selectPR: (key) => ipcRenderer.invoke('pr:select', key),

  // embedded web views
  reportBounds: (bounds) => ipcRenderer.send('layout:bounds', bounds),
  suspendWebviews: (suspended) => ipcRenderer.send('ui:suspend-webviews', suspended),
  viewCmd: (which, cmd) => ipcRenderer.invoke('view:cmd', { which, cmd }),
  openExternal: (url) => ipcRenderer.invoke('open:external', url),

  // chat
  chatSend: (text, includeDiff = false) => ipcRenderer.invoke('chat:send', { text, includeDiff }),
  chatStop: () => ipcRenderer.invoke('chat:stop'),
  chatClear: () => ipcRenderer.invoke('chat:clear'),
  chatHistory: () => ipcRenderer.invoke('chat:history'),

  // events (main → renderer); each returns an unsubscribe fn
  onProjects: listen('projects:data'),
  onNav: listen('view:nav'),
  onChatStarted: listen('chat:started'),
  onChatDelta: listen('chat:delta'),
  onChatDone: listen('chat:done'),
  onPreviewUpdated: listen('preview:updated'),
  onOpenSettings: listen('ui:open-settings'),

  platform: process.platform,
  versions: { electron: process.versions.electron, chrome: process.versions.chrome },
});
