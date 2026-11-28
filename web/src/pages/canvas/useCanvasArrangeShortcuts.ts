import { useEffect, useRef } from 'react';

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

/** 方向键只在焦点落在画布本身时微移：节点外壳、选区框、画布区域或页面本体。
 *  节点里的按钮、滑杆、工具条等控件自己用方向键，不抢。 */
function isNudgeTarget(target: EventTarget | null, region: HTMLElement | null) {
  if (!(target instanceof Element) || target === window.document.body || target === region) return true;
  return target.matches('.react-flow__node, .react-flow__nodesselection-rect, .react-flow, .react-flow__renderer, .react-flow__pane');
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
    );

    function onKeyDown(event: KeyboardEvent) {
      if (event.isComposing || event.keyCode === 229) return;
      const current = latest.current;
      const mod = event.metaKey || event.ctrlKey;
      // ⌘± 在整个画布页都拦：浏览器的页面缩放会把画布连同界面一起放大，没有用处。
      if (mod && !event.altKey && (ZOOM_IN_CODES.has(event.code) || ZOOM_OUT_CODES.has(event.code))) {
        event.preventDefault();
        if (blocked(event)) return;
        if (ZOOM_IN_CODES.has(event.code)) current.zoomIn();
        else current.zoomOut();
        return;
      }
      if (blocked(event)) return;
      if (mod && !event.altKey && !event.shiftKey && event.code === 'KeyD') {
        event.preventDefault();
        current.duplicate();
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
        current.arrange(command);
        return;
      }
      const delta = ARROW_DELTAS[event.key];
      if (!delta || mod || event.altKey || !isNudgeTarget(event.target, regionRef.current)) return;
      const step = event.shiftKey ? 10 : 1;
      if (!current.nudge(delta[0] * step, delta[1] * step, !nudging)) return;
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
