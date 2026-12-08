/**
 * 区分真实键盘导航（Tab / 方向键 / Home / End / PageUp / PageDown）与鼠标点击后误触修饰键
 * （尤其是中文输入法高频按 Shift 切换中英文）。
 *
 * 只有按下键盘导航键时才在 <html> 挂上 data-kbd-nav="true"；
 * 指针交互或单按 Shift / Ctrl / Alt / Meta 等修饰键不会激活键盘焦点环，
 * 避免点击按钮/侧栏链接后按 Shift 切输入法时突然弹出焦点框。
 */
const NAV_KEYS = new Set([
  'Tab',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

const MODIFIER_KEYS = new Set([
  'Shift',
  'Control',
  'Alt',
  'Meta',
  'CapsLock',
  'NumLock',
  'ScrollLock',
  'Process',
  'Dead',
]);

export const KBD_NAV_ATTR = 'data-kbd-nav';

let started = false;

export function startFocusModality(win: Window = window, doc: Document = document): () => void {
  if (started && win === window && doc === document) return () => {};
  if (win === window && doc === document) started = true;

  const root = doc.documentElement;

  const setKbd = () => {
    root.setAttribute(KBD_NAV_ATTR, 'true');
  };

  const clearKbd = () => {
    root.removeAttribute(KBD_NAV_ATTR);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing || MODIFIER_KEYS.has(event.key)) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (NAV_KEYS.has(event.key)) {
      setKbd();
    }
  };

  win.addEventListener('keydown', onKeyDown, true);
  win.addEventListener('pointerdown', clearKbd, true);
  win.addEventListener('mousedown', clearKbd, true);
  win.addEventListener('touchstart', clearKbd, { capture: true, passive: true });
  win.addEventListener('blur', clearKbd);

  return () => {
    if (win === window && doc === document) started = false;
    win.removeEventListener('keydown', onKeyDown, true);
    win.removeEventListener('pointerdown', clearKbd, true);
    win.removeEventListener('mousedown', clearKbd, true);
    win.removeEventListener('touchstart', clearKbd, true);
    win.removeEventListener('blur', clearKbd);
    clearKbd();
  };
}
