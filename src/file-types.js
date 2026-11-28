// file-types.js — 支持的壁纸文件格式与类型识别
const path = require('path');
const fs = require('fs');

// 静态图片（Electron Chromium 直接渲染）
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.bmp', '.webp', '.gif', '.avif', '.ico', '.tiff', '.tif', '.jxl'];
// 动态视频（mpv 播放，支持格式极其丰富）
const VIDEO_EXTS = ['.mp4', '.avi', '.mkv', '.webm', '.flv', '.mov', '.wmv', '.ts', '.m2ts', '.mts', '.m4v',
  '.3gp', '.3g2', '.mpg', '.mpeg', '.vob', '.ogv', '.rm', '.rmvb', '.asf', '.divx', '.f4v', '.mxf', '.dat'];
// 可执行程序（嵌入窗口）
const EXE_EXTS = ['.exe'];
// 网页
const WEB_EXTS = ['.html', '.htm'];

function getExt(filePath) {
  // path.extname 只取最后一段路径名的扩展名；旧的 lastIndexOf('.') 会把
  // 目录里的点也算进去（如 D:\pics.2026\photo → '.2026\\photo'），漏判文件
  return path.extname(String(filePath || '')).toLowerCase();
}

/**
 * 识别壁纸类型
 * @returns {'image'|'video'|'exe'|'web'|null}
 */
function detectType(filePath) {
  const ext = getExt(filePath);
  if (IMAGE_EXTS.includes(ext)) return 'image';
  if (VIDEO_EXTS.includes(ext)) return 'video';
  if (EXE_EXTS.includes(ext)) return 'exe';
  if (WEB_EXTS.includes(ext)) return 'web';
  return null;
}

/** 文件选择对话框的过滤器 */
const DIALOG_FILTERS = [
  { name: '所有支持的壁纸', extensions: [...IMAGE_EXTS, ...VIDEO_EXTS, ...EXE_EXTS, ...WEB_EXTS].map(e => e.slice(1)) },
  { name: '图片', extensions: IMAGE_EXTS.map(e => e.slice(1)) },
  { name: '视频', extensions: VIDEO_EXTS.map(e => e.slice(1)) },
  { name: '程序 (EXE)', extensions: ['exe'] },
  { name: '网页', extensions: ['html', 'htm'] },
];

/**
 * 把用户选中的路径展开成壁纸文件列表：文件夹会递归扫描其中的壁纸文件。
 * 这是「一次性把几十张壁纸加入库」的核心 —— 用户通常拖进来的是整个文件夹，
 * 旧实现只对每个路径 detectType，文件夹一律返回 null，于是一张都加不进去。
 *
 * 防护：跳过隐藏/系统目录与无关大目录，限制递归深度与总数，避免误拖整个
 * 磁盘时卡死主进程。
 * @param {string[]} inputs 文件或文件夹路径
 * @param {{maxFiles?:number, maxDepth?:number}} [opts]
 * @returns {string[]} 可入库的文件绝对路径
 */
function collectWallpaperFiles(inputs, opts = {}) {
  const maxFiles = Math.max(1, Number(opts.maxFiles) || 10000);
  const maxDepth = Math.max(0, Number(opts.maxDepth) || 12);
  const out = [];
  const seen = new Set();
  const SKIP_DIRS = new Set([
    'node_modules', '.git', '$recycle.bin', 'system volume information',
    'appdata', 'windows', 'programdata', '.workbuddy', '.cache', 'dist', 'build',
  ]);

  const consider = (p) => {
    const key = path.resolve(p).toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    if (detectType(p)) out.push(p);
  };
  const walk = (dir, depth) => {
    if (depth > maxDepth || out.length >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) { return; }
    for (const e of entries) {
      if (out.length >= maxFiles) break;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name.startsWith('.') || SKIP_DIRS.has(e.name.toLowerCase())) continue;
        walk(full, depth + 1);
      } else if (e.isFile()) {
        consider(full);
      }
    }
  };

  for (const p of inputs || []) {
    if (out.length >= maxFiles) break;
    let st;
    try { st = fs.statSync(p); } catch (_) { continue; }
    if (st.isDirectory()) walk(p, 0);
    else if (st.isFile()) consider(p);
  }
  return out;
}

module.exports = { IMAGE_EXTS, VIDEO_EXTS, EXE_EXTS, WEB_EXTS, detectType, DIALOG_FILTERS, collectWallpaperFiles };
