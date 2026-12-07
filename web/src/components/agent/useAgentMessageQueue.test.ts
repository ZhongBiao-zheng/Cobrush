import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useAgentMessageQueue } from './useAgentMessageQueue';

describe('useAgentMessageQueue', () => {
  it('支持连续排队、取出第 1 条编辑后原地保存、取消编辑自动回队与顺序消费', () => {
    const { result } = renderHook(() => useAgentMessageQueue<{ text: string }>('canvas-1:s1'));

    act(() => {
      result.current.enqueue({ text: '第一条消息' }, '第一条消息');
      result.current.enqueue({ text: '第二条消息' }, '第二条消息');
    });
    expect(result.current.items.map(item => item.preview)).toEqual(['第一条消息', '第二条消息']);

    // 取出第 1 条编辑，再取消编辑 -> 自动回原位
    const firstId = result.current.items[0].id;
    act(() => {
      const pulled = result.current.pullToEdit(firstId);
      expect(pulled?.payload.text).toBe('第一条消息');
    });
    expect(result.current.items).toHaveLength(1);
    expect(result.current.editing?.index).toBe(0);

    act(() => {
      result.current.cancelEdit();
    });
    expect(result.current.editing).toBeNull();
    expect(result.current.items.map(item => item.preview)).toEqual(['第一条消息', '第二条消息']);

    // 再次取出第 1 条编辑并保存 -> 仍在第 1 位，然后按序消费
    act(() => {
      result.current.pullToEdit(firstId);
    });
    act(() => {
      result.current.enqueue({ text: '第一条消息（改）' }, '第一条消息（改）');
    });
    expect(result.current.items.map(item => item.preview)).toEqual(['第一条消息（改）', '第二条消息']);

    let consumed1: string | undefined;
    let consumed2: string | undefined;
    act(() => {
      consumed1 = result.current.shift()?.payload.text;
    });
    act(() => {
      consumed2 = result.current.shift()?.payload.text;
    });
    expect([consumed1, consumed2]).toEqual(['第一条消息（改）', '第二条消息']);
    expect(result.current.items).toHaveLength(0);
  });

  it('切换会话 scope 时自动清空队列避免串发', () => {
    const { result, rerender } = renderHook(
      ({ scope }) => useAgentMessageQueue<{ text: string }>(scope),
      { initialProps: { scope: 's1' } },
    );
    act(() => {
      result.current.enqueue({ text: '留在 s1 的消息' }, '留在 s1 的消息');
    });
    expect(result.current.items).toHaveLength(1);
    rerender({ scope: 's2' });
    expect(result.current.items).toHaveLength(0);
  });
});
