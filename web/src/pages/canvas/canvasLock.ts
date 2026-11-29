import type { CanvasDocument, CanvasNode } from '@/schema/canvas';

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

/** 恢复快照（撤销 / 重做 / 撤销本轮 / 被锁守卫拒绝后重载）时，当前有效锁定的节点保留当前的存在与位置
 *  （契约 v2.1：锁定 = 存在 + 位置不变）。快照里没有的锁定节点把节点本身放回，不补连线、不改它的成员表；
 *  快照里有的只改回位置，其余字段（标题、草稿、成员表、尺寸等）用快照的。含锁定成员的结果组封面在快照里
 *  仍存在时保留当前位置与尺寸（成员位置绑定封面），不存在时不放回——未锁封面可以单独删除。
 *  唯一例外是分组的单一归属（schema 不变式）：见 canvasUniqueGroupMembership。kept 只数锁定节点。 */
export function keepCanvasLockedNodes(
  target: CanvasDocument,
  current: CanvasDocument,
  locked: ReadonlySet<string>,
): { document: CanvasDocument; kept: number } {
  if (!locked.size) return { document: target, kept: 0 };
  const protectedIds = canvasImmovableIds(current.nodes, locked);
  const targetById = new Map(target.nodes.map(node => [node.id, node]));
  const replaced = new Map<string, CanvasNode>();
  const inserted: CanvasNode[] = [];
  let kept = 0;
  for (const node of current.nodes) {
    if (!protectedIds.has(node.id)) continue;
    const isLocked = locked.has(node.id);
    const before = targetById.get(node.id);
    if (!before) {
      if (!isLocked) continue;
      inserted.push(node);
      kept += 1;
      continue;
    }
    const moved = before.position.x !== node.position.x || before.position.y !== node.position.y;
    const resized = !isLocked && !sameSize(before.size, node.size);
    if (!moved && !resized) continue;
    replaced.set(node.id, { ...before, position: node.position, ...(resized ? { size: node.size } : {}) } as CanvasNode);
    if (isLocked) kept += 1;
  }
  if (!replaced.size && !inserted.length) return { document: target, kept: 0 };
  const nodes = canvasUniqueGroupMembership(
    [...target.nodes.map(node => replaced.get(node.id) ?? node), ...inserted], locked);
  return { document: { ...target, nodes }, kept };
}

/** 分组的单一归属（与服务端 schema 同一规则）：一个节点只登记在一个分组里。锁定分组先认领成员，
 *  其余分组按文档顺序认领；后来者摘掉已被认领的成员，分组本身、标题与连线保留（空分组合法）。
 *  没有冲突时原样返回同一个数组。 */
export function canvasUniqueGroupMembership(nodes: CanvasNode[], locked: ReadonlySet<string>): CanvasNode[] {
  const groups = nodes.filter((node): node is Extract<CanvasNode, { type: 'group' }> => node.type === 'group');
  const ordered = [...groups.filter(group => locked.has(group.id)), ...groups.filter(group => !locked.has(group.id))];
  const claimed = new Set<string>();
  const trimmed = new Map<string, string[]>();
  for (const group of ordered) {
    const members = group.data.member_node_ids.filter(id => !claimed.has(id));
    members.forEach(id => claimed.add(id));
    if (members.length !== group.data.member_node_ids.length) trimmed.set(group.id, members);
  }
  if (!trimmed.size) return nodes;
  return nodes.map(node => {
    const members = trimmed.get(node.id);
    return members && node.type === 'group' ? { ...node, data: { ...node.data, member_node_ids: members } } : node;
  });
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

/** 原位换批：图片生成的结果写回这个节点本身（它是图层素材，或还没有内容），而它是有效锁定的结果组封面 / 成员。
 *  与服务端 canvas_runs 的写回目标判断一致；会另建结果节点的生成放行。 */
export function canvasLockedResultStackRun(
  document: CanvasDocument,
  nodeId: string,
  mode: string,
  locked: ReadonlySet<string>,
): boolean {
  if (mode !== 'image' || !locked.has(nodeId)) return false;
  const node = document.nodes.find(candidate => candidate.id === nodeId);
  if (node?.type !== 'image') return false;
  const layerMaterial = document.nodes.some(stack => stack.type === 'layer_stack'
    && (stack.data.base_material_node_id === nodeId || stack.data.layers.some(layer => layer.material_node_id === nodeId)));
  if (!layerMaterial && node.data.current_version_id) return false;
  if (node.data.result_stack) return true;
  return document.nodes.some(cover => cover.type === 'image' && cover.id !== nodeId
    && Boolean(cover.data.result_stack?.member_node_ids.includes(nodeId)));
}
