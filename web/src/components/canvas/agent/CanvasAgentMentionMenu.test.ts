import { describe, expect, it } from 'vitest';
import { activeMentionQuery } from './CanvasAgentMentionMenu';
import { buildAgentErrorHandoff, classifyJobErrorCategory, presentJobError } from '@/lib/errorPresentation';

describe('P1-1 mention parser and error handoff', () => {
  it('activeMentionQuery 在行首或空白后的 @ 处触发，空白打断', () => {
    expect(activeMentionQuery('@角色', 3)).toEqual({ start: 0, query: '角色' });
    expect(activeMentionQuery('参考 @图1', 6)).toEqual({ start: 3, query: '图1' });
    expect(activeMentionQuery('foo@bar.com', 11)).toBeNull();
    expect(activeMentionQuery('@节点 后面', 6)).toBeNull();
  });

  it('按错误码区分鉴权失效、服务端瞬时故障、额度不足与限流并脱敏错误原文', () => {
    expect(classifyJobErrorCategory('invalid_key').category).toBe('client_auth');
    expect(classifyJobErrorCategory('network').category).toBe('transient_server');
    expect(classifyJobErrorCategory('timeout').category).toBe('transient_server');
    expect(classifyJobErrorCategory('insufficient_balance').category).toBe('insufficient_balance');
    expect(classifyJobErrorCategory('rate_limited').category).toBe('rate_limited');
    expect(presentJobError({ error_code: 'rate_limited', error: '429', params: {} }).message).toContain('频繁');

    const text = buildAgentErrorHandoff({
      nodeId: 'node-42',
      nodeTitle: '主角立绘',
      job: {
        job_id: 'job-99',
        error_code: 'network',
        error: 'Bearer sk-secret123456 failed at /Users/alice/secret.png',
        model: 'seedream-5',
        alias: 'volc',
        params: { ratio: '16:9', seed: 42 },
      },
    });
    expect(text).toContain('服务端瞬时失败');
    expect(text).toContain('无需重新登录');
    expect(text).toContain('主角立绘（node-42）');
    expect(text).toContain('ratio=16:9');
    expect(text).not.toContain('sk-secret123456');
    expect(text).not.toContain('/Users/alice/secret.png');
  });
});
