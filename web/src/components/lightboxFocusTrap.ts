const FOCUSABLE = 'button:not(:disabled), a[href], input, textarea, select, [contenteditable=true], [tabindex="0"]';

/** 全屏大图层的 Tab 焦点陷阱（Lightbox 与首页大图共用）：焦点只在层内循环，不跑到被盖住的页面上。
 *  看不见的控件（窄屏藏起的箭头）不算在内。处理了 Tab 返回 true。 */
export function trapTabFocus(event: KeyboardEvent, dialog: HTMLElement | null) {
  if (event.key !== 'Tab' || !dialog) return false;
  const controls = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE))
    .filter(control => control.checkVisibility?.() ?? true);
  const first = controls[0];
  const last = controls[controls.length - 1];
  if (event.shiftKey && (document.activeElement === dialog || document.activeElement === first)) {
    event.preventDefault();
    last?.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first?.focus();
  }
  return true;
}
