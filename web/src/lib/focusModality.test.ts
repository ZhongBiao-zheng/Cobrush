import { afterEach, describe, expect, it } from 'vitest';
import { KBD_NAV_ATTR, startFocusModality } from './focusModality';

describe('focusModality', () => {
  let stop: (() => void) | null = null;

  afterEach(() => {
    stop?.();
    stop = null;
    document.documentElement.removeAttribute(KBD_NAV_ATTR);
  });

  it('does not activate keyboard nav mode on Shift or other modifier keys after pointer click', () => {
    stop = startFocusModality();
    window.dispatchEvent(new Event('pointerdown'));
    expect(document.documentElement.getAttribute(KBD_NAV_ATTR)).toBeNull();

    for (const key of ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']) {
      window.dispatchEvent(new KeyboardEvent('keydown', { key }));
      expect(document.documentElement.getAttribute(KBD_NAV_ATTR)).toBeNull();
    }
  });

  it('activates keyboard nav mode on Tab / arrow keys and clears it on pointerdown', () => {
    stop = startFocusModality();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }));
    expect(document.documentElement.getAttribute(KBD_NAV_ATTR)).toBe('true');

    window.dispatchEvent(new Event('pointerdown'));
    expect(document.documentElement.getAttribute(KBD_NAV_ATTR)).toBeNull();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    expect(document.documentElement.getAttribute(KBD_NAV_ATTR)).toBe('true');

    // Shift pressed while already in keyboard nav does not break keyboard nav, pointer clears it
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' }));
    expect(document.documentElement.getAttribute(KBD_NAV_ATTR)).toBe('true');

    window.dispatchEvent(new Event('mousedown'));
    expect(document.documentElement.getAttribute(KBD_NAV_ATTR)).toBeNull();
  });
});
