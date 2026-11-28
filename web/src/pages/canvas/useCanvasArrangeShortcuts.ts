import { useEffect, useRef } from 'react';

import { localConnection } from '@/api/connection';

import { canvasArrangeCommandForKey, type CanvasArrangeCommand } from './canvasArrange';

export interface CanvasArrangeShortcutHandlers {
  arrange: (command: CanvasArrangeCommand) => void;
  /** startStep 为真时这一下开启新的撤销步；同一串连按只记一步。 */
  nudge: (dx: number, dy: number, startStep: boolean) => boolean;
  duplicate: () => void;
  zoomIn: () => void;
  zoomOut: () => void;
  zoomToActual: () => void;
  fitAll: () => void;
  fitSelection: () => void;
  /** 事件目标或焦点在输入框、菜单、弹窗里。 */
  isBlockedTarget: (target: EventTarget | null) => boolean;
}

const NUDGE_STEP_IDLE_MS = 500;
const ARROW_DELTAS: Record<string, [number, number]> = {
  ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1],
};
const ZOOM_IN_CODES = new Set(['Equal', 'NumpadAdd']);
const ZOOM_OUT_CODES = new Set(['Minus', 'NumpadSubtract']);

/** 写文档的快捷键（微移、对齐分布、⌘D 等）动作前先问：本页当前持有编辑权吗。
 *  只读租约、断线、连接中都不算；不依赖连接门禁后注册的拦截监听。 */
export function canEditCanvasDocument() {
  const connection = localConnection.getSnapshot();
  return connection.phase === 'ready' && connection.editing;
}

/** 明确失去了编辑权：断线、编辑权在别的页面、或已连上但只读。尚未开始连接（idle）不算，
 *  用于被动写回（视口）这类不该在只读时排自动保存、但也不该在连接建立前被拦的场合。 */
export function canvasEditingLost() {
  const { phase, editing } = localConnection.getSnapshot();
  return phase === 'interrupted' || phase === 'editor_in_use' || (phase === 'ready' && !editing);
}

/** 有模态浮层盖在画布上：带 aria-modal 的对话框，或 Radix 模态把画布所在的树设成了 aria-hidden。 */
function canvasCoveredByModal(region: HTMLElement | null) {
  return Boolean(window.document.querySelector('[aria-modal="true"]') || region?.closest('[aria-hidden="true"]'));
}

/** 方向键只在焦点落在画布本身时微移：节点外壳、节点卡表面（Tab 聚焦后的 article）、选区框、画布区域或页面本体。
 *  节点里的按钮、滑杆、工具条等控件自己用方向键，不抢。 */
function isNudgeTarget(target: EventTarget | null, region: HTMLElement | null) {
  if (!(target instanceof Element) || target === window.document.body || target === region) return true;
  return target.matches('.react-flow__node, article[data-canvas-node-id], .react-flow__nodesselection-rect, .react-flow, .react-flow__renderer, .react-flow__pane');
}

/** 画布的排列与视口快捷键：⌥ 对齐 / 分布、⌃⌥T 整理、方向键微移、⌘D 创建副本、⇧0/1/2 与 ⌘± 缩放。 */
export function useCanvasArrangeShortcuts(
  handlers: CanvasArrangeShortcutHandlers,
  regionRef: React.RefObject<HTMLElement | null>,
) {
  const latest = useRef(handlers);
  latest.current = handlers;
  useEffect(() => {
    let nudging = false;
    let idleTimer: number | null = null;
    const endNudgeStep = () => {
      nudging = false;
      if (idleTimer !== null) window.clearTimeout(idleTimer);
      idleTimer = null;
    };
    const blocked = (event: KeyboardEvent) => (
      latest.current.isBlockedTarget(event.target) || latest.current.isBlockedTarget(window.document.activeElement)
      || canvasCoveredByModal(regionRef.current)
    );

    function onKeyDown(event: KeyboardEvent) {
      if (event.isComposing || event.keyCode === 229) return;
      const current = latest.current;
      const mod = event.metaKey || event.ctrlKey;
      if (blocked(event)) return;
      // 焦点在画布上时 ⌘± 缩放画布、拦掉浏览器的页面缩放；输入框、弹窗里放行给浏览器。
      if (mod && !event.altKey && (ZOOM_IN_CODES.has(event.code) || ZOOM_OUT_CODES.has(event.code))) {
        event.preventDefault();
        if (ZOOM_IN_CODES.has(event.code)) current.zoomIn();
        else current.zoomOut();
        return;
      }
      if (mod && !event.altKey && !event.shiftKey && event.code === 'KeyD') {
        event.preventDefault();
        if (canEditCanvasDocument()) current.duplicate();
        return;
      }
      if (event.shiftKey && !mod && !event.altKey && /^Digit[012]$/.test(event.code)) {
        event.preventDefault();
        if (event.code === 'Digit0') current.zoomToActual();
        else if (event.code === 'Digit1') current.fitAll();
        else current.fitSelection();
        return;
      }
      const command = canvasArrangeCommandForKey(event);
      if (command) {
        event.preventDefault();
        if (canEditCanvasDocument()) current.arrange(command);
        return;
      }
      const delta = ARROW_DELTAS[event.key];
      if (!delta || mod || event.altKey || !isNudgeTarget(event.target, regionRef.current)) return;
      if (!canEditCanvasDocument()) return;
      const step = event.shiftKey ? 10 : 1;
      // 一次长按从按下到松开（keyup / 窗口失焦）只记一步：首次连发的延迟可能超过 500ms，
      // 连发事件（repeat）一律并入当前这一步；500ms 定时器只兜底漏掉的 keyup。
      if (!current.nudge(delta[0] * step, delta[1] * step, !nudging && !event.repeat)) return;
      // 抢在 xyflow 节点自带的方向键移动（5px、不进撤销栈）之前处理掉。
      event.preventDefault();
      event.stopPropagation();
      nudging = true;
      if (idleTimer !== null) window.clearTimeout(idleTimer);
      idleTimer = window.setTimeout(endNudgeStep, NUDGE_STEP_IDLE_MS);
    }
    function onKeyUp(event: KeyboardEvent) {
      if (ARROW_DELTAS[event.key]) endNudgeStep();
    }
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', endNudgeStep);
    return () => {
      endNudgeStep();
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', endNudgeStep);
    };
  }, [regionRef]);
}
