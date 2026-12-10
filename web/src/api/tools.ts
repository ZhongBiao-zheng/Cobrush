import { request, requestJson } from '@/api/http';
import type { CanvasDocument, CanvasLayerStackNode } from '@/schema/canvas';

export interface BuiltinToolStatusItem {
  ready: boolean;
  version: string;
  missing_reason: string | null;
}

export interface BuiltinToolsStatusResponse {
  tools: {
    photocraft: BuiltinToolStatusItem;
    [toolId: string]: BuiltinToolStatusItem | undefined;
  };
}

export interface CanvasPsdImportResponse {
  document: CanvasDocument;
  node: CanvasLayerStackNode;
}

export const CANVAS_EXTERNAL_MUTATION_EVENT = 'atelier:canvas-external-mutation';

export function notifyCanvasProjectMutated(projectId: string) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(CANVAS_EXTERNAL_MUTATION_EVENT, { detail: { projectId } }));
}

export function fetchBuiltinToolsStatus(signal?: AbortSignal): Promise<BuiltinToolsStatusResponse> {
  return requestJson<BuiltinToolsStatusResponse>('/api/tools/status', '读取内置工具状态', { signal });
}

export async function importCanvasPsd(
  projectId: string,
  file: File,
  options?: { title?: string; x?: number; y?: number; replaceNodeId?: string },
): Promise<CanvasPsdImportResponse> {
  const form = new FormData();
  form.append('file', file);
  if (options?.title) form.append('title', options.title);
  if (typeof options?.x === 'number') form.append('x', String(options.x));
  if (typeof options?.y === 'number') form.append('y', String(options.y));
  if (options?.replaceNodeId) form.append('replace_node_id', options.replaceNodeId);
  const result = await requestJson<CanvasPsdImportResponse>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/import-psd`,
    '导入 PSD 到画布',
    { method: 'POST', body: form },
  );
  notifyCanvasProjectMutated(projectId);
  return result;
}

export async function fetchCanvasNodeSourcePsd(
  projectId: string,
  nodeId: string,
): Promise<{ bytes: ArrayBuffer; filename: string }> {
  const response = await request(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/nodes/${encodeURIComponent(nodeId)}/source-psd`,
    '读取图层 PSD 原件',
  );
  const disposition = response.headers.get('content-disposition') ?? '';
  const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  const asciiMatch = /filename="?([^";]+)"?/i.exec(disposition);
  let filename = 'layers.psd';
  if (utf8Match?.[1]) {
    try {
      filename = decodeURIComponent(utf8Match[1]);
    } catch {
      filename = utf8Match[1];
    }
  } else if (asciiMatch?.[1]) {
    filename = asciiMatch[1];
  }
  return { bytes: await response.arrayBuffer(), filename };
}
