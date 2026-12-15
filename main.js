// main.js — Electron 主进程：窗口管理、壁纸引擎调度、IPC、托盘
const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, screen, nativeImage, shell, globalShortcut, powerMonitor, powerSaveBlocker, session, desktopCapturer } = require('electron');
const path = require('path');
const fs = require('fs');
const util = require('util');
const { Store } = require('./src/store');
const { findMpv, setGlobalPerf } = require('./src/mpv');
const { VideoEngine } = require('./src/video-engine');
const { ExeWallpaper } = require('./src/exe-wallpaper');
const { StatsCollector } = require('./src/widgets-stats');
const { LauncherHost } = require('./src/launcher');
const { FileBoxHost } = require('./src/filebox');
const { FolderHost } = require('./src/folder');
const { WidgetsHost } = require('./src/widgets-host');
const { WeatherService } = require('./src/weather');
const desktop = require('./src/desktop');
const sysVolume = require('./src/sys-volume');
const { detectType, DIALOG_FILTERS, collectWallpaperFiles } = require('./src/file-types');
const lockscreen = require('./src/lockscreen');
const updater = require('./src/updater');
const { dispose: jobGuardDispose } = require('./src/job-guard');
const { repairUserData } = require('./src/repair');
const { getAppRoot, LAUNCHER_BOX_DIRNAME, FILEBOX_BOX_DIRNAME } = require('./src/app-root');
const { MIRROR_DIRNAME } = require('./src/box-mirror');

// ---------- 渲染策略 ----------
// 组件覆盖层/转盘窗口常驻桌面且从不获得焦点：Chromium 自动播放策略会把
// 这类窗口的 AudioContext 置为 suspended（resume() 也被拒绝），
// 音律动效频谱恒为 0 —— 表现为"打开动效后桌面没有任何反应"。
// 关闭自动播放手势要求，让后台覆盖层窗口的 WebAudio 正常工作。
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// 任务栏/任务管理器/通知署名显示「壁纸工坊」而非宿主进程名 Electron
// （打包版 electron-builder 会自动注入 appId；开发态 npm start 必须显式设置）。
// 注意不要用 app.setName —— 那会搬移 userData 目录导致用户配置丢失。
if (process.platform === 'win32') app.setAppUserModelId('com.alinyu.wallpaperstudio');

// ---------- 覆盖层渲染保活（核心修复） ----------
// 挂到 Progman 的透明子窗口（转盘/组件/音律动效）会被 Chromium 的
// 原生窗口遮挡计算(CalculateNativeWinOcclusion)判为"被完全遮挡/不可见"，
// 从而完全停止合成新帧 —— 表现为：画面冻结在旧帧（收纳后"一片空白"）、
// 鼠标靠近才显示、偶现鼠标靠近无法唤醒、拖动时画面不动看似无响应。
// 本机是 Win11 raised desktop（Progman 带 WS_EX_NOREDIRECTIONBITMAP），
// 透明子窗口还受 EnableTransparentHwndEnlargement 影响。
// ★ v1.8.3 移除 EnableTransparentHwndEnlargement：保留它会引发 mpv 视频渲染异常
// （widgets 全屏透明子窗口挂壁纸上时，mpv 子窗口的视频帧会被 DWM 抑制合成），
// 导致壁纸"不会正常播放"。仅保留 CalculateNativeWinOcclusion —— 这是修复
// "鼠标靠近才显示"的最小必要开关（用户上轮确认该状态下壁纸播放正常）。
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

// ---------- 全局异常防护 ----------
// 背景：Electron 主进程的定时器/事件回调若抛出未捕获异常，默认行为是弹出
// 模态错误对话框并冻结事件循环（壁纸黑屏、mpv 无法启动/恢复）。
// 作为常驻桌面软件，必须吞掉异常并记录日志，保证主进程永远存活。
process.on('uncaughtException', (err) => {
  console.error('[main] 未捕获异常:', err && (err.stack || err.message));
});
process.on('unhandledRejection', (reason) => {
  console.error('[main] 未处理的 Promise 拒绝:', reason && (reason.stack || reason));
});

// ---------- 引擎日志落盘（现场取证用） ----------
// 用户报告"壁纸停止播放"等问题时，日志文件 %APPDATA%/壁纸工坊/engine.log
// 记录了应用壁纸/健康检查/性能暂停/进程重启等全部引擎事件与时间戳。
// 超过 512KB 自动清空重写，避免无限增长。
const ORIG_CONSOLE_LOG = console.log.bind(console);
const ORIG_CONSOLE_WARN = console.warn.bind(console);
const ORIG_CONSOLE_ERROR = console.error.bind(console);
// ★ v1.22.0 卡死修复：旧实现每条日志都 existsSync + statSync + appendFileSync
// 三次同步磁盘 IO。视频引擎健康检查/循环交界每秒会产生多条日志，磁盘稍慢
// （机械盘、杀软实时扫描、索引服务）就把主进程事件循环整段堵住 —— 表现为
// 「软件突然卡死、点什么都没反应，过几秒又自己好了」。改为内存缓冲 + 1 秒
// 合并异步落盘：正常日志量下一次写盘就够，主线程不再被磁盘拖住。
const ENGINE_LOG_MAX = 512 * 1024;
let engineLogBuf = [];
let engineLogTimer = null;
let engineLogSize = -1;

function flushEngineLog(sync = false) {
  engineLogTimer = null;
  if (!engineLogBuf.length) return;
  const chunk = engineLogBuf.join('');
  engineLogBuf = [];
  const file = path.join(app.getPath('userData'), 'engine.log');
  try {
    if (engineLogSize < 0) {
      engineLogSize = fs.existsSync(file) ? (fs.statSync(file).size || 0) : 0;
    }
    if (engineLogSize > ENGINE_LOG_MAX) {
      if (sync) fs.truncateSync(file, 0); else fs.truncate(file, 0, () => {});
      engineLogSize = 0;
    }
    engineLogSize += Buffer.byteLength(chunk, 'utf8');
    if (sync) fs.appendFileSync(file, chunk, 'utf8');
    else fs.appendFile(file, chunk, 'utf8', () => {});
  } catch (_) {}
}

function appendEngineLog(kind, args) {
  try {
    engineLogBuf.push(`[${new Date().toISOString()}] [${kind}] ${util.format(...args)}\n`);
    // 极端刷屏时丢弃最旧的，避免内存无界增长（落盘仍保留最近若干条）
    if (engineLogBuf.length > 800) engineLogBuf.splice(0, engineLogBuf.length - 800);
    if (!engineLogTimer) engineLogTimer = setTimeout(flushEngineLog, 1000);
  } catch (_) {}
}
console.log = (...args) => { ORIG_CONSOLE_LOG(...args); appendEngineLog('info', args); };
console.warn = (...args) => { ORIG_CONSOLE_WARN(...args); appendEngineLog('warn', args); };
console.error = (...args) => { ORIG_CONSOLE_ERROR(...args); appendEngineLog('error', args); };

// ---------- 全局状态 ----------
// 支持通过环境变量重定向数据目录（开发/调试用；正常使用时为系统 AppData）
if (process.env.WALLPAPER_DATA_DIR) {
  app.setPath('userData', process.env.WALLPAPER_DATA_DIR);
}

// ---------- Chromium 硬件加速引导（必须在 app ready 之前） ----------
// app.disableHardwareAcceleration() 在 ready 之后调用完全无效，而 Store 要到
// whenReady 才构造 —— 这里独立同步读一次 config.json，并沿用 store.js:_load()
// 的 .bak 回退语义（主配置被写坏时不至于误判档位、把用户强行降级到软件渲染）。
function readPerfBootstrap() {
  const dir = app.getPath('userData'); // 已受上面 WALLPAPER_DATA_DIR 影响
  for (const f of ['config.json', 'config.json.bak']) {
    try {
      const p = path.join(dir, f);
      if (!fs.existsSync(p)) continue;
      const perf = JSON.parse(fs.readFileSync(p, 'utf-8'))?.settings?.performance;
      if (perf && typeof perf === 'object') return perf;
    } catch (_) {}
  }
  return {};
}
const BOOT_PERF = readPerfBootstrap();
// 缺字段 = 默认开启，与 DEFAULT_CONFIG.settings.performance.gpuAccel 一致
const BOOT_GPU_ACCEL = BOOT_PERF.gpuAccel !== false;
if (!BOOT_GPU_ACCEL) {
  app.disableHardwareAcceleration();
  console.log('[perf] Chromium 硬件加速已按配置关闭（软件渲染）');
}

let mainWindow = null;
let wallpaperWindow = null;
let tray = null;
let store = null;
let videoEngine = null;
let exeWallpaper = null;
let launcherHost = null;
let fileboxHost = null;
let folderHost = null;   // 新收纳方式：一体化收纳夹（替代桌面上的转盘 / 文件收纳区窗口）
let rotationTimer = null;
let rotationPreheatTimer = null; // 轮换前 3s 的预热定时器
let isQuitting = false;

// 桌面 DIY 组件 + 音律动效（v1.9.0：Wallpaper Engine 式每组件独立小窗口。
// v1.8.x 的全屏透明组件窗口会毒化 DWM 对 Progman 树的合成 —— mpv 视频帧被
// 抑制（壁纸冻结）、组件自身"鼠标靠近才显示"，已整体废弃）
let widgetsHost = null;
let statsCollector = null;
let weatherService = null;

// 全局暂停（视频冻结 + 轮换停止）
let globalPaused = false;

// 预览弹出窗口（独立预览壁纸效果）
let previewWindow = null;
let lastPreviewData = null; // {wallpaper, params, display}

// 当前生效的壁纸与参数
let currentWallpaper = null;   // {id,name,path,type}
let currentParams = null;
let lastApplyAt = 0;           // 上次应用/切换壁纸的时间戳（启动恢复看门狗用）
let applyRetryCount = 0;       // 启动后引擎拉起失败的重试次数

const DEFAULT_PARAMS = {
  speed: 1,          // 播放速度 0.25~4
  brightness: 0,     // 亮度 -100~100
  contrast: 0,       // 对比度 -100~100
  saturation: 0,     // 饱和度 -100~100
  sound: true,       // 播放壁纸自带声音（视频音轨）
  volume: 60,        // 音量 0~100（sound=false 或 mute=true 时静音）
  mute: false,
  paused: false,
  loop: true,        // 循环播放
  fit: 'cover',      // 适配模式 cover/contain/stretch
  quality: 'high',   // 渲染质量 low/medium/high
  resolution: 'source', // 渲染分辨率 source/1080p/720p/480p（限制分辨率可大幅降低 GPU 占用）
};

// ---------- 单实例锁 ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

// ---------- 壁纸渲染窗口 ----------
let wallpaperHwnd = 0; // 壁纸窗口 HWND（用于 mpv 嵌入与铺满）
// Win11 24H2 桌面带规则（实测）：覆盖层窗口只有在壁纸挂载建立桌面带之前
// 呈现首帧，才会被 DWM 持续合成 —— 晚于壁纸挂载的组件/转盘会永久隐身。
let overlayBootBarrier = Promise.resolve(); // 启动屏障：壁纸挂载前等全部覆盖层首帧
let bootPhase = true; // 启动阶段（桌面带尚未建立，无需重置）
let bandSuspended = false; // 桌面带重置中（暂停挂载相关看门狗）
let bandResetChain = Promise.resolve(); // 序列化重置任务
function createWallpaperWindow() {
  // 用 Electron screen 计算所有显示器的并集（DIP 坐标，Electron 自动处理 DPI 转换）
  const displays = screen.getAllDisplays();
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const d of displays) {
    x1 = Math.min(x1, d.bounds.x);
    y1 = Math.min(y1, d.bounds.y);
    x2 = Math.max(x2, d.bounds.x + d.bounds.width);
    y2 = Math.max(y2, d.bounds.y + d.bounds.height);
  }
  wallpaperWindow = new BrowserWindow({
    x: x1, y: y1, width: x2 - x1, height: y2 - y1,
    frame: false,
    show: false,
    resizable: true, // 子窗口嵌入后由 Win32 MoveWindow 控制尺寸，避免 Chromium 拦截外部调整
    movable: false,
    skipTaskbar: true,
    focusable: false,
    backgroundColor: '#000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload-wallpaper.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: true, // 后台节流降耗（图片壁纸时几乎零开销）
    },
  });
  wallpaperWindow.loadFile(path.join(__dirname, 'renderer', 'wallpaper.html'));
  // 页面就绪后：先以非激活方式显示，再挂载到桌面壁图层
  wallpaperHwnd = Number(wallpaperWindow.getNativeWindowHandle().readBigInt64LE(0));
  wallpaperWindow.once('ready-to-show', () => {
    // 启动屏障：等全部组件/转盘呈现首帧后再挂壁纸（桌面带建立），
    // 让覆盖层赶上建立时机、被 DWM 持续合成
    overlayBootBarrier.then(() => {
      if (!wallpaperWindow || wallpaperWindow.isDestroyed() || !wallpaperHwnd) return;
      wallpaperWindow.showInactive();
      // attach 内部会优先挂到 WorkerW 并用物理像素精确铺满虚拟桌面
      const ok = desktop.attachToDesktop(wallpaperHwnd);
      console.log(`[engine] 壁纸窗口嵌入桌面 ${ok ? '成功' : '失败'} hwnd=${wallpaperHwnd}`);
      // v1.8.2: 组件/音律动效在独立 widgets 窗口内（不发给 wallpaper）
      // WorkerW 可能延迟生成：稍后复查挂载层级
      setTimeout(() => checkWallpaperAttach(), 800);
      setTimeout(() => checkWallpaperAttach(), 2500);
    });
  });
  // 窗口被系统销毁（如 WorkerW 重建）时自动恢复
  wallpaperWindow.on('closed', () => {
    wallpaperWindow = null;
    wallpaperHwnd = 0;
    if (!isQuitting) scheduleWallpaperRecovery();
  });
}

/** 复查壁纸窗口挂载层级（WorkerW 延迟生成/重建时自动纠正） */
function checkWallpaperAttach() {
  if (bandSuspended) return; // 桌面带重置中，避免并发挂载竞争
  if (!wallpaperWindow || wallpaperWindow.isDestroyed() || !wallpaperHwnd) return;
  const r = desktop.ensureAttached(wallpaperHwnd);
  if (r === 'reattached') console.log('[engine] 已重新挂载壁纸窗口（桌面层级变化）');
  if (r === 'dead') scheduleWallpaperRecovery();
}

/**
 * 历史遗留包装：v1.8.4 前覆盖层挂 Progman 子窗口，晚于壁纸创建的覆盖层
 * 不被 DWM 合成，需剥离壁纸宿主重建桌面带（伴随 mpv 重建卡顿）。
 * 现覆盖层为顶层窗口插入 Z 序 Progman 正上方（见 desktop.js），呈现与桌面带无关，
 * 直接执行任务即可 —— 消除组件增删时的壁纸重建。
 */
async function resetWallpaperBand(job) {
  return job();
}

/** 壁纸窗口丢失时重建并恢复当前壁纸 */
let lastRecoverAt = 0;
function scheduleWallpaperRecovery() {
  if (isQuitting || !currentWallpaper) return;
  const now = Date.now();
  if (now - lastRecoverAt < 8000) return; // 限流，防止死循环
  lastRecoverAt = now;
  console.log('[engine] 壁纸窗口丢失，正在恢复…');
  setTimeout(() => {
    if (isQuitting || !currentWallpaper) return;
    createWallpaperWindow();
    const wp = currentWallpaper;
    const apply = () => applyWallpaper(wp, currentParams);
    if (wallpaperWindow.webContents.isLoading()) {
      wallpaperWindow.webContents.once('did-finish-load', apply);
    } else {
      apply();
    }
  }, 500);
}

/** 周期性看门狗：保持挂载层级正确 + 窗口存活 + mpv 渲染层在顶部 */
function setupWallpaperWatch() {
  setInterval(() => {
    if (isQuitting) return;
    // 组件窗口保活（v1.9.0：每组件独立小窗口，launcher 同款位置/配方）
    if (widgetsHost) widgetsHost.watchdog();
    // 快捷方式转盘保活（图标层之上，位置不变）
    if (launcherHost) launcherHost.watchdog();
    // 文件收纳区保活（图标层之上，位置不变）
    if (fileboxHost) fileboxHost.watchdog();
    // 一体化收纳夹保活（新收纳方式）
    if (folderHost) folderHost.watchdog();
    if (!wallpaperWindow || wallpaperWindow.isDestroyed()) {
      if (currentWallpaper) scheduleWallpaperRecovery();
      return;
    }
    checkWallpaperAttach();
    // 启动恢复兜底：开机/启动后 mpv 因窗口竞态等原因未拉起（引擎既无前台槽），
    // 15 秒宽限期后自动重新应用当前壁纸（最多 3 次），修复"重启后壁纸不显示"
    if (
      currentWallpaper && currentWallpaper.type === 'video'
      && !videoEngine.isRunning
      && Date.now() - lastApplyAt > 15000
      && applyRetryCount < 3
    ) {
      applyRetryCount++;
      console.warn(`[engine] 恢复看门狗：视频壁纸未在运行，自动重新应用（第 ${applyRetryCount}/3 次）`);
      applyWallpaper(currentWallpaper, currentParams);
      return;
    }
    // Chromium 重建渲染层（GPU 重启等）可能把 mpv 窗口重新压底，周期性确保
    if (currentWallpaper?.type === 'video' && videoEngine?.isRunning) {
      applyRetryCount = 0; // 引擎健康运行：清空重试计数（后续故障可再获重试额度）
      raiseMpvWindow();
      // 暂停状态对账：防止 mpv 实际状态与应用期望状态脱节（如快速切换壁纸的时序竞态
      // 导致 mpv 被置暂停后无人恢复，视频壁纸永久卡住）。幂等设置，无副作用。
      syncMpvPause();
    }
  }, 4000);
}

/**
 * 覆盖层高频重绘看门狗（独立 1s 循环）。
 * 透明子窗口（组件/音律动效/转盘）挂入 Progman 后，DWM 会不定期停止合成，
 * 表现为"开了没效果、鼠标划过才显示"。低频（4s）重绘不够及时 —— 用 1s 周期
 * invalidate + nudge 强制 DWM 持续合成，彻底消除"悬停才显示"。
 */
function setupOverlayRepaintWatch() {
  // v1.9.0：每个组件小窗口 + 转盘定期强制重绘，防 DWM 停止合成
  setInterval(() => {
    if (isQuitting) return;
    if (widgetsHost) widgetsHost.repaintAll();
    if (launcherHost && launcherHost.win && !launcherHost.win.isDestroyed()) {
      launcherHost.repaint();
    }
    if (fileboxHost && fileboxHost.win && !fileboxHost.win.isDestroyed()) {
      fileboxHost.repaint();
    }
    if (folderHost && folderHost.win && !folderHost.win.isDestroyed()) {
      folderHost.repaint();
    }
  }, 1000);
}

// ---------- 桌面 DIY 组件 + 音律动效（v1.9.0：每组件独立小窗口） ----------
/** 配置变化入口（设置页开关/参数、桌面拖动落位后）：增删组件窗口 + 推送 */
async function applyWidgetsConfig() {
  if (!widgetsHost) return;
  await widgetsHost.sync(); // 串行链：await 后 parts 才反映最新开关（statsNeeds 依赖）
  const needs = widgetsHost.statsNeeds();
  if (needs.any) startStatsCollector(needs);
  else stopStatsCollector();
  syncWeatherService();
}

/** 天气服务按需启停：看板窗存在且天气块开启才拉取，否则不占网络与定时器 */
function ensureWeatherService() {
  if (!weatherService && store && widgetsHost) {
    weatherService = new WeatherService(
      store,
      (d) => widgetsHost.pushWeather(d),
      path.join(app.getPath('userData'), 'weather.json'),
    );
  }
  return weatherService;
}
function syncWeatherService() {
  if (!store || !widgetsHost) return;
  const w = store.settings.widgets || {};
  const b = store.settings.board || {};
  const need = !!w.enabled && !!((w.items || {}).board || {}).on && (b.sections || {}).weather !== false;
  if (!need) { if (weatherService) weatherService.stop(); return; }
  const svc = ensureWeatherService();
  if (svc) svc.start();
}

/**
 * 新收纳方式（一体化收纳夹）落地：
 *  - 开启：抑制并销毁旧的转盘 / 文件收纳区窗口，创建收纳夹窗口（快捷方式 + 文件两个功能区）；
 *  - 关闭：销毁收纳夹窗口，按各自 enabled 开关恢复原转盘 / 文件收纳区窗口。
 * 两种方式共用同一份收纳数据，切换不丢内容、不移动文件。
 */
function syncFolderMode() {
  if (!launcherHost || !fileboxHost || !folderHost) return;
  const on = !!(store.settings.folder && store.settings.folder.enabled);
  launcherHost.suppressed = on;
  fileboxHost.suppressed = on;
  if (on) {
    if (launcherHost.win) launcherHost.destroy();
    if (fileboxHost.win) fileboxHost.destroy();
    folderHost.sync();
  } else {
    if (folderHost.win) folderHost.destroy();
    if (launcherHost.cfg.enabled && !launcherHost.win) launcherHost._createAsync();
    if (fileboxHost.cfg.enabled && !fileboxHost.win) fileboxHost._createAsync();
  }
}

/**
 * 收纳夹模式自愈：新收纳方式开启时，如果某个功能区有收纳数据但它的开关处于关闭
 * （例如用户把新收纳方式里的「启用快捷方式转盘」当成旧入口关掉 / 历史升级遗留），
 * 收纳夹左侧就会整个少掉一个功能区（表现为「快捷方式功能区没有了」）。
 * 有数据就自动把开关补开（不动内容、不恢复/移动文件），并清掉旧的「未开启」状态。
 */
function healFolderZoneEnable() {
  const s = store && store.settings;
  if (!s || !(s.folder && s.folder.enabled)) return false;
  const lc = s.launcher || {};
  const fb = s.filebox || {};
  const patch = {};
  if (!lc.enabled && ((lc.shortcuts || []).length > 0 || (lc.boxed || []).length > 0)) {
    patch.launcher = { ...lc, enabled: true };
  }
  if (!fb.enabled && (fb.items || []).length > 0) {
    patch.filebox = { ...fb, enabled: true };
  }
  if (!Object.keys(patch).length) return false;
  store.updateSettings(patch);
  console.log(`[folder] 收纳夹模式下检测到收纳内容但功能区开关被关闭（${Object.keys(patch).join(' / ')}）→ 已自动恢复开启`);
  return true;
}

/** 设置更新统一入口（IPC settings:update 与调试端点共用） */
function applySettingsUpdate(patch) {
  // widgets 深合并（items 单项更新；item 内字段也合并，防止局部补丁
  // 丢失 on/pos 等字段 —— 曾表现为「调节参数后组件被异常关闭」）
  if (patch && patch.widgets) {
    const old = store.settings.widgets || {};
    const w = patch.widgets;
    const mergedItems = { ...(old.items || {}) };
    for (const [k, v] of Object.entries(w.items || {})) {
      mergedItems[k] = { ...(mergedItems[k] || {}), ...(v && typeof v === 'object' ? v : {}) };
    }
    patch = {
      ...patch,
      widgets: { ...old, ...w, items: mergedItems },
    };
  }
  // launcher 深合并（关键：只调 orientation/bgOpacity/edgeFade 等参数时，
  // 若整体替换会丢失 enabled/shortcuts/boxed/count —— 表现为「调节参数后
  // 转盘开关被异常关闭、已收纳项消失」）。
  // ★ 保留合并前的原始补丁：合并后 patch.launcher 会被旧配置填满（含 grid/x/y），
  //   直接交给 applyPatch 会让「改数量」也被当成「点了九宫格」，把拖动保存的
  //   自由位置清空并弹回默认位置（v1.7.1）。
  let launcherPatch = null;
  if (patch && patch.launcher) {
    const old = store.settings.launcher || {};
    launcherPatch = patch.launcher;
    patch = {
      ...patch,
      launcher: { ...old, ...patch.launcher },
    };
  }
  // filebox 深合并（同 launcher：只调 gridCols/groupBy/idleOpacity 等参数时，
  // 不能整体替换，否则丢失 enabled/items）。
  let fileboxPatch = null;
  if (patch && patch.filebox) {
    const old = store.settings.filebox || {};
    fileboxPatch = patch.filebox;
    patch = {
      ...patch,
      filebox: { ...old, ...patch.filebox },
    };
  }
  // folder（新收纳方式：一体化收纳夹）深合并：开关/排序偏好字段局部更新不丢其余字段
  let folderPatch = null;
  if (patch && patch.folder) {
    const old = store.settings.folder || {};
    folderPatch = patch.folder;
    patch = {
      ...patch,
      folder: { ...old, ...patch.folder },
    };
  }
  // board 深合并：sections/rows/weather 子对象展开合并；events/todos 数组整体替换。
  // updateSettings 是裸 Object.assign，局部补丁 {board:{todos}} 会抹掉 sections/weather。
  let boardStructChanged = false;
  let boardCityChanged = false;
  // 常去城市「无 → 有 / 有 → 无」会改变看板天气块的行数 → 窗口高度需重算
  let boardFavChanged = false;
  if (patch && patch.board) {
    const old = store.settings.board || {};
    const nb = patch.board;
    boardStructChanged =
      JSON.stringify({ s: old.sections, r: old.rows }) !== JSON.stringify({ s: nb.sections, r: nb.rows });
    boardCityChanged = JSON.stringify(old.weather || {}) !== JSON.stringify(nb.weather || {});
    boardFavChanged = !!((((old.weather || {}).favorite) || {}).cityName)
      !== !!((((nb.weather || {}).favorite) || {}).cityName);
    patch = {
      ...patch,
      board: {
        ...old, ...nb,
        sections: { ...(old.sections || {}), ...(nb.sections || {}) },
        rows: { ...(old.rows || {}), ...(nb.rows || {}) },
        weather: { ...(old.weather || {}), ...(nb.weather || {}) },
        events: Array.isArray(nb.events) ? nb.events : (old.events || []),
        todos: Array.isArray(nb.todos) ? nb.todos : (old.todos || []),
      },
    };
  }
  // 性能档位快照：updateSettings 之后就拿不到旧值了，而 hwdec/videoFpsCap/
  // videoResCap/videoCacheMb 是 mpv 启动期参数（变了必须重启引擎），
  // gpuAccel 更是 app ready 前才生效（变了必须重启应用）
  const perfBefore = { ...(store.settings.performance || {}) };
  // 关闭功能区时 applyPatch 需要「变更前」的开关状态判断是否执行恢复/清空；
  // store.updateSettings 会先改写 settings，故这里先留快照传给 applyPatch。
  const prevLauncherCfg = { ...(store.settings.launcher || {}) };
  const prevFileboxCfg = { ...(store.settings.filebox || {}) };
  store.updateSettings(patch);
  if (patch.autoStart !== undefined) {
    applyAutoStartSetting(!!patch.autoStart);
  }
  if (patch.rotation !== undefined) setupRotation();
  if (patch.widgets !== undefined) applyWidgetsConfig();
  if (patch.audioViz !== undefined) applyWidgetsConfig(); // 音律动效与组件共用覆盖层
  // 新收纳方式开关状态先落到抑制标记：folder 开启时旧的转盘/收纳区窗口不再被 applyPatch 拉起
  const useFolderNow = !!(store.settings.folder && store.settings.folder.enabled);
  if (launcherHost) launcherHost.suppressed = useFolderNow;
  if (fileboxHost) fileboxHost.suppressed = useFolderNow;
  if (launcherPatch && launcherHost) launcherHost.applyPatch(launcherPatch, prevLauncherCfg);
  if (fileboxPatch && fileboxHost) fileboxHost.applyPatch(fileboxPatch, prevFileboxCfg);
  if (folderPatch && folderHost) folderHost.applyPatch(folderPatch);
  if (launcherPatch || fileboxPatch || folderPatch) syncFolderMode();
  // 切换到收纳夹模式时：有收纳数据的功能区若开关关着 → 自动补开（避免功能区整块消失）
  if (useFolderNow && healFolderZoneEnable()) {
    notifyMain('settings:sync', store.settings);
    if (folderHost) folderHost.sync();
  }
  if (patch.wallpaperPaused !== undefined) setWallpaperPaused(patch.wallpaperPaused);
  if (patch.hotkeyPause !== undefined) applyHotkeySetting();
  if (patch.smoothLoop !== undefined && videoEngine) videoEngine.setSmoothLoop(patch.smoothLoop);
  if (patch.performance !== undefined) applyPerformancePatch(perfBefore);
  if (patch.board !== undefined) {
    // 块开关/行数变了 → 窗口尺寸要变（走 sync 的原地 resize）；
    // 只改内容（待办/日程/城市）→ 原地重推配置，绝不进 _syncNow 的增删窗口逻辑
    if (boardStructChanged || boardFavChanged) applyWidgetsConfig();
    else if (widgetsHost) widgetsHost.pushConfig();
    syncWeatherService();
    if (boardCityChanged && weatherService) weatherService.reload();
  }
  // 推送最新配置给主界面，本地 state 与主进程保持一致
  // （否则桌面拖动等经主进程直接写入后，界面下一次保存会用旧 state 覆盖新值）
  notifyMain('settings:sync', store.settings);
  return { ok: true };
}

/**
 * 性能档位落地。
 * @param {object} before 本次 updateSettings 之前的 performance 快照
 */
function applyPerformancePatch(before) {
  const perf = store.settings.performance || {};
  // mpv 全局档位（hwdec / 帧率上限 / 分辨率天花板 / demuxer 缓存）
  setGlobalPerf(perf);
  // 启动期参数变了 → 正在播的视频必须重启引擎才生效
  const MPV_LAUNCH_KEYS = ['hwdec', 'videoFpsCap', 'videoResCap', 'videoCacheMb'];
  const launchChanged = MPV_LAUNCH_KEYS.some((k) => (before || {})[k] !== perf[k]);
  if (launchChanged && currentWallpaper?.type === 'video' && videoEngine?.isRunning) {
    console.log('[perf] mpv 启动期参数变化，重启视频引擎:',
      MPV_LAUNCH_KEYS.filter((k) => (before || {})[k] !== perf[k]).join(','));
    videoEngine.restart();
  }
  // 组件数据刷新间隔（只换定时器，不重启采集线程）
  if ((before || {}).statsInterval !== perf.statsInterval && statsCollector) {
    statsCollector.setIntervalMs(perf.statsInterval || 1000);
  }
  updatePerfFlags();
  // Chromium 硬件加速只能在 app ready 前设置 → 与本次启动生效值不同就需要重启应用
  if (perf.gpuAccel !== undefined && !!perf.gpuAccel !== BOOT_GPU_ACCEL) {
    notifyMain('perf:restart-required', { gpuAccel: !!perf.gpuAccel, auto: false });
  }
}

/** 系统主音量缓存（异步轮询更新，stats 广播只读缓存，避免阻塞采集回调） */
const sysCache = { volume: null, muted: false };
let sysPolling = false;
function pollSysVolume() {
  if (sysPolling) return;
  sysPolling = true;
  sysVolume.get()
    .then((r) => { if (r) { sysCache.volume = r.volume; sysCache.muted = r.muted; } })
    .catch(() => {})
    .finally(() => { sysPolling = false; });
}

function startStatsCollector(needs) {
  if (!statsCollector) {
    statsCollector = new StatsCollector();
    statsCollector.on((data) => {
      // 音量组件显示系统主音量：仅在组件存在时轮询（否则不拉起 PowerShell worker）
      if (widgetsHost && widgetsHost.parts.has('volume')) pollSysVolume();
      // 广播给所有组件小窗口（CPU/GPU/内存/音量组件各自消费）
      if (widgetsHost) {
        widgetsHost.broadcast({
          ...data,
          sysVolume: sysCache.volume,
          sysMuted: sysCache.muted,
        });
      }
    });
  }
  const perf = store.settings.performance || {};
  statsCollector.start(perf.statsInterval || 1000);
  // 按需拉起 PDH 采集线程（GPU / 网速各自独立），对应组件关掉即终止线程
  statsCollector.setNeeds(needs || (widgetsHost ? widgetsHost.statsNeeds() : {}));
}

function stopStatsCollector() {
  statsCollector?.stop();
}

// ---------- 壁纸引擎 ----------
/** 周期性确保前台 mpv 渲染子窗口位于宿主内 Z 序顶部（防 Chromium 层遮挡黑屏） */
function raiseMpvWindow() {
  if (!wallpaperHwnd || !videoEngine) return;
  try {
    videoEngine.raiseFront();
  } catch (e) {
    console.warn('[engine] 提升 mpv 窗口失败:', e.message);
  }
}

function initEngine() {
  videoEngine = new VideoEngine();
  videoEngine.setSmoothLoop(store.settings.smoothLoop !== false);
  exeWallpaper = new ExeWallpaper();
  exeWallpaper.onExit = () => {
    // EXE 壁纸程序退出：若仍在使用该壁纸则回退显示壁纸窗口
    if (currentWallpaper && currentWallpaper.type === 'exe' && !isQuitting) {
      notifyMain('wallpaper:exe-exited', { name: currentWallpaper.name });
    }
  };
}

/** 向壁纸渲染窗口发送渲染指令 */
function sendToWallpaper(payload) {
  if (wallpaperWindow && !wallpaperWindow.isDestroyed()) {
    wallpaperWindow.webContents.send('render', payload);
  }
}

// ---------- 渲染就绪回执（视频→静态平滑过渡用） ----------
// 壁纸窗口每完成一次 image/web 渲染（图片解码完成/页面加载）发送 render:ready，
// 主进程等到回执再把 mpv 淡出 —— 保证淡出露出的是已就绪的新静态画面而非黑底。
let renderReadyCb = null;
// 仅主实例注册（第二实例 gotLock=false 立即退出，不注册任何 IPC 监听）
if (gotLock) {
  ipcMain.on('render:ready', () => {
    const cb = renderReadyCb;
    renderReadyCb = null;
    if (cb) cb();
  });
}
function waitForRenderReady(ms = 2500) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      renderReadyCb = null;
      clearTimeout(timer);
      resolve();
    };
    renderReadyCb = finish; // 新的等待覆盖旧等待（以最新渲染指令为准）
    const timer = setTimeout(finish, ms);
  });
}

/**
 * 应用壁纸（核心调度）
 * @param {object} wp 壁纸对象 {id,name,path,type}
 * @param {object} params 播放参数
 * @param {object} [opts] { transition: 切换到不同壁纸时用平滑过渡（无黑屏/无重影） }
 */
function applyWallpaper(wp, params, opts = {}) {
  if (!wp) return;
  const prev = currentWallpaper;
  // 平滑过渡条件：运行期切换到「另一张」壁纸，且新旧都不是 EXE（EXE 需独占桌面层）
  const useTransition = !!opts.transition
    && prev && prev.id !== wp.id
    && prev.type !== 'exe' && wp.type !== 'exe'
    && !isQuitting;
  if (useTransition) return transitionWallpaper(wp, params, prev);
  lastApplyAt = Date.now();
  applyWallpaperDirect(wp, params);
}

/**
 * 静态层兜底清理（v1.22.1）：
 * 从图片/网页切到视频时，静态层要等 mpv 完全遮盖后再清空（避免黑屏闪烁）。
 * 但过渡一旦失败/被中断，静态层就会一直盖在 mpv 上面 —— 表现为「选了视频壁纸
 * 但画面还是旧图、像没播放」。这里在应用视频后 2.2 秒无条件再发一次 video 指令
 * （wallpaper.html 收到即清空静态层），确保 mpv 的画面一定能露出来。
 */
function scheduleVideoLayerClear(wp) {
  setTimeout(() => {
    if (isQuitting) return;
    if (!currentWallpaper || currentWallpaper.id !== wp.id) return;
    if (currentWallpaper.type !== 'video') return;
    sendToWallpaper({ type: 'video', params: currentParams, rect: desktop.getDesktopRect() });
  }, 2200);
}

/**
 * 视频壁纸启动看门狗（v1.22.0）：
 * 引擎内部有起播重试，但「窗口句柄为 0 / 引擎被外部状态卡住」这类情况从引擎
 * 内部看不到。这里在应用后 6 秒检查一次：当前仍是这张视频壁纸、引擎却没在跑，
 * 就带完整参数重新拉起（最多补两次），把「选了动态壁纸但桌面不动」兜住。
 */
let videoApplyWatchdog = null;
function scheduleVideoWatchdog(wp, attempt) {
  clearTimeout(videoApplyWatchdog);
  videoApplyWatchdog = setTimeout(() => {
    if (isQuitting) return;
    if (!currentWallpaper || currentWallpaper.id !== wp.id) return;
    if (currentWallpaper.type !== 'video') return;
    if (videoEngine.isRunning) return;
    if (!wallpaperHwnd) return;
    console.warn(`[engine] 视频壁纸看门狗：引擎未运行，重新拉起（第 ${attempt} 次）`);
    try {
      videoEngine.start(wp.path, wallpaperHwnd, { ...DEFAULT_PARAMS, ...(wp.params || {}), ...(currentParams || {}) });
    } catch (e) {
      console.warn('[engine] 看门狗重启失败:', e && e.message);
    }
    if (attempt < 2) scheduleVideoWatchdog(wp, attempt + 1);
  }, 6000);
}

/** 直接应用壁纸（启动恢复 / 窗口重建恢复 / 同壁纸重应用） */
function applyWallpaperDirect(wp, params) {
  clearTimeout(videoApplyWatchdog);
  currentWallpaper = wp;
  currentParams = { ...DEFAULT_PARAMS, ...(wp.params || {}), ...(params || {}) };
  store.setCurrent(wp.id, currentParams);
  console.log(`[engine] 应用壁纸: ${wp.name} (type=${wp.type})`);
  updatePowerSaveBlocker();

  // 先停掉旧资源
  videoEngine.stopAll();
  exeWallpaper.stop();

  const rect = desktop.getDesktopRect();

  switch (wp.type) {
    case 'image':
    case 'web': {
      if (wallpaperWindow && !wallpaperWindow.isVisible()) wallpaperWindow.show();
      sendToWallpaper({ type: wp.type, src: wp.path, url: wp.url, params: currentParams, rect });
      break;
    }
    case 'video': {
      // 壁纸窗口作为黑色底 + 双槽 mpv 引擎渲染（前台播放/待命热备）
      if (wallpaperWindow && !wallpaperWindow.isVisible()) wallpaperWindow.show();
      sendToWallpaper({ type: 'video', params: currentParams, rect });
      // 稍等壁纸窗口切到黑屏再启动引擎；若窗口尚未就绪（ready-to-show 未触发，
      // 启动恢复与窗口初始化存在竞态）则等待其可见后再启动，避免 mpv 渲染失败退出
      const tryStart = (retries) => {
        if (isQuitting || !(currentWallpaper && currentWallpaper.id === wp.id)) return;
        if (wallpaperWindow && !wallpaperWindow.isDestroyed() && !wallpaperWindow.isVisible() && retries > 0) {
          setTimeout(() => tryStart(retries - 1), 300);
          return;
        }
        // 窗口句柄还没拿到就起 mpv，会以 --wid=0 起一个看不见的独立窗口（看起来像“没播放”）
        if (!wallpaperHwnd && retries > 0) {
          setTimeout(() => tryStart(retries - 1), 300);
          return;
        }
        videoEngine.start(wp.path, wallpaperHwnd, currentParams);
        scheduleVideoWatchdog(wp, 1);
        scheduleVideoLayerClear(wp);
      };
      setTimeout(() => tryStart(6), 250);
      break;
    }
    case 'exe': {
      // 隐藏壁纸窗口，让位给 EXE 窗口
      if (wallpaperWindow && wallpaperWindow.isVisible()) wallpaperWindow.hide();
      sendToWallpaper({ type: 'blank' });
      exeWallpaper.start(wp.path);
      break;
    }
  }
  notifyMain('wallpaper:current-changed', { wallpaper: wp, params: currentParams });
}

/**
 * 平滑切换壁纸（v1.7.0）：动↔动 / 静↔静 / 动↔静 全组合无黑屏过渡。
 * 原理与视频循环溶解一致 —— 垫底层全程不透明，新层淡入覆盖：
 * - 视频→视频：旧 mpv 前台垫底，新 mpv 槽淡入盖过后杀旧；
 * - 视频→静态：先让静态层在 mpv 之下渲染就绪（回执确认），再淡出 mpv 露出静态层；
 * - 静态→视频：静态层垫底，新 mpv 槽淡入盖过，完全遮盖后清空静态层（黑底不可见）；
 * - 静态→静态：wallpaper.html 内 CSS 交叉淡入（新图叠旧图淡入）。
 */
async function transitionWallpaper(wp, params, prev) {
  clearTimeout(videoApplyWatchdog);
  // 壁纸窗口句柄尚未就绪（刚重建/显示器变化）时不要走过渡：直接应用会等待句柄，
  // 否则 mpv 会以 --wid=0 启动 → 进程活着但画面看不见。
  if (wp.type === 'video' && !wallpaperHwnd) {
    console.warn('[engine] 壁纸窗口句柄未就绪，跳过过渡直接应用');
    return applyWallpaperDirect(wp, params);
  }
  lastApplyAt = Date.now();
  currentWallpaper = wp;
  currentParams = { ...DEFAULT_PARAMS, ...(wp.params || {}), ...(params || {}) };
  store.setCurrent(wp.id, currentParams);
  console.log(`[engine] 平滑切换壁纸: ${prev.name}(${prev.type}) → ${wp.name}(${wp.type})`);
  updatePowerSaveBlocker();
  // 先行通知（不等过渡完成）：主界面立即反映当前壁纸
  notifyMain('wallpaper:current-changed', { wallpaper: wp, params: currentParams });
  if (trayRebuild) trayRebuild();

  const rect = desktop.getDesktopRect();
  const toVideo = wp.type === 'video';
  const fromVideo = prev.type === 'video' && videoEngine.isRunning;

  if (toVideo) {
    exeWallpaper.stop();
    if (wallpaperWindow && !wallpaperWindow.isVisible()) wallpaperWindow.show();
    if (fromVideo) {
      // 视频→视频：旧前台保持不透明垫底，新视频淡入覆盖
      videoEngine.transitionStart(wp.path, wallpaperHwnd, currentParams);
    } else {
      // 静态→视频：静态层垫底，新视频淡入盖过；完全遮盖后再清空静态层
      videoEngine.transitionStart(wp.path, wallpaperHwnd, currentParams, () => {
        sendToWallpaper({ type: 'video', params: currentParams, rect: desktop.getDesktopRect() });
      });
    }
    scheduleVideoWatchdog(wp, 1);
    scheduleVideoLayerClear(wp);
  } else {
    // 切到静态（图片/网页）
    exeWallpaper.stop();
    if (wallpaperWindow && !wallpaperWindow.isVisible()) wallpaperWindow.show();
    if (fromVideo) {
      // 视频→静态：先渲染静态层（mpv 之下），就绪回执后再淡出 mpv
      sendToWallpaper({ type: wp.type, src: wp.path, url: wp.url, params: currentParams, rect });
      await waitForRenderReady(2500);
      if (isQuitting || !(currentWallpaper && currentWallpaper.id === wp.id)) return; // 已被新切换接管
      await videoEngine.fadeOutAndStop();
    } else {
      // 静态→静态：CSS 交叉淡入（新图加载完成后叠在旧图上淡入）
      videoEngine.stopAll();
      sendToWallpaper({
        type: wp.type, src: wp.path, url: wp.url, params: currentParams, rect,
        crossfade: prev.type === 'image' && wp.type === 'image',
      });
    }
  }
}

/** 实时更新当前壁纸参数（无需重启；分辨率/质量变化自动重启 mpv） */
function updateParams(patch) {
  if (!currentWallpaper || !patch) return;
  const old = currentParams;
  currentParams = { ...currentParams, ...patch };
  store.setCurrent(currentWallpaper.id, currentParams);

  // 渲染分辨率 / 渲染质量是启动期参数，变化时重启 mpv 生效
  const needRestart =
    (patch.resolution !== undefined && patch.resolution !== old.resolution) ||
    (patch.quality !== undefined && patch.quality !== old.quality);

  if (currentWallpaper.type === 'video') {
    if (needRestart && videoEngine.isRunning) {
      videoEngine.restart();
    } else {
      videoEngine.applyParams(patch);
    }
    syncMpvPause();
    sendToWallpaper({ type: 'video', params: currentParams, rect: desktop.getDesktopRect() });
  } else {
    sendToWallpaper({ type: currentWallpaper.type, src: currentWallpaper.path, url: currentWallpaper.url, params: currentParams, rect: desktop.getDesktopRect() });
  }
  notifyMain('wallpaper:params-updated', currentParams);
  if (trayRebuild) trayRebuild();
}

// ---------- 停止使用壁纸 ----------
/**
 * 停止使用当前壁纸：清掉桌面上的壁纸内容并隐藏壁纸窗口，
 * 桌面恢复显示系统默认壁纸。壁纸库记录保留，可随时重新应用。
 */
function stopWallpaper() {
  if (!currentWallpaper) return { ok: true };
  clearTimeout(videoApplyWatchdog);
  videoEngine.stopAll();
  exeWallpaper.stop();
  sendToWallpaper({ type: 'blank' });
  if (wallpaperWindow && !wallpaperWindow.isDestroyed() && wallpaperWindow.isVisible()) {
    wallpaperWindow.hide();
  }
  currentWallpaper = null;
  currentParams = null;
  store.setCurrent(null);
  updatePowerSaveBlocker();
  console.log('[engine] 已停止使用壁纸，桌面恢复系统默认');
  notifyMain('wallpaper:current-changed', null);
  if (trayRebuild) trayRebuild();
  return { ok: true };
}

// ---------- 性能：自动暂停（全屏应用 / 电池供电 / 窗口最大化） ----------
let fsPaused = false;        // 全屏应用导致的暂停（区别于用户手动暂停）
let batteryPaused = false;   // 电池供电导致的暂停
let maximizedPaused = false; // 其他窗口最大化导致的暂停

/** 统一同步 mpv 暂停状态 = 用户暂停 || 全局暂停 || 任一性能暂停 */
function syncMpvPause() {
  if (!currentWallpaper || currentWallpaper.type !== 'video') return;
  const shouldPause =
    !!currentParams?.paused || globalPaused || fsPaused || batteryPaused || maximizedPaused;
  videoEngine.setExpectedPause(shouldPause);
}

/** 重算性能暂停标志（有变化才同步 mpv / 动效并打日志） */
function updatePerfFlags() {
  if (!store) return;
  const perf = store.settings.performance || {};
  const active = currentWallpaper?.type === 'video' && videoEngine?.isRunning;
  const avCfg = store.settings.audioViz || {};
  const avActive = !!(widgetsHost && widgetsHost.parts.has('aviz')) && avCfg.pauseOnOccult !== false;

  // 一次轮询内懒算复用：壁纸与动效共用同一份检测结果，不重复枚举窗口
  let fsCache = null, maxCache = null;
  const isFs = () => (fsCache === null ? (fsCache = desktop.isFullscreenApp()) : fsCache);
  const isMax = () => (maxCache === null ? (maxCache = desktop.isAnyWindowMaximized()) : maxCache);

  let fs = false, bat = false, max = false, avz = false;
  if (active) {
    if (perf.fullscreenPause !== false) fs = isFs();
    if (perf.maximizedPause === true) max = isMax();
    if (perf.batteryPause !== false) {
      try { bat = powerMonitor.isOnBatteryPower(); } catch (_) {}
    }
  }
  if (avActive) avz = isFs() || isMax();
  const avChanged = avz !== !!widgetsHost?.avizPerfPaused;
  if (avChanged && widgetsHost) widgetsHost.setAvizPerfPause(avz);

  const changed = fs !== fsPaused || bat !== batteryPaused || max !== maximizedPaused;
  fsPaused = fs;
  batteryPaused = bat;
  maximizedPaused = max;
  if (changed || avChanged) {
    syncMpvPause();
    const reasons = [];
    if (fs) reasons.push('全屏应用');
    if (max) reasons.push('窗口最大化');
    if (bat) reasons.push('电池供电');
    if (reasons.length || avz) {
      const what = [];
      if (reasons.length) what.push('视频壁纸');
      if (avz) what.push('音律动效');
      console.log(`[perf] 检测到${reasons.join('/') || '遮挡窗口'}，已暂停${what.join('与')}`);
    } else {
      console.log('[perf] 性能暂停已解除，恢复视频壁纸');
    }
  }
}

function setupPerformanceWatch() {
  setInterval(updatePerfFlags, 3000);
  // 电源切换即时响应（插电/拔出不用等轮询）
  try {
    powerMonitor.on('power-source-changed', updatePerfFlags);
  } catch (_) {}
  // 睡眠唤醒：显示器功耗切换/睡眠常导致 GPU 硬解设备失效、窗口层级被重置，
  // 唤醒后主动校正挂载层级、提升 mpv 渲染层并对齐暂停状态；
  // 若 mpv 已被唤醒事件卡死，由 mpv 播放健康检查自动重启恢复。
  try {
    powerMonitor.on('resume', () => {
      console.log('[power] 系统从睡眠唤醒，校正壁纸渲染状态');
      setTimeout(() => {
        if (wallpaperHwnd) {
          desktop.ensureAttached(wallpaperHwnd);
          desktop.fillDesktop(wallpaperHwnd);
        }
        raiseMpvWindow();
        syncMpvPause();
        updatePerfFlags();
      }, 1500);
    });
  } catch (_) {}
}

// ---------- 防挂起：视频壁纸播放期间阻止系统挂起应用 ----------
// 长时间无前台交互时 Windows 可能挂起后台应用/合并其定时器，
// 导致壁纸引擎看门狗停摆、mpv 参数与暂停同步失效。
let powerSaveId = null;
function updatePowerSaveBlocker() {
  const need = currentWallpaper?.type === 'video';
  if (need && powerSaveId === null) {
    try { powerSaveId = powerSaveBlocker.start('prevent-app-suspension'); } catch (_) {}
  } else if (!need && powerSaveId !== null) {
    try { powerSaveBlocker.stop(powerSaveId); } catch (_) {}
    powerSaveId = null;
  }
}

// ---------- 全局快捷键：暂停/恢复壁纸 ----------
const HOTKEY_TOGGLE = 'Control+Alt+W';

/**
 * 注册/注销开机自启（登录项）。
 * 关键修复：开发模式下 process.execPath 是 electron.exe，不带应用目录参数的
 * 登录项重启后只会启动一个空白 Electron —— 必须把项目路径作为参数写入；
 * 打包后 execPath 即应用 exe，无需参数。启动时也会对已开启的自启做一次
 * 重注册自愈（修复历史版本写坏的登录项）。
 */
function applyAutoStartSetting(on) {
  try {
    app.setLoginItemSettings({
      openAtLogin: !!on,
      path: process.execPath,
      args: app.isPackaged ? [] : [path.resolve(app.getAppPath())],
    });
    console.log(`[autostart] 开机自启${on ? '已注册' : '已注销'} (${app.isPackaged ? 'packaged' : 'dev: ' + path.resolve(app.getAppPath())})`);
  } catch (e) {
    console.warn('[autostart] 注册失败:', e.message);
  }
  removeLegacyAutoStartEntries();
}

/**
 * 清理历史版本写错值名的开机自启残留项。
 * Electron 在 Windows 上以 AppUserModelId 作为 HKCU Run 的值名：main.js 早期
 * 版本未设自定义 AUMID，历史登录项可能叫 "electron.app.壁纸工坊"；而
 * setLoginItemSettings 只管理当前值名 —— 残留项会导致「已关闭自启仍开机自启」
 * 和「卸载后仍开机自启」（卸载器 installer.nsh 侧另有同类清理，这里兜住不卸载
 * 场景：升级换代、用户关闭开关）。按"值名属于历史变体 且 数据指向本应用 exe"
 * 双条件删除，保证绝不误伤其他应用或本应用现役项（当前值名显式排除）。
 */
function removeLegacyAutoStartEntries() {
  if (process.platform !== 'win32') return;
  try {
    const { execFile } = require('child_process');
    const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
    const LEGACY_NAMES = ['壁纸工坊', 'wallpaper-studio', 'electron.app.壁纸工坊', 'electron.app.Electron', 'com.alinyu.wallpaperstudio'];
    const currentName = (typeof app.getAppUserModelId === 'function' ? app.getAppUserModelId() : '') || '';
    const exePath = process.execPath.toLowerCase();
    execFile('reg', ['query', RUN_KEY], { windowsHide: true }, (err, stdout) => {
      if (err || !stdout) return;
      for (const line of String(stdout).split(/\r?\n/)) {
        const m = line.match(/^\s*(.+?)\s+REG_(?:SZ|EXPAND_SZ)\s+(.*)$/);
        if (!m) continue;
        const name = m[1].trim();
        if (!LEGACY_NAMES.includes(name) || name === currentName) continue;
        if (!m[2].toLowerCase().includes(exePath)) continue;
        execFile('reg', ['delete', RUN_KEY, '/v', name, '/f'], { windowsHide: true }, () => {});
        console.log(`[autostart] 已清理历史残留自启项: ${name}`);
      }
    });
  } catch (e) {
    console.warn('[autostart] 清理历史残留自启项失败:', e.message);
  }
}

function applyHotkeySetting() {
  try {
    globalShortcut.unregister(HOTKEY_TOGGLE);
    if (store.settings.hotkeyPause !== false) {
      globalShortcut.register(HOTKEY_TOGGLE, () => setWallpaperPaused(!globalPaused));
      console.log('[hotkey] 全局快捷键已注册:', HOTKEY_TOGGLE);
    }
  } catch (e) {
    console.warn('[hotkey] 注册失败:', e.message);
  }
}

/** 暂停/恢复视频播放（用户手动，仅当前壁纸参数） */
function setVideoPaused(paused) {
  updateParams({ paused });
}

// ---------- 全局暂停（视频冻结 + 轮换停止） ----------
function setWallpaperPaused(paused) {
  globalPaused = !!paused;
  // 暂停是运行态，不写入配置（见 app.whenReady 中的启动重置）
  if (globalPaused) {
    if (rotationTimer) { clearTimeout(rotationTimer); rotationTimer = null; }
    if (rotationPreheatTimer) { clearTimeout(rotationPreheatTimer); rotationPreheatTimer = null; }
    console.log('[engine] 壁纸已全局暂停');
  } else {
    setupRotation();
    console.log('[engine] 壁纸已恢复');
  }
  syncMpvPause();
  notifyMain('wallpaper:paused-changed', globalPaused);
  if (trayRebuild) trayRebuild();
}

// ---------- 定时轮换 ----------
/** 当前轮换候选列表（按 scope 过滤） */
function getRotationList() {
  const rot = store.settings.rotation || {};
  if (rot.scope === 'favorite') return store.wallpapers.filter(w => w.favorite);
  if (rot.scope === 'custom') {
    return (rot.list || []).map(id => store.wallpapers.find(w => w.id === id)).filter(Boolean);
  }
  return store.wallpapers;
}

/** 挑选下一张轮换壁纸（随机或顺序） */
function pickNextWallpaper() {
  const rot = store.settings.rotation || {};
  const list = getRotationList();
  if (list.length < 2) return null;
  const curId = currentWallpaper?.id;
  if (rot.order === 'sequential') {
    let idx = list.findIndex(w => w.id === curId);
    idx = (idx + 1) % list.length;
    if (list[idx].id === curId) return null; // 列表只有一张
    return list[idx];
  }
  const pool = list.filter(w => w.id !== curId);
  if (!pool.length) return null;
  return pool[Math.floor(Math.random() * pool.length)];
}

function setupRotation() {
  if (rotationTimer) { clearTimeout(rotationTimer); rotationTimer = null; }
  if (rotationPreheatTimer) { clearTimeout(rotationPreheatTimer); rotationPreheatTimer = null; }
  const rot = store.settings.rotation;
  if (!rot || !rot.enabled || globalPaused) return;
  const ms = Math.max(1, rot.intervalMin) * 60 * 1000;
  const PREHEAT_MS = 3000;
  const arm = (delay) => {
    rotationTimer = setTimeout(() => {
      rotationTimer = null;
      // 提前 3s 选定下一张并预热：到点时解码器/子窗口已就绪，直接开始溶解，
      // 消除旧实现「到点才冷启动 mpv → 停顿数秒再突然切换」的突兀感
      const next = pickNextWallpaper();
      if (next && videoEngine && wallpaperHwnd) {
        try { videoEngine.preheat(next.path, wallpaperHwnd, next.params || {}); } catch (_) {}
      }
      rotationPreheatTimer = setTimeout(() => {
        rotationPreheatTimer = null;
        if (next) applyWallpaper(next, next.params, { transition: true });
        arm(ms);
      }, PREHEAT_MS);
    }, delay);
  };
  arm(ms);
  console.log(`[rotation] 定时轮换已开启，间隔 ${rot.intervalMin} 分钟，范围 ${rot.scope}，${rot.order === 'sequential' ? '顺序' : '随机'}（含 3s 预热）`);
}

/** 手动切换到下一张（托盘/主界面按钮） */
function rotationNext() {
  const next = pickNextWallpaper();
  if (next) {
    applyWallpaper(next, next.params, { transition: true });
    return { ok: true, name: next.name };
  }
  return { ok: false, error: '轮换列表不足两张壁纸' };
}

// ---------- 主窗口 ----------
function createMainWindow() {
  const bounds = store.settings.lastWindowBounds;
  mainWindow = new BrowserWindow({
    width: bounds?.width || 1180,
    height: bounds?.height || 760,
    x: bounds?.x, y: bounds?.y,
    minWidth: 940, minHeight: 620,
    frame: false,
    show: false,
    backgroundColor: '#0d0f14',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload-main.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());
  // 打开客户端（含从托盘重新显示）→ 静默检查更新；后台驻留（隐藏）不检查
  mainWindow.on('show', () => { scheduleAutoUpdateCheck(); notifyMain('win:shown', true); });
  mainWindow.on('close', (e) => {
    // 点关闭 = 隐藏到托盘，真正退出走托盘菜单
    if (!isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
  const saveBounds = () => {
    if (!mainWindow.isMinimized() && !mainWindow.isMaximized()) {
      store.updateSettings({ lastWindowBounds: mainWindow.getBounds() });
    }
  };
  mainWindow.on('resize', saveBounds);
  mainWindow.on('move', saveBounds);

  // 卡顿/黑屏观测：渲染进程崩溃会留下全黑或白屏，主线程卡死会触发 unresponsive
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    console.error(`[crash] 主窗口渲染进程退出: reason=${details.reason} exitCode=${details.exitCode}`);
    if (!isQuitting && !mainWindow.isDestroyed()) {
      // 重载后的页面透视状态是全新的（自认为已不透明），不先复位就永久卡在透明态
      try { mainWindow.setOpacity(1); } catch (_) {}
      try { mainWindow.webContents.reload(); } catch (_) {}
    }
  });
  mainWindow.on('unresponsive', () => console.error('[crash] 主窗口无响应（主线程卡死）'));
  mainWindow.on('responsive', () => console.log('[crash] 主窗口恢复响应'));

  if (process.argv.includes('--dev')) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }
}

function notifyMain(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

// ---------- 客户端窗口键盘焦点守卫 ----------
// 背景（本机多次实测 + 历史版本确认过的根因）：视频壁纸在「循环交界」交替渲染槽
// （杀旧 mpv / 新槽接替）等时刻，Windows 会把前台「重新分配」给本应用的其它窗口
// （壁纸窗 / 转盘 / 收纳区 / 组件窗）。此后客户端窗口虽然照常能点、输入框也能显示
// 焦点态（:focus-within 仍然成立），但键击与输入法候选窗都派发给了那个窗口 ——
// 表现为「点了搜索栏 / 看板输入框就打不了字、刚打字就被取消」。
// 处理：客户端失焦后短延时复查，只要前台是被「本应用自己的桌面覆盖层」拿走的
// （前台若是外部程序 = 用户主动切走，尊重不动），立即把前台还给客户端。
// 与桌面看板编辑的焦点守卫（widgets-host）是同一套思路，这里补上客户端这一侧。
let mainFocusGuardTimer = null;
let mainFocusReclaims = 0;   // 诊断：主窗被本应用覆盖层抢走前台后抢回的次数（/state 暴露）

/** 本应用全部「桌面覆盖层」窗口的 HWND（这些窗口不承载用户输入） */
function ownOverlayHwnds() {
  const out = new Set();
  if (wallpaperHwnd) out.add(wallpaperHwnd);
  for (const host of [launcherHost, fileboxHost]) {
    const w = host && host.win;
    if (w && !w.isDestroyed()) {
      try { out.add(Number(w.getNativeWindowHandle().readBigInt64LE(0))); } catch (_) {}
    }
  }
  // 收纳夹搜索框编辑期间（窗口临时激活）不视作「该被抢回前台的覆盖层」
  if (folderHost && folderHost.win && !folderHost.win.isDestroyed() && !folderHost.editingFocus) {
    try { out.add(Number(folderHost.win.getNativeWindowHandle().readBigInt64LE(0))); } catch (_) {}
  }
  if (widgetsHost) {
    for (const p of widgetsHost.parts.values()) if (p.hwnd) out.add(p.hwnd);
  }
  return out;
}

/** 前台窗口是不是「本应用的客户端界面」（主窗 / 预览窗） */
function isClientUiForeground() {
  try {
    const fg = desktop.getForegroundHwnd();
    if (!fg) return false;
    for (const w of [mainWindow, previewWindow]) {
      if (!w || w.isDestroyed()) continue;
      const h = Number(w.getNativeWindowHandle().readBigInt64LE(0));
      if (h && h === fg) return true;
    }
  } catch (_) {}
  return false;
}

function setupMainWindowFocusGuard() {
  if (!mainWindow) return;
  const reclaim = () => {
    mainFocusGuardTimer = null;
    if (isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
    if (!mainWindow.isVisible() || mainWindow.isMinimized()) return; // 收起/最小化时不需要抢
    if (mainWindow.isFocused()) return;
    const fg = desktop.getForegroundHwnd();
    if (!fg) return;
    if (!ownOverlayHwnds().has(fg)) return; // 前台上不是本应用覆盖层 → 用户主动切走
    let h = 0;
    try { h = Number(mainWindow.getNativeWindowHandle().readBigInt64LE(0)); } catch (_) {}
    if (!h || h === fg) return;
    mainFocusReclaims++;
    console.log(`[focus] 客户端前台被本应用覆盖层抢占（hwnd=${fg}），已抢回`);
    desktop.forceForeground(h);
    try { mainWindow.webContents.focus(); } catch (_) {}
  };
  mainWindow.on('blur', () => {
    if (mainFocusGuardTimer) clearTimeout(mainFocusGuardTimer);
    mainFocusGuardTimer = setTimeout(reclaim, 80);
  });
  mainWindow.on('focus', () => {
    if (mainFocusGuardTimer) { clearTimeout(mainFocusGuardTimer); mainFocusGuardTimer = null; }
    // 客户端获得焦点 = 用户切回客户端：结束桌面覆盖层（看板 / 收纳夹搜索框）的编辑会话
    try { widgetsHost?.exitBoardEditing('客户端窗口获得焦点'); } catch (_) {}
    // 仅在收纳夹处于搜索编辑态时收尾（避免每次主窗聚焦都触碰覆盖层窗口状态）
    try { if (folderHost && folderHost.editingFocus) folderHost.blurEdit(); } catch (_) {}
  });
}

// ---------- 检查更新（静默，无弹窗） ----------
/** 推送更新状态给主界面（文字提示 / 亮点提示由渲染层呈现） */
function pushUpdateStatus(result) {
  if (!result) return;
  notifyMain('update:status', result);
}

/** 主窗口打开时触发：静默检查，失败静默（仅日志），结果只做界面提示 */
async function scheduleAutoUpdateCheck() {
  try {
    const result = await updater.autoCheck(); // 内部限频 10 分钟
    pushUpdateStatus(result);
  } catch (_) { /* 静默：更新检查绝不打扰 */ }
}

// ---------- 托盘 ----------
// 1x1 备用图标（防止 assets/icon.png 不存在时托盘崩溃）
const BLANK_ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
let trayRebuild = null;
function createTray() {
  const iconPath = path.join(__dirname, 'assets', 'icon.png');
  const icon = fs.existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
  tray = new Tray(icon.isEmpty() ? nativeImage.createFromDataURL(BLANK_ICON) : icon);
  tray.setToolTip('壁纸工坊');
  tray.on('double-click', () => { mainWindow.show(); mainWindow.focus(); });

  const rebuild = () => {
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示主界面', click: () => { mainWindow.show(); mainWindow.focus(); } },
      { type: 'separator' },
      {
        label: globalPaused ? '恢复壁纸' : '暂停壁纸',
        enabled: !!currentWallpaper,
        click: () => setWallpaperPaused(!globalPaused),
      },
      {
        label: '下一张壁纸',
        enabled: getRotationList().length >= 2,
        click: () => rotationNext(),
      },
      {
        label: '停止使用壁纸',
        enabled: !!currentWallpaper,
        click: () => stopWallpaper(),
      },
      {
        label: '桌面快捷方式',
        type: 'checkbox',
        checked: !!store.settings.launcher?.enabled,
        click: (mi) => launcherHost?.setEnabled(mi.checked),
      },
      { label: '静音', type: 'checkbox', checked: !!currentParams?.mute, enabled: currentWallpaper?.type === 'video', click: (mi) => updateParams({ mute: mi.checked }) },
      { type: 'separator' },
      { label: '退出', click: () => { isQuitting = true; app.quit(); } },
    ]));
  };
  rebuild();
  trayRebuild = rebuild;
  return { rebuild };
}

// ---------- IPC ----------
function setupIpc() {
  // 获取壁纸库与配置
  ipcMain.handle('store:get', () => ({
    wallpapers: store.wallpapers,
    current: currentWallpaper ? { wallpaper: currentWallpaper, params: currentParams } : null,
    settings: store.settings,
  }));

  // 导入文件（对话框选择：单个 / 框选多个）
  // ★ v1.22.1：Windows 原生对话框不能同时是「文件选择」和「文件夹选择」——
  //   Electron 文档明确说明同时传 openFile + openDirectory 时只会显示文件夹选择器。
  //   旧代码正是这样写的，于是「添加壁纸文件」实际只能选文件夹、选不了单张/多张。
  //   现在拆成两个入口：本接口只选文件（可框选多个），文件夹走 add-folder。
  ipcMain.handle('wallpaper:add-files', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择壁纸文件（可按住 Ctrl / Shift 多选，或框选）',
      properties: ['openFile', 'multiSelections'],
      filters: DIALOG_FILTERS,
    });
    if (res.canceled || !res.filePaths.length) return [];
    return addFiles(res.filePaths);
  });

  // 导入整个文件夹（递归扫描其中的壁纸文件）
  ipcMain.handle('wallpaper:add-folder', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择壁纸文件夹（会递归扫描其中的图片 / 视频 / 网页 / 程序）',
      properties: ['openDirectory', 'multiSelections'],
    });
    if (res.canceled || !res.filePaths.length) return [];
    return addFiles(res.filePaths);
  });

  // 导入文件（拖拽路径：文件、文件夹、多个混合都可以）
  ipcMain.handle('wallpaper:add-paths', (_e, paths) => addFiles(paths));

  // 添加网页壁纸
  ipcMain.handle('wallpaper:add-web', (_e, url) => {
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    const wp = store.addWallpaper({
      id: genId(), name: url.replace(/^https?:\/\//, '').slice(0, 60), type: 'web', url,
      path: url, addedAt: Date.now(), favorite: false, params: {},
    });
    notifyMain('wallpaper:list-changed', store.wallpapers);
    return wp;
  });

  // 应用壁纸（params 可选：渲染层带着当前面板参数一次到位，避免紧跟一次 update-params
  // 触发 mpv 重启打断过渡动画）
  ipcMain.handle('wallpaper:apply', (_e, id, params) => {
    const wp = store.wallpapers.find(w => w.id === id);
    if (!wp) return { ok: false, error: '壁纸不存在' };
    if (wp.type === 'video') {
      const m = findMpv();
      if (m === 'mpv' && !checkMpvInPath()) {
        return { ok: false, error: '未找到 mpv 播放器，请在设置中配置 mpv 路径或将其加入 PATH' };
      }
    }
    applyWallpaper(wp, params || wp.params, { transition: true });
    return { ok: true };
  });

  // 实时调参
  ipcMain.handle('wallpaper:update-params', (_e, patch) => {
    updateParams(patch);
    return { ok: true };
  });

  // 停止使用当前壁纸（恢复系统默认桌面）
  ipcMain.handle('wallpaper:stop', () => stopWallpaper());

  // 移除壁纸
  ipcMain.handle('wallpaper:remove', (_e, id) => {
    if (currentWallpaper && currentWallpaper.id === id) {
      stopWallpaper();
    }
    store.removeWallpaper(id);
    notifyMain('wallpaper:list-changed', store.wallpapers);
    return { ok: true };
  });

  // 收藏
  ipcMain.handle('wallpaper:favorite', (_e, id, val) => {
    store.updateWallpaper(id, { favorite: val });
    notifyMain('wallpaper:list-changed', store.wallpapers);
    return { ok: true };
  });

  // 设置更新
  ipcMain.handle('settings:update', (_e, patch) => applySettingsUpdate(patch));

  // ---------- 桌面组件 / 音律动效 ----------
  // v1.9.0：wallpaper-* IPC（矩形上报/穿透切换/拖动/音量/静音/动效状态）已随
  // 全屏组件窗口一起移入 src/widgets-host.js（多窗口按 sender 归属）。
  // 位置调整模式：主界面按钮 → 覆盖层整窗可拖动 → 松手自动保存并退出。
  ipcMain.handle('widgets:set-adjust', (_e, key, on) => {
    const k = String(key || '');
    if (!k || !/^[a-z]+$/.test(k)) return false;
    return widgetsHost ? widgetsHost.setAdjust(k, !!on) : false;
  });
  ipcMain.handle('audioviz:set-adjust', (_e, on) => (widgetsHost ? widgetsHost.setAdjust('aviz', !!on) : false));
  // 看板城市搜索（Open-Meteo geocoding）；服务未创建时按需懒建（geocode 不需要 start）
  ipcMain.handle('board:geocode', (_e, name) => (ensureWeatherService() ? ensureWeatherService().geocode(name) : []));
  ipcMain.handle('launcher:set-adjust', (_e, on) => (launcherHost ? launcherHost.setAdjust(!!on) : false));
  ipcMain.handle('filebox:set-adjust', (_e, on) => (fileboxHost ? fileboxHost.setAdjust(!!on) : false));

  // v1.8.2 调试端点：对桌面窗口调用 capturePage 并保存到 userData/.workbuddy/，
  // 用于精确诊断组件是否真的渲染到合成层（不依赖 desktopCapturer 外部截图）。
  ipcMain.handle('debug:capture-windows', async () => {
    return await captureDebugScreens();
  });

  // 同时提供 HTTP 控制端点（避免需要启动第二个 Electron 进程触发）
  // 端口可被 WP_DEBUG_PORT 覆盖：本机正式实例常驻时（占着默认 7851），
  // 测试实例改用一个空闲端口，避免 /state、/capture 被常驻实例应答（读到别人的状态）。
  const DEBUG_PORT = Number(process.env.WP_DEBUG_PORT) || 7851;
  try {
    const http = require('http');
    http.createServer(async (req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/capture') {
        const r = await captureDebugScreens();
        res.end(JSON.stringify(r, null, 2));
      } else if (req.url === '/state') {
        // 组件输入状态诊断：inputOn/rects 数/编辑焦点/光标位置与命中；
        // 音律动效另有 hoverOn/hoverLast（鼠标交互位置推送的实况，见 widgets-host._pushAvHover）
        const out = { cursor: desktop.getCursorPos(), avizPerfPaused: !!widgetsHost.avizPerfPaused, parts: {} };
        try {
          let mh = 0;
          if (mainWindow && !mainWindow.isDestroyed()) mh = Number(mainWindow.getNativeWindowHandle().readBigInt64LE(0));
          out.focus = {
            mainHwnd: mh,
            fg: desktop.getForegroundHwnd(),
            mainFocused: !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()),
            mainVisible: !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()),
            reclaims: mainFocusReclaims,
          };
        } catch (_) {}
        try {
          const pd = screen.getPrimaryDisplay();
          out.display = { workArea: pd.workArea, bounds: pd.bounds, scaleFactor: pd.scaleFactor };
        } catch (_) {}
        if (folderHost) {
          out.folder = {
            hwnd: folderHost.hwnd, inputOn: folderHost.inputOn, editingFocus: !!folderHost.editingFocus,
            collapsed: !!folderHost.collapsed, active: !!folderHost.active,
            rect: folderHost.hwnd ? desktop.getWindowRectScreen(folderHost.hwnd) : null,
            rects: folderHost.rects || [],
            hitNow: folderHost.hwnd ? desktop.cursorInRects(folderHost.hwnd, folderHost.rects) : null,
            metricsCalls: folderHost.metricsCalls || 0,
            metricsMoves: folderHost.metricsMoves || 0,
          };
          try {
            const partsH = [];
            if (widgetsHost) for (const p of widgetsHost.parts.values()) if (p && p.hwnd) partsH.push(p.hwnd);
            out.folder.aboveParts = folderHost.hwnd ? partsH.map((h) => desktop.isWindowAbove(folderHost.hwnd, h)) : [];
          } catch (_) {}
        }
        if (launcherHost) {
          out.launcher = {
            hwnd: launcherHost.hwnd, inputOn: launcherHost.inputOn, collapsed: !!launcherHost.collapsed,
            rect: launcherHost.hwnd ? desktop.getWindowRectScreen(launcherHost.hwnd) : null,
            rects: launcherHost.rects || [],
          };
        }
        if (widgetsHost) {
          for (const [k, p] of widgetsHost.parts) {
            out.parts[k] = {
              hwnd: p.hwnd, inputOn: p.inputOn, rects: (p.rects || []).length,
              interacting: p.interacting, editingFocus: !!p.editingFocus,
              rect: p.hwnd ? desktop.getWindowRectScreen(p.hwnd) : null,
              hitNow: p.hwnd ? desktop.cursorInRects(p.hwnd, p.rects) : null,
              firstRects: (p.rects || []).slice(0, 4),
              hoverOn: !!p.hoverOn, hoverLast: p.hoverLast || null,
              hoverCur: p.hoverCur || null, hoverRect: p.hoverRect || null,
              adjusting: !!p.adjusting, dragging: !!p.dragging,
            };
          }
        }
        res.end(JSON.stringify(out, null, 2));
      } else if (process.env.WP_DEBUG === '1' && req.url.startsWith('/engine')) {
        // 视频引擎实况（真机测试用）：文件/是否在跑/IPC 就绪/播放进度/前台句柄
        const eng = videoEngine;
        res.end(JSON.stringify({
          current: currentWallpaper ? { id: currentWallpaper.id, name: currentWallpaper.name, type: currentWallpaper.type } : null,
          file: eng ? eng.file : null,
          running: !!(eng && eng.isRunning),
          ipcReady: !!(eng && eng.front && eng.front.ipcReady),
          timePos: eng && eng.front ? eng.front.lastTimePos : null,
          childHwnd: eng && eng.front ? (eng.front.childHwnd || 0) : 0,
          fading: !!(eng && eng.fading),
          stall: eng ? eng.stallCount : null,
        }, null, 2));
      } else if (process.env.WP_DEBUG === '1' && req.url.startsWith('/settings')) {
        // WP_DEBUG=1 调试端点：模拟客户端 settings:update 全链路（仅本机回环）
        try {
          const u = new URL(req.url, 'http://127.0.0.1');
          const patch = JSON.parse(u.searchParams.get('patch') || '{}');
          res.end(JSON.stringify(applySettingsUpdate(patch)));
        } catch (e) {
          res.end(JSON.stringify({ ok: false, error: e.message }));
        }
      } else if (process.env.WP_DEBUG === '1' && req.url.startsWith('/bandreset')) {
        // WP_DEBUG=1 诊断：桌面带全量重置（销毁全部覆盖层 → 无壁纸状态下重建 → 重挂壁纸）
        const job = async () => {
          widgetsHost.destroyAll();
          if (launcherHost && launcherHost.win) launcherHost.destroy();
          if (fileboxHost && fileboxHost.win) fileboxHost.destroy();
          if (folderHost && folderHost.win) folderHost.destroy();
          await new Promise((r) => setTimeout(r, 250));
          for (const key of widgetsHost._wantParts()) widgetsHost._createPart(key);
          const useFolder = !!(store.settings.folder && store.settings.folder.enabled);
          if (useFolder) {
            folderHost.sync();
          } else {
            if (launcherHost && launcherHost.cfg.enabled && !launcherHost.win) launcherHost.create();
            if (fileboxHost && fileboxHost.cfg.enabled && !fileboxHost.win) fileboxHost.create();
          }
          await Promise.all([...widgetsHost._wantParts()].map((k) => widgetsHost._whenPartShown(k, 6000)));
          await launcherHost.whenSettled(6000);
          await fileboxHost.whenSettled(6000);
          await folderHost.whenSettled(6000);
        };
        resetWallpaperBand(job)
          .then(() => res.end('{"ok":true}'))
          .catch((e) => res.end(JSON.stringify({ ok: false, error: e.message })));
      } else if (process.env.WP_DEBUG === '1' && req.url.startsWith('/adjust')) {
        // WP_DEBUG=1 时提供运行时触发调整模式的测试端点（仅本机回环）
        const u = new URL(req.url, 'http://127.0.0.1');
        const key = u.searchParams.get('key') || '';
        const on = u.searchParams.get('on') === '1';
        let ok = false;
        if (key === 'launcher') ok = launcherHost ? launcherHost.setAdjust(on) : false;
        else if (key === 'filebox') ok = fileboxHost ? fileboxHost.setAdjust(on) : false;
        else if (/^[a-z]+$/.test(key)) ok = widgetsHost ? widgetsHost.setAdjust(key, on) : false;
        res.end(JSON.stringify({ ok }));
      } else {
        res.end('{"ok":true}');
      }
    }).listen(DEBUG_PORT, '127.0.0.1', () => console.log(`[debug] HTTP 控制端点已启用 http://127.0.0.1:${DEBUG_PORT}/capture`));
  } catch (e) { console.warn('[debug] HTTP 端点启动失败:', e.message); }

  async function captureDebugScreens() {
    const fs = require('fs');
    const dir = path.join(app.getPath('userData'), '.workbuddy');
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
    const result = {};
    const parts = widgetsHost ? widgetsHost.captureList() : [];
    for (const [name, win] of [['wallpaper', wallpaperWindow], ...parts, ['launcher', launcherHost?.win], ['filebox', fileboxHost?.win], ['folder', folderHost?.win]]) {
      if (!win || win.isDestroyed()) { result[name] = 'no-window'; continue; }
      try {
        const img = await win.webContents.capturePage();
        const p = path.join(dir, `dbg-${name}.png`);
        fs.writeFileSync(p, img.toPNG());
        result[name] = { file: p, size: img.getSize() };
      } catch (e) {
        result[name] = 'capture-err: ' + e.message;
      }
    }
    return result;
  }

  ipcMain.handle('wallpaper:pause-all', (_e, paused) => {
    setWallpaperPaused(!!paused);
    return { ok: true, paused: globalPaused };
  });
  ipcMain.handle('rotation:next', () => rotationNext());

  // ---------- 壁纸站点跳转 ----------
  ipcMain.handle('shell:open-external', (_e, url) => {
    if (!/^https?:\/\//i.test(url)) return { ok: false, error: '仅支持 http/https 链接' };
    shell.openExternal(url);
    return { ok: true };
  });

  // mpv 路径检测
  ipcMain.handle('mpv:check', () => {
    const bundled = path.join(__dirname, 'assets', 'mpv', 'mpv.exe');
    const hasBundled = fs.existsSync(bundled);
    const inPath = checkMpvInPath();
    return { bundled: hasBundled, inPath, bundledPath: hasBundled ? bundled : null };
  });

  // ---------- 检查更新 ----------
  // 手动检查（设置页按钮）：强制发起并返回结果（渲染层弹功能介绍窗口）
  ipcMain.handle('update:check-now', async () => {
    const result = await updater.autoCheck(true);
    pushUpdateStatus(result);
    return result;
  });
  // 前往发布页（兜底入口：应用内无法下载时使用）
  ipcMain.handle('update:open-download', (_e, url) => {
    updater.openDownloadPage(url);
    return { ok: true };
  });
  // 一键更新：应用内下载最新安装包（带进度）→ 静默安装 → 自动退出
  let updateInstalling = false;
  ipcMain.handle('update:install', async () => {
    if (updateInstalling) return { ok: false, error: '正在下载更新，请稍候' };
    updateInstalling = true;
    notifyMain('update:install-state', { stage: 'downloading' });
    try {
      const res = await updater.downloadLatestInstaller((p) => notifyMain('update:download-progress', p));
      // 先确认安装器已成功安排（失败会抛错 → 界面显示原因，不再「闪退但没装」）
      updater.runInstaller(res.installerPath);
      notifyMain('update:install-state', { stage: 'launching' });
      // 防覆盖安装并发（v1.8.3）：旧实例若仍占用 exe/resources，NSIS /S 覆盖写盘会
      // 半装/混版（安装后首启 JS/DOM 不一致 → “窗口在但点击无响应”）。这里 spawn
      // 后立即同步清理引擎/窗口释放文件锁，300ms 留渲染层画“即将安装”，随后退出；
      // 3s 兜底强制退出，避免 quit 被窗口 close 拦截而残留旧实例。
      // ★ 退出定时器必须在清理之前调度（清理包独立 try/catch）：即便某个
      // stop/destroy 意外抛错，本实例也必然退出，绝不带着已 spawn 的 NSIS 残留。
      isQuitting = true;
      setTimeout(() => {
        try { app.quit(); } catch (_) {}
        setTimeout(() => process.exit(0), 3000).unref();
      }, 300);
      try {
        videoEngine?.stopAll();
        exeWallpaper?.stop();
        launcherHost?.destroy();
        fileboxHost?.destroy();
        folderHost?.destroy();
        widgetsHost?.destroyAll();
      } catch (cleanupErr) {
        console.warn('[update] 退出前清理资源异常（不阻塞退出）:', cleanupErr && cleanupErr.message);
      }
      return { ok: true };
    } catch (e) {
      updateInstalling = false;
      const cancelled = e && (e.message === '已取消' || (e.message || '').includes('cancel'));
      const msg = cancelled ? '已取消下载' : (e.message || '下载失败');
      notifyMain('update:install-state', { stage: 'error', error: msg });
      return { ok: false, error: msg };
    }
  });
  // 取消下载
  ipcMain.handle('update:install-cancel', () => {
    updater.cancelDownload();
    updateInstalling = false;
    return { ok: true };
  });
  // 客户端版本号（关于页动态显示，避免硬编码过期）
  ipcMain.handle('app:get-version', () => app.getVersion());
  // 收纳存储路径（主存储 = 应用根目录收纳文件夹；备用 = 数据目录镜像备份）。
  // 主界面收纳设置页展示文字提示，点击可在资源管理器中打开。
  ipcMain.handle('app:storage-paths', () => {
    const root = getAppRoot(app);
    const mirrorRoot = path.join(app.getPath('userData'), MIRROR_DIRNAME);
    return {
      launcher: {
        primary: path.join(root, LAUNCHER_BOX_DIRNAME),
        mirror: path.join(mirrorRoot, LAUNCHER_BOX_DIRNAME),
      },
      filebox: {
        primary: path.join(root, FILEBOX_BOX_DIRNAME),
        mirror: path.join(mirrorRoot, FILEBOX_BOX_DIRNAME),
      },
    };
  });
  // 硬件加速等「app ready 前才生效」的设置改完后，客户端点「立即重启」走这里。
  // ★ 必须先 flushSync：updateSettings 是 250ms 防抖异步落盘，relaunch 会把它丢掉
  ipcMain.handle('app:relaunch', () => {
    try { store?.flushSync(); } catch (_) {}
    app.relaunch();
    app.exit(0);
    return true;
  });

  // 显示器信息（预览比例用）
  ipcMain.handle('system:get-displays', () => {
    const primary = screen.getPrimaryDisplay();
    const all = screen.getAllDisplays().map(d => ({
      id: d.id,
      label: d.label,
      isPrimary: d.id === primary.id,
      bounds: d.bounds,
      scaleFactor: d.scaleFactor,
      physical: {
        width: Math.round(d.bounds.width * d.scaleFactor),
        height: Math.round(d.bounds.height * d.scaleFactor),
      },
    }));
    return { primary: all.find(d => d.isPrimary) || all[0], all };
  });

  // 锁屏壁纸
  ipcMain.handle('lockscreen:set', async (_e, imagePath) => lockscreen.setLockScreen(imagePath));
  ipcMain.handle('lockscreen:reset', async () => lockscreen.resetLockScreen());
  ipcMain.handle('lockscreen:get', async () => lockscreen.getLockScreen());

  // ---------- 预览弹出窗口 ----------
  ipcMain.handle('preview:open', () => {
    if (previewWindow && !previewWindow.isDestroyed()) {
      previewWindow.show();
      previewWindow.focus();
      return { ok: true };
    }
    // 按主显示器物理比例确定初始窗口尺寸
    const primary = screen.getPrimaryDisplay();
    const pw = Math.round(primary.bounds.width * primary.scaleFactor);
    const ph = Math.round(primary.bounds.height * primary.scaleFactor);
    const ratio = pw / ph;
    const w = 720;
    const h = Math.round(w / ratio);
    previewWindow = new BrowserWindow({
      width: w,
      height: h,
      minWidth: 320,
      minHeight: 200,
      useContentSize: true,
      title: '壁纸预览',
      backgroundColor: '#05060a',
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, 'preload-preview.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    previewWindow.loadFile(path.join(__dirname, 'renderer', 'preview.html'));
    previewWindow.on('closed', () => { previewWindow = null; });
    // 同主窗：预览窗获得焦点也要收尾桌面看板编辑会话（见 createMainWindow 注释）
    previewWindow.on('focus', () => {
      try { widgetsHost?.exitBoardEditing('预览窗口获得焦点'); } catch (_) {}
      try { folderHost?.blurEdit(); } catch (_) {}
    });
    return { ok: true };
  });

  // 主界面推送预览数据（选中/参数变化时调用）
  ipcMain.handle('preview:sync', (_e, data) => {
    // patch 模式：仅更新参数；完整模式：更换壁纸
    if (data.patch && lastPreviewData) {
      lastPreviewData.params = { ...(lastPreviewData.params || {}), ...data.patch };
    } else if (!data.patch) {
      lastPreviewData = data;
    }
    if (previewWindow && !previewWindow.isDestroyed()) {
      try {
        previewWindow.webContents.send('preview:data', data.patch ? { patch: data.patch } : lastPreviewData);
      } catch (_) {}
    }
    return { ok: true };
  });

  // 预览窗口加载完成后请求数据
  ipcMain.handle('preview:request', () => lastPreviewData);

  ipcMain.on('preview:close', () => {
    if (previewWindow && !previewWindow.isDestroyed()) previewWindow.close();
  });


  // 打开 mpv 下载页（帮助用户）
  ipcMain.handle('mpv:open-download', () => {
    shell.openExternal('https://github.com/shinchiro/mpv-winbuild-cmake/releases');
  });

  // 窗口控制
  ipcMain.on('win:minimize', () => mainWindow?.minimize());
  ipcMain.on('win:maximize', () => {
    if (mainWindow.isMaximized()) mainWindow.unmaximize(); else mainWindow.maximize();
  });
  ipcMain.on('win:close', () => mainWindow.hide());
  // 透视调参对账：谁是调整模式的权威（拖动落位 / 覆盖层销毁都在主进程复位），
  // 渲染层据此重建淡出持有者，任何一次 adjust-state 回传丢失都能自愈。
  ipcMain.handle('win:adjust-states', () => ({
    launcher: !!(launcherHost && launcherHost.adjusting),
    filebox: !!(fileboxHost && fileboxHost.adjusting),
    widgets: widgetsHost ? widgetsHost.adjustingKeys() : [],
  }));
  // 一键结束所有还在进行的桌面调整模式（Esc 恢复窗口时用，否则对账又会按实况淡回去）
  ipcMain.on('win:exit-adjust', () => {
    if (launcherHost && launcherHost.adjusting) launcherHost.setAdjust(false);
    if (fileboxHost && fileboxHost.adjusting) fileboxHost.setAdjust(false);
    if (widgetsHost) for (const k of widgetsHost.adjustingKeys()) widgetsHost.setAdjust(k, false);
  });
  // 透视调参：调参时把主窗整体淡出（Windows 走分层窗口，淡出后仍可正常点击），
  // 停止调参后由渲染层发回 1 恢复不透明。
  ipcMain.on('win:set-opacity', (_e, v) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const o = Number(v);
    if (!Number.isFinite(o)) return;
    try { mainWindow.setOpacity(Math.min(1, Math.max(0.1, o))); } catch (_) {}
  });

  // 打开文件所在位置
  ipcMain.handle('shell:show-in-folder', (_e, p) => shell.showItemInFolder(p));
}

function addFiles(paths) {
  // 展开文件夹 + 去重 + 类型识别；一次入库几十~几百张也只遍历一次现有库，
  // 不再每次 addWallpaper 触发一次全量 find（旧实现是 O(n²)，库一大就卡）
  const files = collectWallpaperFiles(paths);
  const existing = new Set(store.wallpapers.map(w => path.resolve(w.path).toLowerCase()));
  const batch = [];
  for (const p of files) {
    const key = path.resolve(p).toLowerCase();
    if (existing.has(key)) continue;
    existing.add(key);
    const type = detectType(p);
    if (!type) continue;
    batch.push({
      id: genId(),
      name: path.basename(p),
      path: p, type,
      addedAt: Date.now(),
      favorite: false,
      params: {},
    });
  }
  if (batch.length) {
    store.addWallpapers(batch);
    notifyMain('wallpaper:list-changed', store.wallpapers);
  }
  return batch;
}

function checkMpvInPath() {
  try {
    require('child_process').execSync('mpv --version', { windowsHide: true, timeout: 3000, stdio: 'ignore' });
    return true;
  } catch (_) {
    return false;
  }
}

function genId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/**
 * 内置壁纸入库：安装包 assets/builtin-wallpapers 里的视频（随 build.files 分发，
 * asar:false → 开发态与安装态路径一致）。新装用户首次启动（库为空且从未入库过）
 * 直接登记为库项并把第一个设为当前壁纸 —— 下载装完即有可用壁纸，无需自己找视频。
 * 老用户（库非空或已入库过）一律不动，绝不覆盖现有库与当前选择。
 */
function seedBuiltinWallpapers() {
  try {
    if (store.settings.builtinSeeded) return;
    if ((store.wallpapers || []).length) {
      store.updateSettings({ builtinSeeded: true });
      return;
    }
    const dir = path.join(__dirname, 'assets', 'builtin-wallpapers');
    if (!fs.existsSync(dir)) return;
    const exts = ['.mp4', '.webm', '.mkv', '.mov', '.m4v', '.avi'];
    const files = fs.readdirSync(dir)
      .filter((f) => exts.includes(path.extname(f).toLowerCase()))
      .sort()
      .reverse(); // addWallpaper 是 unshift，倒序灌入后库里仍是文件名升序
    if (!files.length) return;
    const now = Date.now();
    let first = null;
    for (let i = files.length - 1; i >= 0; i--) {
      const wp = store.addWallpaper({
        id: genId(),
        name: files[i],
        path: path.join(dir, files[i]),
        type: 'video',
        addedAt: now + i,
        favorite: false,
        params: {},
      });
      if (!wp) continue;
      first = first || wp;
    }
    if (first) store.setCurrent(first.id, {});
    store.updateSettings({ builtinSeeded: true });
    console.log(`[main] 内置壁纸已入库 ${files.length} 个，当前：${first && first.name}`);
  } catch (e) {
    console.warn('[main] 内置壁纸入库失败:', e.message);
  }
}

// ---------- 应用生命周期 ----------
// 单实例锁防护（v1.8.3）：仅主实例注册 whenReady 初始化与生命周期事件。
// 未获锁（第二实例）已在上面 app.quit() —— 若这里仍注册 whenReady，
// 第二实例会重复建窗/建引擎/抢 7851 调试端口（EADDRINUSE uncaught），
// 与更新安装器自动拉起的新实例并发时即“安装后卡死/点击无响应”。
if (gotLock) {
  app.whenReady().then(() => {
    console.log(`[main] 壁纸工坊引擎启动 v${app.getVersion()} (electron ${process.versions.electron})`);
    // 数据自愈（v1.12.0）：还原升级预备份 / 桌面「卸载恢复」文件夹回迁 / 保管目录
    // 孤儿文件恢复 —— 必须在 Store 构造前执行（会写回 config.json）。
    // 摘要在主窗口创建后推给界面提示一次。
    let repairSummary = null;
    try {
      repairSummary = repairUserData(app);
    } catch (err) {
      console.error('[main] 数据自愈调用异常:', err && err.message);
    }
    store = new Store();
    // 收纳夹模式下自愈被关闭的功能区开关（有收纳内容就必须显示对应功能区）
    healFolderZoneEnable();
    seedBuiltinWallpapers();
    // 首帧视频 spawn 前就要拿到档位（hwdec / 帧率上限 / 分辨率天花板 / demuxer 缓存）
    setGlobalPerf(store.settings.performance || {});
    try {
      const gf = app.getGPUFeatureStatus();
      if (gf && gf['2d_canvas'] !== 'enabled') {
        console.warn('[perf] Chromium GPU 特性未启用（软件渲染）:', JSON.stringify(gf));
      }
    } catch (_) {}
    initEngine();
    launcherHost = new LauncherHost(store);
    // 文件收纳区（从转盘拆分的普通文件/文件夹收纳）
    fileboxHost = new FileBoxHost(store);
    // 新收纳方式：一体化收纳夹（委托上面两个宿主做实际收纳，数据完全共用）
    folderHost = new FolderHost(store, launcherHost, fileboxHost);
    // 收纳/恢复/移除后通知主界面刷新快捷方式设置页（payload 为收纳结果时附带提示），
    // 同时让收纳夹刷新（新收纳方式开启时它是桌面上的展示窗口）
    launcherHost.onChanged = (result) => {
      notifyMain('launcher:changed', result || null);
      if (folderHost) folderHost.onSourceChanged();
    };
    fileboxHost.onChanged = (result) => {
      notifyMain('filebox:changed', result || null);
      if (folderHost) folderHost.onSourceChanged();
    };
    folderHost.onChanged = (cfg) => notifyMain('folder:changed', cfg);
    // 桌面组件 + 音律动效宿主（每组件独立小窗口）
    widgetsHost = new WidgetsHost(store, {
      onAvStatus: (s) => notifyMain('audioViz:status', s),
      onVolume: (v) => { if (currentWallpaper) updateParams({ volume: Math.min(100, Math.max(0, Math.round(v))) }); },
      onToggleMute: () => { if (currentWallpaper) updateParams({ mute: !currentParams?.mute }); },
      // 音量组件 = 系统主音量；写完立刻刷新缓存，避免组件被自己的旧值回推「跳回」
      onSysVolume: (v) => {
        const n = Math.min(100, Math.max(0, Math.round(Number(v) || 0)));
        sysCache.volume = n;
        sysVolume.set(n).then((ok) => { if (!ok) pollSysVolume(); });
      },
      onToggleSysMute: () => {
        const next = !sysCache.muted;
        console.log(`[volume] 静音切换: ${sysCache.muted} → ${next}`);
        sysCache.muted = next;
        sysVolume.setMute(next).then((ok) => {
          console.log(`[volume] setMute(${next}) ${ok ? '成功' : '失败，回读同步'}`);
          if (!ok) pollSysVolume();
        });
      },
      onConfigChanged: () => notifyMain('settings:sync', store.settings),
      // 桌面看板编辑：城市搜索与切换后立刻重拉天气
      geocodeCity: (q) => { const svc = ensureWeatherService(); return svc ? svc.geocode(q) : Promise.resolve([]); },
      onWeatherReload: () => { syncWeatherService(); if (weatherService) weatherService.reload(); },
      // 调整模式状态变化 → 主界面按钮复位（拖动落位自动退出时）
      onAdjustState: (key, on) => notifyMain('widgets:adjust-state', { key, on }),
      // 前台窗口是不是「本应用的客户端界面」（主窗/预览窗）。
      // 看板 / 收纳夹搜索框编辑守卫据此判断「用户已切到客户端」——只比对进程 PID 会把同进程的
      // 客户端也当成覆盖层互抢，把键盘输入从客户端抢回桌面覆盖层。
      isOwnUiForeground: isClientUiForeground,
    });
    // 转盘调整模式状态变化 → 主界面按钮复位
    launcherHost.onAdjustState = (on) => notifyMain('launcher:adjust-state', { on });
    // 文件收纳区调整模式状态变化 → 主界面按钮复位
    fileboxHost.onAdjustState = (on) => notifyMain('filebox:adjust-state', { on });
    // 覆盖层创建任务路由到桌面带重置：晚于壁纸挂载创建的覆盖层需随带重建合成
    widgetsHost.hooks.createJob = (job) => resetWallpaperBand(job);
    launcherHost.onCreateJob = (job) => resetWallpaperBand(job);
    fileboxHost.onCreateJob = (job) => resetWallpaperBand(job);
    folderHost.onCreateJob = (job) => resetWallpaperBand(job);
    folderHost.isOwnUiForeground = isClientUiForeground;
    // 收纳夹面板需要显示在音律动效 / 桌面组件等其它覆盖层前面（压在它们之上、普通窗口之下）
    folderHost.getOverlayHwndsBelow = () => {
      const out = [];
      if (widgetsHost) {
        for (const p of widgetsHost.parts.values()) if (p && p.hwnd) out.push(p.hwnd);
      }
      for (const h of [launcherHost, fileboxHost]) if (h && h.hwnd) out.push(h.hwnd);
      return out;
    };
    createWallpaperWindow();
    createMainWindow();
    setupMainWindowFocusGuard();
    setupIpc();
    createTray();

    // 数据自愈有实际动作时推给主界面提示（无动作不打扰）
    if (repairSummary && (repairSummary.backupRestored || repairSummary.desktopRescued || repairSummary.orphansRestored)) {
      notifyMain('repair:done', repairSummary);
    }

    // 开机自启自愈：设置已开启但登录项缺失/损坏（旧版本注册的坏项）时重写一次
    if (store.settings.autoStart) applyAutoStartSetting(true);
    // 历史残留自启项清理：无论自启开关状态都执行 —— 老版本写错值名的残留项
    // 会让「已关闭自启/已卸载」的机器照样开机自启，与当前开关无关
    removeLegacyAutoStartEntries();

    // ---------- 音律动效：系统声音环回捕获授权 ----------
    // 组件覆盖层通过 getDisplayMedia({audio:true}) 捕获 Windows 系统混音（WASAPI
    // loopback）：这里程序化授权（仅允许 widgets.html 发起），视频轨由页面停用，
    // 音频轨送 WebAudio Analyser 做频谱分析 —— 播放任何音乐/视频都会驱动动效。
    try {
      session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
        const url = request.frame?.url || '';
        if (!url.includes('widgets.html')) return callback({}); // v1.8.2: 音律动效在 widgets.html 内发起
        desktopCapturer.getSources({ types: ['screen'] }).then((sources) => {
          callback({ video: sources[0], audio: 'loopback' });
        }).catch(() => callback({}));
      }, { enableLocalEcho: false });
      console.log('[audioViz] 系统音频环回捕获已就绪（loopback）');
    } catch (e) {
      console.warn('[audioViz] 环回捕获初始化失败:', e.message);
    }

    // 暂停是运行态，不跨启动保留：旧版本曾把它持久化进配置，导致
    // “暂停过一次 → 之后每次启动壁纸都是冻结画面”，这里强制恢复播放，
    // 并把历史配置残留的 true 清理回 false（客户端初始 UI 以配置为准）
    globalPaused = false;
    if (store.settings.wallpaperPaused) store.updateSettings({ wallpaperPaused: false });

    setupRotation();
    setupPerformanceWatch();
    setupWallpaperWatch();
    setupOverlayRepaintWatch();
    applyHotkeySetting();

    // 电池状态初始同步（笔记本拔电使用时立即生效）
    updatePerfFlags();

    // 恢复桌面 DIY 组件（配置了则创建组件窗口）
    applyWidgetsConfig();

    // 恢复桌面快捷方式转盘 / 文件收纳区 / 一体化收纳夹（新收纳方式开启时替代前两者）
    const useFolderOnBoot = !!(store.settings.folder && store.settings.folder.enabled);
    launcherHost.suppressed = useFolderOnBoot;
    fileboxHost.suppressed = useFolderOnBoot;
    if (useFolderOnBoot) {
      folderHost.sync();
    } else {
      if (store.settings.launcher?.enabled) launcherHost.create();
      if (store.settings.filebox?.enabled) fileboxHost.create();
    }

    // 启动屏障：壁纸挂载（桌面带建立）前，等全部组件/转盘/收纳区呈现真实内容帧
    // （含 painted 等待，见 widgets-host/launcher/filebox/folder whenSettled）
    overlayBootBarrier = Promise.all([
      widgetsHost.whenSettled(5000),
      launcherHost.whenSettled(5000),
      fileboxHost.whenSettled(5000),
      folderHost.whenSettled(5000),
    ]).then(() => { bootPhase = false; });

    // 监听屏幕分辨率变化，重新铺满（只注册一次）
    screen.on('display-metrics-changed', () => {
      if (wallpaperHwnd && !bandSuspended) desktop.ensureAttached(wallpaperHwnd);
      if (widgetsHost) widgetsHost.onDisplayChange();
      if (exeWallpaper && exeWallpaper.isRunning && exeWallpaper.hwnd) desktop.fillDesktop(exeWallpaper.hwnd);
      launcherHost?.onDisplayChange();
      fileboxHost?.onDisplayChange();
      folderHost?.onDisplayChange();
    });

    // 首次启动：自动导入示例壁纸，开箱即用
    if (store.wallpapers.length === 0) {
      const examplesDir = path.join(__dirname, 'examples');
      if (fs.existsSync(examplesDir)) {
        const files = fs.readdirSync(examplesDir).map(f => path.join(examplesDir, f));
        const added = addFiles(files);
        if (added.length) {
          const first = added.find(w => w.type === 'image') || added[0];
          if (first) store.setCurrent(first.id, first.params);
          console.log(`[engine] 首次启动已导入 ${added.length} 个示例壁纸`);
        }
      }
    }

    // 恢复上次的壁纸：等壁纸窗口页面加载完成，避免渲染指令丢失
    const restore = () => {
      const cur = store.current;
      if (cur) {
        const wp = store.wallpapers.find(w => w.id === cur.id);
        if (wp) applyWallpaper(wp, cur.params);
      }
    };
    if (wallpaperWindow.webContents.isLoading()) {
      wallpaperWindow.webContents.once('did-finish-load', restore);
    } else {
      restore();
    }
  });

  app.on('before-quit', () => {
    isQuitting = true;
    store.flushSync(); // 配置改为防抖异步落盘，退出前必须同步兜底一次
  });

  // 子进程崩溃观测：GPU 进程挂掉会让所有窗口先变全黑再恢复，
  // 这正是「切换壁纸/操作时全黑一段时间」最可能的机制，必须有日志可查
  let gpuCrashAt = [];
  app.on('child-process-gone', (_e, details) => {
    console.error(`[crash] 子进程退出: type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`);
    // GPU 崩溃自愈：短时间内反复崩 = 这台机器的 GPU 栈不可靠，自动降级软件渲染。
    // 必须先 flushSync —— updateSettings 是 250ms 防抖异步落盘，relaunch/退出会丢。
    if (details.type !== 'GPU' || !store || BOOT_GPU_ACCEL === false) return;
    const now = Date.now();
    gpuCrashAt = gpuCrashAt.filter((t) => now - t < 300000).concat(now);
    if (gpuCrashAt.length < 2) return;
    gpuCrashAt = [];
    console.error('[perf] GPU 进程 5 分钟内崩溃 2 次，自动关闭硬件加速（重启后生效）');
    store.updateSettings({ performance: { ...store.settings.performance, gpuAccel: false } });
    store.flushSync();
    notifyMain('settings:sync', store.settings);
    notifyMain('perf:restart-required', { gpuAccel: false, auto: true });
  });

  app.on('will-quit', () => {
    // 清理所有子进程、热键、防挂起与定时器
    weatherService?.stop();
    videoEngine?.stopAll();
    exeWallpaper?.stop();
    launcherHost?.destroy();
    fileboxHost?.destroy();
    folderHost?.destroy();
    widgetsHost?.destroyAll();
    jobGuardDispose(); // 关闭孤儿守卫 Job（子进程已在上方清理，此步是兜底）
    if (powerSaveId !== null) {
      try { powerSaveBlocker.stop(powerSaveId); } catch (_) {}
      powerSaveId = null;
    }
    try { globalShortcut.unregisterAll(); } catch (_) {}
    stopStatsCollector();
    // 退出前把缓冲日志补一次（此时同步写一次是必要的，不影响运行期）
    try { flushEngineLog(true); } catch (_) {}
  });

  app.on('window-all-closed', () => {
    // 常驻托盘，不退出
  });
} // if (gotLock) —— 单实例锁失败的第二实例不注册任何初始化/生命周期事件
