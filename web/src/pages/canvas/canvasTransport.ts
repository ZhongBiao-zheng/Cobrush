import { canvasMediaUrl, getCanvasDocument, pasteIntoCanvas, reproduceIntoCanvas, saveCanvasDocument } from '@/api/canvas';
import { getRemoteDocument, remoteMediaUrl, remoteProjectPath } from '@/api/collab';

import { requestJson } from '@/api/http';
import type { CanvasImageEditSavePayload } from '@/api/canvas';
import type { CanvasMediaOperation, CanvasPoint } from '@/schema/canvas';

export interface CollabCommandResult {
  node_id?: string;
  node_ids?: string[];
  version_id?: string;
  op_id: string;
  revision: number;
  touched_node_ids: string[];
}

export const localCanvasTransport = {
  kind: 'local' as const,
  read: (id: string) => getCanvasDocument(id),
  mediaUrl: (...args: Parameters<typeof canvasMediaUrl>) => canvasMediaUrl(...args),
  save: (...args: Parameters<typeof saveCanvasDocument>) => saveCanvasDocument(...args),
  paste: (...args: Parameters<typeof pasteIntoCanvas>) => pasteIntoCanvas(...args),
  reproduce: (...args: Parameters<typeof reproduceIntoCanvas>) => reproduceIntoCanvas(...args),
};

export function remoteCanvasTransport(peerKey: string) {
  return {
    kind: 'remote' as const,
    peerKey,
    wsPath: (id:string) => remoteProjectPath(peerKey,id)+'/ws',
    upload: (id:string,file:File,position:CanvasPoint) => {
      const form = new FormData();
      form.append('file',file);
      form.append('x',String(position.x));
      form.append('y',String(position.y));
      return requestJson<CollabCommandResult>(remoteProjectPath(peerKey,id)+'/uploads','上传素材',{method:'POST',body:form});
    },
    replaceMedia: (id: string, nodeId: string, file: File) => {
      const form = new FormData();
      form.append('file', file);
      return requestJson<CollabCommandResult>(
        `${remoteProjectPath(peerKey, id)}/nodes/${encodeURIComponent(nodeId)}/media`,
        '替换素材',
        { method: 'POST', body: form },
      );
    },
    runMediaOperation: (id: string, sourceNodeId: string, operation: CanvasMediaOperation, expectedRevision: number) => (
      requestJson<CollabCommandResult>(
        `${remoteProjectPath(peerKey, id)}/media-operations`,
        '处理图片',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            source_node_id: sourceNodeId,
            operation,
            expected_revision: expectedRevision,
          }),
        },
      )
    ),
    saveImageEdit: (id:string,payload:CanvasImageEditSavePayload,mask:Blob|null) => {
      const form = new FormData();
      form.append('payload',JSON.stringify(payload));
      if (mask) form.append('mask_file',mask,'mask.png');
      return requestJson<CollabCommandResult>(remoteProjectPath(peerKey,id)+'/image-edits','保存图片编辑',{method:'POST',body:form});
    },
    read: (id: string) => getRemoteDocument(peerKey, id),
    mediaUrl: (id: string, versionId: string, displayWidth?: number) =>
      remoteMediaUrl(peerKey, id, versionId, Boolean(displayWidth)),
    downloadUrl: (id: string, versionId: string) =>
      remoteMediaUrl(peerKey, id, versionId, false, true),
  };
}

export type CanvasTransport = typeof localCanvasTransport | ReturnType<typeof remoteCanvasTransport>;
