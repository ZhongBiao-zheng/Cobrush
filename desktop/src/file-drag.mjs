// 下载按钮拖到其他应用（docs/contracts/desktop-shell.md「窗口与页面」）：页面自己取回文件内容
// （本机服务只认同源页面的请求，外壳主进程的请求会被拒），交给外壳写进系统临时目录，再拖真实文件。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** 只收媒体（与画布能存的类型一致，canvas_projects.py）；扩展名由外壳按类型定，不用页面给的。 */
const EXTENSIONS = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a',
  'audio/aac': 'aac', 'audio/flac': 'flac', 'audio/pcm': 'pcm',
};
const MAX_BYTES = 512 * 1024 * 1024;
/** 最近拖出的文件留着（接收方可能放下后才去读）；更早的整个目录删掉。 */
const KEPT = 30;

export function dragExtension(type) {
  const key = typeof type === 'string' ? type.toLowerCase() : '';
  return Object.hasOwn(EXTENSIONS, key) ? EXTENSIONS[key] : null;
}

/** 文件名：只留文件名本身，去掉系统不允许的字符与原扩展名，换成类型对应的扩展名。 */
export function dragFileName(name, extension) {
  const base = path.basename(String(name ?? '').replace(/\\/g, '/'))
    .replace(/\.[a-z0-9]{1,5}$/i, '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 120);
  return `${base || 'file'}.${extension}`;
}

export function createFileDrag({ root, log }) {
  const dirs = [];

  /** 写成临时文件：每次拖动一个独立目录，不与正在被读的旧文件同名。 */
  async function write(request) {
    const extension = dragExtension(request?.type);
    const data = request?.data;
    // IPC 送来的可能是 ArrayBuffer，也可能是 Uint8Array 这类视图。
    const bytes = data instanceof ArrayBuffer ? Buffer.from(data)
      : ArrayBuffer.isView(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : null;
    if (!extension) throw new Error(`not media: ${request?.type}`);
    if (!bytes || bytes.length === 0 || bytes.length > MAX_BYTES) throw new Error('bad drag data');
    const dir = path.join(root, crypto.randomUUID());
    await fs.promises.mkdir(dir, { recursive: true });
    const file = path.join(dir, dragFileName(request.name, extension));
    await fs.promises.writeFile(file, bytes);
    dirs.push(dir);
    while (dirs.length > KEPT) {
      fs.promises.rm(dirs.shift(), { recursive: true, force: true })
        .catch((error) => log(`drag cache cleanup: ${error.message}`));
    }
    return file;
  }

  /** 上次运行留下的临时文件：启动时、接收拖动之前同步清掉。 */
  function clear() {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch (error) {
      log(`drag cache clear: ${error.message}`);
    }
  }

  return { write, clear };
}
