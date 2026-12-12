import { fireEvent, render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { useScrollFade } from './scroll-fade';

function Preview() {
  return <div ref={useScrollFade<HTMLDivElement>()} className="scroll-fade-y"><p>Preview</p></div>;
}

it('only masks overflowing content and keeps the fade continuous at both ends', () => {
  let resize!: () => void;
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect() {}
  });
  try {
    const { container } = render(<Preview />);
    const pane = container.firstElementChild as HTMLElement;
    expect(pane).not.toHaveAttribute('data-scroll-fade');
    Object.defineProperties(pane, {
      clientHeight: { value: 100, writable: true },
      scrollHeight: { value: 160 },
    });
    resize();
    expect(pane).toHaveAttribute('data-scroll-fade');
    const fade = () => ['top', 'bottom'].map(side => pane.style.getPropertyValue(`--scroll-fade-${side}`));
    expect(fade()).toEqual(['0px', '24px']);
    fireEvent.scroll(pane, { target: { scrollTop: 50 } });
    expect(fade()).toEqual(['24px', '10px']);
    fireEvent.scroll(pane, { target: { scrollTop: 60 } });
    expect(fade()).toEqual(['24px', '0px']);
    Object.defineProperty(pane, 'clientHeight', { value: 160 });
    resize();
    expect(pane).not.toHaveAttribute('data-scroll-fade');
  } finally {
    vi.unstubAllGlobals();
  }
});
