import { useEffect, useRef } from 'react';

import type { CanvasContentVersion, CanvasNode } from '@/schema/canvas';

import { canvasCoveredByModal } from './useCanvasArrangeShortcuts';

/** 全屏查看的快捷键（无修饰键）；查看器里再按一次关闭。 */
export const CANVAS_VIEW_KEY = 'f';

/** F 是不是这一次「查看 / 关闭查看」：无修饰键、不在输入法组合期、不是按住连发（按住不放不会开了又关）。 */
export function isCanvasViewKey(event: KeyboardEvent | React.KeyboardEvent) {
  const native = 'nativeEvent' in event ? event.nativeEvent : event;
  if (native.isComposing || native.keyCode === 229 || event.repeat) return false;
  return event.key.toLowerCase() === CANVAS_VIEW_KEY
    && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
}

/** 能全屏查看的节点：有当前内容的图片 / 视频节点。返回要打开的版本 id。 */
export function canvasViewableVersionId(
  node: CanvasNode | undefined,
  versions: Readonly<Record<string, CanvasContentVersion>>,
): string | null {
  if (node?.type !== 'image' && node?.type !== 'video') return null;
  const versionId = node.data.current_version_id;
  const kind = versionId ? versions[versionId]?.kind : undefined;
  return versionId && (kind === 'image' || kind === 'video') ? versionId : null;
}

/** F：选中单个图片 / 视频节点时打开大图查看器（与工具条「查看」同一入口）。
 *  输入框、可编辑区、菜单、弹窗里与有模态盖着画布时不响应。open 返回 false 表示这次没有可查看的节点。 */
export function useCanvasViewShortcut(
  open: () => boolean,
  isBlockedTarget: (target: EventTarget | null) => boolean,
  regionRef: React.RefObject<HTMLElement | null>,
) {
  const latest = useRef({ open, isBlockedTarget });
  latest.current = { open, isBlockedTarget };
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!isCanvasViewKey(event)) return;
      const { open: run, isBlockedTarget: blocked } = latest.current;
      if (blocked(event.target) || blocked(window.document.activeElement)) return;
      if (canvasCoveredByModal(regionRef.current)) return;
      if (run()) event.preventDefault();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [regionRef]);
}
