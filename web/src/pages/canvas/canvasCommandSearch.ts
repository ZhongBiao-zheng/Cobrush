import type { AppIcon } from '@/components/ui/icons';
import { settleResultStack } from '@/lib/canvasResultStacks';
import type { CanvasContentVersion, CanvasDocument, CanvasNode } from '@/schema/canvas';

/** ⌘K 面板里的一条节点：从文档里摘出能搜的三段文字与「最近」用的时间。 */
export interface CanvasSearchEntry {
  id: string;
  type: CanvasNode['type'];
  /** image_edit 区分局部修改与扩图，其余与 type 相同。 */
  kind: CanvasNode['type'] | 'outpaint';
  title: string;
  /** 生成提示词（草稿优先，没有草稿时取当前版本冻结的提示词），空白已压成单个空格。 */
  prompt: string;
  /** 文本节点当前版本的正文，空白已压成单个空格。 */
  body: string;
  /** 当前版本的创建时间与生成草稿的更新时间取较晚者；分组、对比等没有内容的节点为 null。 */
  touchedAt: number | null;
  order: number;
}

export type CanvasMatchRange = readonly [start: number, end: number];

export interface CanvasNodeSearchResult {
  entry: CanvasSearchEntry;
  label: string;
  labelRanges: readonly CanvasMatchRange[];
  /** 右侧次要文字：命中提示词或正文时是命中片段，否则是类型名。 */
  detail: string;
  detailRanges: readonly CanvasMatchRange[];
}

/** 面板里的一条命令。别名只用于过滤（英文关键词），不显示。 */
export interface CanvasCommand {
  id: string;
  label: string;
  icon: AppIcon;
  aliases?: readonly string[];
  shortcut?: string;
  /** 打开面板时求值；返回 false 的命令不显示（如没有可撤销的操作）。 */
  available?: () => boolean;
  run: () => void;
}

const KIND_LABELS: Record<CanvasSearchEntry['kind'], string> = {
  text: '文本',
  image: '图片',
  video: '视频',
  audio: '音频',
  group: '分组',
  layer_stack: '图层',
  plugin: '插件',
  image_edit: '局部修改',
  outpaint: '扩图',
  compare: '对比',
};

export const CANVAS_SEARCH_RECENT_LIMIT = 6;
export const CANVAS_SEARCH_RESULT_LIMIT = 30;
const UNTITLED_PROMPT_CHARS = 24;
const SNIPPET_CHARS = 32;
const SNIPPET_LEAD = 8;

export function canvasSearchKindLabel(kind: CanvasSearchEntry['kind']) {
  return KIND_LABELS[kind];
}

function squash(text: string | null | undefined) {
  return (text ?? '').replace(/\s+/g, ' ').trim();
}

function timestamp(value: string | null | undefined) {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function latest(...values: Array<number | null>) {
  const known = values.filter((value): value is number => value !== null);
  return known.length ? Math.max(...known) : null;
}

export function canvasSearchEntries(
  nodes: readonly CanvasNode[],
  versions: Readonly<Record<string, CanvasContentVersion>>,
): CanvasSearchEntry[] {
  return nodes.map((node, order) => {
    const base = { id: node.id, type: node.type, kind: node.type as CanvasSearchEntry['kind'], title: squash(node.title), order };
    switch (node.type) {
      case 'text':
      case 'image':
      case 'video':
      case 'audio': {
        const version = node.data.current_version_id ? versions[node.data.current_version_id] : undefined;
        const draft = node.data.generation_draft;
        return {
          ...base,
          prompt: squash(draft?.prompt || version?.frozen_generation?.prompt),
          body: version?.kind === 'text' ? squash(version.text) : '',
          touchedAt: latest(timestamp(version?.created_at), timestamp(draft?.updated_at)),
        };
      }
      case 'image_edit': {
        const draft = node.data.generation_draft;
        return {
          ...base,
          kind: node.data.options.mode === 'outpaint' ? 'outpaint' : 'image_edit',
          prompt: squash(draft?.prompt),
          body: '',
          touchedAt: latest(timestamp(versions[node.data.source_version_id]?.created_at), timestamp(draft?.updated_at)),
        };
      }
      case 'layer_stack':
        return {
          ...base,
          prompt: squash(node.data.prompt),
          body: '',
          touchedAt: timestamp(versions[node.data.source_version_id]?.created_at),
        };
      case 'plugin': {
        const draft = node.data.generation_draft;
        return { ...base, prompt: squash(draft?.prompt), body: '', touchedAt: timestamp(draft?.updated_at) };
      }
      default:
        return { ...base, prompt: '', body: '', touchedAt: null };
    }
  });
}

/** 无标题时：提示词前 24 字，再没有就「类型名 + 同类序号」。 */
function entryLabel(entry: CanvasSearchEntry, ordinal: number) {
  if (entry.title) return entry.title;
  if (entry.prompt) {
    const chars = [...entry.prompt];
    return chars.length > UNTITLED_PROMPT_CHARS ? `${chars.slice(0, UNTITLED_PROMPT_CHARS).join('')}…` : entry.prompt;
  }
  return `${KIND_LABELS[entry.kind]} ${ordinal}`;
}

function ordinals(entries: readonly CanvasSearchEntry[]) {
  const counts = new Map<string, number>();
  const result = new Map<string, number>();
  for (const entry of entries) {
    const next = (counts.get(entry.kind) ?? 0) + 1;
    counts.set(entry.kind, next);
    result.set(entry.id, next);
  }
  return result;
}

/** 不区分大小写的子串位置；大小写折叠改变了长度（极少数字符）时退回原文比较。 */
function findFolded(text: string, folded: string, query: string) {
  if (folded.length === text.length) return folded.indexOf(query);
  return text.indexOf(query);
}

/** 命中处前面留几个字作上下文，截成一行片段；返回片段与命中在片段里的区间。 */
export function canvasMatchSnippet(text: string, index: number, length: number) {
  const start = Math.max(0, index - SNIPPET_LEAD);
  const end = Math.min(text.length, Math.max(index + length, start + SNIPPET_CHARS));
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  const snippet = `${prefix}${text.slice(start, end)}${suffix}`;
  const from = prefix.length + index - start;
  return { snippet, range: [from, from + length] as const };
}

export function recentCanvasNodes(
  entries: readonly CanvasSearchEntry[],
  limit = CANVAS_SEARCH_RECENT_LIMIT,
): CanvasNodeSearchResult[] {
  const numbers = ordinals(entries);
  // 有时间的按时间倒序；不够时用文档末尾（后添加的）补齐。
  const timed = entries.filter(entry => entry.touchedAt !== null)
    .sort((a, b) => (b.touchedAt ?? 0) - (a.touchedAt ?? 0) || b.order - a.order);
  const untimed = entries.filter(entry => entry.touchedAt === null).sort((a, b) => b.order - a.order);
  return [...timed, ...untimed].slice(0, limit).map(entry => ({
    entry,
    label: entryLabel(entry, numbers.get(entry.id) ?? 1),
    labelRanges: [],
    detail: KIND_LABELS[entry.kind],
    detailRanges: [],
  }));
}

export function searchCanvasNodes(
  entries: readonly CanvasSearchEntry[],
  rawQuery: string,
  limit = CANVAS_SEARCH_RESULT_LIMIT,
): CanvasNodeSearchResult[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return recentCanvasNodes(entries);
  const numbers = ordinals(entries);
  const hits: Array<CanvasNodeSearchResult & { rank: number; at: number }> = [];
  for (const entry of entries) {
    const label = entryLabel(entry, numbers.get(entry.id) ?? 1);
    const labelAt = findFolded(label, label.toLowerCase(), query);
    if (labelAt >= 0) {
      hits.push({
        entry, label, labelRanges: [[labelAt, labelAt + query.length]],
        detail: KIND_LABELS[entry.kind], detailRanges: [],
        rank: entry.title ? 0 : 1, at: labelAt,
      });
      continue;
    }
    const field = [entry.prompt, entry.body]
      .map(text => ({ text, at: findFolded(text, text.toLowerCase(), query) }))
      .find(candidate => candidate.at >= 0);
    if (!field) continue;
    const { snippet, range } = canvasMatchSnippet(field.text, field.at, query.length);
    hits.push({
      entry, label, labelRanges: [], detail: snippet, detailRanges: [range],
      rank: field.text === entry.prompt ? 2 : 3, at: field.at,
    });
  }
  return hits
    .sort((a, b) => a.rank - b.rank || a.at - b.at || a.entry.order - b.entry.order)
    .slice(0, limit)
    .map(hit => ({
      entry: hit.entry, label: hit.label, labelRanges: hit.labelRanges,
      detail: hit.detail, detailRanges: hit.detailRanges,
    }));
}

export function filterCanvasCommands(commands: readonly CanvasCommand[], rawQuery: string) {
  const query = rawQuery.trim().toLowerCase();
  const available = commands.filter(command => command.available?.() ?? true);
  if (!query) return available;
  return available.filter(command => (
    command.label.toLowerCase().includes(query)
    || command.aliases?.some(alias => alias.toLowerCase().includes(query))
  ));
}

/** 跳到节点时的缩放：框住整个节点（四周留白），不放大超过当前缩放与 100% 中较大的那个，并夹在画布缩放范围内。 */
export function canvasNodeJumpZoom(
  node: { width: number; height: number },
  viewport: { width: number; height: number },
  currentZoom: number,
  options: { padding: number; minZoom: number; maxZoom: number },
) {
  const { padding, minZoom, maxZoom } = options;
  const fit = Math.min(
    viewport.width / (node.width * (1 + padding * 2)),
    viewport.height / (node.height * (1 + padding * 2)),
  );
  const zoom = Number.isFinite(fit) && fit > 0 ? Math.min(fit, Math.max(currentZoom, 1)) : currentZoom;
  return Math.min(maxZoom, Math.max(minZoom, zoom));
}

/** 跳转目标：收起的结果组成员先展开所属组；组还在生成中（展开不了）时改为定位到封面。
 *  展开会先把最近一批结果拆成节点、替换旧成员（`pending`）：按结算后的文档找目标与坐标，原成员被替换掉就改为封面。 */
export function canvasJumpTarget(
  document: CanvasDocument,
  nodeId: string,
  collapsedStack: { coverId: string; running: boolean; pending: { runId: string; versionIds: string[] } | null } | null,
): { target: CanvasNode | null; expandCoverId: string | null; layout: CanvasDocument } {
  const find = (doc: CanvasDocument, id: string) => doc.nodes.find(node => node.id === id) ?? null;
  if (!collapsedStack) return { target: find(document, nodeId), expandCoverId: null, layout: document };
  const { coverId, running, pending } = collapsedStack;
  if (running) return { target: find(document, coverId), expandCoverId: null, layout: document };
  let previewId = 0;
  const layout = pending ? settleResultStack(document, coverId, pending, () => `jump-preview-${previewId++}`) : document;
  return { target: find(layout, nodeId) ?? find(layout, coverId), expandCoverId: coverId, layout };
}
