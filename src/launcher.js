// launcher.js — 桌面 App 快捷方式转盘（主进程侧宿主）
//
// 实现「Wallpaper Engine 式」的桌面快捷方式收纳：
// - 独立小窗口挂在桌面图标层(SHELLDLL_DefView)之上、普通窗口之下 ——
//   桌面上可直接点击启动应用，又不遮挡任何程序窗口、不影响壁纸观感；
// - 图标条 + 拖动条：按住拖动即像转盘一样轮换快捷方式（转盘交互在
//   renderer/launcher.html 内实现）；
// - 位置自由摆放（拖动左侧手柄）、同屏数量可自定义（设置页 4~12）；
// - 空闲自动收起为小胶囊，鼠标悬停展开（输入开关由主进程光标轮询驱动，
//   与桌面组件同款方案：默认整窗鼠标穿透，光标进入可交互矩形才可点击）；
// - 点选/框选收纳（v1.6.0）：全屏选择器（picker.html）枚举桌面图标
//   （跨进程读取 explorer 的 SysListView32），选中后把对应 .lnk/.url
//   文件移动到应用数据目录保管 —— 桌面原位置隐藏；从转盘移除或关闭
//   功能时自动移回原位置（恢复显示）。
//
// ★ v1.10.0：收纳范围收敛为「桌面快捷方式(.lnk/.url) + 程序文件(.exe/.bat/.cmd)
//   + 系统特殊项（回收站/控制面板/网络/此电脑）」。办公文档与文件夹收纳已拆分
//   到 filebox.js（文件收纳区），转盘不再收纳办公文档。
//
// 尺寸约定：窗口物理尺寸由渲染页实测上报（launcher:metrics），
// 主进程用物理像素 MoveWindow 调整 —— 避免两端各维护一套布局算法。
const { app, BrowserWindow, dialog, ipcMain, screen, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const desktop = require('./desktop');
const icons = require('./icons');
const { getAppRoot, LAUNCHER_BOX_DIRNAME } = require('./app-root');
const { scheduleMirrorSync } = require('./box-mirror');
const { SC_EXTS, APP_EXTS, isJunkName } = require('./box-rules');

const DEFAULTS = {
  enabled: false, x: null, y: null, count: 8, autoCollapse: true,
  orientation: 'h',     // 排列方向：h 横向 / v 纵向
  bgOpacity: 0.32,      // 面板底色不透明度 0.1~0.85
  edgeFade: false,      // 边缘图标淡化（默认关闭：所有图标全亮度显示）
  mirror: true,         // 图标镜像倒影
  mirrorOpacity: 30,    // 倒影强度 %
  brightness: 100,      // 转盘亮度 %（100 = 原样）
  contrast: 100,        // 对比度 %
  saturate: 100,        // 饱和度 %
  opacity: 100,         // 整体不透明度 %
  collectMode: 'box',   // 收纳方式：box 移动到收纳目录 / hide 隐藏到壁纸后
  shortcuts: [], boxed: [], hidden: [],
};
const ORIENTATIONS = ['h', 'v'];
const CLAMP_KEEP_W = 56;  // 拖动出屏时至少保留的可视宽度（物理像素）
const CLAMP_KEEP_H = 28;
// SC_EXTS（.lnk/.url）与 APP_EXTS（.exe/.bat/.cmd）来自 box-rules.js ——
// 与文件收纳区共用同一份定义，两个宿主的收纳范围必须互补不重叠。
// 桌面「系统特殊项」清单（无实体文件，收纳后通过 shell: 协议 / CLSID 打开）
const SYSTEM_ITEMS = [
  { id: 'recycle',   name: '回收站',   launch: 'shell:RecycleBinFolder',   clsid: '{645FF040-5081-101B-9F08-00AA002F954E}', aliases: ['回收站', 'Recycle Bin'] },
  { id: 'control',   name: '控制面板', launch: 'shell:ControlPanelFolder', clsid: '{26EE0668-A00A-44D7-9371-BEB064C98683}', aliases: ['控制面板', 'Control Panel'] },
  { id: 'network',   name: '网络',     launch: 'shell:NetworkPlacesFolder', clsid: '{F02C1A0D-BE21-4350-88B0-7367FC96EF3C}', aliases: ['网络', 'Network'] },
  { id: 'thispc',    name: '此电脑',   launch: 'shell:MyComputerFolder',    clsid: '{20D04FE0-3AEA-1069-A2D8-08002B30309D}', aliases: ['此电脑', '这台电脑', '计算机', '我的电脑', 'This PC'] },
  // 用户文件夹（个人目录）：桌面图标默认关闭，开启后显示名可能是
  // 「用户的文件 / 主文件夹 / 用户名」，隐藏与恢复走注册表 CLSID。
  { id: 'userfiles', name: '用户文件夹', launch: 'shell:Personal',    clsid: '{59031A47-3F72-44A7-89C5-5595FE6B30EE}', aliases: ['用户文件夹', '个人文件夹', '用户的文件', '主文件夹', '主目录', 'User Files'] },
];
// 所有「可收纳」的扩展名（枚举桌面文件用：快捷方式 + 程序文件）
const ALL_BOX_EXTS = [...SC_EXTS, ...APP_EXTS].map(e => e.toLowerCase());

class LauncherHost {
  /** @param {import('./store').Store} store */
  constructor(store) {
    this.store = store;
    this._iconCache = new Map();   // _iconFor 的内存 memo，键含 mtime 故会自然失效
    this.win = null;
    this.hwnd = 0;
    this.rects = [];          // 可交互矩形（物理像素，相对窗口客户区）
    this.interacting = false; // 拖动窗口/交互中（保持可点击）
    this.adjusting = false;   // 调整模式：整窗可点击可拖动（客户端按钮触发）
    this.inputOn = false;     // 当前窗口是否接收鼠标
    this.grabOff = { dx: 0, dy: 0 };
    this.pollTimer = null;
    this.pickerWin = null;    // 桌面图标点选/框选窗口
    this.onChanged = null;    // 配置变化通知（主界面刷新设置页）
    this.onAdjustState = null;
    this.onCreateJob = null;
    this.suppressed = false;  // 收纳夹（新收纳方式）启用时抑制转盘窗口创建/看门狗复活
    this.collapsed = false;   // 空闲收起为小胶囊（收起时窗口挪到屏幕底部居中，展开时复位）
    this._ipcRegistered = false;
    // 收纳保管目录（快捷方式文件在「桌面 ⇄ 保管目录」之间移动）。
    // v1.12.0 起位于应用根目录的可见文件夹（开发态=项目根，安装态=安装目录），
    // 默认为空、收纳时文件才移入；升级/卸载保护见 build/installer.nsh。
    this.boxDir = path.join(getAppRoot(app), LAUNCHER_BOX_DIRNAME);
    try { fs.mkdirSync(this.boxDir, { recursive: true }); } catch (_) {}
    console.log(`[launcher] 收纳目录: ${this.boxDir} · 桌面目录: ${app.getPath('desktop')}`);
    // Shell 图标提取（SHGetFileInfoW，支持 shell: 虚拟项），图标 PNG 落盘缓存
    try { icons.init(app.getPath('userData')); } catch (_) {}
    this._purgeGhostShortcuts();
    this._healShortcutDuplicates();
    this._registerIpc();
  }

  get cfg() {
    const saved = this.store.settings.launcher || {};
    return { ...DEFAULTS, ...saved, boxed: saved.boxed || [] };
  }

  /**
   * 启动净化：删除指向不存在文件的「幽灵」快捷方式（文件已被移回桌面但记录
   * 残留，导致转盘显示空白图标）。系统特殊项(type=system)不受影响。
   */
  _purgeGhostShortcuts() {
    try {
      const cfg = this.cfg;
      // 除幽灵项（文件已不在）外，顺带清掉垃圾文件项（._* macOS 资源 fork / ~$ Office 锁文件，
      // 历史版本一键收纳时可能已混入转盘，表现为"空白/无意义图标"）
      const list = (cfg.shortcuts || []).filter((s) => {
        if (!s) return false;
        if (s.type === 'system') return true;
        if (!s.path || !fs.existsSync(s.path)) return false;
        return !isJunkName(s.path);
      });
      if (list.length !== (cfg.shortcuts || []).length) {
        const removed = (cfg.shortcuts || []).length - list.length;
        this.store.updateSettings({ launcher: { ...cfg, shortcuts: list } });
        console.log(`[launcher] 已清理 ${removed} 个幽灵/垃圾快捷方式`);
      }
    } catch (_) {}
  }

  // ---------- 快捷方式身份识别（同一目标的重复副本） ----------
  //
  // 背景（v1.21.1 修「更新后快捷方式桌面一份、转盘里一份，收了还是重复、清不掉」）：
  // 安装包的 nsis.createDesktopShortcut 由 electron-builder 的 addDesktopLink 宏实现，
  // 在 $keepShortcuts == "false"（默认）分支里无条件 CreateShortCut —— 每次覆盖安装 /
  // 应用内自动更新（静默 /S）都会把「壁纸工坊.lnk」重新放回桌面，而转盘里那份还指向
  // 保管目录，于是桌面与转盘各有一个。此时无论用桌面拖拽、点选/框选还是「一键收纳」
  // 去收它，旧实现都按文件名退让命名成「壁纸工坊 (2).lnk」再追加成第二个条目 ——
  // 桌面图标是没了，转盘里却多出一个一模一样的；把多出来的那个条目移除又会把文件
  // 还原回桌面，用户看到的就是「收纳后仍重复、清不掉」。
  //
  // 修法：收纳前先按「解析出的目标 + 参数」认身份（.lnk 走 shell.readShortcutLink，
  // .url 读 URL= 行），同身份不再新增条目，而是把桌面上那份吸收掉（见 _absorbDuplicate）；
  // 启动时再做一次自愈（见 _healShortcutDuplicates），把历史遗留的重复条目塌缩成一条、
  // 把桌面上残留的本应用快捷方式收掉。

  /** 解析 .lnk/.url 的目标与参数；读不出（损坏 / 无权限 / 非快捷方式）返回 null，
   *  调用方一律退回「按文件路径去重」的旧行为 —— 绝不因解析失败把两件事物误判成重复。 */
  _resolveLink(file) {
    const ext = path.extname(String(file || '')).toLowerCase();
    try {
      if (ext === '.lnk') {
        const d = shell.readShortcutLink(file);
        if (d && d.target) return { target: String(d.target), args: String(d.args || '') };
      } else if (ext === '.url') {
        const m = /^\s*URL\s*=\s*(.+?)\s*$/im.exec(fs.readFileSync(file, 'utf8'));
        if (m && m[1]) return { target: m[1], args: '' };
      }
    } catch (_) {}
    return null;
  }

  /** 目标是否指向本应用（打包态按 exe 名，开发态按应用名判定）。
   *  安装目录变更会让目标串不同，所以另给一个「自身桶」身份键，见 _linkKeys。 */
  _isSelfTarget(target) {
    if (!target) return false;
    const t = String(target);
    const base = path.basename(t, path.extname(t)).toLowerCase();
    if (!base) return false;
    if (String(app.getName() || '').toLowerCase() === base) return true;
    return app.isPackaged && path.basename(process.execPath, '.exe').toLowerCase() === base;
  }

  /** 文件身份键：精确目标键 't:目标|参数'；指向本应用时额外一个自身桶键 's:self' */
  _linkKeys(file) {
    try { if (!file || !fs.existsSync(file)) return []; } catch (_) { return []; }
    const r = this._resolveLink(file);
    if (!r) return [];
    const keys = [`t:${r.target.toLowerCase()}|${r.args}`];
    if (this._isSelfTarget(r.target)) keys.push('s:self');
    return keys;
  }

  /** 现有转盘条目（非系统项）的身份索引：身份键 → 条目（先出现者优先） */
  _identityIndex(shortcuts) {
    const map = new Map();
    for (const s of shortcuts || []) {
      if (!s || s.type === 'system' || !s.path) continue;
      for (const k of this._linkKeys(s.path)) if (!map.has(k)) map.set(k, s);
    }
    return map;
  }

  /** 条目是否管着「本应用自己的快捷方式」（文件在不在都能判定） */
  _isSelfEntry(s) {
    if (!s || s.type === 'system' || !s.path) return false;
    const r = this._resolveLink(s.path);
    if (r) return this._isSelfTarget(r.target);
    return path.basename(s.path, path.extname(s.path)).toLowerCase()
      === String(app.getName() || '').toLowerCase();
  }

  /**
   * 收纳前判定「这份是不是已有条目的重复副本」。命中即吸收，不新增条目：
   *  - 本应用自己的快捷方式：安装器刚重建的那份是纯冗余 → 进回收站（可撤销），
   *    转盘保持单一条目、桌面不留图标（即用户要的「只在转盘里，桌面不出现」）。
   *  - 其它应用：这份可能是另一个桌面位置（公共桌面 / OneDrive / 应用重装后重建）
   *    的真实文件，不销毁 —— 移进保管目录、只登记为「已收纳文件」(boxed)，
   *    转盘不新增条目，「全部恢复到桌面」仍能把它放回原处。
   * @param {Map} idx 身份索引（_identityIndex 的产物；本批内会就地补登记）
   * @param {string} file 待收纳的文件绝对路径
   * @param {{notFound:number,noPerm:number}} skipped 跳过计数（就地累加）
   * @returns {{absorbed:boolean, boxed?:object}} absorbed=false 时调用方走常规收纳
   */
  _absorbDuplicate(idx, file, skipped) {
    const keys = this._linkKeys(file);
    if (!keys.length) return { absorbed: false };
    const exist = keys.map((k) => idx.get(k)).find(Boolean);
    if (!exist || !exist.path) return { absorbed: false };
    if (path.normalize(exist.path).toLowerCase() === path.normalize(file).toLowerCase()) {
      return { absorbed: true };            // 同条目同文件：本就无需动作
    }
    const name = path.basename(file, path.extname(file));
    const isSelf = this._isSelfTarget((this._resolveLink(file) || {}).target);
    if (isSelf) {
      // 纯冗余（安装器重建）→ 回收站。删不掉就退回常规收纳：宁可多一条也不丢文件。
      if (desktop.shellDeleteFile(file) || !fs.existsSync(file)) {
        console.log(`[launcher] 已吸收重复的本应用快捷方式（进回收站）: ${file}`);
        return { absorbed: true };
      }
      try {
        fs.rmSync(file, { force: true });
        if (!fs.existsSync(file)) {
          console.log(`[launcher] 已吸收重复的本应用快捷方式（回收站不可用，直接删除）: ${file}`);
          return { absorbed: true };
        }
      } catch (_) {}
      skipped.noPerm++;
      return { absorbed: false };
    }
    if (!fs.existsSync(exist.path)) {
      // 已有条目指向的文件缺失 → 用桌面这份顶上，条目路径不变（记录与文件重归一致）
      if (this._moveFile(file, exist.path)) {
        console.log(`[launcher] 已有条目的文件缺失，已用桌面这份补齐: ${exist.path}`);
        return { absorbed: true, boxed: { name, originPath: file, boxPath: exist.path } };
      }
      return { absorbed: false };
    }
    const boxPath = this._boxPathFor(path.basename(file));
    if (!this._moveFile(file, boxPath)) { skipped.noPerm++; return { absorbed: false }; }
    console.log(`[launcher] 已吸收同名快捷方式的重复副本（不新增条目）: ${file} → ${boxPath}`);
    return { absorbed: true, boxed: { name, originPath: file, boxPath } };
  }

  /** 把刚收纳的文件登记进本批身份索引 —— 同一批里再遇到同目标副本即按重复吸收
   *  （否则一次「一键收纳」会把用户桌面 + 公共桌面的同一个 App 收成两条）。 */
  _indexAdd(idx, file, entry) {
    if (!idx || !file || !entry) return;
    for (const k of this._linkKeys(file)) if (!idx.has(k)) idx.set(k, entry);
  }

  /**
   * 启动自愈：消除「桌面 + 转盘重复」与「转盘内重复条目」，全程不销毁用户文件
   * （除本应用自己的冗余快捷方式进回收站，可撤销）。
   *  a) 转盘内同身份的重复条目 → 只保留先出现的那条，落败条目的文件转为
   *     「已收纳文件」记录（转盘不再显示，但「全部恢复到桌面」仍会还原）；
   *  b) 桌面上残留的本应用快捷方式（旧版安装器重建的）→ 已有条目文件在位则
   *     移入回收站；文件缺失则用它补齐条目（保持条目可用）。
   *  读不出目标的（损坏 .lnk / 非快捷方式）一律不动。
   */
  _healShortcutDuplicates() {
    try {
      const cfg = this.cfg;
      const boxDirLower = String(this.boxDir).toLowerCase() + path.sep;
      const inBox = (p) => !!p && String(p).toLowerCase().startsWith(boxDirLower);
      const desktopFallback = (p) => path.join(app.getPath('desktop'), path.basename(p));
      let nextShortcuts = [...(cfg.shortcuts || [])];
      let nextBoxed = [...(cfg.boxed || [])];
      let nextHidden = [...(cfg.hidden || [])];
      const notes = [];

      // ---------- a) 转盘内重复条目塌缩 ----------
      const seen = new Map();
      const kept = [];
      const demoted = [];
      for (const s of nextShortcuts) {
        if (!s) continue;
        const keys = s.type === 'system' || !s.path ? [] : this._linkKeys(s.path);
        const hit = keys.find((k) => seen.has(k));
        if (hit) { demoted.push(s); continue; }
        for (const k of keys) seen.set(k, s);
        kept.push(s);
      }
      if (demoted.length) {
        nextShortcuts = kept;
        for (const s of demoted) {
          const bIdx = nextBoxed.findIndex((b) => b && b.boxPath === s.path);
          const hIdx = nextHidden.findIndex((h) =>
            (s.path && h.path === s.path) || (s.name && h.name === s.name));
          if (bIdx >= 0) {
            // 文件在保管目录：保留 boxed 记录（转盘不显示），不做任何移动
          } else if (inBox(s.path)) {
            nextBoxed.push({ name: s.name, originPath: desktopFallback(s.path), boxPath: s.path });
          } else if (hIdx >= 0) {
            // 「隐藏到壁纸后」的重复项：恢复图标并丢弃记录，让用户重新决定
            const h = nextHidden[hIdx];
            nextHidden.splice(hIdx, 1);
            if (this._unhideOne(h)) desktop.notifyShellIconRefresh();
          }
          notes.push(`合并重复条目「${s.name}」`);
        }
      }

      // ---------- b) 桌面上残留的本应用快捷方式 ----------
      if (cfg.enabled && nextShortcuts.some((s) => this._isSelfEntry(s))) {
        for (const dir of this._desktopDirs()) {
          if (String(dir).toLowerCase() === this._publicDesktop().toLowerCase()) continue; // 公共桌面需管理员
          for (const f of this._collectShortcuts(dir)) {
            if (!this._isSelfTarget((this._resolveLink(f) || {}).target)) continue;
            const entry = nextShortcuts.find((s) => this._isSelfEntry(s));
            if (!entry) break;
            if (path.normalize(entry.path).toLowerCase() === path.normalize(f).toLowerCase()) continue;
            if (fs.existsSync(entry.path)) {
              if (desktop.shellDeleteFile(f) || !fs.existsSync(f)) {
                console.log(`[launcher] 自愈：移除了安装器重建到桌面的本应用快捷方式: ${f}`);
                notes.push('收起了安装器重建到桌面的本应用快捷方式');
              }
            } else if (this._moveFile(f, entry.path)) {
              nextBoxed.push({ name: path.basename(f, path.extname(f)), originPath: f, boxPath: entry.path });
              console.log(`[launcher] 自愈：用桌面这份补齐了本应用快捷方式: ${entry.path}`);
              notes.push('补齐了缺失的本应用快捷方式');
            }
          }
        }
      }

      if (!notes.length) return;
      this.store.updateSettings({ launcher: {
        ...cfg, shortcuts: nextShortcuts, boxed: nextBoxed, hidden: nextHidden,
      } });
      scheduleMirrorSync(app);
      console.log(`[launcher] 重复快捷方式自愈：${notes.join('；')}`);
    } catch (err) {
      console.warn('[launcher] 重复快捷方式自愈失败（不影响启动）:', err && err.message);
    }
  }

  /** 收纳保管目录中不冲突的文件名（同名时加序号） */
  _boxPathFor(fileName) {
    let p = path.join(this.boxDir, fileName);
    if (!fs.existsSync(p)) return p;
    const ext = path.extname(fileName);
    const base = path.basename(fileName, ext);
    for (let i = 2; i < 100; i++) {
      p = path.join(this.boxDir, `${base} (${i})${ext}`);
      if (!fs.existsSync(p)) return p;
    }
    return path.join(this.boxDir, `${base}-${Date.now()}${ext}`);
  }

  /**
   * 在桌面目录中按显示名查找可收纳文件（快捷方式 .lnk/.url + 程序文件 .exe/.bat/.cmd）。
   * ★ 修复「偶现桌面的快捷方式无法框选 / 拖动收纳」：
   *   ① 旧实现只匹配 SC_EXTS（.lnk/.url），桌面上的 .exe/.bat/.cmd 用点选/框选或拖拽
   *      一律 notFound（一键收纳却收得到，行为不一致）；
   *   ② 显示名可能带扩展名（资源管理器关闭「隐藏已知文件类型的扩展名」时），
   *      旧实现拿 "QQ.lnk" 去比 "qq" 永远不中；
   *   ③ 同名前后的空白 / 全半角差异做兼容归一化。
   * 拖拽路径已改为直接按真实文件处理（见 _boxFiles），不再依赖本函数反查。
   */
  _findShortcutFile(name) {
    const raw = String(name || '').trim();
    if (!raw) return null;
    const want = raw.toLowerCase();
    const wantBase = path.basename(raw, path.extname(raw)).toLowerCase();
    const targets = this._desktopDirs();
    const seen = new Set();
    for (const dir of targets) {
      if (!dir || seen.has(dir)) continue;
      seen.add(dir);
      let files;
      try { files = fs.readdirSync(dir); } catch (_) { continue; }
      const hit = files.find((f) => {
        if (isJunkName(f)) return false;
        const ext = path.extname(f).toLowerCase();
        if (!ALL_BOX_EXTS.includes(ext)) return false;
        const full = f.toLowerCase();
        const base = path.basename(f, ext).toLowerCase();
        return base === want || base === wantBase || full === want;
      });
      if (hit) return { file: path.join(dir, hit), publicDir: dir !== app.getPath('desktop') };
    }
    return null;
  }

  /**
   * 移动文件（桌面 ⇄ 保管目录）。
   * 优先顺序：① 同卷 rename（原子、图标不丢）→ ② shell FO_MOVE（explorer
   * 语义移动，图标缓存随文件正确迁移，修复"恢复后图标变白"）→ ③ copy+delete
   * （跨卷/ACL 兜底）。③ 会导致 .lnk 图标缓存失效（白图标），恢复后由
   * notifyShellIconRefresh(paths) 逐项刷新。
   */
  _moveFile(src, dst) {
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (fs.existsSync(dst)) return false;
      if (!fs.existsSync(src)) return false;
      // ① 同卷优先 rename：原子移动、完整保留 .lnk 内容与图标元数据
      try { fs.renameSync(src, dst); if (fs.existsSync(dst)) return true; } catch (_) {}
      // ② shell 移动（FO_MOVE）：explorer 语义，能协调被持有的句柄且图标跟随
      if (desktop.shellMoveFile(src, dst)) {
        if (fs.existsSync(dst) && !fs.existsSync(src)) return true;
      }
      // ③ 复制：fs 优先，ACL 拒绝时走 shell 复制（公共桌面恢复场景）
      let copied = false;
      try { fs.copyFileSync(src, dst); copied = fs.existsSync(dst); } catch (_) { copied = false; }
      if (!copied) {
        if (!desktop.shellCopyFile(src, dst)) return false;
        copied = fs.existsSync(dst);
        if (!copied) return false;
      }
      // ④ 优先 shell 删除（回收站，可撤销，能删被 explorer 持有的文件）
      if (desktop.shellDeleteFile(src)) return true;
      // 回退 fs 删除（带重试）
      try { fs.unlinkSync(src); }
      catch (_) { try { fs.rmSync(src, { force: true, maxRetries: 10, retryDelay: 150 }); } catch (_) {} }
      if (!fs.existsSync(src)) return true;
      // 删除失败（如公共桌面无权限）：清掉副本，不留幽灵文件
      try { fs.rmSync(dst, { force: true }); } catch (_) {}
      return false;
    } catch (_) {
      return false;
    }
  }

  /** 目标被占用时退让命名：name.lnk → name (2).lnk */
  _restorePathFor(originPath) {
    if (!fs.existsSync(originPath)) return originPath;
    const ext = path.extname(originPath);
    const base = path.basename(originPath, ext);
    const dir = path.dirname(originPath);
    for (let i = 2; i < 100; i++) {
      const p = path.join(dir, `${base} (${i})${ext}`);
      if (!fs.existsSync(p)) return p;
    }
    return path.join(dir, `${base}-${Date.now()}${ext}`);
  }

  /**
   * 新增收纳项落库：以「当前最新配置」为基准合并，绝不整体覆盖写回。
   *
   * ★ 为什么必须合并：收纳是逐个让出事件循环的批处理（一键全收几十个文件要跑
   *   上百毫秒），期间用户再点一次按钮 / 改一个参数，都会另起一批。旧实现把批次
   *   开始时读的配置快照在结束时整体写回，后完成的那一批就用旧快照盖掉了先完成
   *   那一批的记录 —— 文件已经躺在保管目录里，清单却是空的，表现为「收纳后列表
   *   什么都没有」且「全部恢复到桌面」无事可做（v1.12.1 实测复现）。
   * @param {{shortcuts?:Array, boxed?:Array, hidden?:Array, afterPinned?:boolean}} adds
   *        afterPinned：新条目插到最后一条「常用」之后（对话框/拖拽单条添加用，
   *        保证新图标落在转盘前部可见）；默认追加到末尾。
   */
  _commitAdds({ shortcuts = [], boxed = [], hidden = [], afterPinned = false }) {
    const cur = this.cfg;
    const nextShortcuts = [...(cur.shortcuts || [])];
    const byPath = new Set(nextShortcuts.map((s) => s && s.path));
    const bySys = new Set(nextShortcuts.map((s) => s && s.sysId).filter(Boolean));
    const fresh = [];
    for (const s of shortcuts) {
      if (s.type === 'system') {
        if (bySys.has(s.sysId)) continue;
        bySys.add(s.sysId);
      } else if (byPath.has(s.path)) continue;
      fresh.push(s);
    }
    if (fresh.length) {
      if (afterPinned) {
        const k = nextShortcuts.findIndex((s) => !s || !s.pinned);
        nextShortcuts.splice(k < 0 ? nextShortcuts.length : k, 0, ...fresh);
      } else {
        nextShortcuts.push(...fresh);
      }
    }
    const nextBoxed = [...(cur.boxed || [])];
    const byBox = new Set(nextBoxed.map((b) => b && b.boxPath));
    for (const b of boxed) {
      if (byBox.has(b.boxPath)) continue;
      nextBoxed.push(b);
      byBox.add(b.boxPath);
    }
    const nextHidden = [...(cur.hidden || [])];
    const byHidden = new Set(nextHidden.map((h) => h.path || h.sysId || h.name));
    for (const h of hidden) {
      const key = h.path || h.sysId || h.name;
      if (byHidden.has(key)) continue;
      nextHidden.push(h);
      byHidden.add(key);
    }
    this.applyPatch({ shortcuts: nextShortcuts, boxed: nextBoxed, hidden: nextHidden });
  }

  /**
   * 保管目录中「清单未引用」的失联内容 → 恢复到桌面根目录。
   * 清单与保管目录正常永远同步，出现失联即记录曾丢失（历史并发覆盖写回）。
   * 启动自愈（repair.js）也做同一件事，这里让「全部恢复到桌面」当场就能找回，
   * 不必等下次启动。返回恢复条数。
   */
  _restoreOrphans() {
    const cfg = this.cfg;
    const referenced = new Set();
    const addRef = (p) => { if (p) referenced.add(path.resolve(p).toLowerCase()); };
    for (const b of cfg.boxed || []) addRef(b.boxPath);
    for (const s of cfg.shortcuts || []) if (s.type !== 'system') addRef(s.path);
    const desktopDir = app.getPath('desktop');
    let moved = 0;
    let entries = [];
    try { entries = fs.readdirSync(this.boxDir, { withFileTypes: true }); } catch (_) { return 0; }
    for (const e of entries) {
      if (isJunkName(e.name)) continue;
      if (e.name === '.box-admin.ps1' || e.name === '.box-admin-result.txt') continue;
      const src = path.join(this.boxDir, e.name);
      if (referenced.has(path.resolve(src).toLowerCase())) continue;
      if (this._moveFile(src, this._restorePathFor(path.join(desktopDir, e.name)))) moved++;
    }
    if (moved) console.log(`[launcher] 保管目录 ${moved} 个失联文件已恢复到桌面`);
    return moved;
  }

  /**
   * 应用配置（设置页/托盘调用）。关闭功能 = 恢复全部收纳项并清空转盘
   * @param {object} patch
   * @param {object} [prevCfg] 变更前的配置快照（settings:update 会先写 store 再调 applyPatch，
   *        不传的话 this.cfg 已是新值，wasEnabled 会误判成 false → 关闭功能不恢复内容）
   */
  applyPatch(patch, prevCfg) {
    const cur = prevCfg ? { ...prevCfg } : this.cfg;
    const wasEnabled = !!cur.enabled;
    const next = { ...cur, ...patch };
    if (ORIENTATIONS.includes(patch.orientation)) next.orientation = patch.orientation;
    if (patch.shortcuts === undefined) next.shortcuts = cur.shortcuts;
    if (patch.boxed === undefined) next.boxed = cur.boxed;
    if (patch.hidden === undefined) next.hidden = cur.hidden;
    // 九宫格定位接管：清除自定义坐标（拖动保存的 x/y），后续由 grid 推导落位。
    // ★ 必须是「调用方显式传了 grid」才接管 —— 早期版本用 patch.grid !== undefined
    //   判断，而上游会把已存配置深合并进补丁（grid 恒有值，拖动后还是 null），
    //   结果任何参数调整（数量/方向/收纳…）都被当成点了九宫格，把拖动位置清空
    //   并弹回默认位置（v1.7.1）。
    if (Object.prototype.hasOwnProperty.call(patch, 'grid')) {
      next.grid = patch.grid || null;
      next.x = null;
      next.y = null;
    }
    // 一体化收纳夹（新收纳方式）开启时，转盘/文件收纳区开关只是「功能区是否显示」，
    // 关闭它不能把已收纳内容恢复到桌面/清空（内容仍由收纳夹管理，重新打开开关即恢复显示）。
    const folderModeOn = !!(this.store.settings.folder && this.store.settings.folder.enabled);
    if (wasEnabled && next.enabled === false && !folderModeOn) {
      // 关闭功能：已收纳的快捷方式移回桌面原位置（恢复显示），转盘清空。
      // 恢复失败项保留记录（文件仍在保管目录），下次"全部恢复"可重试，
      // 修复"关闭后不能全部恢复"（失败项被直接清空、永久失联）。
      const boxedBefore = cur.boxed || [];
      const { remaining } = this._restoreAllBoxed();
      const failedSet = new Set(remaining.map(b => b.boxPath));
      // 隐藏项（停放到视口外 / 注册表隐藏）同样恢复
      const hiddenBefore = cur.hidden || [];
      const hiddenRemaining = this._restoreAllHidden();
      const hiddenFailed = new Set(hiddenRemaining.map(h => h.name));
      const restoredHidden = new Set(hiddenBefore.filter((h) => !hiddenFailed.has(h.name)).map((h) => h.name));
      next.hidden = hiddenRemaining;
      // 移出所有已恢复的收纳项；失败项保留（含其 shortcuts 条目，供下次重试）
      next.shortcuts = next.shortcuts.filter(s =>
        (!boxedBefore.some(b => b.boxPath === s.path) || failedSet.has(s.path))
        && (!restoredHidden.has(s.name) || hiddenFailed.has(s.name)));
      next.boxed = remaining;
    }
    this.store.updateSettings({ launcher: next });
    if (next.enabled && !this.win && !this.suppressed) {
      this._createAsync();
    } else if (!next.enabled && this.win) {
      this.destroy();
    } else if (this.win) {
      // 数量/快捷方式/收起开关变化 → 重建图标并推送（渲染页会重新上报尺寸）
      this.pushConfig();
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'grid') && this.win && !this.win.isDestroyed() && this.hwnd) {
      this._applyGrid(next.grid);
    }
    if (this.onChanged) this.onChanged();
    // 收纳内容镜像备份（双保险）：任何收纳/恢复/移除落定后防抖同步
    scheduleMirrorSync(app);
  }

  setEnabled(on) { this.applyPatch({ enabled: !!on }); }

  // ---------- 窗口生命周期 ----------

  create() {
    if (this.win && !this.win.isDestroyed()) return;
    const primary = screen.getPrimaryDisplay();
    const sf = primary.scaleFactor || 1;
    // 先给一个足够宽的初始尺寸供渲染页测量布局，实测后再收缩
    this.win = new BrowserWindow({
      width: 980, height: 150,
      x: primary.workArea.x + 40, y: primary.workArea.y + 40,
      frame: false,
      show: false,
      resizable: false,
      movable: false,
      skipTaskbar: true,
      // focusable:true 是关键：false 的窗口在透明+挂 Progman 下收不到鼠标
      // 点击（"点击无法使用"的根因）。用 WS_EX_NOACTIVATE（挂载时设置）
      // 保证点击不抢焦点，不影响用户当前操作。
      focusable: true,
      transparent: true,
      hasShadow: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload-launcher.js'),
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    this.win.loadFile(path.join(__dirname, '..', 'renderer', 'launcher.html'));
    this.win.once('ready-to-show', () => {
      if (!this.win || this.win.isDestroyed()) return;
      this.hwnd = Number(this.win.getNativeWindowHandle().readBigInt64LE(0));
      // Win11 24H2：已显示过的 DComp 窗口挂入桌面带后 DWM 不再合成（转盘隐身根因）。
      // 必须在首次显示前完成挂载，让 DComp 首帧即绑定桌面带（widgets 同款修复）。
      desktop.attachLauncherOverlay(this.hwnd);
      this._placeDefault(980, 150); // 挂载后按物理像素精确落位（渲染页实测后再收缩）
      this.win.showInactive();
      this.shownOnce = true;
      this.win.setIgnoreMouseEvents(true);
      this.inputOn = false;
      // 强制首帧上屏（透明子窗口挂入 Progman 后 DWM 可能不主动合成）
      const repaint = () => { try { if (this.win && !this.win.isDestroyed()) this.win.webContents.invalidate(); } catch (_) {} };
      repaint();
      for (const ms of [200, 600, 1500, 3000]) setTimeout(repaint, ms);
      console.log(`[launcher] 快捷方式转盘已嵌入桌面（图标层之上）hwnd=${this.hwnd}`);
      setTimeout(() => { if (this.hwnd) desktop.ensureLauncherOverlay(this.hwnd); }, 1500);
    });
    this.win.on('closed', () => {
      const wasAdjusting = this.adjusting;
      this.win = null;
      this.hwnd = 0;
      this.rects = [];
      this.interacting = false;
      this.adjusting = false;
      this.collapsed = false;
      this._stopPolling();
      // 覆盖层销毁（关转盘 / 重建合成带）也要回传退出，否则客户端透视持有者永不释放
      if (wasAdjusting && this.onAdjustState) this.onAdjustState(false);
    });
    this._startPolling();
  }

  destroy() {
    if (this.win && !this.win.isDestroyed()) this.win.close();
    this.win = null;
    this.hwnd = 0;
    this._closePicker();
    this._stopPolling();
  }

  /** 页面已呈现真实内容帧（capturePage 读回含非透明像素） */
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

  /**
   * 启动屏障：等待转盘首帧上屏 + 真实内容帧呈现（壁纸挂载前必须完成，见 main.js）。
   * 桌面带一旦重建，DWM 永久保留最后呈现的帧（Win11 24H2 隐身根因），
   * 全透明首帧一旦被保留，转盘将永久隐身且无法恢复。
   */
  whenSettled(timeoutMs = 3000) {
    if (this.suppressed || !this.cfg.enabled) return Promise.resolve();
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

  /**
   * 创建转盘并等待首帧。经由 onCreateJob 执行时，主进程会先剥离壁纸宿主
   * 再重建桌面带，让晚于壁纸挂载创建的转盘也能被 DWM 合成
   * （Win11 24H2：晚于桌面带建立的覆盖层永久隐身）。
   */
  async _createAsync() {
    if (this.suppressed) return;
    const job = async () => {
      this.create();
      await this.whenSettled(5000);
    };
    if (this.onCreateJob) await this.onCreateJob(job);
    else await job();
  }

  /** 看门狗（主进程 4s 调用）：保活 + 层级校正 */
  watchdog() {
    if (this.suppressed) return;
    if (!this.cfg.enabled) return;
    this._reassertHidden();
    if (!this.win || this.win.isDestroyed()) {
      this._createAsync();
      return;
    }
    if (this.hwnd) desktop.ensureLauncherOverlay(this.hwnd);
  }

  /**
   * 隐藏项被还原（用户在资源管理器里取消隐藏属性 / 同步盘回滚）→ 重新加回。
   * 注册表模式由 explorer 自己持久化，无需重做。
   */
  _reassertHidden() {
    const hidden = (this.cfg.hidden || []).filter((h) => h.mode === 'attr' && h.path);
    if (!hidden.length) return;
    const icons = desktop.getDesktopIcons();
    if (!icons) return;
    for (const h of hidden) {
      if (icons.some((ic) => ic.name === h.name)) desktop.setFileHiddenAttr(h.path, true);
    }
  }

  /** 强制重绘（主进程 1s 高频循环调用）：透明子窗口挂 Progman 后 DWM 可能停止合成 */
  repaint() {
    try {
      if (this.win && !this.win.isDestroyed()) {
        this.win.webContents.invalidate();
        if (this.hwnd) desktop.nudgeWindow(this.hwnd);
      }
    } catch (_) {}
  }

  /** 分辨率/显示器变化：重新钳制位置（默认位置则重算底部居中） */
  onDisplayChange() {
    if (!this.hwnd) return;
    const r = desktop.getWindowRectScreen(this.hwnd);
    if (!r) return;
    if (this.collapsed) {
      this._placeCollapsedCenter(r.w, r.h);
    } else if (this.cfg.grid) {
      this._applyGrid(this.cfg.grid);
    } else if (this.cfg.x === null) {
      this._placeDefault(r.w, r.h);
    } else {
      const pos = this._clamp(r.x, r.y, r.w, r.h);
      desktop.moveWindowToScreen(this.hwnd, pos.x, pos.y);
    }
  }

  /**
   * 空闲收起态的位置同步（渲染页 setCollapsed 时上报）：
   *  - 收起：窗口挪到主显示器工作区「底部居中」（胶囊在窗口内水平居中、贴底），
   *    这样无论转盘原本摆在哪，收回的小胶囊都出现在屏幕中间底部；
   *  - 展开：按配置复位（九宫格 / 自定义坐标 / 默认底部居中）。
   */
  setCollapsedState(v) {
    const on = !!v;
    if (this.collapsed === on) return;
    this.collapsed = on;
    if (!this.win || this.win.isDestroyed() || !this.hwnd) return;
    const r = desktop.getWindowRectScreen(this.hwnd);
    if (!r) return;
    if (on) {
      this._placeCollapsedCenter(r.w, r.h);
      return;
    }
    const cfg = this.cfg;
    if (cfg.grid) {
      this._applyGrid(cfg.grid);
    } else if (cfg.x !== null && Number.isFinite(cfg.x) && Number.isFinite(cfg.y)) {
      const pos = this._clamp(cfg.x, cfg.y, r.w, r.h);
      desktop.moveWindowToScreen(this.hwnd, pos.x, pos.y);
    } else {
      this._placeDefault(r.w, r.h);
    }
  }

  /** 收起态定位：主显示器工作区底部居中（保持当前窗口尺寸） */
  _placeCollapsedCenter(w, h) {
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
    desktop.moveWindowToScreen(this.hwnd, x, y);
  }

  // ---------- 配置/图标推送 ----------

  /** 提取某快捷方式的图标 DataURL。
   *  v1.9.0：改用 icons.js（Win32 SHGetFileInfoW）——
   *  - 系统特殊项（回收站/控制面板等虚拟项）也能取到真实系统图标
   *    （app.getFileIcon 只认真实文件，虚拟项只能返回 null）；
   *  - .lnk/.url/办公文件取关联图标，失败回退 app.getFileIcon，再失败由
   *    渲染层首字母/内置 SVG 兜底。 */
  /** 图标 memo：launcher:get 会为每条目的取图标，上百条时重复读盘 + base64 重编码
   *  （约 4MB 字符串反复过 IPC）是点一次「常用」要等数秒的主因。
   *  键带目标 mtimeMs，换图标文件后自然失效。 */
  async _iconFor(s) {
    if (!s) return null;
    const ident = s.type === 'system'
      ? `sys:${s.launch || s.clsid || s.sysId || s.name}`
      : `p:${s.path}`;
    let mtime = 0;
    if (s.type !== 'system' && s.path) {
      try { mtime = fs.statSync(s.path).mtimeMs; } catch (_) { mtime = -1; }
    }
    const key = `${ident}@${mtime}`;
    if (this._iconCache.has(key)) return this._iconCache.get(key);
    const url = await this._deriveIcon(s);
    if (this._iconCache.size > 400) this._iconCache.clear();
    if (url) this._iconCache.set(key, url);
    return url;
  }

  async _deriveIcon(s) {
    await new Promise((r) => setImmediate(r)); // 让出事件循环（批量取图标不冻结主进程）
    try {
      if (s && s.type === 'system') {
        const url = icons.getIconDataUrl(s.launch || s.clsid || `shell:${s.sysId}`);
        return url || null; // null → 渲染层内置 SVG 兜底
      }
      if (s && s.path) {
        const url = icons.getIconDataUrl(s.path);
        if (url) return url;
      }
    } catch (_) {}
    try {
      const img = await app.getFileIcon(s.path, { size: 'large' });
      return img && !img.isEmpty() ? img.toDataURL() : null;
    } catch (_) {
      return null;
    }
  }

  /** 推送转盘配置给渲染层。
   *  pass：冷启动时 shell 命名空间 / GDI 偶发返回空图标句柄（同一调用稍后即成功），
   *  因此首轮若有项取图失败就延迟重推补取，最多三轮。已成功的项走磁盘缓存，开销极小。 */
  async pushConfig(pass = 1) {
    if (!this.win || this.win.isDestroyed()) return;
    const cfg = this.cfg;
    const shortcuts = [];
    let missing = 0;
    for (const s of cfg.shortcuts || []) {
      const icon = await this._iconFor(s);
      if (!icon) missing++;
      shortcuts.push({ name: s.name, path: s.path, icon, type: s.type, sysId: s.sysId, pinned: !!s.pinned });
    }
    try {
      this.win.webContents.send('launcher:config', {
        enabled: cfg.enabled,
        count: cfg.count,
        autoCollapse: cfg.autoCollapse,
        orientation: cfg.orientation || 'h',
        bgOpacity: cfg.bgOpacity ?? 0.32,
        edgeFade: !!cfg.edgeFade,
        mirror: cfg.mirror !== false,
        mirrorOpacity: Number.isFinite(cfg.mirrorOpacity) ? cfg.mirrorOpacity : 30,
        brightness: Number.isFinite(cfg.brightness) ? cfg.brightness : 100,
        contrast: Number.isFinite(cfg.contrast) ? cfg.contrast : 100,
        saturate: Number.isFinite(cfg.saturate) ? cfg.saturate : 100,
        opacity: Number.isFinite(cfg.opacity) ? cfg.opacity : 100,
        shortcuts,
      });
    } catch (_) {}
    if (missing && pass < 3) {
      clearTimeout(this._iconRetryTimer);
      this._iconRetryTimer = setTimeout(() => {
        this._iconRetryTimer = null;
        this.pushConfig(pass + 1);
      }, 1200);
    }
  }

  // ---------- 内部：尺寸/定位 ----------

  /** 渲染页上报实测布局尺寸（CSS px）→ 物理像素调整窗口 */
  _applyMetrics(m) {
    if (!this.win || this.win.isDestroyed() || !this.hwnd) return;
    if (!m || !(m.w > 0) || !(m.h > 0)) return;
    const sf = screen.getPrimaryDisplay().scaleFactor || 1;
    const w = Math.round(m.w * sf);
    const h = Math.round(m.h * sf);
    const old = desktop.getWindowRectScreen(this.hwnd);
    if (!old) return;
    if (this.collapsed) {
      // 收起态（小胶囊）：窗口始终收缩到屏幕底部居中，右侧/上侧仅保留胶囊可点击
      desktop.resizeWindowToScreen(this.hwnd, old.x, old.y, w, h);
      this._placeCollapsedCenter(w, h);
    } else if (this.cfg.x === null) {
      if (this.cfg.grid) {
        // 九宫格定位：先按内容尺寸收缩，再重新换算槽位（尺寸变了吸附点跟着变）
        desktop.resizeWindowToScreen(this.hwnd, old.x, old.y, w, h);
        this._applyGrid(this.cfg.grid);
      } else {
        this._placeDefault(w, h);
      }
    } else {
      // 已有自定义位置：按保存坐标（而非收起态临时位置）钳制到虚拟桌面内
      const sx = Number.isFinite(this.cfg.x) ? this.cfg.x : old.x;
      const sy = Number.isFinite(this.cfg.y) ? this.cfg.y : old.y;
      const pos = this._clamp(sx, sy, w, h);
      desktop.resizeWindowToScreen(this.hwnd, pos.x, pos.y, w, h);
    }
  }

  /** 默认位置：主显示器工作区底部居中（任务栏上方） */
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
    desktop.resizeWindowToScreen(this.hwnd, x, y, w, h);
  }

  /** 九宫格快速定位：cell ∈ tl..br（行 t/m/b + 列 l/c/r）；null = 恢复默认底部居中 */
  _applyGrid(cell) {
    if (!this.win || this.win.isDestroyed() || !this.hwnd) return;
    const r = desktop.getWindowRectScreen(this.hwnd);
    if (!r) return;
    if (!cell) {
      this._placeDefault(r.w, r.h);
      return;
    }
    const primary = screen.getPrimaryDisplay();
    const sf = primary.scaleFactor || 1;
    const m = Math.round(14 * sf); // 与 _placeDefault 同款边距
    const wx = Math.round(primary.workArea.x * sf);
    const wy = Math.round(primary.workArea.y * sf);
    const ww = Math.round(primary.workArea.width * sf);
    const wh = Math.round(primary.workArea.height * sf);
    const row = cell[0], col = cell[1];
    const x = col === 'l' ? wx + m : col === 'r' ? wx + ww - r.w - m : wx + Math.round((ww - r.w) / 2);
    const y = row === 't' ? wy + m : row === 'b' ? wy + wh - r.h - m : wy + Math.round((wh - r.h) / 2);
    desktop.moveWindowToScreen(this.hwnd, x, y);
  }

  /** 钳制到虚拟桌面内（至少保留一角可见） */
  _clamp(x, y, w, h) {
    const vd = desktop.getDesktopRect();
    return {
      x: Math.min(Math.max(x, vd.x - w + CLAMP_KEEP_W), vd.x + vd.width - CLAMP_KEEP_W),
      y: Math.min(Math.max(y, vd.y - h + CLAMP_KEEP_H), vd.y + vd.height - CLAMP_KEEP_H),
    };
  }

  // ---------- 内部：输入轮询（穿透 ⇄ 可点击） ----------

  _startPolling() {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      if (!this.win || this.win.isDestroyed() || !this.hwnd) return;
      const hit = this.adjusting || this.interacting || desktop.cursorInRects(this.hwnd, this.rects);
      if (hit !== this.inputOn) {
        this.inputOn = hit;
        try {
          this.win.setIgnoreMouseEvents(!hit);
        } catch (_) {}
        try { this.win.webContents.send('launcher:hover', hit); } catch (_) {}
      }
    }, 30);
  }

  _stopPolling() {
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    this.inputOn = false;
  }

  // ---------- 内部：调整模式（客户端按钮进入 → 桌面按住拖动 → 松手自动保存退出） ----------

  /** 开关调整模式。开启：整窗可点击可拖动、强制展开不自动收起；关闭：恢复矩形命中 */
  setAdjust(on) {
    // 窗口不存在（转盘未启用）时不改变状态，返回 false 让客户端提示
    if (!this.win || this.win.isDestroyed()) return false;
    this.adjusting = !!on;
    this.win.setIgnoreMouseEvents(!this.adjusting);
    this.win.webContents.send('launcher:adjust-mode', { on: this.adjusting });
    console.log(`[launcher] 调整模式${this.adjusting ? '开启' : '关闭'}`);
    if (this.onAdjustState) this.onAdjustState(this.adjusting);
    return this.adjusting;
  }

  // ---------- 内部：拖动移动窗口 ----------

  _dragStart() {
    if (!this.hwnd) return;
    const cur = desktop.getCursorPos();
    const r = desktop.getWindowRectScreen(this.hwnd);
    if (!cur || !r) return;
    this.grabOff = { dx: cur.x - r.x, dy: cur.y - r.y };
    this.interacting = true;
  }

  _dragMove() {
    if (!this.hwnd || !this.interacting) return;
    const cur = desktop.getCursorPos();
    if (!cur) return;
    const r = desktop.getWindowRectScreen(this.hwnd);
    if (!r) return;
    const pos = this._clamp(cur.x - this.grabOff.dx, cur.y - this.grabOff.dy, r.w, r.h);
    desktop.moveWindowToScreen(this.hwnd, pos.x, pos.y);
  }

  _dragEnd() {
    this.interacting = false;
    if (this.hwnd) {
      const r = desktop.getWindowRectScreen(this.hwnd);
      if (r) {
        const cfg = this.cfg;
        // ★ 拖动保存的是绝对坐标，九宫格让位（grid=null）。
        //   位置没变就不写盘（避免调整模式下的空点一下把定位模式切走）
        if (cfg.x !== r.x || cfg.y !== r.y || cfg.grid != null) {
          this.store.updateSettings({ launcher: { ...cfg, x: r.x, y: r.y, grid: null } });
          // 通知客户端刷新设置页：九宫格高亮复位为「自由摆放」状态
          if (this.onChanged) this.onChanged();
        }
      }
    }
    // 调整模式拖动落位完成 → 自动退出（客户端按钮经 adjust-state 事件复位）
    if (this.adjusting) this.setAdjust(false);
  }

  // ---------- 内部：快捷方式增删/启动 ----------

  async _addShortcuts() {
    const res = await dialog.showOpenDialog(this.win && !this.win.isDestroyed() ? this.win : undefined, {
      title: '选择要收纳的程序 / 快捷方式',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: '程序与快捷方式', extensions: ['lnk', 'exe', 'url', 'bat', 'cmd'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (res.canceled || !res.filePaths.length) return 0;
    return this._ingestPaths(res.filePaths);
  }

  /** 把一批路径登记为转盘项（文件对话框与桌面拖拽共用） */
  async _ingestPaths(filePaths) {
    const exist = new Set((this.cfg.shortcuts || []).map(s => s.path));
    const added = (filePaths || [])
      .filter(p => !exist.has(p) && (SC_EXTS.includes(path.extname(p).toLowerCase()) || APP_EXTS.includes(path.extname(p).toLowerCase())))
      .map(p => {
        const ext = path.extname(p).toLowerCase();
        const type = APP_EXTS.includes(ext) ? 'app' : 'shortcut';
        return { name: path.basename(p, ext), path: p, type };
      });
    if (added.length) this._commitAdds({ shortcuts: added, afterPinned: true });
    return added.length;
  }

  /**
   * 桌面拖到转盘「＋」上松手：
   * 来自桌面目录的项走与点选收纳同一条路（隐藏/移动到保管目录，桌面图标消失），
   * 其它位置的项只登记为转盘项；
   * 系统图标（回收站/此电脑/主文件夹等命名空间项）拖动不产生文件路径，
   * 用落点反查桌面图标名，走与点选收纳同一条管线。
   */
  async _dropPaths(filePaths, dropPos, hwndOverride) {
    const dirs = this._desktopDirs().map((d) => String(d).toLowerCase() + path.sep);
    const files = [], others = [];
    for (const p of filePaths || []) {
      if (!p) continue;
      const lp = String(p).toLowerCase();
      if (dirs.some((d) => lp.startsWith(d))) files.push(p);
      else others.push(p);
    }
    let added = 0;
    if (files.length) {
      // ★ 拖拽走真实路径：不再转成文件名按显示名反查（显示名≠文件名 / .exe / .bat / .cmd
      //   拖入旧实现全部 notFound —— 「偶现拖不进」的主因）
      const skipped = { notFound: 0, noPerm: 0 };
      const { done, shortcuts, boxed, hidden } = await this._boxFiles(files, skipped);
      if (done) {
        this._commitAdds({ shortcuts, boxed, hidden });
        desktop.notifyShellIconRefresh();
      }
      added += done;
    }
    if (others.length) added += await this._ingestPaths(others);
    if ((!filePaths || !filePaths.length) && dropPos) {
      const iconName = this._iconNameAtDrop(dropPos, hwndOverride);
      if (iconName) {
        const skipped = { notFound: 0, noPerm: 0 };
        const r = await this._boxNames([iconName], skipped);
        if (r.done) {
          this._commitAdds({ shortcuts: r.shortcuts, boxed: r.boxed, hidden: r.hidden });
          desktop.notifyShellIconRefresh();
        }
        added += r.done;
      }
    }
    return added;
  }

  /** 窗口内 CSS 坐标 → 屏幕物理坐标 → 命中的桌面图标显示名。
   *  hwndOverride：收纳夹（新收纳方式）窗口替转盘接收拖放时传它自己的 hwnd。 */
  _iconNameAtDrop(dropPos, hwndOverride) {
    try {
      const hwnd = hwndOverride || this.hwnd;
      if (!dropPos || !hwnd) return null;
      if (!Number.isFinite(dropPos.x) || !Number.isFinite(dropPos.y)) return null;
      const r = desktop.getWindowRectScreen(hwnd);
      if (!r) return null;
      const sf = screen.getDisplayNearestPoint({ x: r.x, y: r.y }).scaleFactor || 1;
      const sx = r.x + Math.round(dropPos.x * sf);
      const sy = r.y + Math.round(dropPos.y * sf);
      const hit = (desktop.getDesktopIcons() || []).find((ic) =>
        sx >= ic.x && sx <= ic.x + ic.w && sy >= ic.y && sy <= ic.y + ic.h);
      return hit ? hit.name : null;
    } catch (_) {
      return null;
    }
  }

  /** 常用在前重排（稳定：两组内部各自保持原顺序）。
   *  ★ 渲染层按数组下标回传点击/移除，所以「常用优先」必须落成物理顺序，
   *    不能在 pushConfig 里临时重排 —— 那样下标就和 shortcuts 对不上了。 */
  _orderPinned(list) {
    const pinned = list.filter((s) => s && s.pinned);
    const rest = list.filter((s) => !s || !s.pinned);
    return [...pinned, ...rest];
  }

  /** 设置/取消某条目的「常用」标记。取消时同样重排：失去标记的项退到常用区之后，
   *  否则「常用项占据列表前部」这一不变量会被破坏（渲染层按下标回传，顺序即语义）。 */
  setPinned(idx, on) {
    const cfg = this.cfg;
    const list = [...(cfg.shortcuts || [])];
    if (idx < 0 || idx >= list.length) return false;
    const next = !!on;
    if (!!list[idx].pinned === next) return true;
    list[idx] = { ...list[idx], pinned: next };
    this.applyPatch({ shortcuts: this._orderPinned(list) });
    return true;
  }

  /**
   * 调整常用项（收藏的 App 快捷方式）之间的先后顺序。
   * 只允许在「已设为常用」的条目之间移动：常用项所占的槽位保持不变（恒在列表前部），
   * 槽位内的条目按 (from → to) 重排 —— 打开转盘时默认从最前展示，顺序即此顺序。
   * @param {number} fromIdx 被拖动/上移下移的条目在 shortcuts 中的下标
   * @param {number} toIdx   目标条目在 shortcuts 中的下标（同为常用项）
   */
  movePinned(fromIdx, toIdx) {
    const cfg = this.cfg;
    const list = [...(cfg.shortcuts || [])];
    const from = Number(fromIdx) | 0, to = Number(toIdx) | 0;
    if (from < 0 || to < 0 || from >= list.length || to >= list.length || from === to) return false;
    if (!list[from] || !list[from].pinned || !list[to] || !list[to].pinned) return false;
    const slots = [];
    const pinned = [];
    list.forEach((s, i) => { if (s && s.pinned) { slots.push(i); pinned.push(s); } });
    const fp = pinned.indexOf(list[from]);
    const tp = pinned.indexOf(list[to]);
    if (fp < 0 || tp < 0) return false;
    const [moved] = pinned.splice(fp, 1);
    pinned.splice(tp, 0, moved);
    slots.forEach((slot, k) => { list[slot] = pinned[k]; });
    this.applyPatch({ shortcuts: list });
    console.log(`[launcher] 常用项排序: ${moved.name} → 第 ${tp + 1} 位`);
    return true;
  }

  /** 收纳夹拖动自定义排序：按完整下标新顺序重排 shortcuts（持久化到配置） */
  reorderShortcuts(order) {
    const cfg = this.cfg;
    const list = [...(cfg.shortcuts || [])];
    if (!Array.isArray(order) || order.length !== list.length) return false;
    const seen = new Set();
    const next = [];
    for (const raw of order) {
      const i = Number(raw) | 0;
      if (i < 0 || i >= list.length || seen.has(i)) return false;
      seen.add(i);
      next.push(list[i]);
    }
    this.applyPatch({ shortcuts: next });
    return true;
  }

  _removeAt(idx) {
    const cfg = this.cfg;
    const list = [...(cfg.shortcuts || [])];
    const boxed = [...(cfg.boxed || [])];
    const hidden = [...(cfg.hidden || [])];
    if (idx < 0 || idx >= list.length) return;
    const [removed] = list.splice(idx, 1);
    // 隐藏项移除 = 恢复桌面图标（去隐藏属性 / 系统项删注册表值）
    if (removed) {
      const hIdx = hidden.findIndex((h) =>
        (removed.path && h.path && h.path === removed.path) || h.name === removed.name);
      if (hIdx >= 0) {
        const h = hidden[hIdx];
        hidden.splice(hIdx, 1);
        if (this._unhideOne(h)) {
          console.log(`[launcher] 已恢复桌面图标: ${h.name}`);
          desktop.notifyShellIconRefresh();
        } else {
          hidden.push(h); // 恢复失败保留记录，供"全部恢复"重试
        }
      }
      const bIdx = boxed.findIndex(b => b.boxPath === removed.path);
      if (bIdx >= 0) {
        const b = boxed[bIdx];
        boxed.splice(bIdx, 1);
        if (fs.existsSync(b.boxPath)) {
          const dst = this._restorePathFor(b.originPath);
          if (this._moveFile(b.boxPath, dst)) {
            console.log(`[launcher] 已恢复到桌面: ${b.name}`);
            desktop.notifyShellIconRefresh([dst]);
          } else {
            console.warn(`[launcher] 恢复失败（文件保留在保管目录）: ${b.name}`);
            boxed.push(b); // 保留记录，供"全部恢复"重试
          }
        }
      }
    }
    this.applyPatch({ shortcuts: list, boxed, hidden });
  }

  /**
   * 把保管目录中的全部收纳项移回桌面原位置。
   * 失败项保留（返回 remaining），调用方可继续持有记录供重试；
   * 结束后通知 Shell 重建图标缓存（修复恢复后快捷方式图标变白）。
   */
  _restoreAllBoxed() {
    const cfg = this.cfg;
    let restored = 0, failed = 0;
    const remaining = [];
    const restoredPaths = []; // 恢复成功的桌面目标路径（用于逐个刷新图标缓存）
    for (const b of cfg.boxed || []) {
      if (!fs.existsSync(b.boxPath)) continue; // 文件已不在保管目录（此前已恢复）→ 只丢弃记录
      const dst = this._restorePathFor(b.originPath);
      if (this._moveFile(b.boxPath, dst)) {
        restored++;
        restoredPaths.push(dst);
      } else { failed++; remaining.push(b); }
    }
    // 清单没记、但确实躺在保管目录里的历史失联项一并带回桌面（不必等下次启动自愈）
    const orphans = failed ? 0 : this._restoreOrphans();
    if ((cfg.boxed || []).length || orphans) {
      console.log(`[launcher] 恢复全部收纳项: 成功 ${restored} 失败 ${failed} 失联 ${orphans}${failed ? '（失败项保留记录，可重试）' : ''}`);
    }
    if (restored) desktop.notifyShellIconRefresh(restoredPaths);
    return { restored, failed, orphans, remaining };
  }

  _launch(idx) {
    const s = (this.cfg.shortcuts || [])[idx];
    if (!s) return;
    console.log(`[launcher] 启动: ${s.name} ← ${s.path} (type=${s.type || 'shortcut'})`);

    // 系统特殊项：直接走 shell: 协议（回收站/控制面板/网络/此电脑）
    if (s.type === 'system' && s.launch) {
      try {
        shell.openPath(s.launch).catch(() => {
          require('child_process').exec(`explorer.exe "${s.launch}"`, { windowsHide: true });
        });
      } catch (_) {}
      return;
    }

    const p = s.path;
    if (!p) return;
    // .bat/.cmd 脚本：openPath 可能被当作文本打开，统一用 cmd 执行
    if (s.type === 'app' && /\.(bat|cmd)$/i.test(p)) {
      try {
        require('child_process').exec(`cmd /c start "" "${p}"`, { windowsHide: true, timeout: 8000 });
      } catch (e2) {
        console.warn('[launcher] 脚本启动异常:', e2.message);
      }
      return;
    }

    shell.openPath(p).then((err) => {
      if (!err) return;
      console.warn(`[launcher] openPath 失败(${err})，改用 shell start 兜底: ${p}`);
      // 兜底：cmd start 走资源管理器语义，能解析 .lnk / .url / .exe，办公文档以关联程序打开
      try {
        require('child_process').exec(
          `cmd /c start "" "${p}"`,
          { windowsHide: true, timeout: 8000 },
          (e) => { if (e) console.warn(`[launcher] 兜底启动也失败: ${p}`, e.message); }
        );
      } catch (e2) {
        console.warn('[launcher] 启动兜底异常:', e2.message);
      }
    });
  }

  // ---------- 点选/框选收纳（picker） ----------

  /** 打开桌面图标选择器（点选/框选），返回 {ok, error?}。
   *  ★ 偶现「无法框选 / 点选」的两处修复：
   *   ① 资源管理器重启 / 繁忙时首次枚举可能返回 null → 短暂重试几次再报错；
   *   ② 多显示器不同缩放时，旧实现把全部图标按主屏 dpr 缩放，副屏图标位置整体偏移，
   *      框选/点选落不到图标上 → 改为逐图标走 screenToDipPoint 换算成窗口内 CSS 坐标。 */
  async openPicker() {
    let icons = desktop.getDesktopIcons();
    for (let attempt = 0; (!icons || !icons.length) && attempt < 4; attempt++) {
      await new Promise((r) => setTimeout(r, 150));
      icons = desktop.getDesktopIcons();
    }
    if (!icons || !icons.length) {
      return { ok: false, error: '未能读取桌面图标（资源管理器可能正在重启，请稍后再试）' };
    }
    if (this.pickerWin && !this.pickerWin.isDestroyed()) {
      this.pickerWin.close();
    }
    const displays = screen.getAllDisplays();
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (const d of displays) {
      x1 = Math.min(x1, d.bounds.x); y1 = Math.min(y1, d.bounds.y);
      x2 = Math.max(x2, d.bounds.x + d.bounds.width); y2 = Math.max(y2, d.bounds.y + d.bounds.height);
    }
    this.pickerWin = new BrowserWindow({
      x: x1, y: y1, width: x2 - x1, height: y2 - y1,
      frame: false,
      show: false,
      resizable: false,
      movable: false,
      skipTaskbar: true,
      focusable: true,        // 需要 Enter/Esc 键盘操作
      transparent: true,
      hasShadow: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload-picker.js'),
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    this.pickerWin.loadFile(path.join(__dirname, '..', 'renderer', 'picker.html'));
    this.pickerWin.once('ready-to-show', () => {
      if (!this.pickerWin || this.pickerWin.isDestroyed()) return;
      this.pickerWin.show();
      this.pickerWin.focus();
      // ★ 不再挂入 Progman（Win11 24H2 呈现冻结）：选择器是模态拾取 UI，
      // 保持普通顶层窗口（可聚焦、正常呈现），用完即关。
      const wb = this.pickerWin.getBounds();
      const toDip = (p) => {
        try { return screen.screenToDipPoint ? screen.screenToDipPoint(p) : p; } catch (_) { return p; }
      };
      // 物理屏幕坐标 → 窗口内 CSS 坐标（全局 DIP 坐标 - 窗口 DIP 原点；逐图标换算兼容混合 DPI）
      const mapped = icons.map((ic) => {
        const tl = toDip({ x: ic.x, y: ic.y });
        const br = toDip({ x: ic.x + ic.w, y: ic.y + ic.h });
        return {
          name: ic.name,
          x: tl.x - wb.x, y: tl.y - wb.y,
          w: Math.max(8, br.x - tl.x), h: Math.max(8, br.y - tl.y),
        };
      });
      const folderMode = !!(this.store.settings.folder && this.store.settings.folder.enabled);
      this.pickerWin.webContents.send('picker:icons', {
        icons: mapped,
        destLabel: folderMode ? '收纳到收纳夹' : '收纳到转盘',
      });
      console.log(`[launcher] 桌面图标选择器已打开（${icons.length} 个图标）`);
    });
    this.pickerWin.on('closed', () => { this.pickerWin = null; });
    // 选择器期间暂停转盘收起（视觉干扰）——关闭选择器后恢复正常轮换
    if (this.win && !this.win.isDestroyed()) {
      try { this.win.webContents.send('launcher:hover', true); } catch (_) {}
    }
    return { ok: true };
  }

  _closePicker() {
    if (this.pickerWin && !this.pickerWin.isDestroyed()) this.pickerWin.close();
    this.pickerWin = null;
    if (this.win && !this.win.isDestroyed()) {
      try { this.win.webContents.send('launcher:hover', false); } catch (_) {}
    }
  }

  /** 选择器确认：把选中图标对应的桌面 .lnk/.url 收纳（移动到保管目录） */
  async _confirmPick(names) {
    this._closePicker();
    if (!Array.isArray(names) || !names.length) return { ok: true, boxed: 0, skipped: 0 };
    const skipped = { notFound: 0, noPerm: 0 };
    const { done, shortcuts, boxed, hidden } = await this._boxNames(names, skipped);
    if (done) {
      this._commitAdds({ shortcuts, boxed, hidden });
      desktop.notifyShellIconRefresh();
    }
    console.log(`[launcher] 桌面快捷方式收纳: ${done} 个（未匹配 ${skipped.notFound} / 无权限 ${skipped.noPerm}）`);
    // 主动带结果通知（applyPatch 内的 onChanged 无 payload，仅刷新）
    if (this.onChanged) this.onChanged({ picked: done, skipped: skipped.notFound + skipped.noPerm });
    return { ok: true, boxed: done, skipped: skipped.notFound + skipped.noPerm };
  }

  /** 一批收纳的共享上下文（按显示名 / 按真实路径两条入口共用） */
  _boxCtx(cfg, skipped) {
    const ctx = {
      skipped,
      shortcuts: [],   // 本批新增的转盘条目
      boxed: [],       // 本批新增的收纳记录（可恢复到 originPath）
      hidden: [],      // 本批新增的隐藏记录
      // 本批身份索引：同目标的重复副本（含本批内先收到的）一律吸收，不再追加条目
      idIdx: this._identityIndex(cfg.shortcuts),
      // 资源管理器开了「显示隐藏的文件」或「显示受保护的操作系统文件」时，
      // 隐藏属性（HIDDEN|SYSTEM）藏不住图标 → 退回移动收纳
      hideMode: cfg.collectMode === 'hide' && !desktop.explorerHidingUnusable(),
      // 去重基准 = 现有配置 ∪ 本批已收集（同一批里重名图标只收一次）
      existPaths: new Set([...cfg.shortcuts.map(s => s.path), ...cfg.boxed.map(b => b.boxPath)]),
      existIds: new Set(cfg.shortcuts.map(s => s.sysId).filter(Boolean)),
      done: 0,
    };
    if (cfg.collectMode === 'hide' && !ctx.hideMode) {
      console.warn('[launcher] 资源管理器开启了「显示隐藏的文件 / 受保护的操作系统文件」，隐藏属性无法让图标消失 → 本次按「移动到收纳目录」收纳');
    }
    return ctx;
  }

  /** 收纳一个系统特殊项（回收站/控制面板/网络/此电脑）：注册表隐藏 + 虚拟条目 */
  _boxSystem(sys, ctx) {
    if (ctx.existIds.has(sys.id)) return;
    if (desktop.setSystemIconHidden(sys.id, true)) {
      ctx.hidden.push({ name: sys.name, sysId: sys.id, clsid: sys.clsid, mode: 'registry' });
      ctx.shortcuts.push({ name: sys.name, path: `shell:${sys.id}`, type: 'system', sysId: sys.id, launch: sys.launch, clsid: sys.clsid });
      ctx.existIds.add(sys.id);
      ctx.done++;
    } else {
      ctx.skipped.noPerm++;
    }
  }

  /**
   * 按显示名收纳一批桌面图标（点选/框选确认、拖入无路径的系统图标）。
   * 非快捷方式（文件夹等）与公共桌面项自动跳过；每个文件让出一次事件循环。
   * @param {string[]} names 桌面图标显示名
   * @param {{notFound:number,noPerm:number}} skipped 跳过计数（就地累加）
   * @returns {Promise<{done:number, shortcuts:Array, boxed:Array, hidden:Array}>}
   */
  async _boxNames(names, skipped) {
    const ctx = this._boxCtx(this.cfg, skipped);
    for (const name of names) {
      await new Promise((r) => setImmediate(r));
      // 系统特殊项：无实体文件可移动，显示名/别名命中即按虚拟项收纳。
      // 「用户的文件」图标显示名可能是账户名，动态补一条别名。
      const key = String(name).trim().toLowerCase();
      const homeName = path.basename(app.getPath('home') || '').toLowerCase();
      const sys = SYSTEM_ITEMS.find((it) =>
        [it.name, ...(it.aliases || [])].some((a) => String(a).toLowerCase() === key))
        || (homeName && key === homeName
          ? SYSTEM_ITEMS.find((it) => it.id === 'userfiles')
          : null);
      if (sys) { this._boxSystem(sys, ctx); continue; }
      const found = this._findShortcutFile(name);
      if (!found) { skipped.notFound++; continue; }  // 文件夹等非快捷方式
      await this._boxOneFound(String(name).trim(), found, ctx);
    }
    return { done: ctx.done, shortcuts: ctx.shortcuts, boxed: ctx.boxed, hidden: ctx.hidden };
  }

  /**
   * 按真实文件路径收纳一批桌面上的快捷方式/程序文件（拖拽收纳直接走这里）。
   * ★ 修复「偶现桌面快捷方式无法拖动收纳」：旧实现把拖入路径转成文件名再按显示名
   *   反查文件，一旦显示名与文件名不一致（改名 / desktop.ini 本地化 / OneDrive 重定向 /
   *   公共桌面副本）就 notFound；拖入 .exe/.bat/.cmd 更是必失败。现在直接收真实路径。
   * @param {string[]} files 绝对路径（来自桌面目录）
   * @returns {Promise<{done:number, shortcuts:Array, boxed:Array, hidden:Array}>}
   */
  async _boxFiles(files, skipped) {
    const ctx = this._boxCtx(this.cfg, skipped);
    const publicDir = this._publicDesktop().toLowerCase();
    for (const file of files) {
      await new Promise((r) => setImmediate(r));
      if (!file || isJunkName(file)) continue;
      const ext = path.extname(file).toLowerCase();
      if (!ALL_BOX_EXTS.includes(ext)) { skipped.notFound++; continue; }
      if (!fs.existsSync(file)) { skipped.notFound++; continue; }
      const name = path.basename(file, ext);
      const found = { file, publicDir: path.dirname(file).toLowerCase() === publicDir };
      await this._boxOneFound(name, found, ctx);
    }
    return { done: ctx.done, shortcuts: ctx.shortcuts, boxed: ctx.boxed, hidden: ctx.hidden };
  }

  /** 收纳一个已定位到的桌面文件（显示名入口与路径入口共用） */
  async _boxOneFound(name, found, ctx) {
    const { skipped } = ctx;
    if (found.publicDir) {
      console.warn(`[launcher] 跳过公共桌面项（需管理员）: ${name} @ ${found.file}`);
      skipped.noPerm++;
      return;
    }
    // ★ v1.21.1：同一快捷方式的重复副本（更新后安装器重建 / 二次收纳 / 同一
    //   App 在用户桌面与公共桌面各一份）→ 吸收掉，不新增条目（详见 _absorbDuplicate）
    const dup = this._absorbDuplicate(ctx.idIdx, found.file, skipped);
    if (dup.absorbed) {
      if (dup.boxed) ctx.boxed.push(dup.boxed);
      ctx.done++;
      return;
    }
    if (ctx.hideMode) {
      // 原地隐藏：加 HIDDEN|SYSTEM（只加 HIDDEN 视图不重排，见 desktop.js 注释）。
      // 回读校验：没真消失就撤销属性并把整批降级为「移动到收纳目录」。
      const iconsBefore = desktop.getDesktopIcons() || [];
      const base = path.basename(found.file, path.extname(found.file));
      const ic = iconsBefore.find((x) => x.name === name)
        || iconsBefore.find((x) => x.name.toLowerCase() === base.toLowerCase());
      if (!ic) {
        // 列表里找不到这个文件对应的图标（显示名完全不同）→ 无法核验隐藏结果，走移动收纳
        ctx.hideMode = false;
      } else {
        const iconName = ic.name;
        let gone = false;
        if (desktop.setFileHiddenAttr(found.file, true)) {
          desktop.notifyShellIconRefresh([found.file]);
          for (let t = 0; t < 1600 && !gone; t += 200) {
            await new Promise((r) => setTimeout(r, 200));
            gone = !(desktop.getDesktopIcons() || []).some((x) => x.name === iconName);
          }
        }
        if (gone) {
          const ext = path.extname(found.file).toLowerCase();
          const entryName = iconName || name;
          const entry = { name: entryName, path: found.file, type: APP_EXTS.includes(ext) ? 'app' : 'shortcut' };
          if (!ctx.existPaths.has(found.file)) {
            ctx.shortcuts.push(entry);
            ctx.existPaths.add(found.file);
          }
          this._indexAdd(ctx.idIdx, found.file, entry);
          ctx.hidden.push({ name: entryName, path: found.file, x: ic.x, y: ic.y, mode: 'attr' });
          ctx.done++;
          return;
        }
        desktop.setFileHiddenAttr(found.file, false);
        ctx.hideMode = false;
        console.warn('[launcher] 桌面视图未响应隐藏属性（多为资源管理器「显示隐藏/受保护文件」设置所致）→ 本次及后续按「移动到收纳目录」收纳');
      }
    }
    const boxPath = this._boxPathFor(path.basename(found.file));
    if (!this._moveFile(found.file, boxPath)) {
      console.warn(`[launcher] 移动失败: ${found.file} → ${boxPath}`);
      skipped.noPerm++;
      return;
    }
    const ext = path.extname(boxPath).toLowerCase();
    // 与 _addShortcuts 同一规则补 type，否则收纳来的条目缺字段走错分支
    const entry = { name, path: boxPath, type: APP_EXTS.includes(ext) ? 'app' : 'shortcut' };
    if (!ctx.existPaths.has(boxPath)) {
      ctx.shortcuts.push(entry);
      ctx.existPaths.add(boxPath);
    }
    this._indexAdd(ctx.idIdx, boxPath, entry);
    ctx.boxed.push({ name, originPath: found.file, boxPath });
    ctx.done++;
  }

  /** 恢复一条隐藏项（attr = 去隐藏属性并写回坐标；registry = 删注册表值） */
  _unhideOne(h) {
    if (h.mode === 'registry') return desktop.setSystemIconHidden(h.sysId, false);
    if (!desktop.setFileHiddenAttr(h.path, false)) return false;
    if (h.x != null && h.y != null) desktop.showDesktopIcon(h.name, h.x, h.y);
    return true;
  }

  /** 恢复全部隐藏项；失败项保留在 remaining 供重试 */
  _restoreAllHidden() {
    const remaining = [];
    for (const h of (this.cfg.hidden || [])) {
      if (!this._unhideOne(h)) remaining.push(h);
    }
    return remaining;
  }

  /**
   * 一键收纳桌面全部快捷方式（仿 Wallpaper Engine「收纳桌面图标」）。
   * ★ 连点屏障：整批要跑上百毫秒（逐个让出事件循环），期间第二次点击若另起一批，
   *   两批各自看到的桌面状态不同 —— 直接复用进行中的那一次，结果与提示都只有一份。
   */
  boxAll() {
    if (this._boxAllJob) return this._boxAllJob;
    this._boxAllJob = this._boxAll().finally(() => { this._boxAllJob = null; });
    return this._boxAllJob;
  }

  /**
   * ★ 直接枚举桌面目录的 .lnk/.url 文件（不再按图标显示名反查）——
   *   显示名 ≠ 文件名的快捷方式（如显示"腾讯QQ"文件名"QQ.lnk"）也能收全，
   *   修复"没有完全收纳进去"。
   * 公共桌面（所有用户）项普通权限删不动 → 返回 publicLeft，
   * 由设置页提供"管理员授权收纳"入口（boxPublic，UAC 一次授权批量移动）。
   */
  async _boxAll() {
    const cfg = this.cfg;
    const shortcuts = [];   // 本批新增转盘条目
    const boxed = [];       // 本批新增收纳记录
    const existPaths = new Set([...cfg.shortcuts.map(s => s.path), ...cfg.boxed.map(b => b.boxPath)]);
    const existIds = new Set(cfg.shortcuts.map(s => s.sysId).filter(Boolean));
    let done = 0;
    let publicLeft = 0; // 公共桌面普通权限收不进的数目（需 boxPublic 管理员授权）
    let absorbed = 0;   // 其中按「同一快捷方式的重复副本」吸收掉的条数（不新增转盘条目）
    // 本批身份索引：同目标的重复副本（含本批内先收到的）一律吸收
    const idIdx = this._identityIndex(cfg.shortcuts);
    const absSkip = { notFound: 0, noPerm: 0 };

    const boxOne = (origin) => {
      const dup = this._absorbDuplicate(idIdx, origin, absSkip);
      if (dup.absorbed) {
        if (dup.boxed) boxed.push(dup.boxed);
        absorbed++;
        return true;                    // 桌面图标确实收走了，计入实收
      }
      const boxPath = this._boxPathFor(path.basename(origin));
      if (!this._moveFile(origin, boxPath)) return false;
      const name = path.basename(origin, path.extname(origin));
      const ext = path.extname(origin).toLowerCase();
      const type = APP_EXTS.includes(ext) ? 'app' : 'shortcut'; // .lnk / .url
      const entry = { name, path: boxPath, type };
      if (!existPaths.has(boxPath)) {
        shortcuts.push(entry);
        existPaths.add(boxPath);
      }
      this._indexAdd(idIdx, boxPath, entry);
      boxed.push({ name, originPath: origin, boxPath });
      return true;
    };

    // 1) 所有桌面目录（用户桌面 / OneDrive 重定向桌面 / 公共桌面）：直接枚举全部可收纳文件
    const publicDir = this._publicDesktop().toLowerCase();
    for (const dir of this._desktopDirs()) {
      const isPublic = dir.toLowerCase() === publicDir;
      for (const f of this._collectShortcuts(dir)) {
        await new Promise((r) => setImmediate(r)); // 逐文件让出事件循环，大批量不冻结 UI
        if (boxOne(f)) done++;
        else if (isPublic) publicLeft++;
      }
    }

    // 2) 系统特殊项（回收站/控制面板/网络/此电脑）：无实体文件，作为虚拟项收纳。
    //    参照 Wallpaper Engine：读取桌面图标列表，只收纳「实际显示在桌面上」的系统图标
    //    （Win11 默认隐藏这些图标，需在「个性化→主题→桌面图标设置」手动开启才显示）。
    let sysAdded = 0;
    const desktopIcons = desktop.getDesktopIcons() || [];
    const iconNames = new Set(desktopIcons.map(ic => ic.name.trim()));
    for (const sys of SYSTEM_ITEMS) {
      if (existIds.has(sys.id)) continue;
      // 仅当该系统图标确实显示在桌面上时才收纳（显示名可本地化，做别名匹配）
      const aliases = (sys.aliases || [sys.name]).map(a => a.trim().toLowerCase());
      if (![...iconNames].some(n => aliases.includes(n.toLowerCase()))) continue;
      shortcuts.push({ name: sys.name, path: `shell:${sys.id}`, type: 'system', sysId: sys.id, launch: sys.launch, clsid: sys.clsid });
      existIds.add(sys.id);
      sysAdded++;
    }
    if (sysAdded) done += sysAdded;

    if (done) {
      this._commitAdds({ shortcuts, boxed });
      desktop.notifyShellIconRefresh();
    }
    const summary = this._boxSummary();
    console.log(`[launcher] 一键收纳全部: ${done} 个（含系统项 ${sysAdded}${absorbed ? `；吸收重复副本 ${absorbed}` : ''}；公共桌面待授权 ${publicLeft} · 桌面剩余文件夹 ${summary.folders}）`);
    if (this.onChanged) this.onChanged({ picked: done, skipped: 0 });
    return { ok: true, boxed: done, absorbed, publicLeft, ...summary };
  }

  /** 枚举目录中可收纳的文件（.lnk/.url 快捷方式 + 程序 .exe/.bat/.cmd）。
   *  办公文档与文件夹已拆分到 filebox.js（文件收纳区）。
   *  过滤垃圾：._* （macOS 资源 fork，如 ._cache_geek.exe）、~$*（Office 锁文件） */
  _collectShortcuts(dir) {
    try {
      return fs.readdirSync(dir, { withFileTypes: true })
        .filter((f) => f.isFile()
          && !f.name.startsWith('._')
          && !f.name.startsWith('~$')
          && ALL_BOX_EXTS.includes(path.extname(f.name).toLowerCase()))
        .map((f) => path.join(dir, f.name));
    } catch (_) {
      return [];
    }
  }

  /** 公共桌面路径（所有用户共享，修改需要管理员） */
  _publicDesktop() {
    return path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop');
  }

  /**
   * 全部桌面目录（去重）：用户桌面 + OneDrive 重定向桌面 + 公共桌面。
   * 开启 OneDrive 备份/同步"桌面"后，explorer 会把 OneDrive\Desktop
   * 合并显示在桌面上 —— 只扫用户桌面会漏掉这批快捷方式
   * （修复"没有完全收纳进去"的主要场景）。
   */
  _desktopDirs() {
    const dirs = [app.getPath('desktop')];
    const oneDrive = process.env.OneDrive || process.env.ONEDRIVE;
    const candidates = [];
    if (oneDrive) candidates.push(path.join(oneDrive, 'Desktop'), path.join(oneDrive, '桌面'));
    candidates.push(
      path.join(process.env.USERPROFILE || '', 'OneDrive', 'Desktop'),
      path.join(process.env.USERPROFILE || '', 'OneDrive', '桌面'),
    );
    for (const c of candidates) {
      try { if (c && fs.existsSync(c) && fs.statSync(c).isDirectory()) dirs.push(c); } catch (_) {}
    }
    dirs.push(this._publicDesktop());
    // 去重（大小写不敏感）
    const seen = new Set();
    return dirs.filter((d) => {
      const k = d.toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }

  /** 收纳后桌面剩余情况（文件夹 / 非快捷方式文件 / 公共桌面待授权数） */
  _boxSummary() {
    let folders = 0, otherFiles = 0;
    try {
      for (const d of fs.readdirSync(app.getPath('desktop'), { withFileTypes: true })) {
        if (d.isDirectory()) folders++;
        else if (!SC_EXTS.includes(path.extname(d.name).toLowerCase())) otherFiles++;
      }
    } catch (_) {}
    const publicLeft = this._collectShortcuts(this._publicDesktop()).length;
    return { folders, otherFiles, publicLeft };
  }

  /**
   * 管理员授权收纳公共桌面快捷方式（boxAll 后设置页按钮触发）：
   * 生成 PowerShell 脚本 → Start-Process -Verb RunAs（UAC 确认一次）→
   * 批量 Move-Item 到保管目录 → 轮询结果文件回读成败。
   * UAC 被拒绝 → declined=true；脚本与结果文件用后即删。
   */
  boxPublic() {
    return new Promise((resolve) => {
      const files = this._collectShortcuts(this._publicDesktop());
      if (!files.length) return resolve({ ok: true, moved: 0, failed: 0, declined: false });
      const pairs = files.map((f) => ({ src: f, dst: this._boxPathFor(path.basename(f)) }));

      const esc = (s) => `'${String(s).replace(/'/g, "''")}'`;
      const scriptPath = path.join(this.boxDir, '.box-admin.ps1');
      const resultPath = path.join(this.boxDir, '.box-admin-result.txt');
      try { fs.unlinkSync(resultPath); } catch (_) {}
      const script = [
        '$ErrorActionPreference = "Continue"',
        '$moved = @()',
        'foreach ($p in @(' + pairs.map((x) => `@{src=${esc(x.src)}; dst=${esc(x.dst)}}`).join(', ') + ')) {',
        '  try {',
        '    Move-Item -LiteralPath $p.src -Destination $p.dst -ErrorAction Stop',
        "    $moved += ('OK|' + $p.src + '|' + $p.dst)",
        '  } catch { }',
        '}',
        `[System.IO.File]::WriteAllText(${esc(resultPath)}, ($moved -join [char]10), (New-Object System.Text.UTF8Encoding($true)))`,
      ].join('\r\n');
      fs.writeFileSync(scriptPath, '\ufeff' + script, 'utf8'); // BOM：PS 正确读中文路径

      const cleanup = () => {
        try { fs.unlinkSync(scriptPath); } catch (_) {}
        try { fs.unlinkSync(resultPath); } catch (_) {}
      };
      const finish = (movedPairs, declined) => {
        cleanup();
        const shortcuts = [];
        const boxed = [];
        for (const p of movedPairs) {
          const name = path.basename(p.src, path.extname(p.src));
          const ext = path.extname(p.dst).toLowerCase();
          shortcuts.push({ name, path: p.dst, type: APP_EXTS.includes(ext) ? 'app' : 'shortcut' });
          boxed.push({ name, originPath: p.src, boxPath: p.dst });
        }
        if (shortcuts.length) this._commitAdds({ shortcuts, boxed });
        if (movedPairs.length) desktop.notifyShellIconRefresh();
        const moved = shortcuts.length;
        const movedSet = new Set(movedPairs.map((p) => p.src));
        const failed = pairs.filter((p) => !movedSet.has(p.src)).length;
        console.log(`[launcher] 管理员收纳公共桌面: 成功 ${moved} / 失败 ${failed}${declined ? '（UAC 被拒绝）' : ''}`);
        resolve({ ok: moved > 0, moved, failed, declined });
      };

      // UAC：Start-Process -Verb RunAs 被拒绝时外层 powershell 非零退出
      const child = require('child_process').spawn('powershell', ['-NoProfile', '-Command',
        `Start-Process powershell -Verb RunAs -WindowStyle Hidden -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',${esc(scriptPath)})`], { windowsHide: true });
      let declined = false;
      child.on('error', () => { declined = true; });
      child.on('exit', (code) => { if (code !== 0) declined = true; });

      const t0 = Date.now();
      const poll = setInterval(() => {
        if (declined) { clearInterval(poll); return finish([], true); }
        let raw = null;
        try { raw = fs.readFileSync(resultPath, 'utf8'); } catch (_) {}
        if (raw === null) {
          if (Date.now() - t0 > 120000) { clearInterval(poll); return finish([], false); } // 超时（脚本未完成）
          return;
        }
        clearInterval(poll);
        const movedPairs = [];
        for (const line of raw.split('\n')) {
          const t = line.trim().replace(/^\ufeff/, '');
          if (!t) continue;
          const [st, src, dst] = t.split('|');
          if (st === 'OK' && src && dst) movedPairs.push({ src, dst });
        }
        finish(movedPairs, false);
      }, 600);
    });
  }

  /** 全部恢复到桌面（转盘 / 收纳夹共用）：恢复成功的清出转盘，失败项保留记录可重试 */
  restoreAll() {
    const cfg = this.cfg;
    const { restored, failed, orphans, remaining } = this._restoreAllBoxed();
    // 恢复成功的清出转盘；失败项保留记录（文件仍在保管目录，可再次恢复）
    // ★ 用 boxed 的 boxPath 全集过滤：恢复成功的项（含从桌面收纳的）应移除，
    //   失败项(remaining)保留。否则 remaining 为空时 filter 恒真，shortcuts 残留
    //   指向已移回桌面的文件 → 转盘显示"幽灵"空白图标。
    const failedSet = new Set(remaining.map(b => b.boxPath));
    const hiddenRemaining = this._restoreAllHidden();
    const hiddenFailed = new Set(hiddenRemaining.map(h => h.name));
    const restoredHidden = new Set((cfg.hidden || [])
      .filter((h) => !hiddenFailed.has(h.name)).map((h) => h.name));
    this.applyPatch({
      shortcuts: (cfg.shortcuts || []).filter(s =>
        (!cfg.boxed.some(b => b.boxPath === s.path) || failedSet.has(s.path))
        && (!restoredHidden.has(s.name) || hiddenFailed.has(s.name))),
      boxed: remaining,
      hidden: hiddenRemaining,
    });
    return { ok: true, restored, failed, orphans };
  }

  // ---------- IPC ----------

  _registerIpc() {
    if (this._ipcRegistered) return;
    this._ipcRegistered = true;

    ipcMain.on('launcher:ready', () => this.pushConfig());
    ipcMain.on('launcher:metrics', (_e, m) => this._applyMetrics(m));
    ipcMain.on('launcher:collapsed', (_e, v) => this.setCollapsedState(v));
    ipcMain.on('launcher:report-rects', (_e, rects) => {
      this.rects = Array.isArray(rects) ? rects : [];
    });
    ipcMain.on('launcher:set-interacting', (_e, v) => { this.interacting = !!v; });

    ipcMain.on('launcher:drag-start', () => this._dragStart());
    ipcMain.on('launcher:drag-move', () => this._dragMove());
    ipcMain.on('launcher:drag-end', () => this._dragEnd());

    ipcMain.on('launcher:launch', (_e, idx) => this._launch(idx));
    ipcMain.on('launcher:remove', (_e, idx) => this._removeAt(idx));
    ipcMain.handle('launcher:add', async () => {
      const n = await this._addShortcuts();
      return { ok: true, added: n };
    });
    ipcMain.handle('launcher:drop-paths', async (_e, paths, dropPos) => {
      const arr = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p) : [];
      const n = (arr.length || dropPos) ? await this._dropPaths(arr, dropPos) : 0;
      return { ok: true, added: n };
    });
    ipcMain.handle('launcher:pick', () => this.openPicker());
    ipcMain.on('picker:confirm', (_e, names) => this._confirmPick(names));
    ipcMain.on('picker:cancel', () => this._closePicker());
    ipcMain.handle('launcher:box-all', () => this.boxAll());
    ipcMain.handle('launcher:box-public', () => this.boxPublic());
    ipcMain.handle('launcher:remove-at', (_e, idx) => {
      this._removeAt(idx);
      return { ok: true };
    });
    ipcMain.handle('launcher:set-pinned', (_e, { idx, on } = {}) => {
      const ok = this.setPinned(Number(idx) | 0, !!on);
      return { ok };
    });
    ipcMain.handle('launcher:move-pinned', (_e, { from, to } = {}) => {
      const ok = this.movePinned(Number(from) | 0, Number(to) | 0);
      return { ok };
    });
    ipcMain.handle('launcher:restore-all', () => this.restoreAll());
    ipcMain.handle('launcher:get', async () => {
      const cfg = this.cfg;
      const boxSet = new Set((cfg.boxed || []).map(b => b.boxPath));
      const shortcuts = [];
      for (const s of cfg.shortcuts || []) {
        const icon = await this._iconFor(s);
        shortcuts.push({ ...s, icon, boxed: boxSet.has(s.path) });
      }
      return { ...cfg, shortcuts };
    });
  }
}

module.exports = { LauncherHost };
