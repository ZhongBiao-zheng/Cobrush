import { requestJson } from './http';

/** 即梦 AI（火山视觉）的 AK/SK 状态 ↔ `GET/PUT/DELETE /api/tool-keys/jimeng`。只给画布「智能超清」用，不是供应商。 */
export interface JimengKeyStatus {
  configured: boolean;
  /** Access Key ID 首尾几位；Secret 永不回传。 */
  access_key_id_hint: string | null;
}

const PATH = '/api/tool-keys/jimeng';

export function getJimengKeyStatus(): Promise<JimengKeyStatus> {
  return requestJson<JimengKeyStatus>(PATH, '读取即梦密钥');
}

export function saveJimengKey(accessKeyId: string, secretAccessKey: string): Promise<JimengKeyStatus> {
  return requestJson<JimengKeyStatus>(PATH, '保存即梦密钥', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ access_key_id: accessKeyId, secret_access_key: secretAccessKey }),
  });
}

export function deleteJimengKey(): Promise<JimengKeyStatus> {
  return requestJson<JimengKeyStatus>(PATH, '移除即梦密钥', { method: 'DELETE' });
}
