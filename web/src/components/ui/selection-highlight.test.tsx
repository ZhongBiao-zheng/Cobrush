import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const animateSpy = vi.fn((..._args: unknown[]) => ({ stop: vi.fn() }));
vi.mock('@/lib/motion', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/motion')>(),
  animate: (...args: unknown[]) => animateSpy(...args),
  prefersReducedMotion: () => false,
}));

import { SelectionHighlight } from './selection-highlight';

function mockBox(el: HTMLElement, left: number, top: number, width: number, height: number, parent: HTMLElement) {
  Object.defineProperty(el, 'offsetLeft', { configurable: true, value: left });
  Object.defineProperty(el, 'offsetTop', { configurable: true, value: top });
  Object.defineProperty(el, 'offsetWidth', { configurable: true, value: width });
  Object.defineProperty(el, 'offsetHeight', { configurable: true, value: height });
  Object.defineProperty(el, 'offsetParent', { configurable: true, value: parent });
}

describe('SelectionHighlight', () => {
  afterEach(() => {
    animateSpy.mockClear();
  });

  it('aligns synchronously without spring animation when the same active tab changes layout/text during resize', async () => {
    const { container } = render(
      <div className="relative isolate flex">
        <SelectionHighlight />
        <button type="button" role="tab" aria-selected="false">全部</button>
        <button type="button" role="tab" aria-selected="true">角色</button>
      </div>,
    );
    const group = container.firstElementChild as HTMLElement;
    const highlight = group.firstElementChild as HTMLElement;
    const tabs = group.querySelectorAll('button');
    mockBox(tabs[0], 0, 0, 60, 32, group);
    mockBox(tabs[1], 60, 0, 60, 32, group);

    // 模拟跨越 640px 断点：文字改变触发 MutationObserver 且按钮尺寸改变，但选中项仍是 tabs[1]
    mockBox(tabs[0], 0, 0, 100, 32, group);
    mockBox(tabs[1], 100, 0, 100, 32, group);
    tabs[0].textContent = '全部素材';

    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(animateSpy).not.toHaveBeenCalled();
    expect(highlight.style.transform).toBe('translate3d(100px, 0px, 0)');
    expect(highlight.style.width).toBe('100px');
  });

  it('plays spring animation only when selection actually moves to another item', async () => {
    const { container } = render(
      <div className="relative isolate flex">
        <SelectionHighlight />
        <button type="button" role="tab" aria-selected="false">全部</button>
        <button type="button" role="tab" aria-selected="false">角色</button>
      </div>,
    );
    const group = container.firstElementChild as HTMLElement;
    const tabs = group.querySelectorAll('button');
    mockBox(tabs[0], 0, 0, 60, 32, group);
    mockBox(tabs[1], 60, 0, 60, 32, group);

    // 首次选中 tabs[0]：直接落位，不播弹簧
    tabs[0].setAttribute('aria-selected', 'true');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(animateSpy).not.toHaveBeenCalled();

    // 切换到 tabs[1]：触发弹簧过渡
    tabs[0].setAttribute('aria-selected', 'false');
    tabs[1].setAttribute('aria-selected', 'true');
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(animateSpy).toHaveBeenCalledTimes(1);
  });
});
