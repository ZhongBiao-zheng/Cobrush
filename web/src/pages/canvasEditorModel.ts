import { MOTION_DURATION, MOTION_SPLIT_STAGGER } from '@/lib/motion';
import { canvasInputSourceIds, canvasModeAcceptsNodeType, canvasTargetAcceptsSource } from '@/lib/canvasMentions';
import { normalizeImageSizeParams } from '@/lib/imageSizeMode';
import { enabledNodeContribution } from '@/plugin-host/registry';
import { imageControlCaps, MJ_IMAGES_PER_TASK, type ImageControlCaps, type Quality } from '@/lib/imageControlCaps';
import { hasChannelMembers, providerForAlias, routeChannel, routeMemberChoices, selectionImageCaps, storedAlias } from '@/lib/modelRoutes';
import type { Job, JobParams } from '@/schema/jobs';
import { modelModality, type KeyModel, type KeyView } from '@/api/keys';
import { isEvolinkMidjourney } from '@/lib/modelFamily';
import { evolinkImageSpec } from '@/lib/imageSizeCatalog';
import { audioCapsOf, audioProtocolOf, musicDraftParams, normalizeSpeechParams } from '@/lib/audioCaps';
import type {
  CanvasContentNode,
  CanvasCompareSlot,
  CanvasConnection,
  CanvasInputConnection,
  CanvasVideoFrameSlot,
  CanvasContentVersion,
  CanvasGenerationDefault,
  CanvasGenerationMode,
  CanvasGenerationSlot,
  CanvasGenerationParamsByMode,
  CanvasGenerationDraft,
  CanvasDocument,
  CanvasMediaVersion,
  CanvasNode,
  CanvasPoint,
  CanvasMediaOperation,
  CanvasImageNode,
  CanvasGroupNode,
  CanvasSize,
} from '@/schema/canvas';
import {
  isHappyWanVideoModel,
  isMagiVideoModel,
  isViduVideoModel,
  klingGeneration,
  nearestDuration,
  videoControlCaps,
  type VideoControlCaps,
  type VideoQuality,
  type VideoTask,
} from '@/lib/videoControlCaps';

/** 把轮询回来的 job 列表并进本地列表。
 *
 *  轮询以前是整体赋值。提交 / 重试 / 取消都会先乐观写一条 job 进来做即时回显，而轮询请求发出
 *  到响应落地之间还夹着一次 getCanvasDocument，窗口宽到足以跨过一次提交：整体赋值会把那条刚
 *  提交的 pending job 抹掉，hasRunningJobs 随之为假，轮询 effect 自己卸载，界面就永远停在
 *  旧状态，且没有任何报错。
 *
 *  服务端对它返回的每一条都是权威的，所以本地同 id 的一律被覆盖；只有服务端这次没返回的本地
 *  条目才保留下来。服务端真删掉某条时，下一轮（本地没有并发写入）会走整体赋值，自动收敛。 */
export function acceptCanvasJobs(local: readonly Job[], remote: readonly Job[]): Job[] {
  const remoteIds = new Set(remote.map(job => job.job_id));
  const localOnly = local.filter(job => !remoteIds.has(job.job_id));
  return localOnly.length ? [...remote, ...localOnly] : [...remote];
}

export function upsertCanvasJob(local: readonly Job[], job: Job): Job[] {
  return [...local.filter(item => item.job_id !== job.job_id), job];
}

/** 后端 CanvasSize 是 Field(gt=0, le=4000)。超界的那一次自动保存返回 422，而 422 在界面上被
 *  归到「保存冲突，内容已保留」——用户以为没事，实际之后每一次编辑都不再落盘，且没有恢复路径。
 *  所以尺寸必须在写入本地文档之前就夹住，而不是等服务端拒绝。 */
export const CANVAS_MAX_NODE_SIZE = 4000;

export function clampCanvasNodeSize(size: CanvasSize): CanvasSize {
  const width = Math.min(CANVAS_MAX_NODE_SIZE, Math.max(1, size.width));
  const height = Math.min(CANVAS_MAX_NODE_SIZE, Math.max(1, size.height));
  return width === size.width && height === size.height ? size : { width, height };
}

export interface CanvasPlacementBounds {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export const CANVAS_TEXT_NODE_DEFAULT_SIZE: CanvasSize = { width: 256, height: 144 };
export const CANVAS_DEFAULT_NODE_SIZE: CanvasSize = { width: 320, height: 176 };
const CANVAS_LAYER_STACK_PANEL_WIDTH = 288;
const CANVAS_LAYER_STACK_PREVIEW_WIDTH = 480;
const CANVAS_LAYER_STACK_PREVIEW_MIN_WIDTH = 320;
const CANVAS_LAYER_STACK_PREVIEW_MIN_HEIGHT = 400;
const CANVAS_LAYER_STACK_PREVIEW_MAX_HEIGHT = 640;
export const CANVAS_NODE_PLACEMENT_GAP = 48;
/** 组标题和组工具条画在框外上方（CanvasGroupFrame：h-7 一行加 pb-2），按画布单位预留。 */
export const CANVAS_GROUP_HEADER_SPACE = 40;

function canvasPlacementDirectionRank({ x, y }: { x: number; y: number }) {
  return x > 0 && y === 0 ? 0
    : x === 0 && y > 0 ? 1
      : x < 0 && y === 0 ? 2
        : x === 0 && y < 0 ? 3
          : y > 0 ? 4 : 5;
}

export function sizeLockedToCanvasVersion(
  current: CanvasNode['size'],
  version: Pick<CanvasMediaVersion, 'width' | 'height'>,
) {
  if (!version.width || !version.height) return current ?? CANVAS_DEFAULT_NODE_SIZE;
  const ratio = version.width / version.height;
  if (current && current.width > 0 && current.height > 0 && current.width <= 4000 && current.height <= 4000
    && Math.abs(current.width / ratio - current.height) <= 1) return current;
  let width = Math.min(4000, Math.max(240, current?.width ?? CANVAS_DEFAULT_NODE_SIZE.width));
  let height = width / ratio;
  if (height < 150) {
    height = 150;
    width = height * ratio;
  }
  if (height > 4000) {
    height = 4000;
    width = height * ratio;
  }
  if (width > 4000) {
    width = 4000;
    height = width / ratio;
  }
  return { width: Math.round(width), height: Math.round(height) };
}

/** 图层栈左侧预览随源图比例伸缩，右侧设置区维持固定宽度。
 *
 * 横图优先保留足够的预览宽度，竖图优先保留足够的预览高度；两端都设上限，避免超长图把
 * 新节点撑到远离当前视口。实际像素不会决定画布尺寸，避免一张 8K 图创建出 4000px 节点。 */
export function layerStackSizeForCanvasVersion(
  version: Pick<CanvasMediaVersion, 'width' | 'height'>,
): CanvasSize {
  if (!version.width || !version.height) return { width: 760, height: 480 };
  const ratio = version.width / version.height;
  let previewWidth = CANVAS_LAYER_STACK_PREVIEW_WIDTH;
  let previewHeight = CANVAS_LAYER_STACK_PREVIEW_WIDTH / ratio;
  if (previewHeight > CANVAS_LAYER_STACK_PREVIEW_MAX_HEIGHT) {
    previewHeight = CANVAS_LAYER_STACK_PREVIEW_MAX_HEIGHT;
    previewWidth = Math.max(CANVAS_LAYER_STACK_PREVIEW_MIN_WIDTH, previewHeight * ratio);
  } else {
    previewHeight = Math.max(CANVAS_LAYER_STACK_PREVIEW_MIN_HEIGHT, previewHeight);
  }
  return {
    width: Math.round(previewWidth + CANVAS_LAYER_STACK_PANEL_WIDTH),
    height: Math.round(previewHeight),
  };
}

/** 未提交的图层栈跟随唯一上游图片的当前版本；运行中与已完成节点保持快照不变。 */
export function syncDraftLayerStackSources(document: CanvasDocument): CanvasDocument {
  const nodesById = new Map(document.nodes.map(node => [node.id, node]));
  const sourceNodeIdByStackId = new Map<string, string>();
  for (const connection of document.connections) {
    if (connection.role !== 'input' || connection.slot) continue;
    sourceNodeIdByStackId.set(connection.target_node_id, connection.source_node_id);
  }
  let changed = false;
  const nodes = document.nodes.map(node => {
    if (
      node.type !== 'layer_stack'
      || node.data.base_version_id
      || node.data.active_run_id
    ) return node;
    const sourceNode = nodesById.get(sourceNodeIdByStackId.get(node.id) ?? '');
    if (sourceNode?.type !== 'image' || !sourceNode.data.current_version_id) return node;
    const version = document.content_versions[sourceNode.data.current_version_id];
    if (version?.kind !== 'image' || version.version_id === node.data.source_version_id) return node;
    changed = true;
    return {
      ...node,
      size: layerStackSizeForCanvasVersion(version),
      data: { ...node.data, source_version_id: version.version_id, error: null },
    };
  });
  return changed ? { ...document, nodes } : document;
}

export function canvasNodeRenderedSize(
  node: CanvasNode,
  versions: Readonly<Record<string, CanvasContentVersion>>,
): CanvasSize {
  if (node.type === 'text') return node.size ?? CANVAS_TEXT_NODE_DEFAULT_SIZE;
  if (node.type === 'layer_stack' && !node.size) {
    // PhotoCraft 导入的节点没有显式尺寸，通用卡片的 320px 容不下预览和 288px 图层栏。
    const source = versions[node.data.source_version_id];
    return layerStackSizeForCanvasVersion(source?.kind === 'image' ? source : {});
  }
  if (node.type === 'image_edit') {
    // 编辑节点按输出画框比例显示：扩图 16:9 节点就是 16:9，局部修改与源图同比例。
    const { frame } = node.data.editor_state;
    const source = versions[node.data.source_version_id];
    const target = frame.width > 0 && frame.height > 0 ? frame
      : source?.kind === 'image' ? source : null;
    return target ? sizeLockedToCanvasVersion(node.size, target) : node.size ?? CANVAS_DEFAULT_NODE_SIZE;
  }
  if ((node.type !== 'image' && node.type !== 'video') || node.data.display.free_resize || !node.data.current_version_id) {
    return node.size ?? CANVAS_DEFAULT_NODE_SIZE;
  }
  const version = versions[node.data.current_version_id];
  // 图片与视频都按产物像素比例锁节点比例；视频的宽高由服务端从 mp4 头探出（或按请求比例给名义值）。
  return version?.kind === 'image' || version?.kind === 'video'
    ? sizeLockedToCanvasVersion(node.size, version)
    : node.size ?? CANVAS_DEFAULT_NODE_SIZE;
}

/** 分组的成员关系由空间包含决定，框由画师决定。
 *
 *  两条不对称的判据（飙哥 2026-09-17 定）：
 *  - **移出**无条件：只要成员不再完整落在框里就摘掉，不管是把它拖走了还是把框改小了。
 *  - **移入**只认「这个节点自己刚动过」：拖动分组时成员跟着走，路过的节点没动，不会被一路
 *    吞进来；把框拉大盖住某个节点也不算，得去碰一下那个节点。previous 就是这个「谁动过」
 *    的判据来源，没有 previous（首次加载 / 服务端合并）时只做移出。
 *
 *  成员顺序每次都按画布阅读顺序重排：成员关系已经是空间关系了，顺序再按别的来只会对不上
 *  眼睛看到的。这个顺序就是它当素材包时的参考编号顺序。
 *
 *  有效锁定的分组（locked）成员表不变：不移出成员，也不吞入路过的节点。 */
export function normalizeCanvasGroups(
  document: CanvasDocument,
  previous?: CanvasDocument | null,
  locked?: ReadonlySet<string>,
): CanvasDocument {
  document = syncLayerMaterials(document);
  const versions = document.content_versions;
  const byId = new Map(document.nodes.map(node => [node.id, node]));
  const previousById = new Map((previous?.nodes ?? []).map(node => [node.id, node]));
  const geometryChanged = (node: CanvasNode) => {
    if (!previous) return false;
    const before = previousById.get(node.id);
    if (!before) return true;
    const after = canvasNodeRenderedSize(node, versions);
    const size = canvasNodeRenderedSize(before, previous.content_versions);
    return before.position.x !== node.position.x || before.position.y !== node.position.y
      || size.width !== after.width || size.height !== after.height;
  };
  const contains = (group: CanvasGroupNode, node: CanvasNode) => {
    if (!group.size) return false;
    const { width, height } = canvasNodeRenderedSize(node, versions);
    return node.position.x >= group.position.x
      && node.position.y >= group.position.y
      && node.position.x + width <= group.position.x + group.size.width
      && node.position.y + height <= group.position.y + group.size.height;
  };
  // 一个节点只属于一个分组：先把现有成员占住，再让「刚动过」的节点去认领空位。
  const claimed = new Set(document.nodes.flatMap(node => node.type === 'group'
    ? node.data.member_node_ids : []));
  const memberIds = new Map<string, string[]>();
  for (const group of document.nodes) {
    if (group.type !== 'group') continue;
    if (locked?.has(group.id)) {
      memberIds.set(group.id, [...group.data.member_node_ids]);
      continue;
    }
    const kept = group.data.member_node_ids.filter(id => {
      const member = byId.get(id);
      if (!member || member.type === 'group') return false;
      if (!group.size) return true;  // 没有框（历史数据）时不做几何裁决，保留原成员
      if (contains(group, member)) return true;
      claimed.delete(id);
      return false;
    });
    memberIds.set(group.id, kept);
  }
  for (const group of document.nodes) {
    if (group.type !== 'group' || !group.size || locked?.has(group.id)) continue;
    const kept = memberIds.get(group.id) ?? [];
    for (const node of document.nodes) {
      if (node.type === 'group' || claimed.has(node.id)) continue;
      if (!geometryChanged(node) || !contains(group, node)) continue;
      claimed.add(node.id);
      kept.push(node.id);
    }
    memberIds.set(group.id, kept);
  }
  return { ...document, nodes: document.nodes.map(node => {
    // 锁定分组的成员表连顺序一起原样保留（服务端守卫逐项比对）。
    if (node.type !== 'group' || locked?.has(node.id)) return node;
    const ordered = canvasReadingOrder(
      (memberIds.get(node.id) ?? []).flatMap(id => {
        const member = byId.get(id);
        return member ? [member] : [];
      }),
      versions,
    ).map(member => member.id);
    const same = ordered.length === node.data.member_node_ids.length
      && ordered.every((id, index) => node.data.member_node_ids[index] === id);
    return same ? node : { ...node, data: { ...node.data, member_node_ids: ordered } };
  }) };
}

export function layerMaterialNodeIds(document: CanvasDocument): Set<string> {
  return new Set(document.nodes.flatMap(node => node.type === 'layer_stack'
    ? [node.data.base_material_node_id, ...node.data.layers.map(layer => layer.material_node_id)]
      .filter((id): id is string => Boolean(id)) : []));
}

export function syncLayerMaterials(document: CanvasDocument): CanvasDocument {
  const byId = new Map(document.nodes.map(node => [node.id, node]));
  let changed = false;
  for (const id of layerMaterialNodeIds(document)) {
    const image = byId.get(id);
    if (image?.type !== 'image' || !image.size || image.data.display.free_resize) continue;
    const version = document.content_versions[image.data.current_version_id ?? ''];
    if (version?.kind !== 'image' || !version.width || !version.height) continue;
    const scale = Math.max(image.size.width, image.size.height) / Math.max(version.width, version.height);
    const size = { width: Math.max(1, version.width * scale), height: Math.max(1, version.height * scale) };
    if (Math.abs(size.width - image.size.width) > 0.01 || Math.abs(size.height - image.size.height) > 0.01) {
      byId.set(id, { ...image, size });
      changed = true;
    }
  }
  const nodes = document.nodes.map(node => {
    if (node.type !== 'layer_stack') return byId.get(node.id)!;
    const base = byId.get(node.data.base_material_node_id ?? '');
    const baseId = base?.type === 'image' ? base.id : null;
    const baseVersion = base?.type === 'image' ? base.data.current_version_id : node.data.base_version_id;
    const layers = node.data.layers.map(layer => {
      const image = byId.get(layer.material_node_id ?? '');
      const materialId = image?.type === 'image' ? image.id : null;
      const versionId = image?.type === 'image' ? image.data.current_version_id : layer.version_id;
      const name = image?.type === 'image' ? image.title : layer.name;
      return materialId === (layer.material_node_id ?? null) && versionId === layer.version_id && name === layer.name
        ? layer : { ...layer, material_node_id: materialId, version_id: versionId!, name };
    });
    if (baseId === (node.data.base_material_node_id ?? null) && baseVersion === node.data.base_version_id
      && layers.every((layer, index) => layer === node.data.layers[index])) return node;
    changed = true;
    return { ...node, data: { ...node.data, base_material_node_id: baseId, base_version_id: baseVersion, layers } };
  });
  return changed ? { ...document, nodes } : document;
}

/** Keep relative scale for ordinary assets; wide strips may span up to three columns. */
export function layerMaterialDisplaySize(version: Pick<CanvasMediaVersion, 'width' | 'height'>): CanvasSize {
  const width = version.width || 280;
  const height = version.height || 280;
  const scale = Math.min(1, Math.max(1 / 3, 48 / Math.min(width, height)), 920 / width, 280 / height);
  return { width: Math.max(1, width * scale), height: Math.max(1, height * scale) };
}

/** Expose owned material views. Repeated expansion reflows the same nodes and group. */
export function expandCanvasLayerStack(
  document: CanvasDocument,
  nodeId: string,
  makeId: (prefix: string) => string,
): { nodes: CanvasNode[]; groupId: string; stack: Extract<CanvasNode, { type: 'layer_stack' }> } {
  const stack = document.nodes.find(node => node.id === nodeId);
  if (stack?.type !== 'layer_stack' || !stack.data.base_version_id || stack.data.active_run_id) {
    throw new Error('图层尚未拆分完成');
  }
  const entries = [
    { name: '背景', versionId: stack.data.base_version_id, nodeId: stack.data.base_material_node_id },
    ...stack.data.layers.map(layer => ({ name: layer.name || `图层 ${layer.z_index}`, versionId: layer.version_id, nodeId: layer.material_node_id })),
  ];
  const images: CanvasImageNode[] = entries.map(entry => {
    const version = document.content_versions[entry.versionId];
    if (version?.kind !== 'image') throw new Error('图层图片不可用，未展开');
    const size = layerMaterialDisplaySize(version);
    const existing = document.nodes.find(node => node.id === entry.nodeId);
    if (existing?.type === 'image') return { ...existing, size };
    return {
      id: makeId('image'), type: 'image', title: entry.name,
      position: { x: 0, y: 0 }, size, z_index: stack.z_index,
      data: { current_version_id: version.version_id, generation_draft: null, active_run_id: null,
        display: { fit: 'contain', free_resize: false } },
    };
  });
  const existingGroup = document.nodes.find(node => node.type === 'group'
    && node.data.member_node_ids.length === images.length
    && images.every(image => node.data.member_node_ids.includes(image.id)));
  const updatedStack = { ...stack, data: { ...stack.data, base_material_node_id: images[0].id,
    layout_size: stack.data.layout_size ?? {
      width: (document.content_versions[stack.data.base_version_id] as CanvasMediaVersion).width || 1,
      height: (document.content_versions[stack.data.base_version_id] as CanvasMediaVersion).height || 1,
    },
    layers: stack.data.layers.map((layer, index) => ({ ...layer, material_node_id: images[index + 1].id })) } };
  const spans = images.map(image => Math.ceil((image.size!.width + 40) / 320));
  const columns = Math.max(...spans, Math.min(4, Math.ceil(Math.sqrt(images.length))));
  const heights = Array.from({ length: columns }, () => 40);
  const positions = images.map((image, index) => {
    const span = spans[index];
    const slots = Array.from({ length: columns - span + 1 }, (_, column) =>
      Math.max(...heights.slice(column, column + span)));
    const column = slots.indexOf(Math.min(...slots));
    const position = { x: 24 + column * 320, y: slots[column] };
    heights.fill(position.y + image.size!.height + 48, column, column + span);
    return position;
  });
  const groupWidth = Math.max(...images.map((image, index) => positions[index].x + image.size!.width)) + 24;
  const groupHeight = Math.max(...heights) - 24;
  let left = existingGroup?.position.x ?? stack.position.x + canvasNodeRenderedSize(stack, document.content_versions).width + 72;
  const top = existingGroup?.position.y ?? stack.position.y;
  // Reflow only these owned views; avoid other canvas content without moving it.
  const memberIds = new Set(images.map(image => image.id));
  for (const occupied of [...document.nodes].filter(node => !memberIds.has(node.id)
    && !(node.type === 'group' && node.data.member_node_ids.every(id => memberIds.has(id))))
    .sort((a, b) => a.position.x - b.position.x)) {
    const size = canvasNodeRenderedSize(occupied, document.content_versions);
    if (top < occupied.position.y + size.height + 48 && top + groupHeight + 48 > occupied.position.y
      && left < occupied.position.x + size.width + 48 && left + groupWidth + 48 > occupied.position.x) {
      left = occupied.position.x + size.width + 72;
    }
  }
  const placed = images.map((node, index) => ({ ...node,
    position: { x: left + positions[index].x, y: top + positions[index].y } }));
  const group: CanvasGroupNode = {
    id: existingGroup?.id ?? makeId('group'), type: 'group', title: existingGroup?.title ?? `${stack.title} · 图层`,
    position: { x: left, y: top }, size: { width: groupWidth, height: groupHeight }, z_index: existingGroup?.z_index ?? 0,
    data: { member_node_ids: images.map(node => node.id) },
  };
  const arranged = [...placed, group];
  if (existingGroup && arranged.every(node => {
    const previous = document.nodes.find(item => item.id === node.id);
    return previous && Math.abs(previous.position.x - node.position.x) < 0.01
      && Math.abs(previous.position.y - node.position.y) < 0.01
      && Math.abs((previous.size?.width ?? 0) - node.size!.width) < 0.01
      && Math.abs((previous.size?.height ?? 0) - node.size!.height) < 0.01;
  })) return { nodes: [], groupId: group.id, stack: updatedStack };
  return { nodes: arranged, groupId: group.id, stack: updatedStack };
}

type CanvasNodeSizeResolver = (node: CanvasNode) => CanvasSize;

const defaultCanvasNodeSize: CanvasNodeSizeResolver = node => (
  node.size ?? (node.type === 'text' ? CANVAS_TEXT_NODE_DEFAULT_SIZE : CANVAS_DEFAULT_NODE_SIZE)
);

/** 以 preferred 为原点、按新节点尺寸加间距铺开的候选网格，按圈由内向外排序。 */
function canvasPlacementCandidates(preferred: CanvasPoint, nodeCount: number, size: CanvasSize) {
  const stepX = size.width + CANVAS_NODE_PLACEMENT_GAP;
  const stepY = size.height + CANVAS_NODE_PLACEMENT_GAP;
  const rings = Math.min(24, Math.max(4, Math.ceil(Math.sqrt(nodeCount + 1)) + 2));
  const offsets: Array<{ x: number; y: number }> = [];
  for (let y = -rings; y <= rings; y += 1) {
    for (let x = -rings; x <= rings; x += 1) offsets.push({ x, y });
  }
  offsets.sort((left, right) => {
    const leftRing = Math.max(Math.abs(left.x), Math.abs(left.y));
    const rightRing = Math.max(Math.abs(right.x), Math.abs(right.y));
    if (leftRing !== rightRing) return leftRing - rightRing;
    const leftDirection = canvasPlacementDirectionRank(left);
    const rightDirection = canvasPlacementDirectionRank(right);
    if (leftDirection !== rightDirection) return leftDirection - rightDirection;
    const leftDistance = (left.x * stepX) ** 2 + (left.y * stepY) ** 2;
    const rightDistance = (right.x * stepX) ** 2 + (right.y * stepY) ** 2;
    return leftDistance - rightDistance;
  });
  return offsets.map(offset => ({
    x: preferred.x + offset.x * stepX,
    y: preferred.y + offset.y * stepY,
  }));
}

function canvasPlacementOverlaps(
  position: CanvasPoint,
  size: CanvasSize,
  nodes: readonly CanvasNode[],
  resolveNodeSize: CanvasNodeSizeResolver,
) {
  return nodes.some(node => {
    const occupied = resolveNodeSize(node);
    return position.x < node.position.x + occupied.width + CANVAS_NODE_PLACEMENT_GAP
      && position.x + size.width + CANVAS_NODE_PLACEMENT_GAP > node.position.x
      && position.y < node.position.y + occupied.height + CANVAS_NODE_PLACEMENT_GAP
      && position.y + size.height + CANVAS_NODE_PLACEMENT_GAP > node.position.y;
  });
}

function canvasPlacementInside(position: CanvasPoint, size: CanvasSize, bounds: CanvasPlacementBounds) {
  return position.x >= bounds.left
    && position.y >= bounds.top
    && position.x + size.width <= bounds.right
    && position.y + size.height <= bounds.bottom;
}

/** 只在 bounds 里找不重叠的位置；找不到返回 null，由调用方决定平移视口还是放到别处。 */
export function findCanvasPlacementInBounds(
  preferred: CanvasPoint,
  nodes: readonly CanvasNode[],
  size: CanvasSize,
  bounds: CanvasPlacementBounds,
  resolveNodeSize: CanvasNodeSizeResolver = defaultCanvasNodeSize,
): CanvasPoint | null {
  return canvasPlacementCandidates(preferred, nodes.length, size).find(position => (
    canvasPlacementInside(position, size, bounds)
    && !canvasPlacementOverlaps(position, size, nodes, resolveNodeSize)
  )) ?? null;
}

/** 不限可见区，取中心离 center 最近的空位。可见区放不下时用它，调用方再把视口平移过去。 */
export function nearestFreeCanvasPlacement(
  preferred: CanvasPoint,
  nodes: readonly CanvasNode[],
  size: CanvasSize,
  center: CanvasPoint,
  resolveNodeSize: CanvasNodeSizeResolver = defaultCanvasNodeSize,
): CanvasPoint {
  const distance = (position: CanvasPoint) => (
    (position.x + size.width / 2 - center.x) ** 2 + (position.y + size.height / 2 - center.y) ** 2
  );
  const free = canvasPlacementCandidates(preferred, nodes.length, size)
    .filter(position => !canvasPlacementOverlaps(position, size, nodes, resolveNodeSize))
    .sort((left, right) => distance(left) - distance(right));
  return free[0] ?? canvasPlacementRightOfAll(preferred, nodes, resolveNodeSize);
}

function canvasPlacementRightOfAll(
  preferred: CanvasPoint,
  nodes: readonly CanvasNode[],
  resolveNodeSize: CanvasNodeSizeResolver,
): CanvasPoint {
  return {
    x: Math.max(...nodes.map(node => node.position.x + resolveNodeSize(node).width)) + CANVAS_NODE_PLACEMENT_GAP,
    y: preferred.y,
  };
}

/** 从期望位置开始，按网格圈由内向外找一个不与现有节点重叠的点。
 *
 * React Flow 官方的新节点示例把屏幕坐标先交给 screenToFlowPosition；这里只负责转换之后的
 * 单节点放置。整张图自动布局会改动用户已经摆好的节点，不适合「点一下工具栏加一个节点」，
 * 所以只移动新节点，并优先把它留在当前可视区。 */
export function placeCanvasNodeWithoutOverlap(
  preferred: CanvasPoint,
  nodes: readonly CanvasNode[],
  size: CanvasSize,
  bounds?: CanvasPlacementBounds,
  resolveNodeSize: CanvasNodeSizeResolver = defaultCanvasNodeSize,
): CanvasPoint {
  const candidates = canvasPlacementCandidates(preferred, nodes.length, size);
  const free = (position: CanvasPoint) => !canvasPlacementOverlaps(position, size, nodes, resolveNodeSize);
  return candidates.find(position => (!bounds || canvasPlacementInside(position, size, bounds)) && free(position))
    ?? candidates.find(free)
    ?? canvasPlacementRightOfAll(preferred, nodes, resolveNodeSize);
}

/** 前端新造的文本 Content Version 用全零 sha256 占位，服务端落盘时改写成真实摘要。
 *  所以「sha256 还是占位值」精确等价于「服务端还没接收过这个版本」。 */
export const CANVAS_LOCAL_VERSION_SHA = '0'.repeat(64);

export function canvasVersionIsPersisted(version: CanvasContentVersion) {
  return version.sha256 !== CANVAS_LOCAL_VERSION_SHA;
}

/** 把服务端返回的 Content Version 合并进本地文档。
 *
 *  服务端拥有已持久化版本的 sha256 与 created_at，并且把「已存在版本的任何差异」当致命错误
 *  （canvas_projects.py 的 existing canvas content versions are immutable → 422）。所以共有
 *  id 一律以服务端为准，只有服务端还没见过的本地版本原样保留。反过来写（本地覆盖服务端）会让
 *  本地永久留着占位 sha256，之后每一次保存都提交一份服务端已判非法的数据，且无法自愈。 */
export function acceptServerContentVersions(
  local: Readonly<Record<string, CanvasContentVersion>>,
  server: Readonly<Record<string, CanvasContentVersion>>,
): Record<string, CanvasContentVersion> {
  return { ...local, ...server };
}

/** 撤销 / 重做时恢复 Content Version。
 *
 *  两条不变式决定了这里既不能整份用快照、也不能整份用当前值：
 *  - Content Version 只增不删（隐藏用 tombstone）。而且省略一个服务端已持久化的版本会被
 *    服务端判成「修改了已存在版本」，同样 422。所以任何情况下都不丢版本。
 *  - 已持久化版本不可变。用旧快照里的占位 sha256 覆盖它会把保存永久锁死。
 *
 *  于是：只把「服务端还没接收」的版本回退到快照里的内容，其余原样保留。节点的
 *  current_version_id 指针由快照的 nodes 负责回退，撤销靠改指针而不是删版本。 */
export function restoreContentVersions(
  snapshot: Readonly<Record<string, CanvasContentVersion>>,
  current: Readonly<Record<string, CanvasContentVersion>>,
): Record<string, CanvasContentVersion> {
  const restored: Record<string, CanvasContentVersion> = { ...current };
  for (const [versionId, version] of Object.entries(snapshot)) {
    if (canvasVersionIsPersisted(restored[versionId] ?? version)) continue;
    restored[versionId] = version;
  }
  return restored;
}

/** 比较前的规范形：键排序，省略 undefined / null / false。服务端回来的对象会补上默认字段
 *  （null、false），键序也可能不同；按原样 stringify 比会把没动过的节点误判成「改过」。 */
function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (!value || typeof value !== 'object') return value;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const item = (value as Record<string, unknown>)[key];
    if (item === undefined || item === null || item === false) continue;
    result[key] = canonicalJson(item);
  }
  return result;
}

const sameJson = (a: unknown, b: unknown) => (
  a === b || JSON.stringify(canonicalJson({ value: a })) === JSON.stringify(canonicalJson({ value: b }))
);

/** 服务端维护的运行态字段（生成中 / 失败）：两边都改了时以服务端为准，本页只会把它们清空或照抄。 */
const SERVER_OWNED_NODE_DATA_KEYS: ReadonlySet<string> = new Set(['active_run_id', 'error']);

/** 按键三方合并一层对象：只有一边改了的键取改的那边；两边都改成不同值时交给 onConflict。
 *  值为 undefined 的键不写出（与 JSON 序列化后的形状一致）。 */
function mergeRecordByKey(
  base: Readonly<Record<string, unknown>> | undefined,
  local: Readonly<Record<string, unknown>>,
  remote: Readonly<Record<string, unknown>>,
  onConflict: (key: string, localValue: unknown, remoteValue: unknown, baseValue: unknown) => unknown,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(remote), ...Object.keys(local)])) {
    const localValue = local[key];
    const remoteValue = remote[key];
    const baseValue = base?.[key];
    const value = sameJson(localValue, remoteValue) || sameJson(remoteValue, baseValue)
      ? localValue
      : sameJson(localValue, baseValue)
        ? remoteValue
        : onConflict(key, localValue, remoteValue, baseValue);
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

/** 同一节点两边都改了：按字段合并，而不是整节点取本地。
 *
 *  画师只拖了位置、Agent 同时改了正文（换了 current_version_id）时，位置取本地、版本指针取服务端；
 *  原来整节点用本地副本，Agent 新写的版本留在 content_versions 里，节点却被存回旧指针。
 *  两边改了同一字段才算真冲突：运行态字段（active_run_id / error）以服务端为准，其余以本页为准
 *  （本页正在显示、用户刚做的那一下）。pinned 节点（正在编辑、文本版本还没落盘）的版本指针一律留本地。 */
function mergeCanvasNode(
  base: CanvasNode | undefined,
  local: CanvasNode,
  remote: CanvasNode,
  pinned: boolean,
): CanvasNode {
  if (local.type !== remote.type) return local;
  const localRecord = local as unknown as Record<string, unknown>;
  const remoteRecord = remote as unknown as Record<string, unknown>;
  const baseRecord = base?.type === local.type ? base as unknown as Record<string, unknown> : undefined;
  const mergeData = (
    baseData: unknown,
    localData: Record<string, unknown>,
    remoteData: Record<string, unknown>,
  ) => {
    const merged = mergeRecordByKey(
      baseData as Record<string, unknown> | undefined,
      localData,
      remoteData,
      (key, localValue, remoteValue) => (SERVER_OWNED_NODE_DATA_KEYS.has(key) ? remoteValue : localValue),
    );
    if (pinned && 'current_version_id' in localData) merged.current_version_id = localData.current_version_id;
    return merged;
  };
  const merged = mergeRecordByKey(baseRecord, localRecord, remoteRecord, (key, localValue, remoteValue, baseValue) => (
    key === 'data' && localValue && remoteValue && typeof localValue === 'object' && typeof remoteValue === 'object'
      ? mergeData(baseValue, localValue as Record<string, unknown>, remoteValue as Record<string, unknown>)
      : localValue
  ));
  // 只有服务端改了 data 时上面直接取了服务端的 data；pinned 节点的版本指针仍要留本地。
  if (pinned && merged.data && typeof merged.data === 'object' && merged.data !== localRecord.data) {
    const localData = localRecord.data as Record<string, unknown>;
    if ('current_version_id' in localData) {
      merged.data = { ...(merged.data as Record<string, unknown>), current_version_id: localData.current_version_id };
    }
  }
  return merged as unknown as CanvasNode;
}

/** 后端判连线重复的业务键（schemas.py CanvasDocument.validate_graph_references）：
 *  角色 + 两端 + 槽位（只有输入连线看槽位）。id 不同、业务键相同的两条线一起提交会被 422 拒掉。 */
export function canvasConnectionBusinessKey(connection: CanvasConnection): string {
  return JSON.stringify([
    connection.role,
    connection.source_node_id,
    connection.target_node_id,
    connection.role === 'input' ? connection.slot ?? null : null,
  ]);
}

/** 别处（Agent 经 MCP、另一标签页）改了画布时，按三方合并收下服务端文档。
 *
 *  base 是服务端已接受的内容，用本页手里的同一份对象表示（服务端回来的对象会多出默认字段，
 *  拿它比会把没动过的节点误判成「本页改过」）；local 是本页当前文档，remote 是服务端新文档。
 *  节点两边都改了时按字段合并（见 mergeCanvasNode）；只有本页改了的保留本地值，其余以服务端为准；
 *  本页新建的保留，本页删掉的不复活，服务端删掉而本页没动的跟着删。
 *  连线按 id 合并后再按后端的业务键去重，同一条线两边各连了一次时留服务端那条。
 *  显示设置（背景、图片信息）按键合并，本页改了还没落盘的不被服务端快照盖掉。 */
export function mergeRemoteCanvasDocument(
  base: CanvasDocument,
  local: CanvasDocument,
  remote: CanvasDocument,
  pinnedNodeIds: ReadonlySet<string>,
  locked?: ReadonlySet<string>,
  /** 不论合并结果如何都要留下的节点（撤销本轮时的锁定节点）：服务端那边没有时保留本地的，
   *  连线按留下后的节点集过滤，接到它们的现有连线不被误删。 */
  keepNodeIds?: ReadonlySet<string>,
): { document: CanvasDocument; keptLocal: boolean } {
  let keptLocal = false;
  const mergeById = <T extends { id: string }>(
    baseItems: readonly T[],
    localItems: readonly T[],
    remoteItems: readonly T[],
    pinned: ReadonlySet<string>,
    mergeBoth: (base: T | undefined, mine: T, theirs: T) => T,
  ): T[] => {
    const baseById = new Map(baseItems.map(item => [item.id, item]));
    const localById = new Map(localItems.map(item => [item.id, item]));
    const remoteIds = new Set(remoteItems.map(item => item.id));
    const localChanged = (item: T) => pinned.has(item.id) || !sameJson(baseById.get(item.id), item);
    const merged: T[] = [];
    for (const item of remoteItems) {
      const mine = localById.get(item.id);
      if (mine) {
        if (localChanged(mine)) {
          const value = mergeBoth(baseById.get(item.id), mine, item);
          if (!sameJson(value, item)) keptLocal = true;
          merged.push(value);
        } else merged.push(item);
        continue;
      }
      // 本页删掉了（基准里有、本地没有）：本页的删除优先，不复活。
      if (baseById.has(item.id)) {
        keptLocal = true;
        continue;
      }
      merged.push(item);
    }
    for (const item of localItems) {
      if (remoteIds.has(item.id)) continue;
      // 服务端没有：本页新建的、或本页改过的（服务端删了也留住编辑）保留；其余跟着服务端删。
      if (!baseById.has(item.id) || localChanged(item)) {
        keptLocal = true;
        merged.push(item);
      }
    }
    return merged;
  };
  const nodes = mergeById(
    base.nodes,
    local.nodes,
    remote.nodes,
    pinnedNodeIds,
    (baseNode, mine, theirs) => mergeCanvasNode(baseNode, mine, theirs, pinnedNodeIds.has(mine.id)),
  );
  if (keepNodeIds?.size) {
    const mergedIds = new Set(nodes.map(node => node.id));
    nodes.push(...local.nodes.filter(node => keepNodeIds.has(node.id) && !mergedIds.has(node.id)));
  }
  const nodeIds = new Set(nodes.map(node => node.id));
  // 服务端的连线排在前面，去重时留下的是服务端那条。
  const connectionKeys = new Set<string>();
  const connections = mergeById(base.connections, local.connections, remote.connections, new Set(), (_base, mine) => mine)
    .filter(connection => nodeIds.has(connection.source_node_id) && nodeIds.has(connection.target_node_id))
    .filter(connection => {
      const key = canvasConnectionBusinessKey(connection);
      if (connectionKeys.has(key)) return false;
      connectionKeys.add(key);
      return true;
    });
  const settings = mergeRecordByKey(
    base.settings as unknown as Record<string, unknown>,
    local.settings as unknown as Record<string, unknown>,
    remote.settings as unknown as Record<string, unknown>,
    (_key, localValue) => localValue,
  ) as unknown as CanvasDocument['settings'];
  if (!sameJson(settings, remote.settings)) keptLocal = true;
  return {
    document: normalizeCanvasGroups({
      ...remote,
      settings,
      nodes,
      connections,
      viewport: local.viewport,
      content_versions: acceptServerContentVersions(local.content_versions, remote.content_versions),
    }, null, locked),
    keptLocal,
  };
}

/** 「撤销本轮」后还没回到本轮之前的节点 / 连线数：本轮改过、之后又被改过，所以保留了现在的样子。 */
export function canvasRoundUndoConflicts(
  steps: ReadonlyArray<{ before: CanvasDocument; after: CanvasDocument }>,
  reverted: CanvasDocument,
): number {
  if (steps.length === 0) return 0;
  const origin = steps[0].before;
  const count = <T extends { id: string }>(pick: (doc: CanvasDocument) => readonly T[]) => {
    const touched = new Set<string>();
    for (const { before, after } of steps) {
      const beforeById = new Map(pick(before).map(item => [item.id, item]));
      const afterById = new Map(pick(after).map(item => [item.id, item]));
      for (const id of new Set([...beforeById.keys(), ...afterById.keys()])) {
        if (!sameJson(beforeById.get(id), afterById.get(id))) touched.add(id);
      }
    }
    const originById = new Map(pick(origin).map(item => [item.id, item]));
    const revertedById = new Map(pick(reverted).map(item => [item.id, item]));
    return [...touched].filter(id => !sameJson(originById.get(id), revertedById.get(id))).length;
  };
  return count(doc => doc.nodes) + count(doc => doc.connections);
}

export function canvasNodeActiveRunId(node: CanvasNode): string | null {
  return 'active_run_id' in node.data ? node.data.active_run_id ?? null : null;
}

/** 生成进行中的节点为什么不能删。
 *
 *  厂商调用已经发出并且要计费，而服务端 finalize 只在结果节点还在文档里时才把产物挂回节点上：
 *  删掉它，run 照跑照扣钱，产物落进 content_versions 后没有任何节点指向它，画布上永远看不到，
 *  也没有回收入口。取消运行中的 run 目前没有接口，所以只能拦住并说清原因，不能替用户
 *  「删了顺便取消」。 */
export function canvasDeletionBlockedMessage(
  nodes: readonly CanvasNode[],
  nodeIds: ReadonlySet<string>,
  jobsByRunId: ReadonlyMap<string, Job>,
): string | null {
  // 判据与节点角标同源：看 job 是否还在跑。服务端从 5.57.0 起在 finalize / 失败 / 停止时清
  // active_run_id，但旧文档里仍可能残留已完成 run 的 id，所以照旧以 job 状态为准。
  const blocked = nodes.filter(node => {
    if (!nodeIds.has(node.id)) return false;
    const runId = canvasNodeActiveRunId(node);
    if (runId === null) return false;
    const status = jobsByRunId.get(runId)?.status;
    return status === 'pending' || status === 'pending_confirm';
  });
  if (blocked.length === 0) return null;
  if (blocked.length === 1) return `「${blocked[0].title}」正在生成，结束后才能删除。`;
  return `选中的节点里有 ${blocked.length} 个正在生成，结束后才能删除。`;
}

export interface CanvasMediaOperationPlaceholder {
  id: string;
  sourceNodeId: string;
  position: { x: number; y: number };
  size: CanvasSize;
  label: string;
  preview?: { url: string; x: number; y: number; width: number; height: number; delay: number };
  /** 结果节点已经落在同一位置：占位卡淡出（200ms）让位，与结果节点的淡入交叉。 */
  leaving?: boolean;
}

export function equalSplitLines(count: number) {
  return Array.from({ length: count - 1 }, (_, i) => (i + 1) / count);
}

/** Python round 在恰好半像素时取最近的偶数。 */
export function canvasSplitAxis(lines: number[], length: number) {
  return [0, ...[...lines].sort((a, b) => a - b).map(line => {
    const pixel = line * length;
    const floor = Math.floor(pixel);
    return pixel - floor === 0.5 && floor % 2 === 0 ? floor : Math.round(pixel);
  }), length];
}

export function predictSplitGridPlaceholders(
  source: CanvasNode, sourceSize: CanvasSize, pixels: CanvasSize,
  operation: Extract<CanvasMediaOperation, { kind: 'split' }>, nodes: readonly CanvasNode[], url: string,
): CanvasMediaOperationPlaceholder[] {
  const xs = canvasSplitAxis(operation.vertical_lines, pixels.width);
  const ys = canvasSplitAxis(operation.horizontal_lines, pixels.height);
  if ([xs, ys].some(cuts => cuts.some((cut, i) => i > 0 && cut - cuts[i - 1] < 16))) {
    throw new Error('每格至少需要 16 × 16 像素，请调整切线。');
  }
  const columns = xs.length - 1, rows = ys.length - 1;
  const widths = Array<number>(columns).fill(0), heights = Array<number>(rows).fill(0);
  const pieces = ys.slice(1).flatMap((bottom, row) => xs.slice(1).map((right, col) => {
    const w = right - xs[col], h = bottom - ys[row];
    const long = Math.max(w, h);
    const scale = Math.min(1600 / long, Math.max(240 / long, 80 / Math.min(w, h)));
    const size = { width: w * scale, height: h * scale };
    widths[col] = Math.max(widths[col], size.width);
    heights[row] = Math.max(heights[row], size.height);
    return { row, col, size, x: xs[col] / pixels.width, y: ys[row] / pixels.height, width: w / pixels.width, height: h / pixels.height };
  }));
  const offsets = (sizes: number[]) => {
    let next = 0;
    return sizes.map(size => { const offset = next; next += size + 16; return offset; });
  };
  const dx = offsets(widths), dy = offsets(heights);
  const left = source.position.x + sourceSize.width + 96;
  const right = left + dx[columns - 1] + widths[columns - 1];
  const height = dy[rows - 1] + heights[rows - 1];
  let shift = 0;
  // 与 _placement_shift 使用同一个整组包围盒和已有节点的持久化尺寸。
  for (let attempt = 0; attempt <= nodes.length; attempt++) {
    let next = shift;
    for (const node of nodes) {
      const size = node.size ?? (node.type === 'text' ? CANVAS_TEXT_NODE_DEFAULT_SIZE : CANVAS_DEFAULT_NODE_SIZE);
      const pos = node.position;
      if (left < pos.x + size.width + 32 && right > pos.x - 32 &&
        source.position.y + shift < pos.y + size.height + 32 && source.position.y + height + shift > pos.y - 32) {
        next = Math.max(next, pos.y + size.height + 32 - source.position.y);
      }
    }
    if (next === shift) break;
    shift = next;
  }
  const interval = Math.min(MOTION_SPLIT_STAGGER, MOTION_DURATION.base / Math.max(1, pieces.length - 1));
  return pieces.map(({ row, col, size, ...crop }, i) => ({
    id: `placeholder-split-${source.id}-${row}-${col}`, sourceNodeId: source.id, label: '切图中…', size,
    position: { x: left + dx[col], y: source.position.y + dy[row] + shift },
    preview: { ...crop, url, delay: i * interval },
  }));
}

export function canvasMediaOperationPlaceholder(
  source: CanvasNode, sourceSize: CanvasSize, operation: Exclude<CanvasMediaOperation, { kind: 'split' }>,
): CanvasMediaOperationPlaceholder {
  return {
    id: `placeholder-${operation.kind}`, sourceNodeId: source.id,
    position: { x: source.position.x + sourceSize.width + 96, y: source.position.y },
    size: sourceSize, label: operation.kind === 'crop' ? '裁剪中…' : '抠图中…',
  };
}

export function canvasNodeAcceptsInput(node: CanvasNode) {
  // 插件节点收不收输入由清单决定；插件未启用时不接新连线（已有的连线保留）。
  if (node.type === 'plugin') {
    return (enabledNodeContribution(node.data.plugin_id, node.data.node_type)?.node.input_modalities.length ?? 0) > 0;
  }
  return node.type !== 'group'
    && node.type !== 'layer_stack'
    && node.type !== 'image_edit'
    && node.type !== 'compare';
}

/** 删除关系节点不删除固定图片版本；仅断开可选的画布定位引用。 */
export function detachMissingImageEditNodes(document: CanvasDocument): CanvasDocument {
  const ids = new Set(document.nodes.map(node => node.id));
  return { ...document, nodes: document.nodes.map(node => {
    if (node.type !== 'image_edit') return node;
    const source = ids.has(node.data.source_node_id ?? '') ? node.data.source_node_id : null;
    const reference = ids.has(node.data.reference_node_id ?? '') ? node.data.reference_node_id : null;
    return source === node.data.source_node_id && reference === node.data.reference_node_id ? node
      : { ...node, data: { ...node.data, source_node_id: source, reference_node_id: reference } };
  }) };
}

/** 生成不是可撤销的画布操作：新结果进入当时已有的历史快照，之后显式删除仍可撤销/重做。 */
export function retainNewImageEditResults(snapshot: CanvasDocument, current: CanvasDocument,
  insertedIds: ReadonlySet<string>): CanvasDocument {
  const editIds = new Set(current.nodes.filter(node => node.type === 'image_edit').map(node => node.id));
  const resultIds = new Set(current.connections.filter(edge => edge.role === 'material'
    && editIds.has(edge.source_node_id) && insertedIds.has(edge.target_node_id)).map(edge => edge.target_node_id));
  const snapshotIds = new Set(snapshot.nodes.map(node => node.id));
  const additions = current.nodes.filter(node => resultIds.has(node.id) && !snapshotIds.has(node.id));
  if (!additions.length) return snapshot;
  const addedIds = new Set(additions.map(node => node.id));
  return { ...snapshot, nodes: [...snapshot.nodes, ...additions], connections: [
    ...snapshot.connections,
    ...current.connections.filter(edge => edge.role === 'material' && addedIds.has(edge.target_node_id)
      && snapshotIds.has(edge.source_node_id)),
  ] };
}

/** 编辑配置可撤销，运行态与运行期间新到达的产物不属于配置历史。 */
export function restoreImageEditRunState(snapshot: CanvasDocument, current: CanvasDocument,
  jobs: ReadonlyMap<string, Job>): CanvasDocument {
  const liveNodes = new Map(current.nodes.map(node => [node.id, node]));
  const resultIds = new Set([...jobs.values()].flatMap(job => {
    const run = job.canvas_run;
    return run?.snapshot.normalized_params.image_edit ? [run.result_node_id] : [];
  }));
  const nodes = snapshot.nodes.map(node => {
    const live = liveNodes.get(node.id);
    if (node.type === 'image_edit') return { ...node, data: { ...node.data,
      active_run_id: live?.type === 'image_edit' ? live.data.active_run_id : null,
    } };
    if (node.type !== 'image' || live?.type !== 'image' || !resultIds.has(node.id)) return node;
    const pendingSnapshot = node.data.active_run_id
      && (node.data.active_run_id !== live.data.active_run_id || !node.data.current_version_id);
    return { ...node, data: { ...node.data, active_run_id: live.data.active_run_id,
      current_version_id: pendingSnapshot ? live.data.current_version_id : node.data.current_version_id,
    } };
  });
  return { ...snapshot, nodes };
}

export function canvasNodeProvidesContent(node: CanvasNode): node is CanvasContentNode {
  return node.type === 'text' || node.type === 'image' || node.type === 'video' || node.type === 'audio';
}

/** 「隐藏」只对有内容的节点有意义：图层栈、编辑节点、插件节点、连了图的对比、
 *  有当前版本（文本还得非空）的内容节点。插件节点的内容由插件画，宿主判断不了空不空，按有内容算。 */
export function canvasNodeHasHideableContent(
  node: CanvasNode,
  content: CanvasContentVersion | undefined,
  compareHasInput = false,
): boolean {
  if (node.type === 'layer_stack' || node.type === 'image_edit' || node.type === 'plugin') return true;
  if (node.type === 'compare') return compareHasInput;
  return content !== undefined && (content.kind !== 'text' || content.text.trim() !== '');
}

export function canvasNodeRenderZIndex(
  persistedZIndex: number,
  selected: boolean,
  maximumPersistedZIndex: number,
) {
  return selected ? Math.max(persistedZIndex, maximumPersistedZIndex) + 1 : persistedZIndex;
}

export function canvasNodeHasCurrentContent(
  node: CanvasNode,
  versions: Readonly<Record<string, CanvasContentVersion>>,
): node is CanvasContentNode {
  if (!canvasNodeProvidesContent(node) || !node.data.current_version_id) return false;
  return versions[node.data.current_version_id]?.kind === node.type;
}

/** 内容节点即使还没有内容也能当连线源：「先把图连起来，再逐个生成」是画布上最自然的用法。
 *
 *  代价是提交时那些还空着的输入会被服务端整单拒绝，所以空输入必须在生成按钮上就被拦住并指名，
 *  见 canvasPendingInputNodes 和 referenceErrorMessage。
 *
 *  四类内容节点一视同仁之后就不再需要版本表了：canvasNodeHasCurrentContent 的第一道判据也是
 *  canvasNodeProvidesContent，`A || (A && …)` 恒等于 A。留着那个参数只会逼调用方去拿全量版本表
 *  （节点卡因此每一次按键都要重渲染，见 CanvasEditor 里 resolveVersion 的说明）。 */
export function canvasNodeProvidesOutput(
  node: CanvasNode,
): node is CanvasContentNode | CanvasGroupNode {
  return canvasNodeProvidesContent(node) || node.type === 'group';
}

/** 从输出侧拖出连线时，哪些节点算来源。
 *
 *  框选一组素材后从其中一个拖线，用户的意图是「把这一组都接进去」而不是只接手里那一个。
 *  起点不在选区里则维持单源：那是在拖一个未选中的节点，别把无关的选区一起带走。
 *  拖线预览与松手后的连接共用这一条，拖的时候就看得到会连上哪些。 */
export function canvasConnectionSourceIds(
  nodes: readonly CanvasNode[],
  selection: ReadonlySet<string>,
  fromNodeId: string,
): string[] {
  if (selection.size < 2 || !selection.has(fromNodeId)) return [fromNodeId];
  const ids = nodes.filter(node => selection.has(node.id) && canvasNodeProvidesOutput(node)).map(node => node.id);
  return ids.includes(fromNodeId) ? ids : [fromNodeId, ...ids];
}

/** 一条 input 连线的源，展开成真正会被喂给模型的节点 id。
 *
 *  分组是「素材包」：连的是包，进模型的是包里的内容成员，顺序即 member_node_ids —— 与后端
 *  canvas_runs.canvas_input_sources 的展开逐条对齐。两端各展开一次是必然的（一端画界面、
 *  一端组请求），所以顺序判据只有一个：member_node_ids 本身，谁都不再自己排一遍。 */
export function expandCanvasInputSource(document: CanvasDocument, sourceId: string, targetId?: string): string[] {
  const target = targetId ? document.nodes.find(node => node.id === targetId) : undefined;
  return canvasInputSourceIds(document.nodes, sourceId, target).filter(id => {
    const member = document.nodes.find(node => node.id === id);
    return Boolean(member && canvasNodeProvidesContent(member));
  });
}

/** 画布阅读顺序：先行后列。y 相差不到两者中较矮那个高度一半的算同一行，行内从左到右。
 *
 *  打组时用它写 member_node_ids —— 这个顺序就是分组当素材包时的参考编号顺序，也是超出模型
 *  上限时从尾部截断的依据。所以它必须是画师在画布上看得见的那个顺序，不能是选中的先后。 */
export function canvasReadingOrder(
  nodes: readonly CanvasNode[],
  versions: Readonly<Record<string, CanvasContentVersion>>,
): CanvasNode[] {
  const sized = nodes.map(node => ({ node, height: canvasNodeRenderedSize(node, versions).height }));
  const rows: (typeof sized)[] = [];
  for (const item of [...sized].sort((a, b) => a.node.position.y - b.node.position.y)) {
    const row = rows[rows.length - 1];
    const anchor = row?.[0];
    if (anchor && item.node.position.y - anchor.node.position.y < Math.min(anchor.height, item.height) / 2) {
      row.push(item);
    } else {
      rows.push([item]);
    }
  }
  return rows.flatMap(row => [...row]
    .sort((a, b) => a.node.position.x - b.node.position.x)
    .map(item => item.node));
}

export interface CanvasPendingInput {
  nodeId: string;
  title: string;
}

/** 每个目标节点上「已连接但还没有内容」的输入源。
 *
 *  只看不带 slot 的普通 input；首尾帧的空来源由 missingVideoFrame 单独把关，
 *  混用普通连接与首尾帧会在提交时拒绝，不能靠过滤来悄悄省略输入。 */
export function canvasPendingInputNodes(
  document: CanvasDocument | null,
): Map<string, CanvasPendingInput[]> {
  const result = new Map<string, CanvasPendingInput[]>();
  if (!document) return result;
  const nodes = new Map(document.nodes.map(node => [node.id, node]));
  for (const connection of document.connections) {
    if (connection.role !== 'input' || connection.slot) continue;
    // 分组按成员逐个判空：提交时服务端拒的是那个空成员，拦截文案也要指名到它。
    for (const sourceId of expandCanvasInputSource(document, connection.source_node_id, connection.target_node_id)) {
    const source = nodes.get(sourceId);
    if (!source || canvasNodeHasCurrentContent(source, document.content_versions)) continue;
    const pending = result.get(connection.target_node_id) ?? [];
    pending.push({ nodeId: source.id, title: source.title });
    result.set(connection.target_node_id, pending);
    }
  }
  return result;
}

export function isCanvasVideoFrameSlot(slot: CanvasInputConnection['slot']): slot is CanvasVideoFrameSlot {
  return slot === 'first_frame' || slot === 'last_frame';
}

export const CANVAS_COMPARE_SLOTS: readonly CanvasCompareSlot[] = ['before', 'after'];

export function isCanvasCompareSlot(value: unknown): value is CanvasCompareSlot {
  return value === 'before' || value === 'after';
}

/** 对比节点连着至少一张图（任一侧）。 */
export function canvasCompareHasInput(document: CanvasDocument, nodeId: string): boolean {
  const nodes = new Map(document.nodes.map(node => [node.id, node]));
  return document.connections.some(connection => connection.role === 'input' && connection.target_node_id === nodeId
    && nodes.get(connection.source_node_id)?.type === 'image');
}

/** 对比节点的输入连线收敛成最多两条：before / after 各一张图。
 *
 *  建线入口很多（拖到接口、拖到节点身上、多选连线、从菜单新建），只有拖到接口时知道槽位。
 *  所以在提交时统一收口：只认图片来源；同一来源只留最新一条；指定槽位的后来者顶替先来者；
 *  没有槽位的按 before → after 填空位，两边都占了就丢弃。 */
export function normalizeCanvasCompareConnections(document: CanvasDocument): CanvasDocument {
  const nodes = new Map(document.nodes.map(node => [node.id, node]));
  const incoming = new Map<string, CanvasInputConnection[]>();
  for (const connection of document.connections) {
    if (connection.role !== 'input' || nodes.get(connection.target_node_id)?.type !== 'compare') continue;
    incoming.set(connection.target_node_id, [...incoming.get(connection.target_node_id) ?? [], connection]);
  }
  if (incoming.size === 0) return document;
  const resolved = new Map<string, CanvasInputConnection | null>();
  for (const edges of incoming.values()) {
    const bySource = new Map<string, CanvasInputConnection>();
    for (const edge of edges) {
      if (nodes.get(edge.source_node_id)?.type !== 'image' || edge.annotated) continue;
      bySource.delete(edge.source_node_id);
      bySource.set(edge.source_node_id, edge);
    }
    const slots = new Map<CanvasCompareSlot, CanvasInputConnection>();
    const unslotted: CanvasInputConnection[] = [];
    for (const edge of bySource.values()) {
      if (isCanvasCompareSlot(edge.slot)) slots.set(edge.slot, edge);
      else unslotted.push(edge);
    }
    for (const edge of unslotted) {
      const free = CANVAS_COMPARE_SLOTS.find(slot => !slots.has(slot));
      if (free) slots.set(free, { ...edge, slot: free });
    }
    const kept = new Map([...slots.values()].map(edge => [edge.id, edge]));
    for (const edge of edges) resolved.set(edge.id, kept.get(edge.id) ?? null);
  }
  let changed = false;
  const connections = document.connections.flatMap(connection => {
    if (!resolved.has(connection.id)) return [connection];
    const next = resolved.get(connection.id);
    if (next !== connection) changed = true;
    return next ? [next] : [];
  });
  return changed ? { ...document, connections } : document;
}

export function canCreateCanvasInputConnection(
  document: CanvasDocument | null,
  connection: { source: string | null; target: string | null },
) {
  if (!document || !connection.source || !connection.target || connection.source === connection.target) {
    return false;
  }
  const source = document.nodes.find(node => node.id === connection.source);
  const target = document.nodes.find(node => node.id === connection.target);
  // 对比节点：任意图片都能连；同一来源改连另一侧、或顶替已占的一侧，由提交时的收口处理。
  if (target?.type === 'compare') return source?.type === 'image';
  if (target?.type === 'plugin') {
    // 与服务端 canvas_plugin_rules 同一组判据：类型在清单里、没超过上限、没重复。
    const contribution = enabledNodeContribution(target.data.plugin_id, target.data.node_type)?.node;
    if (!contribution || !source || !canvasNodeProvidesContent(source)
      || !contribution.input_modalities.includes(source.type)) return false;
    const existing = document.connections.filter(edge => edge.role === 'input' && edge.target_node_id === target.id);
    return !existing.some(edge => edge.source_node_id === source.id)
      && (contribution.max_inputs === null || existing.length < contribution.max_inputs);
  }
  if (
    !source
    || !target
    || !canvasNodeProvidesOutput(source)
    || !canvasNodeAcceptsInput(target)
    // 图片生成不收视频 / 音频：连上了也进不了模型，直接不让连。
    || !canvasTargetAcceptsSource(target, source)
  ) {
    return false;
  }
  return !document.connections.some(edge => (
    edge.role === 'input'
    && edge.source_node_id === connection.source
    && edge.target_node_id === connection.target
  ));
}

const CANVAS_NODE_TYPE_LABELS: Record<string, string> = {
  text: '文本', image: '图片', video: '视频', audio: '音频',
};

/** canCreateCanvasInputConnection 拒绝时的原因，一句话；说不清的返回 null 由调用方用通用文案。 */
export function canvasInputConnectionRejection(
  document: CanvasDocument | null,
  connection: { source: string | null; target: string | null },
): string | null {
  if (!document || !connection.source || !connection.target || connection.source === connection.target) return null;
  const source = document.nodes.find(node => node.id === connection.source);
  const target = document.nodes.find(node => node.id === connection.target);
  if (!source || !target) return null;
  if (document.connections.some(edge => edge.role === 'input'
    && edge.source_node_id === source.id && edge.target_node_id === target.id)) return '已经连接过了。';
  if (target.type === 'compare') return '对比节点只接收图片。';
  if (target.type === 'plugin') {
    const contribution = enabledNodeContribution(target.data.plugin_id, target.data.node_type)?.node;
    const existing = document.connections.filter(edge => edge.role === 'input' && edge.target_node_id === target.id);
    if (contribution && contribution.max_inputs !== null && existing.length >= contribution.max_inputs) {
      return `这个节点最多接收 ${contribution.max_inputs} 个输入。`;
    }
    return contribution ? `这个节点不接收${CANVAS_NODE_TYPE_LABELS[source.type] ?? '这类节点'}。` : null;
  }
  if (!canvasNodeAcceptsInput(target)) return '这个节点不接收输入。';
  const draft = 'generation_draft' in target.data ? target.data.generation_draft : null;
  if (draft && !canvasTargetAcceptsSource(target, source)) {
    return `${CANVAS_GENERATION_MODE_LABELS[draft.mode]}生成不接收${CANVAS_NODE_TYPE_LABELS[source.type] ?? '这类节点'}。`;
  }
  return null;
}

export function closestCanvasConnectionEndpoint(
  pointer: { x: number; y: number },
  nodes: ReadonlyArray<{
    id: string;
    left: number;
    right: number;
    top: number;
    bottom: number;
  }>,
  side: 'left' | 'right',
  maximumDistance = 32,
) {
  let nearest: { id: string; distance: number } | null = null;
  for (const node of nodes) {
    const besideNode = side === 'left' ? pointer.x < node.left : pointer.x > node.right;
    const alignedWithHandle = pointer.y >= node.top && pointer.y <= node.bottom;
    if (!besideNode || !alignedWithHandle) continue;
    const distance = Math.min(
      Math.abs(node.left - pointer.x),
      Math.abs(node.right - pointer.x),
    );
    if (distance <= maximumDistance && (!nearest || distance < nearest.distance)) {
      nearest = { id: node.id, distance };
    }
  }
  return nearest?.id ?? null;
}

/** 从这批来源拖线创建节点时，哪些生成模式收不下：来源里（分组按成员算）有它不收的素材类型。 */
export function canvasModesRejectingSources(
  document: CanvasDocument | null,
  sourceIds: readonly string[],
): Set<CanvasGenerationDraft['mode']> {
  const rejected = new Set<CanvasGenerationDraft['mode']>();
  if (!document) return rejected;
  const byId = new Map(document.nodes.map(node => [node.id, node]));
  const types = sourceIds.flatMap(id => canvasInputSourceIds(document.nodes, id))
    .flatMap(id => byId.get(id)?.type ?? []);
  for (const mode of ['text', 'image', 'video', 'audio'] as const) {
    if (types.some(type => !canvasModeAcceptsNodeType(mode, type))) rejected.add(mode);
  }
  return rejected;
}

const creationTypes = ['text', 'image', 'video', 'audio'] as const;

export function canvasUpstreamNodeTypesForTarget(document: CanvasDocument, targetId: string): ReadonlySet<string> {
  const target = document.nodes.find(node => node.id === targetId);
  if (target?.type === 'compare') return new Set(['image']);
  if (target?.type === 'plugin') {
    const contribution = enabledNodeContribution(target.data.plugin_id, target.data.node_type)?.node;
    const count = document.connections.filter(edge => edge.role === 'input' && edge.target_node_id === targetId).length;
    if (!contribution || (contribution.max_inputs !== null && count >= contribution.max_inputs)) return new Set();
    return new Set(contribution.input_modalities);
  }
  if (!target || !canvasNodeProvidesContent(target)) return new Set();
  return new Set(creationTypes.filter(type => canvasModeAcceptsNodeType(target.data.generation_draft?.mode ?? target.type, type)));
}

export function canvasConnectionCreationCapabilities(_side: 'source' | 'target') {
  return { allowEmptyNodes: true, allowUpload: false };
}

export function isCanvasHandleTap(start: CanvasPoint, end: CanvasPoint) {
  return Math.hypot(end.x - start.x, end.y - start.y) < 6;
}

/** 用户指定的落点在视口边界外也有效。仅当节点真有重叠时，沿同一列找最近的空位。 */
export function placeCanvasConnectedNode(anchor: CanvasPoint, size: CanvasSize, upstream: boolean,
  document: CanvasDocument, handleY = 0.5): CanvasPoint {
  const x = anchor.x - (upstream ? size.width : 0);
  const y = anchor.y - size.height * handleY;
  const column = document.nodes.flatMap(node => {
    if (node.type === 'group') return [];
    const occupied = canvasNodeRenderedSize(node, document.content_versions);
    return x < node.position.x + occupied.width && x + size.width > node.position.x
      ? [{ top: node.position.y, bottom: node.position.y + occupied.height }] : [];
  });
  const free = (top: number) => column.every(rect => top >= rect.bottom || top + size.height <= rect.top);
  if (free(y)) return { x, y };
  const candidates = column.flatMap(rect => [rect.bottom + CANVAS_NODE_PLACEMENT_GAP,
    rect.top - CANVAS_NODE_PLACEMENT_GAP - size.height]).sort((a, b) => Math.abs(a - y) - Math.abs(b - y));
  return { x, y: candidates.find(free)! };
}

export const CANVAS_GENERATION_MODE_LABELS: Record<CanvasGenerationDraft['mode'], string> = {
  text: '文本',
  image: '图片',
  video: '视频',
  audio: '音频',
};

function isOpenAiHkBaseUrl(baseUrl: string | null | undefined) {
  return (baseUrl ?? '').toLowerCase().includes('openai-hk.com');
}

function isTuziBaseUrl(baseUrl: string | null | undefined) {
  try {
    const host = new URL(baseUrl ?? '').hostname.toLowerCase();
    return host === 'tu-zi.com' || host.endsWith('.tu-zi.com');
  } catch {
    return false;
  }
}

function isZhenzhenBaseUrl(baseUrl: string | null | undefined) {
  try {
    const host = new URL(baseUrl ?? '').hostname.toLowerCase();
    return host === 'seedance.nz' || host.endsWith('.seedance.nz');
  } catch {
    return false;
  }
}

function isAlibabaDirectBaseUrl(baseUrl: string | null | undefined) {
  try {
    const host = new URL(baseUrl ?? '').hostname.toLowerCase();
    return host === 'dashscope.aliyuncs.com' || host === 'dashscope-intl.aliyuncs.com' || host.endsWith('.maas.aliyuncs.com');
  } catch {
    return false;
  }
}

function canvasImageModelIsRoutable(key: KeyView, model: KeyView['models'][number]) {
  if (key.provider === 'comfyui') return model.workflow_inputs != null;
  if (key.provider === 'jimeng_cli' || key.provider === 'pippit_cli' || key.provider === 'web_account') return model.protocol === key.provider;
  if (key.provider === 'chatgpt') return model.id === 'gpt-image-2';
  if (key.provider === 'evolink') return (isEvolinkMidjourney(model.id, key.provider) || Boolean(evolinkImageSpec(model.id)))
    && (!model.protocol || model.protocol === 'evolink');
  if (key.provider === 'nano_banana') return false;
  const family = imageControlCaps(model.id, key.provider).family;
  if (family === 'midjourney' || key.provider === 'openrouter') return true;
  if (!['openai', 'midjourney', 'seedream', 'tokendance', 'custom'].includes(key.provider)) {
    return false;
  }
  return model.protocol == null || ['openai', 'ark', 'xai-image', 'minimax-image', 'agnes-image', 'modelscope-image', 'gemini-interactions', 'dashscope-image', 'runninghub-workflow', 'runninghub-app'].includes(model.protocol);
}

function canvasVideoModelIsRoutable(key: KeyView, model: KeyView['models'][number]) {
  if (key.provider === 'jimeng_cli' || key.provider === 'pippit_cli' || key.provider === 'web_account') return model.protocol === key.provider;
  const protocol = model.protocol ?? (() => {
    const id = model.id.toLowerCase();
    if (key.provider === 'seedance') return 'seedance';
    if (key.provider === 'openrouter') return 'openrouter';
    if (key.provider === 'tokendance') {
      if (id.includes('seedance')) return 'seedance';
      if (id.includes('happyhorse')) return 'dashscope';
      if (isHappyWanVideoModel(id)) return 'happywan';
      if (isMagiVideoModel(id)) return 'magi';
      if (klingGeneration(id)) return 'klingai';
    }
    if (key.provider === 'evolink') return (klingGeneration(id) || isMagiVideoModel(id) || isHappyWanVideoModel(id)) ? 'evolink' : null;
    if (id.startsWith('kling') && isOpenAiHkBaseUrl(key.base_url)) return 'kling';
    if (isHappyWanVideoModel(id) && isAlibabaDirectBaseUrl(key.base_url)) return 'happywan';
    if (klingGeneration(id) && isTuziBaseUrl(key.base_url)) return 'klingai';
    if (isViduVideoModel(id) && isTuziBaseUrl(key.base_url)) return 'vidu';
    if (isMagiVideoModel(id) && isTuziBaseUrl(key.base_url)) return 'magi';
    if (isHappyWanVideoModel(id) && isTuziBaseUrl(key.base_url)) return 'happywan';
    if ((isMagiVideoModel(id) || isHappyWanVideoModel(id)) && isZhenzhenBaseUrl(key.base_url)) return 'zhenzhen-video';
    return null;
  })();
  if (!['seedance', 'kling', 'klingai', 'evolink', 'dashscope', 'openrouter', 'vidu', 'magi', 'happywan', 'zhenzhen-video', 'xai-video', 'minimax-video', 'agnes-video', 'modelscope-video', 'gemini-omni', 'runninghub-workflow', 'runninghub-app'].includes(String(protocol))) return false;
  // Canvas Runner 明确拒绝 HappyHorse video-edit：它只收公网 URL，画布内容是本地版本。
  return protocol !== 'dashscope' || !model.id.toLowerCase().includes('video-edit');
}

export type CanvasAudioFamily = 'speech' | 'music';

/** 音频模型属于语音还是音乐（「自动」与局域网模型按第一个成员判断）；不是可执行的音频模型返回 null。 */
export function canvasAudioFamily(key: KeyView, model: KeyView['models'][number]): CanvasAudioFamily | null {
  const channel = routeChannel(key, model);
  return audioCapsOf(channel.model.id, channel.key.provider, channel.model.protocol)?.family ?? null;
}

/** 草稿对应的偏好槽位：音乐模型的音频草稿记在 music，其余按生成模式。 */
export function canvasGenerationSlot(
  keys: readonly KeyView[],
  draft: Pick<CanvasGenerationDraft, 'mode' | 'alias' | 'model'>,
): CanvasGenerationSlot {
  if (draft.mode !== 'audio') return draft.mode;
  const key = providerForAlias(keys, draft.alias);
  const model = key?.models.find(candidate => candidate.id === draft.model);
  return key && model && canvasAudioFamily(key, model) === 'music' ? 'music' : 'audio';
}

export function canvasGenerationModelSupportsMode(
  key: KeyView,
  model: KeyView['models'][number],
  mode: CanvasGenerationDraft['mode'],
  options: { editingExistingVideo?: boolean; audioFamily?: CanvasAudioFamily } = {},
): boolean {
  // 「自动」与局域网 Atelier 的模型要每个成员都能跑：换到任何一家都不会因为能力不够失败。
  if (hasChannelMembers(key, model.id)) {
    const members = routeMemberChoices(key, model);
    return members.length > 0
      && members.every(member => canvasGenerationModelSupportsMode(member.key, member.model, mode, options));
  }
  return modelModality(model, key) === mode
    && (mode !== 'image' || canvasImageModelIsRoutable(key, model))
    && (mode !== 'video' || canvasVideoModelIsRoutable(key, model))
    && (!options.editingExistingVideo || supportsCanvasVideoEdit(model.id, model.protocol))
    && (mode !== 'audio'
      || (supportsCanvasAudioGeneration(model.id, key.provider, model.protocol)
        && (!options.audioFamily
          || audioCapsOf(model.id, key.provider, model.protocol)?.family === options.audioFamily)))
    && (mode !== 'text' || supportsCanvasTextGeneration(model));
}

export function firstCanvasGenerationModel(
  keys: readonly KeyView[],
  mode: CanvasGenerationDraft['mode'],
  audioFamily?: CanvasAudioFamily,
) {
  for (const key of keys) {
    const model = key.models.find(candidate => canvasGenerationModelSupportsMode(key, candidate, mode, { audioFamily }));
    if (model) return { key, model };
  }
  return null;
}

function preferredCanvasGenerationModel(
  keys: readonly KeyView[],
  mode: CanvasGenerationDraft['mode'],
  preference: CanvasGenerationDefault | undefined,
  audioFamily?: CanvasAudioFamily,
) {
  const selection = preference?.selection;
  if (!selection) return null;
  const key = providerForAlias(keys, selection.alias);
  const model = key?.models.find(candidate => candidate.id === selection.model);
  return key && model && canvasGenerationModelSupportsMode(key, model, mode, { audioFamily })
    ? { key, model }
    : null;
}

function defaultCanvasGenerationParams(mode: CanvasGenerationDraft['mode']): JobParams {
  if (mode === 'image') return { n: 1 };
  if (mode === 'video') {
    return {
      duration: 5,
      ratio: '16:9',
      resolution: '720p',
      frame_mode: 'auto',
      generate_audio: true,
    };
  }
  // 语音参数在下面按所选模型的协议归一：音色、格式取该协议的默认值。
  if (mode === 'audio') return { speed: 1 };
  return { n: 1, reasoning_effort: 'auto' };
}

function normalizedCanvasGenerationParams(
  key: KeyView,
  model: KeyView['models'][number],
  mode: CanvasGenerationDraft['mode'],
  current: JobParams,
): JobParams {
  // 「自动」与局域网 Atelier 按第一个成员归一，图片尺寸 / 质量的可选范围取成员交集。
  if (hasChannelMembers(key, model.id)) {
    const channel = routeChannel(key, model);
    if (mode !== 'image') return normalizedCanvasGenerationParams(channel.key, channel.model, mode, current);
    return normalizeCanvasImageParams(
      channel.model.id, channel.key.provider, current, channel.key.base_url, selectionImageCaps(key, model.id),
    );
  }
  if (mode === 'image') {
    return normalizeCanvasImageParams(
      model.id,
      key.provider,
      current,
      key.base_url,
      selectionImageCaps(key, model.id),
    );
  }
  if (mode === 'video') return normalizeCanvasVideoParams(model.id, model.protocol, current);
  if (mode === 'audio') {
    return normalizeCanvasAudioParams(model.id, key.provider, model.protocol, current);
  }
  return normalizeCanvasTextParams(model.protocol, current);
}

export function canvasGenerationSlotMode(slot: CanvasGenerationSlot): CanvasGenerationMode {
  return slot === 'music' ? 'audio' : slot;
}

export function canvasGenerationSlotAudioFamily(slot: CanvasGenerationSlot): CanvasAudioFamily | undefined {
  return slot === 'music' ? 'music' : slot === 'audio' ? 'speech' : undefined;
}

export function canvasGenerationPreferenceForModel<M extends CanvasGenerationSlot>(
  key: KeyView,
  model: KeyView['models'][number],
  slot: M,
  current: JobParams = {},
): CanvasGenerationDefault<M> | null {
  const mode = canvasGenerationSlotMode(slot);
  if (!canvasGenerationModelSupportsMode(key, model, mode, { audioFamily: canvasGenerationSlotAudioFamily(slot) })) return null;
  const normalized = withoutUnrememberedParams(mode, normalizedCanvasGenerationParams(
    key,
    model,
    mode,
    { ...defaultCanvasGenerationParams(mode), ...current },
  ));
  return {
    selection: { alias: storedAlias(key), model: model.id },
    // 音乐的首数与歌词、音频的任务/字幕/翻配设置是当次的决定：偏好只留能记住的字段（多一个键服务端 422）。
    params: (slot === 'music' || slot === 'audio' ? rememberedParams(slot, normalized) : normalized) as CanvasGenerationParamsByMode[M],
  };
}

function rememberedParams(slot: CanvasGenerationSlot, params: JobParams): Record<string, unknown> {
  return Object.fromEntries(CANVAS_REMEMBERED_PARAM_KEYS[slot].flatMap(key => (
    params[key] === undefined || params[key] === null ? [] : [[key, params[key]]]
  )));
}

/** 生成偏好里能记住的参数（与服务端 Canvas*DefaultParams 逐字段对应，多一个键整份偏好 422）。
 *  张数 n 不在里面：每次出几张是当次的决定，不跟着上一次走。
 *  视频生成方式 frame_mode 也不在里面：新视频节点一律从全能参考开始，首尾帧是当次的选择。 */
const CANVAS_REMEMBERED_PARAM_KEYS: Record<CanvasGenerationSlot, readonly string[]> = {
  text: ['temperature', 'max_tokens', 'reasoning_effort'],
  image: ['ratio', 'resolution', 'size', 'size_mode', 'custom_size', 'quality', 'complexity', 'thinking_level'],
  video: ['duration', 'ratio', 'resolution', 'mode', 'generate_audio', 'watermark'],
  audio: ['voice', 'response_format', 'speed', 'loudness', 'pitch', 'instructions'],
  music: ['instrumental'],
};

/** 偏好文件里旧版本记下的 frame_mode 不再生效，读写两头都去掉。 */
function withoutUnrememberedParams(mode: CanvasGenerationMode, params: JobParams): JobParams {
  if (mode !== 'video') return params;
  const { frame_mode: _frameMode, ...rest } = params;
  return rest;
}

/** 出图后把这次的模型和参数记成该类型的生成偏好，之后新建的节点从它开始。
 *  张数保留偏好里原来的值。和当前偏好相同时返回 null，不必写回。 */
export function canvasGenerationDefaultFromDraft(
  draft: CanvasGenerationDraft,
  current: CanvasGenerationDefault,
  slot: CanvasGenerationSlot = draft.mode,
): CanvasGenerationDefault | null {
  if (!draft.model) return null;
  const params = rememberedParams(slot, draft.params);
  const count = (current.params as { n?: unknown }).n;
  if (count !== undefined) params.n = count;
  const next = {
    selection: { alias: draft.alias, model: draft.model },
    params,
  } as CanvasGenerationDefault;
  return JSON.stringify(next) === JSON.stringify(current) ? null : next;
}

export function createCanvasGenerationDraft(
  keys: readonly KeyView[],
  mode: CanvasGenerationDraft['mode'],
  options: {
    prompt?: string;
    inputPolicy?: CanvasGenerationDraft['input_policy'];
    preference?: CanvasGenerationDefault;
    /** 音频节点：只在语音或音乐模型里选。 */
    audioFamily?: CanvasAudioFamily;
    /** 调用方指定的参数（如分镜的画幅、首帧模式），盖在默认值与偏好之上，再按所选模型归一。 */
    paramOverrides?: JobParams;
    now?: string;
  } = {},
): CanvasGenerationDraft {
  const preferred = preferredCanvasGenerationModel(keys, mode, options.preference, options.audioFamily);
  const selected = preferred ?? firstCanvasGenerationModel(keys, mode, options.audioFamily);
  const model = selected?.model.id ?? '';
  const mayApplyPreferenceParams = preferred || options.preference?.selection === null;
  const sourceParams = {
    ...(mayApplyPreferenceParams
      ? {
        ...defaultCanvasGenerationParams(mode),
        ...withoutUnrememberedParams(mode, (options.preference?.params ?? {}) as JobParams),
      }
      : defaultCanvasGenerationParams(mode)),
    ...options.paramOverrides,
  };
  const params = !selected
    ? {}
    : normalizedCanvasGenerationParams(selected.key, selected.model, mode, sourceParams);
  return {
    mode,
    prompt: options.prompt ?? '',
    input_policy: 'all_connected',
    model,
    alias: selected ? storedAlias(selected.key) : null,
    params,
    updated_at: options.now ?? new Date().toISOString(),
  };
}

export function resolveCanvasGenerationDraft(
  node: CanvasNode,
  keys: readonly KeyView[],
  textPreference?: CanvasGenerationDefault<'text'>,
): CanvasGenerationDraft | null {
  if (node.type === 'image_edit' || !('generation_draft' in node.data)) return null;
  if (node.data.generation_draft) return node.data.generation_draft;
  // 文本的生成能力由节点类型决定，MCP / 素材库创建的正文也可在首次操作时配置。
  return node.type === 'text' ? createCanvasGenerationDraft(keys, 'text', {
    inputPolicy: 'all_connected',
    preference: textPreference,
  }) : null;
}

/** 按拖拽后的顺序重排某个节点的直连输入（不含首尾帧槽位）。
 *
 *  参考素材的顺序就是输入连线在文档里的顺序：前端「图片1 / 图片2」编号与后端提交顺序都按它算。
 *  orderedSourceIds 是界面上参考素材的顺序（分组已展开成成员）。只在这几条连线原来占的
 *  下标里换位，其他连线的位置不动。顺序没变时原样返回。 */
export function reorderCanvasInputConnections(
  document: CanvasDocument,
  targetNodeId: string,
  orderedSourceIds: readonly string[],
): CanvasDocument {
  const isDirectInput = (connection: CanvasConnection) => (
    connection.role === 'input' && !connection.slot && connection.target_node_id === targetNodeId
  );
  const slots = document.connections.flatMap((connection, index) => isDirectInput(connection) ? [index] : []);
  const position = new Map(orderedSourceIds.map((id, index) => [id, index]));
  // 连的是分组时按成员里排得最靠前的那个算：分组整包移动，成员之间的顺序归分组自己管。
  const target = document.nodes.find(node => node.id === targetNodeId);
  const rank = (connection: CanvasConnection) => Math.min(
    ...canvasInputSourceIds(document.nodes, connection.source_node_id, target).map(id => position.get(id) ?? Infinity),
  );
  const sorted = slots
    .map(index => document.connections[index])
    .sort((a, b) => rank(a) - rank(b));
  if (sorted.every((connection, index) => connection === document.connections[slots[index]])) return document;
  const connections = [...document.connections];
  slots.forEach((slot, index) => { connections[slot] = sorted[index]; });
  return { ...document, connections };
}

export function createConnectedCanvasSurface(
  document: CanvasDocument,
  sourceNodeId: string,
  draft: CanvasGenerationDraft,
  ids: { nodeId: string; connectionId: string },
  surfaceType: 'image' | 'video',
  annotated = false,
): CanvasDocument | null {
  if (
    document.nodes.some(node => node.id === ids.nodeId)
    || document.connections.some(connection => connection.id === ids.connectionId)
  ) return null;
  const source = document.nodes.find(node => node.id === sourceNodeId);
  if (!source || !canvasNodeHasCurrentContent(source, document.content_versions)) return null;
  const sourceWidth = source.size?.width ?? (source.type === 'text' ? 256 : 320);
  // 文本来源在提示词里引用；图片 / 视频 / 音频只连线，作为参考素材提交（连线即输入，不需要 @）。
  const token = source.type === 'text' ? `@[node:${source.id}]` : '';
  const prompt = [draft.prompt.trim(), token].filter(Boolean).join(' ');
  const configSize = CANVAS_DEFAULT_NODE_SIZE;
  const base = {
    id: ids.nodeId,
    title: `${CANVAS_GENERATION_MODE_LABELS[draft.mode]}生成`,
    position: placeCanvasNodeWithoutOverlap(
      { x: source.position.x + sourceWidth + 96, y: source.position.y },
      document.nodes,
      configSize,
      undefined,
      node => canvasNodeRenderedSize(node, document.content_versions),
    ),
    z_index: 0,
  };
  const connectedDraft = { ...draft, prompt, input_policy: 'all_connected' as const };
  const configNode: CanvasNode = { ...base, type: surfaceType, data: {
    current_version_id: null, active_run_id: null, generation_draft: connectedDraft,
    display: { fit: 'contain', free_resize: false },
  } };
  const nodes = [...document.nodes, configNode];
  if (!canCreateCanvasInputConnection({ ...document, nodes }, {
    source: source.id,
    target: configNode.id,
  })) return null;
  return {
    ...document,
    nodes,
    connections: [...document.connections, {
      id: ids.connectionId,
      role: 'input',
      ...(annotated ? { annotated: true } : {}),
      source_node_id: source.id,
      target_node_id: configNode.id,
    }],
  };
}

export function normalizeCanvasImageParams(
  model: string,
  provider: string | null | undefined,
  current: JobParams,
  baseUrl?: string | null,
  capsOverride?: ImageControlCaps,
): JobParams {
  const caps = capsOverride ?? imageControlCaps(model, provider, baseUrl);
  const { reference_images: _images, reference_videos: _videos, reference_audios: _audios, quality, ...retained } = current;
  const params = normalizeImageSizeParams(model, provider, baseUrl, retained, capsOverride);
  if (isEvolinkMidjourney(model, provider)) {
    for (const field of ['bot_type', 'mode', 'mj_version', 'mj_profile', 'mj_style_raw', 'mj_hd', 'mj_cref', 'mj_cw', 'mj_oref', 'mj_ow']) delete params[field];
  }
  params.n = caps.family === 'midjourney' ? MJ_IMAGES_PER_TASK : Math.max(1, Math.min(caps.maxCount ?? 4, Number(current.n) || 1));
  if (caps.qualities?.length) {
    params.quality = caps.qualities.includes(quality as Quality) ? quality : caps.qualities[0];
  }
  return params;
}

export function supportsCanvasTextReasoning(protocol: string | null | undefined) {
  return protocol === 'openai-responses' || protocol === 'agy_cli';
}

/** 能不能调用由服务端判（`text_unsupported`，openai_text.text_callable），这里不另抄协议表（ADR-0044）。 */
export function supportsCanvasTextGeneration(model: Pick<KeyModel, 'text_unsupported'>) {
  return !model.text_unsupported;
}

export function normalizeCanvasTextParams(
  protocol: string | null | undefined,
  current: JobParams,
): JobParams {
  const params: JobParams = {
    n: Math.max(1, Math.min(4, Number(current.n) || 1)),
  };
  if (protocol === 'agy_cli') {
    if (current.agy_effort) params.agy_effort = current.agy_effort;
    return params;
  }
  if (typeof current.temperature === 'number' && protocol !== 'openai-responses') {
    params.temperature = current.temperature;
  }
  if (typeof current.max_tokens === 'number') params.max_tokens = current.max_tokens;
  if (
    supportsCanvasTextReasoning(protocol)
    && ['auto', 'low', 'medium', 'high', 'xhigh'].includes(String(current.reasoning_effort))
  ) {
    params.reasoning_effort = current.reasoning_effort;
  }
  return params;
}

export function supportsCanvasAudioGeneration(
  model: string,
  provider: string | null | undefined,
  protocol: string | null | undefined,
) {
  return audioProtocolOf(model, provider, protocol) !== null;
}

export function normalizeCanvasAudioParams(
  model: string,
  provider: string | null | undefined,
  protocol: string | null | undefined,
  current: JobParams,
): JobParams {
  const caps = audioCapsOf(model, provider, protocol);
  if (!caps) return {};
  return caps.family === 'music'
    ? musicDraftParams(caps, model, current as Record<string, unknown>)
    : normalizeSpeechParams(caps, current as Record<string, unknown>);
}

export function canvasVideoEditCaps(
  model: string,
  protocol: string | null | undefined,
  cliEdition?: KeyView["cli_edition"], declared?: KeyView["models"][number],
): VideoControlCaps {
  return videoControlCaps(model, protocol, cliEdition, declared);
}

/** 视频生成配置当前是不是首尾帧模式，及最多几个帧槽位。判据与生成面板（CanvasGenerationComposer）一致：
 *  有视频参考时只能全能参考；模型支持全能参考且选的是 auto 时走全能参考，否则走能力表第一种。 */
export function canvasVideoFrameSlotMode(
  draft: CanvasGenerationDraft,
  providers: readonly KeyView[],
  editingExistingVideo: boolean,
): { usesFrameSlots: boolean; maxFrames: number } {
  if (draft.mode !== 'video') return { usesFrameSlots: false, maxFrames: 0 };
  const key = providerForAlias(providers, draft.alias);
  const model = key?.models.find(candidate => candidate.id === draft.model);
  if (!key || !model) {
    const slots = ['first', 'last', 'firstlast'].includes(String(draft.params.frame_mode));
    return { usesFrameSlots: slots, maxFrames: slots ? 2 : 0 };
  }
  const channel = routeChannel(key, model);
  const caps = canvasVideoEditCaps(channel.model.id, channel.model.protocol, channel.key.cli_edition, channel.model);
  const modes = editingExistingVideo ? caps.modes.filter(mode => mode === 'omni') : caps.modes;
  const omni = modes.includes('omni') && (editingExistingVideo || draft.params.frame_mode === 'auto');
  const usesFrameSlots = !omni && (modes[0] ?? 'firstlast') === 'firstlast';
  return { usesFrameSlots, maxFrames: usesFrameSlots ? caps.maxFrames : 0 };
}

export function supportsCanvasVideoEdit(
  model: string,
  protocol: string | null | undefined,
): boolean {
  const caps = canvasVideoEditCaps(model, protocol);
  // Canvas Content Version 永远是服务端本地文件；HappyHorse video-edit 只收公网 URL，
  // 不能把“协议支持”冒充成“当前空间可执行”。Seedance 会走项目已有 OSS 中转。
  // 可灵的参考视频是「特征参考」（feature_video），不是编辑底片，不能冒充视频编辑。
  return caps.supportsReferenceVideo && caps.family !== 'happyhorse' && caps.family !== 'klingai';
}

export function normalizeCanvasVideoParams(
  model: string,
  protocol: string | null | undefined,
  current: JobParams,
  editingExistingVideo = false,
): JobParams {
  const caps = canvasVideoEditCaps(model, protocol);
  const {
    duration: currentDuration,
    resolution: currentResolution,
    ratio: currentRatio,
    mode: currentQuality,
    frame_mode: currentFrameMode,
    video_task: currentVideoTask,
    generate_audio: currentGenerateAudio,
    watermark: currentWatermark,
    reference_images: _referenceImages,
    reference_videos: _referenceVideos,
    reference_audios: _referenceAudios,
    n: _count,
    size: _size,
    quality: _imageQuality,
    mask_image: _mask,
    angle_horizontal: _angleHorizontal,
    angle_pitch: _anglePitch,
    angle_distance: _angleDistance,
    angle_wide: _angleWide,
    voice: _voice,
    speed: _speed,
    loudness: _loudness,
    pitch: _pitch,
    subtitles: _subtitles,
    dub_language: _dubLanguage,
    dub_video: _dubVideo,
    audio_task: _audioTask,
    response_format: _responseFormat,
    instructions: _instructions,
    temperature: _temperature,
    max_tokens: _maxTokens,
    ...retained
  } = current;
  const params: JobParams = { ...retained };

  if (caps.durations.length) {
    const duration = Number(currentDuration);
    params.duration = Number.isFinite(duration) && currentDuration != null
      ? nearestDuration(caps.durations, duration)
      : caps.durations.includes(5) ? 5 : caps.durations[0];
  }
  if (caps.resolutions.length) {
    params.resolution = caps.resolutions.includes(String(currentResolution))
      ? String(currentResolution)
      : caps.resolutions[0];
  }
  if (caps.ratios.length) {
    params.ratio = caps.ratios.includes(String(currentRatio))
      ? String(currentRatio)
      // 模型支持「自适应」时默认用它，按首帧 / 参考图的朝向出片，竖图不用再手动改比例。
      : caps.ratios.includes('adaptive') ? 'adaptive'
        : caps.ratios.includes('16:9') ? '16:9' : caps.ratios[0];
  }
  if (caps.qualities?.length) {
    params.mode = caps.qualities.includes(currentQuality as VideoQuality)
      ? currentQuality
      : caps.qualities[0];
  }
  if (caps.supportsAudio) {
    params.generate_audio = typeof currentGenerateAudio === 'boolean'
      ? currentGenerateAudio
      : true;
  }
  if (caps.supportsWatermark) {
    params.watermark = typeof currentWatermark === 'boolean' ? currentWatermark : false;
  }
  if (caps.videoTasks?.length) {
    const desired: VideoTask = editingExistingVideo && (!currentVideoTask || currentVideoTask === 'generate')
      ? (caps.videoTasks.includes('edit') ? 'edit' : caps.videoTasks[0])
      : (caps.videoTasks.includes(currentVideoTask as VideoTask) ? currentVideoTask as VideoTask : caps.videoTasks[0]);
    if (desired !== 'generate') params.video_task = desired;
  }
  const supportsFrameSlots = caps.modes.includes('firstlast');
  const supportsOmni = caps.modes.includes('omni');
  const usesFrameSlots = ['first', 'last', 'firstlast'].includes(String(currentFrameMode));
  if (editingExistingVideo || (!supportsFrameSlots && supportsOmni)) {
    params.frame_mode = 'auto';
  } else if (!supportsOmni && supportsFrameSlots) {
    params.frame_mode = 'firstlast';
  } else if (usesFrameSlots || currentFrameMode === 'auto') {
    params.frame_mode = currentFrameMode;
  } else {
    params.frame_mode = supportsOmni ? 'auto' : 'firstlast';
  }
  return params;
}

/** 生成动作无法提交的原因。按钮保持可点击，由点击动作把原因交给画布顶部反馈。 */
export type CanvasGenerateBlock = {
  kind: 'no_model_available' | 'no_model_selected' | 'no_prompt';
  message: string;
};

export function canvasGenerateBlock(input: {
  mode: CanvasGenerationDraft['mode'];
  modelChoiceCount: number;
  keyCount: number;
  alias: string | null | undefined;
  modelSelected: boolean;
  prompt: string;
  allowEmptyPrompt?: boolean;
  /** 连上且有内容的输入数；有输入时提示词可以留空，连上的内容直接作为输入。 */
  connectedInputCount?: number;
}): CanvasGenerateBlock | null {
  if (input.modelChoiceCount === 0) {
    const label = CANVAS_GENERATION_MODE_LABELS[input.mode];
    return {
      kind: 'no_model_available',
      message: input.keyCount === 0
        ? '还没有配置任何模型密钥。'
        : `已配置的密钥里没有能做${label}生成的模型。`,
    };
  }
  if (!input.alias || !input.modelSelected) {
    return { kind: 'no_model_selected', message: '先在上方选择一个生成模型。' };
  }
  if (!input.prompt.trim() && !input.allowEmptyPrompt && !input.connectedInputCount) {
    return { kind: 'no_prompt', message: '先填写提示词。' };
  }
  return null;
}
