import { getCanvasDocument, replaceCanvasNodeMedia, saveCanvasDocument, uploadCanvasMedia } from '@/api/canvas';
import { notifyCanvasProjectMutated } from '@/api/tools';
import { placeCanvasNodeWithoutOverlap } from '@/pages/canvasEditorModel';
import type { CanvasDocument, CanvasImageNode, CanvasUpload } from '@/schema/canvas';

function defaultImageNodeSize(width: number | null | undefined, height: number | null | undefined) {
  const baseWidth = 360;
  if (width && height && width > 0 && height > 0) {
    const ratio = height / width;
    return {
      width: baseWidth,
      height: Math.max(160, Math.min(640, Math.round(baseWidth * ratio))),
    };
  }
  return { width: 360, height: 360 };
}

function stemFromFilename(name: string): string {
  const cleaned = name.replace(/^.*[/\\]/, '').replace(/\.[^.]+$/, '').trim();
  return (cleaned || '图片').slice(0, 80);
}

/** 把导出的单图作为新图片节点写入指定画布项目，可选放在来源节点右侧。 */
export async function addImageFileToCanvasProject(
  projectId: string,
  file: File,
  options?: { title?: string; nearNodeId?: string },
): Promise<{ document: CanvasDocument; node: CanvasImageNode }> {
  const initialDoc = await getCanvasDocument(projectId);
  const uploaded: CanvasUpload = await uploadCanvasMedia(projectId, file, initialDoc.revision);
  const doc = uploaded.document;
  const size = defaultImageNodeSize(uploaded.version.width, uploaded.version.height);
  const anchorNode = options?.nearNodeId
    ? doc.nodes.find(node => node.id === options.nearNodeId)
    : undefined;
  const preferred = anchorNode
    ? {
      x: anchorNode.position.x + (anchorNode.size?.width ?? 360) + 48,
      y: anchorNode.position.y,
    }
    : { x: 80, y: 80 };
  const position = placeCanvasNodeWithoutOverlap(preferred, doc.nodes, size);
  const maxZ = doc.nodes.reduce((acc, node) => Math.max(acc, node.z_index), -1);
  const node: CanvasImageNode = {
    id: `node_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
    type: 'image',
    title: options?.title?.trim() || stemFromFilename(file.name),
    position,
    size,
    z_index: maxZ + 1,
    hidden: false,
    data: {
      current_version_id: uploaded.version.version_id,
      generation_draft: null,
      active_run_id: null,
      display: { fit: 'contain', free_resize: false },
    },
  };
  const saved = await saveCanvasDocument(projectId, {
    ...doc,
    nodes: [...doc.nodes, node],
  });
  notifyCanvasProjectMutated(projectId);
  return { document: saved, node };
}

/** 用导出的新图替换来源画布节点的当前图片版本。 */
export async function replaceImageOnCanvasNode(
  projectId: string,
  nodeId: string,
  file: File,
): Promise<CanvasUpload> {
  const doc = await getCanvasDocument(projectId);
  const uploaded = await replaceCanvasNodeMedia(projectId, nodeId, file, doc.revision);
  notifyCanvasProjectMutated(projectId);
  return uploaded;
}
