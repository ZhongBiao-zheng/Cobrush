import type { CanvasConnection, CanvasDocument, CanvasNode } from '@/schema/canvas';

/** 节点为什么被锁：自己直接锁定，或继承自所在的锁定分组 / 锁定结果组封面。 */
export type CanvasLockOrigin =
  | { kind: 'direct' }
  | { kind: 'group' | 'stack'; containerId: string };

function lockMembers(node: CanvasNode): { kind: 'group' | 'stack'; ids: readonly string[] } | null {
  if (node.type === 'group') return { kind: 'group', ids: node.data.member_node_ids };
  if (node.type === 'image' && node.data.result_stack) return { kind: 'stack', ids: node.data.result_stack.member_node_ids };
  return null;
}

/** 有效锁的来源：从直接锁定（与现存节点求交）出发做传递闭包——分组带上成员，结果组封面带上成员。
 *  与服务端 effective_locked_node_ids 同一算法。 */
export function canvasLockOrigins(
  nodes: readonly CanvasNode[],
  directIds: Iterable<string>,
): Map<string, CanvasLockOrigin> {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const origins = new Map<string, CanvasLockOrigin>();
  const queue: string[] = [];
  for (const id of directIds) {
    if (!byId.has(id) || origins.has(id)) continue;
    origins.set(id, { kind: 'direct' });
    queue.push(id);
  }
  for (let index = 0; index < queue.length; index += 1) {
    const container = byId.get(queue[index])!;
    const members = lockMembers(container);
    if (!members) continue;
    for (const id of members.ids) {
      if (!byId.has(id) || origins.has(id)) continue;
      origins.set(id, { kind: members.kind, containerId: container.id });
      queue.push(id);
    }
  }
  return origins;
}

/** 有效锁定的节点：存在、位置、尺寸都不能变。 */
export function canvasEffectiveLockedIds(nodes: readonly CanvasNode[], directIds: Iterable<string>): Set<string> {
  return new Set(canvasLockOrigins(nodes, directIds).keys());
}

/** 继承锁（不是自己锁的）：返回所在容器与提示；直接锁定或未锁定返回 null。 */
export function canvasInheritedLock(origin: CanvasLockOrigin | undefined): { containerId: string; label: string } | null {
  if (!origin || origin.kind === 'direct') return null;
  return { containerId: origin.containerId, label: origin.kind === 'group' ? '所在分组已锁定' : '所在结果组已锁定' };
}

/** 不能移动、缩放的节点：有效锁定的，加上含锁定成员的结果组封面（成员位置绑定封面）。 */
export function canvasImmovableIds(nodes: readonly CanvasNode[], locked: ReadonlySet<string>): Set<string> {
  const immovable = new Set(locked);
  if (!locked.size) return immovable;
  for (const node of nodes) {
    if (node.type === 'image' && node.data.result_stack?.member_node_ids.some(id => locked.has(id))) immovable.add(node.id);
  }
  return immovable;
}

/** 选区的锁定切换：有未锁定的就把它们锁上；全都锁着时解开其中直接锁定的；只剩继承锁时无事可做。 */
export function canvasLockToggle(
  selection: Iterable<string>,
  directIds: ReadonlySet<string>,
  locked: ReadonlySet<string>,
): { action: 'lock' | 'unlock'; ids: string[] } | null {
  const ids = [...selection];
  const unlocked = ids.filter(id => !locked.has(id));
  if (unlocked.length) return { action: 'lock', ids: unlocked };
  const direct = ids.filter(id => directIds.has(id));
  return direct.length ? { action: 'unlock', ids: direct } : null;
}

/** 删除前把有效锁定的节点挑出来：返回能删的 id 与跳过的个数。 */
export function partitionCanvasLockedDeletion(
  ids: Iterable<string>,
  locked: ReadonlySet<string>,
): { deletable: Set<string>; lockedCount: number } {
  const deletable = new Set<string>();
  let lockedCount = 0;
  for (const id of ids) {
    if (locked.has(id)) lockedCount += 1;
    else deletable.add(id);
  }
  return { deletable, lockedCount };
}

export const CANVAS_LOCKED_NOTICE = '已锁定，先解锁';

/** 部分锁定时删除提示的后缀；没跳过返回 null。 */
export function canvasLockedDeletionSuffix(lockedCount: number): string | null {
  return lockedCount ? `${lockedCount} 个锁定节点未删除` : null;
}

function sameSize(left: CanvasNode['size'], right: CanvasNode['size']) {
  if (!left || !right) return left === right || (!left && !right);
  return left.width === right.width && left.height === right.height;
}

function sameIds(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((id, index) => right[index] === id);
}

/** 恢复快照（撤销 / 重做 / 撤销本轮 / 被锁守卫拒绝后重载）时，当前有效锁定的节点保留当前的
 *  存在、位置与尺寸；锁定分组还保留成员表。被重新放回的节点连同它在 current 里的连线一起回来。
 *  含锁定成员的结果组封面（服务端要求它不动）在 target 里仍存在时也保留当前几何；它不存在时不放回，
 *  未锁封面可以单独删除。锁定分组的成员不能同时登记在别的分组里：从未锁分组摘掉冲突成员，
 *  被摘空的未锁分组整个丢弃。kept 只数锁定节点。 */
export function keepCanvasLockedNodes(
  target: CanvasDocument,
  current: CanvasDocument,
  locked: ReadonlySet<string>,
): { document: CanvasDocument; kept: number } {
  if (!locked.size) return { document: target, kept: 0 };
  const frozenCovers = canvasImmovableIds(current.nodes, locked);
  const targetById = new Map(target.nodes.map(node => [node.id, node]));
  const replaced = new Map<string, CanvasNode>();
  const inserted: CanvasNode[] = [];
  let kept = 0;
  for (const node of current.nodes) {
    if (!frozenCovers.has(node.id)) continue;
    const isLocked = locked.has(node.id);
    const before = targetById.get(node.id);
    if (!before) {
      if (!isLocked) continue;
      inserted.push(node);
      kept += 1;
      continue;
    }
    const members = isLocked && node.type === 'group' && before.type === 'group'
      && !sameIds(node.data.member_node_ids, before.data.member_node_ids) ? node.data.member_node_ids : null;
    const moved = before.position.x !== node.position.x || before.position.y !== node.position.y;
    if (!moved && sameSize(before.size, node.size) && !members) continue;
    const restored = { ...before, position: node.position, size: node.size } as CanvasNode;
    replaced.set(node.id, members && restored.type === 'group'
      ? { ...restored, data: { ...restored.data, member_node_ids: [...members] } } : restored);
    if (isLocked) kept += 1;
  }
  let nodes = replaced.size || inserted.length
    ? [...target.nodes.map(node => replaced.get(node.id) ?? node), ...inserted]
    : target.nodes;
  // 锁定分组对成员的归属优先：别的未锁分组里的同一成员摘掉。
  const claimed = new Set(nodes.flatMap(node => node.type === 'group' && locked.has(node.id) ? node.data.member_node_ids : []));
  const dropped = new Set<string>();
  if (nodes.some(node => node.type === 'group' && !locked.has(node.id) && node.data.member_node_ids.some(id => claimed.has(id)))) {
    nodes = nodes.flatMap<CanvasNode>(node => {
      if (node.type !== 'group' || locked.has(node.id) || !node.data.member_node_ids.some(id => claimed.has(id))) return [node];
      const members = node.data.member_node_ids.filter(id => !claimed.has(id));
      if (!members.length) {
        dropped.add(node.id);
        return [];
      }
      return [{ ...node, data: { ...node.data, member_node_ids: members } }];
    });
  }
  if (nodes === target.nodes) return { document: target, kept: 0 };
  const nodeIds = new Set(nodes.map(node => node.id));
  const insertedIds = new Set(inserted.map(node => node.id));
  const connectionIds = new Set(target.connections.map(edge => edge.id));
  const restoredConnections: CanvasConnection[] = current.connections.filter(edge => (
    !connectionIds.has(edge.id)
    && (insertedIds.has(edge.source_node_id) || insertedIds.has(edge.target_node_id))
    && nodeIds.has(edge.source_node_id) && nodeIds.has(edge.target_node_id)
  ));
  const connections = [...target.connections, ...restoredConnections]
    .filter(edge => !dropped.has(edge.source_node_id) && !dropped.has(edge.target_node_id));
  return {
    document: {
      ...target,
      nodes,
      connections: restoredConnections.length || dropped.size ? connections : target.connections,
    },
    kept,
  };
}

export function canvasKeptLockedNotice(kept: number): string {
  return `已保留 ${kept} 个锁定节点`;
}

/** 节点卡上的锁：frozen = 不能拖动、缩放；badge = 标题旁的锁图标（直接锁定可点击解锁，继承锁只定位容器）。 */
export interface CanvasNodeLockView {
  frozen: boolean;
  badge: null | { kind: 'direct' } | { kind: 'inherited'; containerId: string; label: string };
}

/** 节点的锁视图与缓存键；没有锁返回 null。 */
export function canvasNodeLockView(
  origin: CanvasLockOrigin | undefined,
  frozen: boolean,
): { key: string; view: CanvasNodeLockView } | null {
  if (!origin && !frozen) return null;
  const inherited = canvasInheritedLock(origin);
  const badge: CanvasNodeLockView['badge'] = inherited ? { kind: 'inherited', ...inherited }
    : origin ? { kind: 'direct' } : null;
  return { key: `${frozen ? 1 : 0}:${origin?.kind ?? ''}:${inherited?.containerId ?? ''}`, view: { frozen, badge } };
}

/** 再次「展开图层」前查：已展开的素材节点与它们的分组里有锁定的，返回这些已展开的节点（用来定位）；
 *  没展开过或都没锁返回空数组。 */
export function canvasLockedLayerViews(
  document: CanvasDocument,
  stackId: string,
  locked: ReadonlySet<string>,
): CanvasNode[] {
  const stack = document.nodes.find(node => node.id === stackId);
  if (stack?.type !== 'layer_stack' || !locked.size) return [];
  const materialIds = new Set([stack.data.base_material_node_id, ...stack.data.layers.map(layer => layer.material_node_id)]
    .filter((id): id is string => Boolean(id)));
  const views = document.nodes.filter(node => materialIds.has(node.id)
    || (node.type === 'group' && node.data.member_node_ids.some(id => materialIds.has(id))));
  return views.some(node => locked.has(node.id)) ? views : [];
}

/** 对有效锁定的结果组封面 / 成员发起生成会换批（替换结果组内容）：前端先拦下。普通锁定节点的重新生成照常。 */
export function canvasLockedResultStackRun(
  nodes: readonly CanvasNode[],
  nodeId: string,
  locked: ReadonlySet<string>,
): boolean {
  if (!locked.has(nodeId)) return false;
  const node = nodes.find(candidate => candidate.id === nodeId);
  if (node?.type !== 'image') return false;
  if (node.data.result_stack) return true;
  return nodes.some(cover => cover.type === 'image' && cover.id !== nodeId
    && Boolean(cover.data.result_stack?.member_node_ids.includes(nodeId)));
}
