// 设置 → 存储里外壳负责的部分（docs/contracts/desktop-shell.md）：下载目录记在 Chromium 配置目录
// （`<local data>/game-atelier/desktop/download-dir`），跟着这台电脑走、不跟数据目录走；Windows 卸载
// 删除的是 runtime/，这里保留。
import fs from 'node:fs';
import path from 'node:path';

const FILE = 'download-dir';

/** The folder the user picked, or null (never picked, or the record is not an absolute path). */
export function savedDownloadDir(parent) {
  let text = '';
  try { text = fs.readFileSync(path.join(parent, FILE), 'utf8').trim(); } catch { return null; }
  return text && path.isAbsolute(text) ? text : null;
}

export function saveDownloadDir(parent, dir) {
  fs.mkdirSync(parent, { recursive: true });
  fs.writeFileSync(path.join(parent, FILE), `${path.resolve(dir)}\n`);
}

export function clearDownloadDir(parent) {
  fs.rmSync(path.join(parent, FILE), { force: true });
}

/** A folder downloads can be written to: exists, is a directory, writable. */
export function usableFolder(dir) {
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Where a download goes now: the picked folder while it is usable, else the system's Downloads
 * (an unplugged drive or a deleted folder must not lose the download). `missing` tells the page.
 */
export function downloadTarget(parent, fallback) {
  const saved = savedDownloadDir(parent);
  if (saved && usableFolder(saved)) return { dir: saved, custom: true, missing: false };
  return { dir: fallback, custom: false, missing: Boolean(saved) };
}
