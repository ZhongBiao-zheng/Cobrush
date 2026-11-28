import { useCallback, useEffect, useRef } from 'react';

import type { CanvasDocument } from '@/schema/canvas';

import { canvasCoveredByModal } from './useCanvasArrangeShortcuts';

export type CanvasLinkDirection = 'upstream' | 'downstream';

/** 连按同一个键多久内算「在候选之间循环」。 */
const CYCLE_WINDOW_MS = 1500;

/** 沿 input 连线的上游（连入它的来源）或下游（它连出的目标）节点，按画布上的视觉顺序（先 y 后 x）排列。 */
export function canvasLinkedNodeIds(
  document: CanvasDocument,
  nodeId: string,
  direction: CanvasLinkDirection,
): string[] {
  const ids = new Set<string>();
  for (const connection of document.connections) {
    if (connection.role !== 'input') continue;
    if (direction === 'downstream' && connection.source_node_id === nodeId) ids.add(connection.target_node_id);
    if (direction === 'upstream' && connection.target_node_id === nodeId) ids.add(connection.source_node_id);
  }
  ids.delete(nodeId);
  return document.nodes
    .filter(node => ids.has(node.id))
    .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x)
    .map(node => node.id);
}

/** ] 下游、[ 上游：无修饰键、非连发。 */
function linkDirectionForKey(event: KeyboardEvent): CanvasLinkDirection | null {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return null;
  if (event.code === 'BracketRight' || event.key === ']') return 'downstream';
  if (event.code === 'BracketLeft' || event.key === '[') return 'upstream';
  return null;
}

export interface CanvasLinkNavigationOptions {
  getDocument: () => CanvasDocument | null;
  /** 当前可作为出发点的单个选中节点；多选、未选或不该导航时返回 null。 */
  getOriginNodeId: () => string | null;
  jump: (nodeId: string) => void;
  /** 这个方向上没有节点。 */
  onDeadEnd: (nodeId: string, direction: CanvasLinkDirection) => void;
  isBlockedTarget: (target: EventTarget | null) => boolean;
}

/** [ / ]：沿 input 连线跳到上 / 下游节点。出发节点有多个候选时，1.5 秒内连按同一个键在这些候选之间循环；
 *  换了选区、换了方向或停顿超时就从当前选中节点重新出发。返回给 ⌘K 共用的 navigate 与 canNavigate。 */
export function useCanvasLinkNavigation(
  options: CanvasLinkNavigationOptions,
  regionRef: React.RefObject<HTMLElement | null>,
) {
  const latest = useRef(options);
  latest.current = options;
  const cycle = useRef<{ origin: string; direction: CanvasLinkDirection; index: number; target: string; at: number } | null>(null);

  const canNavigate = useCallback((direction: CanvasLinkDirection) => {
    const document = latest.current.getDocument();
    const origin = latest.current.getOriginNodeId();
    return Boolean(document && origin && canvasLinkedNodeIds(document, origin, direction).length);
  }, []);

  const navigate = useCallback((direction: CanvasLinkDirection) => {
    const { getDocument, getOriginNodeId, jump, onDeadEnd } = latest.current;
    const document = getDocument();
    const selected = getOriginNodeId();
    if (!document || !selected) return;
    const now = Date.now();
    const previous = cycle.current;
    // 只有出发节点有多个候选时才循环；单个候选时连按沿链一路走下去。
    if (previous && previous.direction === direction && previous.target === selected && now - previous.at < CYCLE_WINDOW_MS) {
      const candidates = canvasLinkedNodeIds(document, previous.origin, direction);
      if (candidates.length > 1) {
        const index = (previous.index + 1) % candidates.length;
        cycle.current = { ...previous, index, target: candidates[index], at: now };
        jump(candidates[index]);
        return;
      }
    }
    const candidates = canvasLinkedNodeIds(document, selected, direction);
    if (!candidates.length) {
      cycle.current = null;
      onDeadEnd(selected, direction);
      return;
    }
    cycle.current = { origin: selected, direction, index: 0, target: candidates[0], at: now };
    jump(candidates[0]);
  }, []);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.isComposing || event.keyCode === 229) return;
      const direction = linkDirectionForKey(event);
      if (!direction) return;
      const { isBlockedTarget, getOriginNodeId } = latest.current;
      if (isBlockedTarget(event.target) || isBlockedTarget(window.document.activeElement)) return;
      if (canvasCoveredByModal(regionRef.current) || !getOriginNodeId()) return;
      event.preventDefault();
      if (!event.repeat) navigate(direction);
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [navigate, regionRef]);

  return { navigate, canNavigate };
}
