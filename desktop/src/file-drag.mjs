// 下载按钮拖到其他应用（docs/contracts/desktop-shell.md「窗口与页面」）：页面只给站内地址和建议文件名，
// 外壳用本窗口的会话（带本机会话 cookie）把文件取到临时目录，再交给系统拖动真实文件。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/** 只拖媒体：类型不对的响应（错误页、JSON）不落盘。 */
const MEDIA_TYPE = /^(image|video|audio)\//;
/** 最近取过的文件留着，同一张图再拖不重新取；更早的连目录一起删。 */
const KEPT = 30;

/** 本机服务同源、`/api/` 下的地址才接；其他一律不做事。 */
export function dragTarget(url, serverOrigin) {
  if (typeof url !== 'string' || !serverOrigin) return null;
  try {
    const parsed = new URL(url);
    return parsed.origin === serverOrigin && parsed.pathname.startsWith('/api/') ? parsed.href : null;
  } catch {
    return null;
  }
}

/** Content-Disposition 里的文件名：优先 RFC 5987 的 filename*，其次 filename。 */
export function headerFileName(disposition) {
  if (!disposition) return '';
  const extended = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(disposition);
  if (extended) {
    try { return decodeURIComponent(extended[1].trim()); } catch { /* fall through */ }
  }
  const plain = /filename\s*=\s*"([^"]*)"|filename\s*=\s*([^;]+)/.exec(disposition);
  return (plain?.[1] ?? plain?.[2] ?? '').trim();
}

/** 只留文件名本身：去掉路径与系统不允许的字符，空了用 fallback。 */
export function safeFileName(name, fallback = 'file') {
  const base = path.basename(String(name ?? '').replace(/\\/g, '/'))
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 120);
  return base || fallback;
}

export function createFileDrag({ root, fetch, log }) {
  const files = new Map();

  async function fetchFile(url, suggested) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!MEDIA_TYPE.test(type)) throw new Error(`not media: ${type || 'unknown'}`);
    const name = safeFileName(headerFileName(response.headers.get('content-disposition')) || suggested);
    const dir = path.join(root, crypto.createHash('sha1').update(url).digest('hex').slice(0, 16));
    await fs.promises.mkdir(dir, { recursive: true });
    const file = path.join(dir, name);
    await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(file));
    return file;
  }

  function forget(url) {
    const pending = files.get(url);
    files.delete(url);
    pending?.then((file) => fs.promises.rm(path.dirname(file), { recursive: true, force: true }), () => undefined)
      .catch((error) => log(`drag cache cleanup: ${error.message}`));
  }

  /** 同一地址只取一次；失败的不留在缓存里，下次重取。 */
  function file(url, suggested) {
    let pending = files.get(url);
    if (!pending) {
      pending = fetchFile(url, suggested);
      files.set(url, pending);
      pending.catch(() => { if (files.get(url) === pending) files.delete(url); });
      while (files.size > KEPT) forget(files.keys().next().value);
    }
    return pending;
  }

  /** 上次运行留下的临时文件：启动时清掉。 */
  function clear() {
    fs.promises.rm(root, { recursive: true, force: true })
      .catch((error) => log(`drag cache clear: ${error.message}`));
  }

  return { file, clear };
}
