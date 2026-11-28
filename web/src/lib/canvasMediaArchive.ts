/** 画布多选「下载 N 个文件」：选中节点展开成可下载的媒体版本。
 *
 *  - 分组展开成员（含嵌套分组），结果组封面展开所有成员。
 *  - 只取内容节点当前版本里的图片 / 视频 / 音频；文本与待补原件的版本不算。
 *  - 按文档顺序、按版本去重，服务端按这个顺序命名。 */
import type { CanvasDocument, CanvasNode } from '@/schema/canvas';
import { canvasNodeProvidesContent } from '@/pages/canvasEditorModel';
import { resultStackMembers } from '@/lib/canvasResultStacks';

function memberIds(document: CanvasDocument, node: CanvasNode): string[] {
  if (node.type === 'group') return node.data.member_node_ids;
  if (node.type === 'image') return resultStackMembers(document, node).map(member => member.id);
  return [];
}

export function canvasDownloadableVersionIds(
  document: CanvasDocument,
  selectedNodeIds: ReadonlySet<string>,
): string[] {
  const byId = new Map(document.nodes.map(node => [node.id, node]));
  const included = new Set<string>();
  const pending = [...selectedNodeIds];
  while (pending.length) {
    const id = pending.pop()!;
    const node = byId.get(id);
    if (!node || included.has(id)) continue;
    included.add(id);
    pending.push(...memberIds(document, node));
  }
  const versionIds = new Set<string>();
  for (const node of document.nodes) {
    if (!included.has(node.id) || !canvasNodeProvidesContent(node)) continue;
    const versionId = node.data.current_version_id;
    const version = versionId ? document.content_versions[versionId] : undefined;
    if (!version || version.kind === 'text' || version.pending_shared_original) continue;
    versionIds.add(version.version_id);
  }
  return [...versionIds];
}
