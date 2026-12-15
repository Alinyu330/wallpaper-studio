// preload-folder.js — 一体化「收纳夹」窗口桥接（新收纳方式）
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('folderHost', {
  // 主进程 → 页面
  onConfig: (cb) => ipcRenderer.on('folder:config', (_e, cfg) => cb(cfg)),
  onHover: (cb) => ipcRenderer.on('folder:hover', (_e, v) => cb(v)),
  onExitEdit: (cb) => ipcRenderer.on('folder:exit-edit', () => cb()),
  // Electron ≥32 移除了 File.path，拖放文件路径必须在 preload 侧解析
  getPathForFile: (file) => { try { return webUtils.getPathForFile(file) || ''; } catch (_) { return ''; } },
  // 页面 → 主进程
  ready: () => ipcRenderer.send('folder:ready'),
  reportMetrics: (m) => ipcRenderer.send('folder:metrics', m),
  reportRects: (rects) => ipcRenderer.send('folder:report-rects', rects),
  setInteracting: (v) => ipcRenderer.send('folder:set-interacting', v),
  focusEdit: () => ipcRenderer.send('folder:focus-edit'),
  blurEdit: () => ipcRenderer.send('folder:blur-edit'),
  // 操作
  setSort: (zone, sort) => ipcRenderer.invoke('folder:set-sort', { zone, sort }),
  reorder: (zone, order) => ipcRenderer.invoke('folder:reorder', { zone, order }),
  launchShortcut: (idx) => ipcRenderer.invoke('folder:launch-shortcut', idx),
  launchFile: (idx) => ipcRenderer.invoke('folder:launch-file', idx),
  removeShortcut: (idx) => ipcRenderer.invoke('folder:remove-shortcut', idx),
  removeFile: (idx) => ipcRenderer.invoke('folder:remove-file', idx),
  pinShortcut: (idx, on) => ipcRenderer.invoke('folder:pin-shortcut', { idx, on }),
  addShortcuts: () => ipcRenderer.invoke('folder:add-shortcuts'),
  addFiles: () => ipcRenderer.invoke('folder:add-files'),
  pick: () => ipcRenderer.invoke('folder:pick'),
  boxAll: (zone) => ipcRenderer.invoke('folder:box-all', { zone }),
  restoreAll: (zone) => ipcRenderer.invoke('folder:restore-all', { zone }),
  dropPaths: (paths, dropPos) => ipcRenderer.invoke('folder:drop-paths', paths, dropPos),
});
