// folder.js — 一体化「收纳夹」宿主（新收纳方式：快捷方式与文件两个功能区）
//
// 设计目标（v1.24.0）：
// - 保留原有「快捷方式转盘（launcher.js）」与「文件收纳区（filebox.js）」两套能力与数据，
//   默认仍使用它们；用户打开「使用新的收纳方式」开关后，桌面改用本宿主创建的
//   「收纳夹」窗口 —— 像文件夹一样弹出，内含「快捷方式收纳区」与「文件收纳区」两个功能区。
// - 数据完全复用：快捷方式仍存 settings.launcher（shortcuts / boxed / hidden），
//   文件仍存 settings.filebox（items）；收纳目录仍是应用根目录的两个可见文件夹，
//   卸载恢复、镜像备份、启动自愈全部零改动、两种方式互通。
// - 收纳夹只负责「展示 + 操作入口」：启动/移除/置顶/添加/一键收纳/框选收纳/恢复
//   全部委托给 launcherHost / fileboxHost（唯一事实来源），排序与筛选在渲染页完成
//   （排序偏好与自定义顺序落盘到 settings.folder 与底层数组顺序）。
// - 窗口形态：默认收起为桌面底部居中的小文件夹图标；点击打开面板，Esc / 关闭按钮 /
//   空闲自动收回。挂在桌面图标层之上、普通窗口之下（与转盘/组件同一套挂载方案），
//   默认整窗鼠标穿透，主进程 30ms 光标轮询命中渲染页上报的矩形后才可点击。
// - 搜索框需要键盘输入：复用桌面看板的「临时摘掉 WS_EX_NOACTIVATE + 前台守卫」方案。
const { BrowserWindow, ipcMain, screen, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const desktop = require('./desktop');
const { LAUNCHER_EXTS } = require('./box-rules');

const DEFAULTS = {
  enabled: false,
  sortShortcuts: 'pinned',   // 默认常用 App 排在最前（常用优先，其余按首字母）
  sortFiles: 'kind',
  autoCollapse: true,
  autoCollapseSec: 15,
  style: 'frosted',
  bgOpacity: 0.55,
  idleOpacity: 0.85,
  bgImage: '',
};
const SORT_SHORTCUTS = ['pinned', 'name', 'nameDesc', 'recent', 'manual'];
const SORT_FILES = ['kind', 'name', 'mtime', 'manual'];
const STYLES = ['frosted', 'liquid', 'none'];
const BG_EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif', '.svg', '.avif'];
const clampNum = (v, min, max, d) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
};
const PANEL_W = 780;
const PANEL_H = 560;

class FolderHost {
  /**
   * @param {import('./store').Store} store
   * @param {import('./launcher').LauncherHost} launcher
   * @param {import('./filebox').FileBoxHost} filebox
   */
  constructor(store, launcher, filebox) {
    this.store = store;
    this.launcher = launcher;
    this.filebox = filebox;
    this.win = null;
    this.hwnd = 0;
    this.rects = [];
    this.interacting = false;
    this.adjusting = false;
    this.inputOn = false;
    this.pollTimer = null;
    this.shownOnce = false;
    this.collapsed = true;
    this.editingFocus = false;
    this.editGuardTimer = null;
    this._creating = false;
    this._ipcRegistered = false;
    this._iconCache = new Map();
    this._pushTimer = null;
    this._lastSize = { w: PANEL_W, h: 60 };
    this.metricsCalls = 0;   // 渲染页上报次数（诊断频闪用）
    this._pendingMetrics = null; // hwnd 就绪前收到的尺寸上报（ready-to-show 后补应用）
    this._pendingMetrics = null; // hwnd 就绪前收到的尺寸上报（ready-to-show 后补应用）
    this.metricsMoves = 0;   // 实际执行的窗口 MoveWindow 次数
    this.onChanged = null;
    this.onCreateJob = null;
    this.isOwnUiForeground = null;
    this.getOverlayHwndsBelow = null;  // 主进程注入：返回需要被收纳夹压在下面的其它覆盖层 hwnd（音律动效/组件等）
    this._registerIpc();
  }

  get cfg() {
    const saved = this.store.settings.folder || {};
    const c = { ...DEFAULTS, ...saved };
    if (!STYLES.includes(c.style)) c.style = 'frosted';
    if (!SORT_SHORTCUTS.includes(c.sortShortcuts)) c.sortShortcuts = 'pinned';
    if (!SORT_FILES.includes(c.sortFiles)) c.sortFiles = 'kind';
    c.bgOpacity = clampNum(c.bgOpacity, 0.1, 0.95, 0.55);
    c.idleOpacity = clampNum(c.idleOpacity, 0.25, 1, 0.85);
    c.autoCollapseSec = Math.round(clampNum(c.autoCollapseSec, 3, 600, 15));
    c.bgImage = typeof c.bgImage === 'string' ? c.bgImage : '';
    return c;
  }

  /** 自定义背景文件 → file:// URL（不存在/格式不支持返回 ''） */
  _bgUrlFor(bgImage) {
    try {
      if (!bgImage) return '';
      const p = String(bgImage);
      if (!fs.existsSync(p) || !BG_EXTS.includes(path.extname(p).toLowerCase())) return '';
      const st = fs.statSync(p);
      if (!st.isFile()) return '';
      return pathToFileURL(p).href + `?v=${Math.round(st.mtimeMs)}`;
    } catch (_) { return ''; }
  }

  /** 收纳夹是否应当显示：新收纳方式已启用，且至少开启了快捷方式收纳或文件收纳之一 */
  get active() {
    return !!(this.cfg.enabled
      && ((this.launcher && this.launcher.cfg.enabled) || (this.filebox && this.filebox.cfg.enabled)));
  }

  /** 配置/启用状态同步：按 active 建窗或销毁，并推送最新内容 */
  sync() {
    if (!this.active) {
      if (this.win) this.destroy();
      return;
    }
    if (!this.win) {
      this._createAsync();
      return;
    }
    this.pushConfig();
  }

  /** 收纳/恢复/设置变化 → 合并防抖推送（短时间多次变更只取最终态） */
  schedulePush() {
    if (!this.win || this.win.isDestroyed()) return;
    if (this._pushTimer) return;
    this._pushTimer = setTimeout(() => {
      this._pushTimer = null;
      this.pushConfig();
    }, 60);
  }

  /** launcher/filebox 数据变更回调（主进程 onChanged 转发） */
  onSourceChanged() {
    if (!this.active) {
      if (this.win) this.destroy();
      return;
    }
    if (!this.win) {
      this._createAsync();
      return;
    }
    this.schedulePush();
  }

  // ---------- 窗口生命周期 ----------

  _createAsync() {
    if (!this.active || this._creating) return;
    if (this.win && !this.win.isDestroyed()) return;
    this._creating = true;
    const job = async () => {
      try {
        this.create();
        await this.whenSettled(5000);
      } finally {
        this._creating = false;
      }
    };
    if (this.onCreateJob) this.onCreateJob(job).catch(() => {});
    else job().catch(() => {});
  }

  create() {
    if (this.win && !this.win.isDestroyed()) return;
    const primary = screen.getPrimaryDisplay();
    this.win = new BrowserWindow({
      width: 180, height: 70,
      x: primary.workArea.x + 40, y: primary.workArea.y + 40,
      frame: false,
      show: false,
      resizable: false,
      movable: false,
      skipTaskbar: true,
      focusable: true,
      transparent: true,
      hasShadow: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload-folder.js'),
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    this.win.loadFile(path.join(__dirname, '..', 'renderer', 'folder.html'));
    this.win.once('ready-to-show', () => {
      if (!this.win || this.win.isDestroyed()) return;
      this.hwnd = Number(this.win.getNativeWindowHandle().readBigInt64LE(0));
      desktop.attachLauncherOverlay(this.hwnd);
      this._raiseAboveOtherOverlays();
      this._placeDefault(PANEL_W, 60);
      this.win.showInactive();
      this.shownOnce = true;
      this.win.setIgnoreMouseEvents(true);
      this.inputOn = false;
      const repaint = () => { try { if (this.win && !this.win.isDestroyed()) this.win.webContents.invalidate(); } catch (_) {} };
      repaint();
      for (const ms of [200, 600, 1500, 3000]) setTimeout(repaint, ms);
      console.log(`[folder] 收纳夹已嵌入桌面 hwnd=${this.hwnd}`);
      setTimeout(() => { if (this.hwnd) desktop.ensureLauncherOverlay(this.hwnd); }, 1500);
      if (this._pendingMetrics) { const pm = this._pendingMetrics; this._pendingMetrics = null; this._applyMetrics(pm); }
      this.pushConfig();
    });
    this.win.on('closed', () => {
      this.blurEdit();
      this.win = null;
      this.hwnd = 0;
      this.rects = [];
      this.interacting = false;
      this.inputOn = false;
      this.shownOnce = false;
      this.collapsed = true;
      this._creating = false;
      this._stopPolling();
    });
    this._startPolling();
  }

  destroy() {
    if (this._pushTimer) { clearTimeout(this._pushTimer); this._pushTimer = null; }
    this.blurEdit();
    if (this.win && !this.win.isDestroyed()) this.win.close();
    this.win = null;
    this.hwnd = 0;
    this._stopPolling();
  }

  _captureHasContent(img) {
    try {
      const { width, height } = img.getSize();
      const buf = img.getBitmap();
      const n = width * height;
      for (let i = 0; i < n; i += 5) {
        if (buf[i * 4 + 3] !== 0) return true;
      }
    } catch (_) {}
    return false;
  }

  whenSettled(timeoutMs = 3000) {
    if (!this.active) return Promise.resolve();
    const deadline = Date.now() + timeoutMs;
    const waitShown = new Promise((resolve) => {
      const tick = () => {
        if (this.shownOnce || !this.win || this.win.isDestroyed() || Date.now() > deadline) return resolve();
        setTimeout(tick, 60);
      };
      tick();
    });
    return waitShown.then(() => {
      if (!this.win || this.win.isDestroyed()) return;
      const attempt = () => {
        if (!this.win || this.win.isDestroyed() || Date.now() > deadline) return;
        return this.win.webContents.capturePage().then((img) => {
          if (this._captureHasContent(img)) return;
          return new Promise((r) => setTimeout(r, 80)).then(attempt);
        }).catch(() => {});
      };
      return attempt();
    });
  }

  watchdog() {
    if (!this.active) {
      if (this.win) this.destroy();
      return;
    }
    if (!this.win || this.win.isDestroyed()) {
      this._createAsync();
      return;
    }
    if (this.hwnd && !this.editingFocus) {
      desktop.ensureLauncherOverlay(this.hwnd);
      this._raiseAboveOtherOverlays();
    }
  }

  repaint() {
    try {
      if (this.win && !this.win.isDestroyed()) {
        this.win.webContents.invalidate();
        if (this.hwnd) {
          desktop.nudgeWindow(this.hwnd);
          this._raiseAboveOtherOverlays();
        }
      }
    } catch (_) {}
  }

  /** 把其它桌面覆盖层（音律动效 / 桌面组件等）压到收纳夹下面，保证收纳夹面板显示在最前 */
  _raiseAboveOtherOverlays() {
    if (!this.hwnd) return;
    try {
      const list = this.getOverlayHwndsBelow ? this.getOverlayHwndsBelow() : null;
      if (!list || !list.length) return;
      for (const h of list) {
        if (h && h !== this.hwnd) desktop.placeBelowWindow(h, this.hwnd);
      }
    } catch (_) {}
  }

  onDisplayChange() {
    if (!this.hwnd) return;
    const r = desktop.getWindowRectScreen(this.hwnd);
    if (!r) return;
    this._placeDefault(r.w, r.h);
  }

  // ---------- 定位（始终底部居中，面板展开向上生长） ----------

  _placeDefault(w, h) {
    const primary = screen.getPrimaryDisplay();
    const sf = primary.scaleFactor || 1;
    const wa = {
      x: Math.round(primary.workArea.x * sf),
      y: Math.round(primary.workArea.y * sf),
      w: Math.round(primary.workArea.width * sf),
      h: Math.round(primary.workArea.height * sf),
    };
    const x = wa.x + Math.round((wa.w - w) / 2);
    const y = wa.y + wa.h - h - Math.round(14 * sf);
    // ★ 尺寸/位置完全一致时不调用 MoveWindow：MoveWindow 会触发渲染进程 resize →
    //   渲染页再上报 metrics → 再次 MoveWindow 的无限回环，表现为面板打开后快速频闪。
    const cur = desktop.getWindowRectScreen(this.hwnd);
    if (cur && cur.x === x && cur.y === y && cur.w === w && cur.h === h) return;
    this.metricsMoves++;
    desktop.resizeWindowToScreen(this.hwnd, x, y, w, h);
  }

  _applyMetrics(m) {
    if (!this.win || this.win.isDestroyed()) return;
    if (!m || !(m.w > 0) || !(m.h > 0)) return;
    if (!this.hwnd) { this._pendingMetrics = m; return; }   // 首帧前上报先暂存，挂载就绪后补应用
    const sf = screen.getPrimaryDisplay().scaleFactor || 1;
    this.metricsCalls++;
    const w = Math.round(m.w * sf);
    const h = Math.round(m.h * sf);
    this._lastSize = { w, h };
    this._placeDefault(w, h);
  }

  // ---------- 输入轮询（穿透 ⇄ 可点击） ----------

  _startPolling() {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      if (!this.win || this.win.isDestroyed() || !this.hwnd) return;
      const hit = this.interacting || this.editingFocus || desktop.cursorInRects(this.hwnd, this.rects);
      if (hit !== this.inputOn) {
        this.inputOn = hit;
        try { this.win.setIgnoreMouseEvents(!hit); } catch (_) {}
        try { this.win.webContents.send('folder:hover', hit); } catch (_) {}
      }
    }, 30);
  }

  _stopPolling() {
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    this.inputOn = false;
  }

  // ---------- 搜索框键盘焦点（同桌面看板编辑方案） ----------

  focusEdit() {
    if (!this.win || this.win.isDestroyed()) return;
    try {
      if (this.hwnd) {
        desktop.setNoActivate(this.hwnd, false);
        desktop.forceForeground(this.hwnd);
      }
      this.editingFocus = true;
      this.win.focus();
      this.win.webContents.focus();
      this._startEditGuard();
      console.log(`[folder] 搜索框编辑焦点已拉取 hwnd=${this.hwnd} focused=${this.win.isFocused()}`);
    } catch (_) {}
  }

  blurEdit() {
    const had = this.editingFocus;
    this.editingFocus = false;
    this._stopEditGuard();
    try {
      if (this.hwnd) {
        desktop.setNoActivate(this.hwnd, true);
        desktop.ensureLauncherOverlay(this.hwnd);
      }
      if (had && this.win && !this.win.isDestroyed()) {
        this.win.webContents.send('folder:exit-edit');
        console.log('[folder] 搜索框编辑会话已收尾');
      }
    } catch (_) {}
  }

  _startEditGuard() {
    this._stopEditGuard();
    this.editGuardTimer = setInterval(() => {
      if (!this.editingFocus || !this.win || this.win.isDestroyed()) { this._stopEditGuard(); return; }
      try {
        if (this.win.isFocused()) return;
        if (this.isOwnUiForeground && this.isOwnUiForeground()) {
          this.blurEdit();
          return;
        }
        if (desktop.getForegroundPid() === process.pid) {
          desktop.forceForeground(this.hwnd);
          this.win.webContents.focus();
        }
        // 前台在外部程序：用户主动切走，编辑态由渲染页 window blur 事件自行收尾（同桌面看板方案），
        // 这里不强行抢焦点，也不立刻判失败（避免 Alt+Tab 瞬间把正在使用的搜索框关掉）。
      } catch (_) {}
    }, 150);
    if (this.editGuardTimer.unref) this.editGuardTimer.unref();
  }

  _stopEditGuard() {
    if (this.editGuardTimer) { clearInterval(this.editGuardTimer); this.editGuardTimer = null; }
  }

  // ---------- 配置推送 ----------

  async _iconForShortcut(s) {
    const ident = s.type === 'system'
      ? `s:sys:${s.launch || s.clsid || s.sysId || s.name}`
      : `s:${s.path}`;
    if (this._iconCache.has(ident)) return this._iconCache.get(ident);
    let url = null;
    try { url = await this.launcher._iconFor(s); } catch (_) { url = null; }
    if (url) {
      if (this._iconCache.size > 600) this._iconCache.clear();
      this._iconCache.set(ident, url);
    }
    return url;
  }

  async _iconForFile(it) {
    const ident = `f:${it.path}`;
    if (this._iconCache.has(ident)) return this._iconCache.get(ident);
    let url = null;
    try { url = await this.filebox._iconFor(it); } catch (_) { url = null; }
    if (url) {
      if (this._iconCache.size > 600) this._iconCache.clear();
      this._iconCache.set(ident, url);
    }
    return url;
  }

  async pushConfig() {
    if (!this.win || this.win.isDestroyed()) return;
    try {
      const cfg = this.cfg;
      const lcCfg = this.launcher.cfg;
      const fbCfg = this.filebox.cfg;
      const boxSet = new Set((lcCfg.boxed || []).map((b) => b.boxPath));
      const shortcuts = [];
      for (let i = 0; i < (lcCfg.shortcuts || []).length; i++) {
        const s = lcCfg.shortcuts[i];
        if (!s) continue;
        const icon = await this._iconForShortcut(s);
        shortcuts.push({
          i,
          name: s.name,
          path: s.path,
          type: s.type || 'shortcut',
          sysId: s.sysId || '',
          pinned: !!s.pinned,
          boxed: boxSet.has(s.path),
          icon,
        });
      }
      const items = [];
      for (let i = 0; i < (fbCfg.items || []).length; i++) {
        const it = fbCfg.items[i];
        if (!it) continue;
        const icon = await this._iconForFile(it);
        items.push({
          i,
          name: it.name,
          path: it.path,
          type: it.type === 'folder' ? 'folder' : 'file',
          mtime: it.mtime || 0,
          boxed: !!it.boxPath,
          icon,
        });
      }
      if (!this.win || this.win.isDestroyed()) return;
      const bgUrl = this._bgUrlFor(cfg.bgImage);
      this.win.webContents.send('folder:config', {
        launcherEnabled: !!lcCfg.enabled,
        fileboxEnabled: !!fbCfg.enabled,
        sortShortcuts: SORT_SHORTCUTS.includes(cfg.sortShortcuts) ? cfg.sortShortcuts : 'pinned',
        sortFiles: SORT_FILES.includes(cfg.sortFiles) ? cfg.sortFiles : 'kind',
        autoCollapse: cfg.autoCollapse !== false,
        autoCollapseSec: cfg.autoCollapseSec,
        style: STYLES.includes(cfg.style) ? cfg.style : 'frosted',
        bgOpacity: cfg.bgOpacity,
        idleOpacity: cfg.idleOpacity,
        bgImage: cfg.bgImage,
        bgImageName: cfg.bgImage ? path.basename(cfg.bgImage) : '',
        bgUrl,
        shortcuts,
        items,
      });
    } catch (err) {
      console.warn('[folder] 推送配置失败:', err && err.message);
    }
  }

  // ---------- 配置/操作 ----------

  applyPatch(patch) {
    const cur = this.cfg;
    const next = { ...cur, ...(patch || {}) };
    if (patch && patch.sortShortcuts !== undefined && !SORT_SHORTCUTS.includes(patch.sortShortcuts)) next.sortShortcuts = cur.sortShortcuts;
    if (patch && patch.sortFiles !== undefined && !SORT_FILES.includes(patch.sortFiles)) next.sortFiles = cur.sortFiles;
    if (patch && patch.style !== undefined && !STYLES.includes(patch.style)) next.style = cur.style;
    if (patch && patch.bgOpacity !== undefined) next.bgOpacity = clampNum(patch.bgOpacity, 0.1, 0.95, cur.bgOpacity);
    if (patch && patch.idleOpacity !== undefined) next.idleOpacity = clampNum(patch.idleOpacity, 0.25, 1, cur.idleOpacity);
    if (patch && patch.autoCollapseSec !== undefined) next.autoCollapseSec = Math.round(clampNum(patch.autoCollapseSec, 3, 600, cur.autoCollapseSec));
    if (patch && patch.bgImage !== undefined) {
      const bg = String(patch.bgImage || '');
      next.bgImage = (bg && fs.existsSync(bg) && BG_EXTS.includes(path.extname(bg).toLowerCase())) ? bg : '';
    }
    next.__sortMigrated = true;
    this.store.updateSettings({ folder: next });
    this.sync();
    this.schedulePush();
    if (this.onChanged) this.onChanged(next);
  }

  /** 选择自定义背景图片（支持 PNG / JPG / JPEG / WEBP / BMP / GIF / SVG / AVIF） */
  async pickBackground() {
    const parent = (this.win && !this.win.isDestroyed()) ? this.win : undefined;
    const res = await dialog.showOpenDialog(parent, {
      title: '选择收纳夹自定义背景图片',
      properties: ['openFile'],
      filters: [
        { name: '图片（PNG / JPG / WEBP / BMP / GIF / SVG / AVIF）', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif', 'svg', 'avif'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, canceled: true };
    const p = res.filePaths[0];
    const ext = path.extname(p).toLowerCase();
    if (!BG_EXTS.includes(ext)) return { ok: false, error: '不支持的图片格式：' + (ext || '未知') };
    this.applyPatch({ bgImage: p });
    return { ok: true, path: p };
  }

  setSort(zone, sort) {
    const z = zone === 'files' ? 'files' : 'shortcuts';
    const allowed = z === 'files' ? SORT_FILES : SORT_SHORTCUTS;
    if (!allowed.includes(sort)) return false;
    const cur = this.cfg;
    const next = { ...cur, [z === 'files' ? 'sortFiles' : 'sortShortcuts']: sort };
    this.store.updateSettings({ folder: next });
    this.schedulePush();
    if (this.onChanged) this.onChanged(next);
    return true;
  }

  /** 拖动自定义排序：order = 原有完整下标的新排列；落盘顺序并切到手动排序 */
  reorder(zone, order) {
    const z = zone === 'files' ? 'files' : 'shortcuts';
    if (!Array.isArray(order)) return false;
    const cur = this.cfg;
    const nextFolder = { ...cur, [z === 'files' ? 'sortFiles' : 'sortShortcuts']: 'manual' };
    this.store.updateSettings({ folder: nextFolder });
    let ok = false;
    if (z === 'files') {
      const items = [...(this.filebox.cfg.items || [])];
      if (order.length !== items.length) return false;
      const seen = new Set();
      const next = [];
      for (const raw of order) {
        const i = Number(raw) | 0;
        if (i < 0 || i >= items.length || seen.has(i)) return false;
        seen.add(i); next.push(items[i]);
      }
      ok = this.filebox.reorderItems(order);
    } else {
      ok = this.launcher.reorderShortcuts(order);
    }
    this.schedulePush();
    if (this.onChanged) this.onChanged(nextFolder);
    return ok;
  }

  /** 拖动桌面文件/快捷方式到收纳夹：按类型分流到两个宿主 */
  async _dropPaths(paths, dropPos, hwnd) {
    const launcherPaths = [], filePaths = [];
    for (const p of paths || []) {
      if (!p) continue;
      const ext = path.extname(String(p)).toLowerCase();
      if (LAUNCHER_EXTS.includes(ext)) launcherPaths.push(p);
      else filePaths.push(p);
    }
    let added = 0;
    const hasPaths = !!(paths && paths.length);
    if (launcherPaths.length || (!hasPaths && dropPos)) {
      added += await this.launcher._dropPaths(launcherPaths, hasPaths ? null : dropPos, hwnd || this.hwnd);
    }
    if (filePaths.length) {
      added += await this.filebox._ingestPaths(filePaths);
    }
    if (added) this.schedulePush();
    return added;
  }

  // ---------- IPC ----------

  _registerIpc() {
    if (this._ipcRegistered) return;
    this._ipcRegistered = true;

    ipcMain.on('folder:ready', () => this.pushConfig());
    ipcMain.on('folder:metrics', (_e, m) => this._applyMetrics(m));
    ipcMain.on('folder:report-rects', (_e, rects) => {
      this.rects = Array.isArray(rects) ? rects : [];
    });
    ipcMain.on('folder:set-interacting', (_e, v) => { this.interacting = !!v; });
    ipcMain.on('folder:focus-edit', () => this.focusEdit());
    ipcMain.on('folder:blur-edit', () => this.blurEdit());
    ipcMain.handle('folder:get', () => this.cfg);
    ipcMain.handle('folder:pick-bg', () => this.pickBackground());

    ipcMain.handle('folder:set-sort', (_e, { zone, sort } = {}) => ({ ok: this.setSort(zone, sort) }));
    ipcMain.handle('folder:reorder', (_e, { zone, order } = {}) => ({ ok: this.reorder(zone, order) }));

    ipcMain.handle('folder:launch-shortcut', (_e, idx) => {
      this.launcher._launch(Number(idx) | 0);
      return { ok: true };
    });
    ipcMain.handle('folder:launch-file', (_e, idx) => {
      this.filebox._launch(Number(idx) | 0);
      return { ok: true };
    });
    ipcMain.handle('folder:remove-shortcut', (_e, idx) => {
      this.launcher._removeAt(Number(idx) | 0);
      this.schedulePush();
      return { ok: true };
    });
    ipcMain.handle('folder:remove-file', (_e, idx) => {
      this.filebox._removeAt(Number(idx) | 0);
      this.schedulePush();
      return { ok: true };
    });
    ipcMain.handle('folder:pin-shortcut', (_e, { idx, on } = {}) => {
      const ok = this.launcher.setPinned(Number(idx) | 0, !!on);
      this.schedulePush();
      return { ok };
    });
    ipcMain.handle('folder:add-shortcuts', async () => {
      const added = await this.launcher._addShortcuts();
      this.schedulePush();
      return { ok: true, added };
    });
    ipcMain.handle('folder:add-files', async () => {
      const added = await this.filebox._addItems();
      this.schedulePush();
      return { ok: true, added };
    });
    ipcMain.handle('folder:pick', () => this.launcher.openPicker());
    ipcMain.handle('folder:box-all', async (_e, { zone } = {}) => {
      const res = zone === 'files' ? await this.filebox.boxAll() : await this.launcher.boxAll();
      this.schedulePush();
      return res;
    });
    ipcMain.handle('folder:restore-all', async (_e, { zone } = {}) => {
      const res = zone === 'files' ? this.filebox.restoreAll() : this.launcher.restoreAll();
      this.schedulePush();
      return res;
    });
    ipcMain.handle('folder:drop-paths', async (e, paths, dropPos) => {
      const arr = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p) : [];
      const senderWin = BrowserWindow.fromWebContents(e.sender);
      let hwnd = this.hwnd;
      try { if (senderWin && senderWin === this.win) hwnd = this.hwnd; } catch (_) {}
      const n = (arr.length || dropPos) ? await this._dropPaths(arr, dropPos, hwnd) : 0;
      return { ok: true, added: n };
    });
  }
}

module.exports = { FolderHost, SORT_SHORTCUTS, SORT_FILES };
