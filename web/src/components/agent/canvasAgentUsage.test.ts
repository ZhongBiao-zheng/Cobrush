import { describe, expect, it } from 'vitest';
import { agentTurnCostBadge, agentUsageLabel } from './canvasAgentUsage';

it('切换对话模型后，单轮花费和累计花费标明各自范围', () => {
  const session = { requests: 2, input_tokens: 29514, output_tokens: 988, cost_cny: 0.01631, unpriced: 0, source: 'local' as const };
  const turn = { ...session, requests: 1, input_tokens: 14945, output_tokens: 262, cost_cny: 0.004955 };
  const label = agentUsageLabel({ ...session, turn });
  expect(label).toMatchObject({ scope: '本轮对话', text: '1.5万 token · <0.01¥' });
  expect(label?.detail).toContain('对话累计 3.1万 token · 0.02¥');
  expect(agentUsageLabel(session)).toMatchObject({ scope: '对话累计', text: '3.1万 token · 0.02¥' });
});

describe('agentTurnCostBadge', () => {
  it('合并展示单轮对话与生成费用并在明细中拆解', () => {
    const badge = agentTurnCostBadge({
      requests: 2,
      input_tokens: 1200,
      output_tokens: 300,
      llm_cost_cny: 0.04,
      generation_cost_cny: 0.25,
      total_cost_cny: 0.29,
      generation_jobs: 1,
      jimeng_credits: 0,
      unpriced: 0,
      source: 'local',
    });
    expect(badge).not.toBeNull();
    expect(badge?.text).toBe('0.29¥');
    expect(badge?.detail).toContain('对话');
    expect(badge?.detail).toContain('生成 1 项');
  });

  it('即梦积分与对话花费同时存在时并列展示', () => {
    const badge = agentTurnCostBadge({
      requests: 1,
      input_tokens: 800,
      output_tokens: 100,
      llm_cost_cny: 0.02,
      generation_cost_cny: null,
      total_cost_cny: 0.02,
      generation_jobs: 1,
      jimeng_credits: 12,
      unpriced: 0,
      source: 'local',
    });
    expect(badge?.text).toBe('0.02¥ + 12 积分');
  });

  it('零花费且无积分时返回 null 保持界面安静', () => {
    expect(agentTurnCostBadge({
      requests: 1,
      input_tokens: 500,
      output_tokens: 50,
      llm_cost_cny: null,
      generation_cost_cny: null,
      total_cost_cny: null,
      generation_jobs: 0,
      jimeng_credits: 0,
      unpriced: 1,
      source: 'local',
    })).toBeNull();
  });
});
