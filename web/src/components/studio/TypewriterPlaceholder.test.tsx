import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';

import { TypewriterPlaceholder, resolveStudioPlaceholder } from './TypewriterPlaceholder';

describe('TypewriterPlaceholder', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('逐字从左到右打出，停留后再从右到左删回并切到下一条', () => {
    render(<TypewriterPlaceholder phrases={['你好世界', '创作开始']} />);
    const el = screen.getByTestId('prompt-placeholder');
    expect(el.textContent).toBe('');

    const step = (ms: number, times = 1) => {
      for (let i = 0; i < times; i++) {
        act(() => { vi.advanceTimersByTime(ms); });
      }
    };

    // 打出 4 个字
    step(64);
    expect(el.textContent).toBe('你');
    step(64, 3);
    expect(el.textContent).toBe('你好世界');

    // 停留 2200ms 进入回删阶段
    step(2200);
    expect(el.textContent).toBe('你好世界');

    // 从右到左逐字删除
    step(30);
    expect(el.textContent).toBe('你好世');
    step(30, 3);
    expect(el.textContent).toBe('');

    // 短暂停顿后切换第二条并开始从左到右打出
    step(320);
    step(64, 2);
    expect(el.textContent).toBe('创作');
  });

  it('非动态模式或 prefers-reduced-motion 下直接展示首条静态文案', () => {
    render(<TypewriterPlaceholder phrases={['此工作流无需提示词']} animated={false} />);
    expect(screen.getByTestId('prompt-placeholder').textContent).toBe('此工作流无需提示词');
  });

  it('四模式文案解析覆盖 Agent / 图像 / 视频 / 音频与只读工作流', () => {
    const base = {
      isAgent: false, noWorkflowPrompt: false, isAudio: false, isAudioDubbing: false,
      isVideo: false, hasMentionableRefs: false,
    };
    expect(resolveStudioPlaceholder({ ...base, isAgent: true }).phrases.length).toBeGreaterThanOrEqual(4);
    expect(resolveStudioPlaceholder({ ...base }).animated).toBe(true);
    expect(resolveStudioPlaceholder({ ...base, isVideo: true }).animated).toBe(true);
    expect(resolveStudioPlaceholder({ ...base, isAudio: true, audioFamily: 'music' }).animated).toBe(true);
    expect(resolveStudioPlaceholder({ ...base, noWorkflowPrompt: true })).toEqual({
      phrases: ['此工作流无需提示词'], animated: false,
    });
    expect(resolveStudioPlaceholder({ ...base, isAudio: true, isAudioDubbing: true })).toEqual({
      phrases: ['翻配不需要提示词'], animated: false,
    });
  });
});
