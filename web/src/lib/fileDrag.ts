import type { DragEvent, PointerEvent } from 'react';

/** 下载按钮按住拖到其他应用（访达、飞书、Photoshop…）就是放下这个文件；点一下照常下载。
 *  桌面外壳里：页面自己取文件（本机服务只认同源页面的请求），把内容交给外壳写成临时文件再拖真实文件；
 *  浏览器里用 Chrome 的 DownloadURL（拖到访达 / 桌面存成文件）。 */

/** 可拖出的下载按钮的提示：点一下下载，按住可以拖进其他应用。 */
export const FILE_DRAG_HINT = '下载，或拖到其他应用';

interface ShellFileDrag {
  startDrag?: (file: { name: string; type: string; data: ArrayBuffer }) => void;
}

function shellDrag(): ShellFileDrag | undefined {
  return (window as unknown as { atelierShell?: ShellFileDrag }).atelierShell;
}

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/svg+xml': 'svg',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a',
  'audio/aac': 'aac', 'audio/flac': 'flac', 'audio/pcm': 'pcm',
};

/** 文件名：去掉系统不允许的字符，补上与类型对应的扩展名。 */
export function dragFileName(title: string, mimeType: string) {
  const base = title.replace(/[\\/:*?"<>|\n\r\t]+/g, ' ').trim().slice(0, 80) || '文件';
  const extension = (Object.hasOwn(EXTENSIONS, mimeType) ? EXTENSIONS[mimeType] : null)
    ?? mimeType.split('/')[1]?.replace(/[^a-z0-9]/gi, '');
  return extension && !base.toLowerCase().endsWith(`.${extension}`) ? `${base}.${extension}` : base;
}

/** 太大的文件不经页面转交（内容要整块复制给外壳）。 */
const MAX_DRAG_BYTES = 512 * 1024 * 1024;
const MEDIA_TYPE = /^(image|video|audio)\//;

/** 按下时就开始取，拖动开始时多半已经取好；没拖（松手是点击下载）就取消。 */
let prefetch: { url: string; blob: Promise<Blob>; abort: AbortController } | null = null;
/** 拖出进行中（外壳拖动期间网页收不到 dragend）：此时松手不取消预取。 */
let draggingOut = false;

function startPrefetch(url: string) {
  prefetch?.abort.abort();
  const abort = new AbortController();
  const blob = fetch(url, { signal: abort.signal }).then(async response => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const result = await response.blob();
    if (!MEDIA_TYPE.test(result.type) || result.size > MAX_DRAG_BYTES) throw new Error('不能拖出这个文件');
    return result;
  });
  blob.catch(() => undefined);
  prefetch = { url, blob, abort };
  return prefetch;
}

/** 刚拖出去的文件：从下载按钮拖回本页画布时，上传要认出来并跳过（外壳拖的是真实文件，页面看到的是普通外部文件）。 */
let lastDraggedOut: { size: number; type: string; at: number } | null = null;
/** 只认拖出后很快又在本页松手的情况；更晚的、或从别处拖进来的同一文件照常导入。 */
const DRAGGED_OUT_MEMORY_MS = 10_000;

/** 命中一次就忘掉：同一次拖回只跳过一个文件，之后再拖进来照常导入。 */
export function isFileJustDraggedOut(file: File) {
  const hit = Boolean(lastDraggedOut && Date.now() - lastDraggedOut.at < DRAGGED_OUT_MEMORY_MS
    && file.size === lastDraggedOut.size && file.type === lastDraggedOut.type);
  if (hit) lastDraggedOut = null;
  return hit;
}

/** 给下载链接加上「拖出文件」：url 是站内地址，name 带扩展名。 */
export function fileDragProps(url: string, name: string, mimeType: string) {
  return {
    draggable: true,
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (event.button !== 0 || typeof shellDrag()?.startDrag !== 'function') return;
      const started = startPrefetch(url);
      // 松手没拖：是一次点击下载，取消预取。
      window.addEventListener('pointerup', () => {
        window.setTimeout(() => {
          if (prefetch !== started || draggingOut) return;
          started.abort.abort();
          prefetch = null;
        }, 0);
      }, { once: true, capture: true });
    },
    onDragStart: (event: DragEvent<HTMLElement>) => {
      event.stopPropagation();
      const absolute = new URL(url, window.location.href).href;
      const shell = shellDrag();
      if (typeof shell?.startDrag === 'function') {
        event.preventDefault();
        draggingOut = true;
        const current = prefetch?.url === url && !prefetch.abort.signal.aborted ? prefetch : startPrefetch(url);
        void current.blob
          .then(async blob => {
            lastDraggedOut = { size: blob.size, type: blob.type, at: Date.now() };
            shell.startDrag!({ name, type: blob.type, data: await blob.arrayBuffer() });
          })
          .catch(() => undefined)
          .finally(() => {
            draggingOut = false;
            if (prefetch === current) prefetch = null;
          });
        return;
      }
      event.dataTransfer.effectAllowed = 'copy';
      event.dataTransfer.setData('DownloadURL', `${mimeType}:${name}:${absolute}`);
      event.dataTransfer.setData('text/uri-list', absolute);
    },
  };
}

