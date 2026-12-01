import { formatGenerationCost } from '@/lib/generationCost';
import type { CanvasAgentSessionUsage } from '@/schema/canvas';

export function formatTokens(count: number): string {
  return count >= 10_000 ? `${(count / 10_000).toFixed(1)}万` : String(count);
}

/** 面板头部的会话花费：token 合计 + 金额；经局域网网关的金额是查回来的主机结算额，查回之前显示「主机结算」。没有请求时不显示。 */
export function agentUsageLabel(usage: CanvasAgentSessionUsage | null): { text: string; detail: string } | null {
  if (!usage || usage.requests === 0) return null;
  const tokens = `${formatTokens(usage.input_tokens + usage.output_tokens)} token`;
  // 经网关：主机结算额查回来之前显示「主机结算」，查回来后显示金额（成员端不自己算）。
  const money = usage.cost_cny !== null ? formatGenerationCost(usage.cost_cny)
    : usage.source === 'lan' ? '主机结算' : '未计价';
  const unpriced = usage.source !== 'lan' && usage.cost_cny !== null && usage.unpriced > 0
    ? ` · ${usage.unpriced} 次未计价` : '';
  return {
    text: `${tokens} · ${money}`,
    detail: `输入 ${formatTokens(usage.input_tokens)} · 输出 ${formatTokens(usage.output_tokens)}${unpriced} · ${cacheLabel(usage)}`,
  };
}

/** 缓存命中 = 缓存读取 / 输入（输入已含缓存部分），只按回报了缓存字段的请求算；都没回报不写 0%。 */
function cacheLabel(usage: CanvasAgentSessionUsage): string {
  const reported = usage.cache_reported_requests ?? 0;
  if (reported === 0) return '缓存：接口未回报';
  const input = usage.cache_reported_input_tokens ?? 0;
  const rate = input > 0 ? Math.min(Math.round(((usage.cached_tokens ?? 0) / input) * 100), 100) : 0;
  const missing = usage.requests - reported;
  return `缓存命中 ${rate}%${ceilingLabel(usage)}${missing > 0 ? `（${missing} 次未回报）` : ''}`;
}

/** 可命中 = 与上一次请求开头相同的部分 / 输入：这是请求结构允许的上限，命中率差在厂商侧或间隔过长。 */
function ceilingLabel(usage: CanvasAgentSessionUsage): string {
  const input = usage.cacheable_input_tokens ?? 0;
  if (input <= 0) return '';
  return ` · 可命中 ${Math.min(Math.round(((usage.cacheable_tokens ?? 0) / input) * 100), 100)}%`;
}
