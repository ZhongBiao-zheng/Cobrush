import { useCallback, useEffect, useRef } from 'react';

import type { CanvasDocument } from '@/schema/canvas';
import { isImeKeyEvent } from '@/lib/ime';

import { canvasCoveredByModal } from './useCanvasArrangeShortcuts';

export type CanvasLinkDirection = 'upstream' | 'downstream';

/** 连按同一个键多久内算「在候选之间循环」。 */
const CYCLE_WINDOW_MS = 1500;

/** 画布上连线实际画在哪个节点上：收起的结果组成员画到封面，其余就是它自己。 */
export function canvasShownEndpoint(
  nodeId: string,
  collapsedMemberIds: ReadonlySet<string>,
  ownerById: ReadonlyMap<string, string>,
) {
  return collapsedMemberIds.has(nodeId) ? ownerById.get(nodeId) ?? nodeId : nodeId;
}

/** 沿 input 连线的上游（连入它的来源）或下游（它连出的目标）节点，按画布上的视觉顺序（先 y 后 x）排列。
 *  起点按连线的可见端点匹配（选中收起的封面时，成员连出的线也算）；候选返回连线数据上的具体节点，
 *  由跳转决定收起的成员怎么落位。组内首尾落在同一可见节点上的线不算。 */
export function canvasLinkedNodeIds(
  document: CanvasDocument,
  nodeId: string,
  direction: CanvasLinkDirection,
  shown: (nodeId: string) => string = id => id,
): string[] {
  const ids = new Set<string>();
  for (const connection of document.connections) {
    if (connection.role !== 'input') continue;
    const source = shown(connection.source_node_id);
    const target = shown(connection.target_node_id);
    if (source === target) continue;
    if (direction === 'downstream' && source === nodeId) ids.add(connection.target_node_id);
    if (direction === 'upstream' && target === nodeId) ids.add(connection.source_node_id);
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
  /** 连线端点在画布上画在哪个节点（与连线显示同一映射）。 */
  shownNodeId: (nodeId: string) => string;
  /** 跳过去并返回实际选中的节点（收起组可能落到封面）；没跳成返回 null。 */
  jump: (nodeId: string) => string | null;
  /** 这个方向上没有节点。 */
  onDeadEnd: (nodeId: string, direction: CanvasLinkDirection) => void;
  isBlockedTarget: (target: EventTarget | null) => boolean;
}

interface LinkCycle {
  origin: string;
  direction: CanvasLinkDirection;
  /** 上一次跳向的候选（连线数据上的节点）。 */
  candidate: string;
  /** 跳完实际选中的节点。 */
  selected: string;
  at: number;
}

/** [ / ]：沿 input 连线跳到上 / 下游节点。出发节点有多个候选时，1.5 秒内连按同一个键在这些候选之间循环；
 *  换了选区、换了方向、停顿超时或上一个候选已不在候选里，就从当前选中节点重新出发。
 *  返回给 ⌘K 共用的 navigate 与 canNavigate，两者走同一份候选解析。 */
export function useCanvasLinkNavigation(
  options: CanvasLinkNavigationOptions,
  regionRef: React.RefObject<HTMLElement | null>,
) {
  const latest = useRef(options);
  latest.current = options;
  const cycle = useRef<LinkCycle | null>(null);

  /** 这一次按下该跳去哪：{ origin, next } 或 null（没有出发点）；next 为 null 表示这个方向到头了。 */
  const resolve = useCallback((direction: CanvasLinkDirection) => {
    const { getDocument, getOriginNodeId, shownNodeId } = latest.current;
    const document = getDocument();
    const selected = getOriginNodeId();
    if (!document || !selected) return null;
    const previous = cycle.current;
    // 只有出发节点有多个候选时才循环；单个候选时连按沿链一路走下去。
    if (
      previous && previous.direction === direction && previous.selected === selected
      && Date.now() - previous.at < CYCLE_WINDOW_MS
    ) {
      const candidates = canvasLinkedNodeIds(document, previous.origin, direction, shownNodeId);
      const index = candidates.indexOf(previous.candidate);
      if (index >= 0 && candidates.length > 1) {
        return { origin: previous.origin, next: candidates[(index + 1) % candidates.length] };
      }
    }
    const candidates = canvasLinkedNodeIds(document, selected, direction, shownNodeId);
    return { origin: selected, next: candidates[0] ?? null };
  }, []);

  const canNavigate = useCallback((direction: CanvasLinkDirection) => Boolean(resolve(direction)?.next), [resolve]);

  const navigate = useCallback((direction: CanvasLinkDirection) => {
    const step = resolve(direction);
    if (!step) return;
    if (!step.next) {
      cycle.current = null;
      latest.current.onDeadEnd(step.origin, direction);
      return;
    }
    const selected = latest.current.jump(step.next);
    cycle.current = selected
      ? { origin: step.origin, direction, candidate: step.next, selected, at: Date.now() }
      : null;
  }, [resolve]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (isImeKeyEvent(event)) return;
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
