import { useRef } from 'react';

/** Radix 退场期间仍会拦截焦点。需要输入的操作等菜单释放焦点后再打开，普通操作仍回到触发按钮。 */
export function useMenuCloseAction() {
  const pending = useRef<(() => void) | null>(null);
  function afterClose(action: () => void) {
    pending.current = action;
  }
  function onCloseAutoFocus(event: Event) {
    const action = pending.current;
    if (!action) return;
    pending.current = null;
    event.preventDefault();
    action();
  }
  return { afterClose, onCloseAutoFocus };
}
