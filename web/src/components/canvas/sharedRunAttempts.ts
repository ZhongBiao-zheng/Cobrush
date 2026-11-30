import { ApiError, requestJson } from '@/api/http';

export type Source = 'local' | 'borrowed';

export interface SubmissionAttempt {
  source: Source;
  body: {
    request_id: string; expected_revision: number; surface_node_id: string;
    model: string; prompt: string; requested_count: number; params: Record<string, unknown>;
    channel_id?: string; alias?: string;
  };
  /** 这次提交的表单内容（供应商、渠道、模型、提示词、张数）：同样内容重试沿用同一个 request_id。 */
  intent: string;
  at: number;
  refreshRevision?: boolean;
}

/** 提交记录按 request_id 存（命名空间：房主 + 项目 + 节点）。只有确定的终态（成功、或服务端明确拒绝不会受理）才删；
 *  502、超时、断网都不算终态，同样内容再提交沿用原 request_id，房主按它去重，不会重复计费。
 *  每个回执只改自己 request_id 那条，不碰别的。 */
const MAX_ATTEMPTS = 20;

export function readAttempts(key: string): Record<string, SubmissionAttempt> {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? '{}');
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  } catch { return {}; }
}

export function writeAttempt(key: string, attempt: SubmissionAttempt) {
  const rows = Object.values({...readAttempts(key), [attempt.body.request_id]: attempt})
    .sort((a, b) => b.at - a.at).slice(0, MAX_ATTEMPTS);
  sessionStorage.setItem(key, JSON.stringify(Object.fromEntries(rows.map(row => [row.body.request_id, row]))));
}

export function removeAttempt(key: string, requestId: string) {
  const rows = readAttempts(key);
  if (!(requestId in rows)) return;
  delete rows[requestId];
  if (Object.keys(rows).length) sessionStorage.setItem(key, JSON.stringify(rows));
  else sessionStorage.removeItem(key);
}

export function latestAttempt(key: string): SubmissionAttempt | null {
  return Object.values(readAttempts(key)).sort((a, b) => b.at - a.at)[0] ?? null;
}

export function intentOf(source: Source, channel: string, model: string, prompt: string, count: number) {
  return JSON.stringify([source, channel, model, prompt, count]);
}

/** 服务端明确拒绝、同一个 request_id 再发也不会受理：版本冲突（409）、超时与限流不算，留着记录重试。 */
export function isFinalRejection(reason: unknown) {
  return reason instanceof ApiError && reason.status >= 400 && reason.status < 500
    && ![408, 409, 425, 429].includes(reason.status);
}

/** 访客在节点上直接生成：同样内容（渠道、模型、提示词、张数）没等到终态就沿用原 request_id，房主按它去重，不重复计费。 */
export async function submitSharedRun(base: string, storageKey: string, request: {
  source: Source; channel: string; model: string; prompt: string; count: number;
  params: Record<string, unknown>; nodeId: string; revision: number;
}) {
  const intent = intentOf(request.source, request.channel, request.model, request.prompt, request.count);
  const previous = Object.values(readAttempts(storageKey)).filter(row => row.intent === intent).sort((a, b) => b.at - a.at)[0];
  const body = previous ? {...previous.body, expected_revision: previous.refreshRevision ? request.revision : previous.body.expected_revision} : {
    request_id: crypto.randomUUID().replaceAll('-', ''), expected_revision: request.revision,
    surface_node_id: request.nodeId, model: request.model, requested_count: request.count, prompt: request.prompt,
    params: request.params,
    ...(request.source === 'borrowed' ? {channel_id: request.channel} : {alias: request.channel}),
  };
  const attempt: SubmissionAttempt = {source: request.source, body, intent, at: Date.now()};
  writeAttempt(storageKey, attempt);
  try {
    await requestJson(base + '/runs/' + request.source, '提交共享生成', {
      method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body),
    });
    removeAttempt(storageKey, body.request_id);
  } catch (reason) {
    if (isFinalRejection(reason)) removeAttempt(storageKey, body.request_id);
    else if (reason instanceof ApiError && reason.status === 409 && readAttempts(storageKey)[body.request_id]) {
      writeAttempt(storageKey, {...attempt, refreshRevision: true});
    }
    throw reason;
  }
}
