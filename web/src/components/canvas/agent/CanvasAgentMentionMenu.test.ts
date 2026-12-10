import { describe, expect, it } from 'vitest';
import { activeMentionQuery } from './CanvasAgentMentionMenu';
import { presentJobError } from '@/lib/errorPresentation';

describe('mention parser and job error presentation', () => {
  it('activeMentionQuery 在行首或空白后的 @ 处触发，空白打断', () => {
    expect(activeMentionQuery('@角色', 3)).toEqual({ start: 0, query: '角色' });
    expect(activeMentionQuery('参考 @图1', 6)).toEqual({ start: 3, query: '图1' });
    expect(activeMentionQuery('foo@bar.com', 11)).toBeNull();
    expect(activeMentionQuery('@节点 后面', 6)).toBeNull();
  });

  it('按错误码返回面向用户的失败文案', () => {
    expect(presentJobError({ error_code: 'rate_limited', error: '429', params: {} }).message).toContain('频繁');
    expect(presentJobError({ error_code: 'content_rejected', error: '400', params: {} })).toEqual({
      message: '提示词或参考图未通过安全审核',
      action: { label: '修改提示词', kind: 'edit_prompt' },
    });
  });
});
