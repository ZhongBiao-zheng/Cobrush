import type { KeyView } from '@/api/keys';
import { failureSummary } from '@/lib/failureSummary';
import type { Job, JobErrorCode } from '@/schema/jobs';

/** 失败任务给用户的那一个主修复动作。调用方按 kind 接线（打开供应商设置、换模型、聚焦提示词…）。 */
export type JobErrorActionKind =
  | 'topup'
  | 'open_provider'
  | 'change_model'
  | 'edit_prompt'
  | 'retry'
  | 'requery'
  | 'edit_endpoint'
  | 'reconnect';

export interface JobErrorAction {
  label: string;
  kind: JobErrorActionKind;
  /** 只有外部链接类动作（去充值）带；没有时调用方自己导航。 */
  href?: string;
}

export interface JobErrorPresentation {
  /** 一句中文原因。原文（`job.error`）由调用方收进「查看技术详情」。 */
  message: string;
  action?: JobErrorAction;
}

type ErrorKeySpec = Pick<KeyView, 'homepage_url'>;

const FIXED: Record<Exclude<JobErrorCode, 'insufficient_balance' | 'timeout' | 'unknown'>, JobErrorPresentation> = {
  invalid_key: { message: '供应商密钥无效或已失效', action: { label: '更新密钥', kind: 'open_provider' } },
  model_unavailable: { message: '当前密钥未开通此模型', action: { label: '更换模型', kind: 'change_model' } },
  content_rejected: { message: '提示词或参考图未通过安全审核', action: { label: '修改提示词', kind: 'edit_prompt' } },
  network: { message: '无法连接供应商，请检查网络或代理设置', action: { label: '重试', kind: 'retry' } },
  rate_limited: { message: '供应商请求过于频繁，请稍后重试', action: { label: '重试', kind: 'retry' } },
  // 结局不明的提交不给「重试」：再发一次可能重复下单、重复计费。
  submission_unconfirmed: { message: '提交结果未确认，供应商可能已收到并计费' },
  bad_endpoint: { message: '请求地址无效，未找到对应接口', action: { label: '修改地址', kind: 'edit_endpoint' } },
  service_unavailable: { message: 'Cobrush 服务无响应', action: { label: '重新连接', kind: 'reconnect' } },
};

/** 失败任务 → 一句原因 + 至多一个修复动作（规格 2.3）。按后端落盘的 `error_code` 选，不再从报错原文猜。
 *
 * `keySpec` 传任务所用的那把供应商（按 `job.alias` 找）；有官网地址时「余额不足」给「去充值」外链，
 * 没有就给「打开供应商」。没有 `error_code` 的旧任务与 `unknown` 显示原文摘要 + 「重试」。 */
export function presentJobError(job: Pick<Job, 'error' | 'error_code' | 'params'>, keySpec?: ErrorKeySpec | null): JobErrorPresentation {
  const code = job.error_code ?? 'unknown';
  if (code === 'insufficient_balance') {
    const href = keySpec?.homepage_url?.trim();
    // new-api 令牌自身的额度上限用完：账户可能还有钱，要去后台调高令牌额度，不是充值。
    if (/token quota|pre_consume_token_quota_failed/i.test(job.error ?? '')) {
      return {
        message: '这把令牌的额度用完了',
        action: href ? { label: '调高令牌额度', kind: 'topup', href } : { label: '打开供应商', kind: 'open_provider' },
      };
    }
    return {
      message: '供应商余额不足，无法发起生成',
      action: href ? { label: '去充值', kind: 'topup', href } : { label: '打开供应商', kind: 'open_provider' },
    };
  }
  if (code === 'timeout') {
    const hasTask = (job.params.provider_task_ids ?? []).some(Boolean);
    return hasTask
      ? { message: '等待结果超时，未收到产物；任务可能仍在运行', action: { label: '重新查询', kind: 'requery' } }
      : { message: '等待结果超时，未收到产物', action: { label: '重试', kind: 'retry' } };
  }
  if (code !== 'unknown') return FIXED[code];
  return {
    message: job.error ? failureSummary(job.error) : '生成失败',
    action: { label: '重试', kind: 'retry' },
  };
}

export type AgentErrorCategory =
  | 'client_auth'
  | 'transient_server'
  | 'insufficient_balance'
  | 'rate_limited'
  | 'other';

/** 按错误码归类给 Agent 排查：区分鉴权失效、服务端瞬时故障（只重试不重登）、额度不足与限流。 */
export function classifyJobErrorCategory(code: JobErrorCode | null | undefined): {
  category: AgentErrorCategory;
  label: string;
  guidance: string;
} {
  switch (code) {
    case 'invalid_key':
      return {
        category: 'client_auth',
        label: '客户端鉴权失效',
        guidance: '检查供应商密钥是否有效或过期，必要时更换可用密钥。',
      };
    case 'network':
    case 'timeout':
    case 'service_unavailable':
      return {
        category: 'transient_server',
        label: '服务端瞬时失败',
        guidance: '属于网络或上游瞬时故障，仅建议重试或换备用通道，无需重新登录/重配密钥。',
      };
    case 'insufficient_balance':
      return {
        category: 'insufficient_balance',
        label: '额度不足',
        guidance: '当前供应商余额或积分不足，建议提示充值或切换其他可用供应商/模型。',
      };
    case 'rate_limited':
      return {
        category: 'rate_limited',
        label: '触发限流',
        guidance: '请求频率超限，建议稍后重试、降低并发数或切换同能力备用通道。',
      };
    default:
      return {
        category: 'other',
        label: '参数或执行异常',
        guidance: '检查提示词、尺寸/时长参数与模型能力约束，定位可修复项。',
      };
  }
}

const SENSITIVE_TEXT_RE =
  /(?:Bearer\s+[A-Za-z0-9._-]+|sk-[A-Za-z0-9_-]{8,}|(?:api[_-]?key|access[_-]?token|secret[_-]?key|password)\s*[:=]\s*\S+|\/(?:Users|home)\/[^\s'"]+|[A-Za-z]:\\[^\s'"]+)/gi;

function redactErrorText(raw: string): string {
  return raw.replace(SENSITIVE_TEXT_RE, '[已脱敏]').trim().slice(0, 600);
}

/** 组装「让 Agent 排查」的结构化报错上下文（已脱敏）。 */
export function buildAgentErrorHandoff(input: {
  job?: Pick<Job, 'job_id' | 'error' | 'error_code' | 'model' | 'alias' | 'params' | 'kind'> | null;
  nodeId?: string | null;
  nodeTitle?: string | null;
  fallbackError?: string | null;
}): string {
  const { job, nodeId, nodeTitle, fallbackError } = input;
  const code = job?.error_code ?? 'unknown';
  const classified = classifyJobErrorCategory(code);
  const lines: string[] = [
    '请帮我排查这次生成失败，并给出下一步处理建议：',
    `- 错误分类：${classified.label}（error_code: ${code}）`,
    `- 排查口径：${classified.guidance}`,
  ];
  if (nodeId) {
    lines.push(`- 节点：${nodeTitle ? `${nodeTitle}（${nodeId}）` : nodeId}`);
  }
  if (job?.job_id) lines.push(`- 任务 ID：${job.job_id}`);
  if (job?.model || job?.alias) {
    lines.push(`- 模型：${[job.alias, job.model].filter(Boolean).join(' / ')}`);
  }
  const params = job?.params;
  if (params) {
    const snapshot: string[] = [];
    if (params.size) snapshot.push(`size=${params.size}`);
    if (params.ratio) snapshot.push(`ratio=${params.ratio}`);
    if (params.resolution) snapshot.push(`resolution=${params.resolution}`);
    if (params.duration) snapshot.push(`duration=${params.duration}s`);
    if (params.seed != null) snapshot.push(`seed=${params.seed}`);
    if (snapshot.length > 0) lines.push(`- 参数快照：${snapshot.join(', ')}`);
  }
  const rawDetail = job?.error || fallbackError;
  if (rawDetail) {
    lines.push(`- 错误详情（已脱敏）：${redactErrorText(rawDetail)}`);
  }
  return lines.join('\n');
}
