import type { DragEvent } from 'react';

/** 下载按钮按住拖到其他应用（访达、飞书、Photoshop…）就是放下这个文件；点一下照常下载。
 *  桌面外壳里交给外壳拖真实文件（所有应用都认）；浏览器里用 Chrome 的 DownloadURL（拖到访达 / 桌面存成文件）。 */

/** 可拖出的下载按钮的提示：点一下下载，按住可以拖进其他应用。 */
export const FILE_DRAG_HINT = '下载，或拖到其他应用';

interface ShellFileDrag {
  startDrag?: (url: string, name: string) => void;
}

function shellDrag(): ShellFileDrag | undefined {
  return (window as unknown as { atelierShell?: ShellFileDrag }).atelierShell;
}

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/svg+xml': 'svg',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a',
};

/** 文件名：去掉系统不允许的字符，补上与类型对应的扩展名。 */
export function dragFileName(title: string, mimeType: string) {
  const base = title.replace(/[\\/:*?"<>|\n\r\t]+/g, ' ').trim().slice(0, 80) || '文件';
  const extension = EXTENSIONS[mimeType] ?? mimeType.split('/')[1]?.replace(/[^a-z0-9]/gi, '');
  return extension && !base.toLowerCase().endsWith(`.${extension}`) ? `${base}.${extension}` : base;
}

/** 给下载链接加上「拖出文件」：url 是站内地址，name 带扩展名。 */
export function fileDragProps(url: string, name: string, mimeType: string) {
  return {
    draggable: true,
    onDragStart: (event: DragEvent<HTMLElement>) => {
      event.stopPropagation();
      const absolute = new URL(url, window.location.href).href;
      const shell = shellDrag();
      if (typeof shell?.startDrag === 'function') {
        event.preventDefault();
        shell.startDrag(absolute, name);
        return;
      }
      event.dataTransfer.effectAllowed = 'copy';
      event.dataTransfer.setData('DownloadURL', `${mimeType}:${name}:${absolute}`);
      event.dataTransfer.setData('text/uri-list', absolute);
    },
  };
}
