import type { CanvasNode } from '@/schema/canvas';

/**
 * 「选择同类节点」：同类按节点类型判；扩图与局部修改分开，插件按同一插件的同一种节点。
 * 分组框不属于任何同类。收起的结果组成员看不见，不选（选中后按删除会删掉看不见的节点）。
 */
export function canvasSameKindKey(node: CanvasNode): string | null {
  if (node.type === 'group') return null;
  if (node.type === 'image_edit') return `image_edit:${node.data.options.mode}`;
  if (node.type === 'plugin') return `plugin:${node.data.plugin_id}:${node.data.node_type}`;
  return node.type;
}

export function canvasSameKindIds(
  nodes: readonly CanvasNode[],
  key: string,
  collapsedIds: ReadonlySet<string>,
): string[] {
  return nodes.flatMap(node => (
    !collapsedIds.has(node.id) && canvasSameKindKey(node) === key ? [node.id] : []
  ));
}

/** ⌘K 面板里按类型全选的几类内容节点。 */
export const CANVAS_SELECT_KIND_COMMANDS = [
  { type: 'image', label: '选中所有图片节点', aliases: ['select images'] },
  { type: 'video', label: '选中所有视频节点', aliases: ['select videos'] },
  { type: 'text', label: '选中所有文本节点', aliases: ['select text'] },
  { type: 'audio', label: '选中所有音频节点', aliases: ['select audio'] },
] as const;
