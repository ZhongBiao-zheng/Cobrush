import { describe, expect, it } from 'vitest';
import type { CanvasAgentSessionUsage } from '@/schema/canvas';
import { agentUsageLabel, formatTokens } from './canvasAgentUsage';

const usage = (patch: Partial<CanvasAgentSessionUsage>): CanvasAgentSessionUsage => ({
  requests: 3, input_tokens: 12_000, output_tokens: 400, cost_cny: 0.36, unpriced: 0, source: 'local', ...patch,
});

describe('agentUsageLabel', () => {
  it('hides until the session has called the model', () => {
    expect(agentUsageLabel(null)).toBeNull();
    expect(agentUsageLabel(usage({ requests: 0 }))).toBeNull();
  });

  it('shows tokens and money', () => {
    expect(agentUsageLabel(usage({}))).toEqual({ text: '1.2万 token · 0.36¥', detail: '输入 1.2万 · 输出 400 · 缓存：接口未回报' });
  });

  it('marks unpriced, partly unpriced and host-settled sessions', () => {
    expect(agentUsageLabel(usage({ cost_cny: null, unpriced: 3 }))?.text).toBe('1.2万 token · 未计价');
    expect(agentUsageLabel(usage({ unpriced: 1 }))?.detail).toBe('输入 1.2万 · 输出 400 · 1 次未计价 · 缓存：接口未回报');
    expect(agentUsageLabel(usage({ source: 'lan', cost_cny: null, unpriced: 3 }))).toEqual({
      text: '1.2万 token · 主机结算', detail: '输入 1.2万 · 输出 400 · 缓存：接口未回报',
    });
  });

  it('shows the host-settled amount once it has been fetched', () => {
    expect(agentUsageLabel(usage({ source: 'lan', cost_cny: 0.02, unpriced: 3 }))).toEqual({
      text: '1.2万 token · 0.02¥', detail: '输入 1.2万 · 输出 400 · 缓存：接口未回报',
    });
  });

  it('shows the hit rate next to the ceiling the requests allowed', () => {
    const cached = { cache_reported_requests: 3, cache_reported_input_tokens: 12_000, cached_tokens: 3_000 };
    expect(agentUsageLabel(usage(cached))?.detail).toBe('输入 1.2万 · 输出 400 · 缓存命中 25%');
    expect(agentUsageLabel(usage({ ...cached, cacheable_tokens: 9_000, cacheable_input_tokens: 10_000 }))?.detail)
      .toBe('输入 1.2万 · 输出 400 · 缓存命中 25% · 可命中 90%');
  });

  it('shows this turn and keeps the conversation total in the detail', () => {
    const turn = { requests: 1, input_tokens: 2_000, output_tokens: 100, cost_cny: 0.01, unpriced: 0, source: 'local' as const,
      cache_reported_requests: 1, cache_reported_input_tokens: 2_000, cached_tokens: 1_000 };
    expect(agentUsageLabel(usage({ turn }))).toEqual({
      text: '2100 token · 0.01¥',
      detail: '本轮 输入 2000 · 输出 100 · 缓存命中 50%\n对话累计 1.2万 token · 0.36¥ · 缓存：接口未回报',
    });
    expect(agentUsageLabel(usage({ turn: { ...turn, requests: 0 } }))).toEqual({
      text: '0 token', detail: '对话累计 1.2万 token · 0.36¥ · 缓存：接口未回报',
    });
  });

  it('formats token counts', () => {
    expect(formatTokens(9_999)).toBe('9999');
    expect(formatTokens(247_000)).toBe('24.7万');
  });
});
