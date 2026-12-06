import { canvasMediaUrl } from '@/api/canvas';
import { readablePromptVariables } from './promptVariables';
import type {
  CanvasAnnotationDelivery,
  CanvasConnection,
  CanvasContentNode,
  CanvasContentVersion,
  CanvasNode,
} from '@/schema/canvas';

export type CanvasMentionKind = 'text' | 'image' | 'video' | 'audio';

export interface CanvasMaterialReference {
  nodeId: string;
  versionId: string;
  kind: CanvasMentionKind;
  title: string;
  text?: string;
  previewUrl?: string;
  annotated?: boolean;
  /** 带标注连线上的发送形式（原样取自连线，缺省 = 支持时发标注层）。 */
  annotationDelivery?: CanvasAnnotationDelivery;
}

export interface CanvasMentionReference extends CanvasMaterialReference {
  label: string;
}

const MENTION_PATTERN = /@\[node:([^\]]+)\]/g;

export interface CanvasMentionMatch {
  token: string;
  nodeId: string;
  index: number;
}

export function canvasMentionToken(nodeId: string): string {
  return `@[node:${nodeId}]`;
}

export function canvasMentionNodeIds(prompt: string): string[] {
  return canvasMentionMatches(prompt).map(match => match.nodeId);
}

export function canvasMentionMatches(prompt: string): CanvasMentionMatch[] {
  return Array.from(prompt.matchAll(MENTION_PATTERN), match => ({
    token: match[0],
    nodeId: match[1],
    index: match.index,
  }));
}

export function appendCanvasMentionToken(prompt: string, nodeId: string): string {
  if (canvasMentionNodeIds(prompt).includes(nodeId)) return prompt;
  const token = canvasMentionToken(nodeId);
  return prompt.trim() ? `${prompt.trimEnd()} ${token}` : token;
}

export function removeCanvasMentionTokens(
  prompt: string,
  nodeIds: ReadonlySet<string>,
): string {
  if (nodeIds.size === 0) return prompt;
  return prompt.replace(MENTION_PATTERN, (token, nodeId: string) => (
    nodeIds.has(nodeId) ? '' : token
  ));
}

export function missingCanvasMentionIds(
  prompt: string,
  references: readonly CanvasMentionReference[],
): string[] {
  const available = new Set(references.map(reference => reference.nodeId));
  return [...new Set(canvasMentionNodeIds(prompt).filter(nodeId => !available.has(nodeId)))];
}

/** 一条 input 连线的源，展开成真正参与这次生成的节点 id。
 *
 *  分组是「素材包」：连的是包，进模型的是包里的成员，顺序即 member_node_ids。这里的顺序
 *  同时决定提示词里的「图片1 / 图片2」编号，必须与后端 canvas_runs.canvas_input_sources
 *  的展开逐条对齐——两边不一致的话，画师在卡片上看到的编号指的不是同一张图。 */
export function canvasInputSourceIds(
  nodes: readonly CanvasNode[],
  sourceNodeId: string,
  target?: CanvasNode,
): string[] {
  const source = nodes.find(node => node.id === sourceNodeId);
  if (!source) return [];
  if (source.type !== 'group') return [sourceNodeId];
  const byId = new Map(nodes.map(node => [node.id, node]));
  // 素材包按目标收得下的类型过滤：图片生成节点连了一个带视频的分组，视频不进参考。
  return source.data.member_node_ids.filter(id => {
    const member = byId.get(id);
    // 目标节点自己也在这个组里时，不把自己当参考。
    return Boolean(member && member.id !== target?.id && canvasTargetAcceptsSource(target, member));
  });
}

/** 生成模式收哪几类素材节点；没列出的模式（文本、视频）由模型能力决定，这里不限。
 *  音频收图片、音频与视频（Seed Audio 的参考素材与翻配底片）；只收文本的语音模型在提交时按能力报错，和视频一样。
 *  与后端 canvas_runs._ACCEPTED_INPUT_NODE_TYPES 是同一张表，改一边必须改另一边。 */
const ACCEPTED_INPUT_NODE_TYPES: Partial<Record<string, ReadonlySet<string>>> = {
  image: new Set(['text', 'image']),
  audio: new Set(['text', 'image', 'audio', 'video']),
};
const MEDIA_NODE_TYPES: ReadonlySet<string> = new Set(['text', 'image', 'video', 'audio']);

export function canvasTargetAcceptsSource(target: CanvasNode | undefined, source: CanvasNode): boolean {
  if (!target || !MEDIA_NODE_TYPES.has(source.type)) return true;
  const draft = 'generation_draft' in target.data ? target.data.generation_draft : null;
  return !draft || canvasModeAcceptsNodeType(draft.mode, source.type);
}

export function canvasModeAcceptsNodeType(mode: string, nodeType: string): boolean {
  const accepted = ACCEPTED_INPUT_NODE_TYPES[mode];
  return !accepted || !MEDIA_NODE_TYPES.has(nodeType) || accepted.has(nodeType);
}

export function buildCanvasMentionReferences(
  projectId: string,
  surface: CanvasNode,
  nodes: readonly CanvasNode[],
  connections: readonly CanvasConnection[],
  contentVersions: Readonly<Record<string, CanvasContentVersion>>,
  mediaUrl?: (versionId: string, displayWidth?: number) => string,
): CanvasMentionReference[] {
  const nodesById = new Map(nodes.map(node => [node.id, node]));
  const seen = new Set<string>();
  return labelCanvasMentionReferences(connections.flatMap(connection => {
    if (connection.role !== 'input' || connection.target_node_id !== surface.id) return [];
    return canvasInputSourceIds(nodes, connection.source_node_id, surface).flatMap(sourceId => {
      if (seen.has(sourceId)) return [];
      seen.add(sourceId);
      const node = nodesById.get(sourceId);
      const annotatedEdge = connections.find(edge => edge.role === 'input' && edge.target_node_id === surface.id
        && edge.source_node_id === sourceId && edge.annotated);
      const material = node
        ? canvasMaterialReference(projectId, node, contentVersions, !!annotatedEdge, mediaUrl)
        : null;
      const delivery = annotatedEdge?.role === 'input' ? annotatedEdge.annotation_delivery : null;
      return material ? [delivery ? { ...material, annotationDelivery: delivery } : material] : [];
    });
  }));
}

/** 按排列顺序给参考素材编号：各类型分别计数（图片1、视频1、图片2…）。 */
export function labelCanvasMentionReferences(
  materials: readonly CanvasMaterialReference[],
): CanvasMentionReference[] {
  const counts: Record<CanvasMentionKind, number> = { text: 0, image: 0, video: 0, audio: 0 };
  return materials.map(material => {
    const index = counts[material.kind] + 1;
    counts[material.kind] = index;
    return {
      ...material,
      label: `${mentionKindLabel(material.kind)}${index}`,
    };
  });
}

export function buildCanvasMaterialReferences(
  projectId: string,
  nodes: readonly CanvasNode[],
  contentVersions: Readonly<Record<string, CanvasContentVersion>>,
  mediaUrl?: (versionId: string, displayWidth?: number) => string,
): CanvasMaterialReference[] {
  return nodes.flatMap(node => {
    const reference = canvasMaterialReference(projectId, node, contentVersions, false, mediaUrl);
    return reference ? [reference] : [];
  });
}

export function mentionKindLabel(kind: CanvasMentionKind): string {
  if (kind === 'image') return '图片';
  if (kind === 'video') return '视频';
  if (kind === 'audio') return '音频';
  return '文本';
}

function isMentionContentNode(node: CanvasNode): node is CanvasContentNode {
  return node.type === 'text' || node.type === 'image' || node.type === 'video' || node.type === 'audio';
}

function canvasMaterialReference(
  projectId: string,
  node: CanvasNode,
  contentVersions: Readonly<Record<string, CanvasContentVersion>>,
  annotated = false,
  mediaUrl?: (versionId: string, displayWidth?: number) => string,
): CanvasMaterialReference | null {
  if (!isMentionContentNode(node)) return null;
  const versionId = annotated && node.type === 'image' && node.data.annotation?.rendered_version_id
    ? node.data.annotation.rendered_version_id : node.data.current_version_id;
  const version = versionId ? contentVersions[versionId] : undefined;
  if (!version || version.kind !== node.type) return null;
  return {
    nodeId: node.id,
    ...(annotated ? { annotated: true } : {}),
    versionId: version.version_id,
    kind: version.kind,
    title: node.title,
    text: version.kind === 'text' ? readablePromptVariables(version.text) : undefined,
    // 这个 URL 只喂给素材芯片和 w-64 的悬浮详情，两处都是小图。
    previewUrl: version.kind === 'text'
      ? undefined
      : mediaUrl
        ? mediaUrl(version.version_id, version.kind === 'image' ? 256 : undefined)
        : canvasMediaUrl(projectId, version.version_id, version.kind === 'image' ? 256 : undefined),
  };
}
