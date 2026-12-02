import { useMemo, useRef } from 'react';

type KeyEventLike = KeyboardEvent | { nativeEvent: KeyboardEvent };

/**
 * compositionend 之后多久内的按键仍算输入法的。Safari / macOS 桌面版（WKWebView）确认候选时先发
 * compositionend，再发那一下 Enter，此时 isComposing 已是 false。人不会在 50ms 内再按一次键。
 */
const COMPOSITION_END_GRACE_MS = 50;

/** 按键本身带着输入法标记：组合中，或 keyCode 229（输入法占用的按键）。 */
export function isImeKeyEvent(event: KeyEventLike): boolean {
  const native = 'nativeEvent' in event ? event.nativeEvent : event;
  return native.isComposing || native.keyCode === 229;
}

export interface ImeGuard {
  /** 挂到输入框（或包住它的容器，组合事件会冒泡）上。 */
  compositionProps: {
    onCompositionStart: () => void;
    onCompositionEnd: () => void;
  };
  /** 正在组合：拼音还没上屏。onChange / onInput 里用它决定是否先不处理。 */
  composing: () => boolean;
  /** 这次按键属于输入法（确认候选的 Enter、取消拼音的 Esc），不能当成提交、关闭等命令。 */
  isComposing: (event: KeyEventLike) => boolean;
}

/** 全站文本输入的输入法防护：组合态、isComposing、keyCode 229、compositionend 后的宽限期一起判。 */
export function useImeGuard(): ImeGuard {
  const composing = useRef(false);
  const endedAt = useRef(Number.NEGATIVE_INFINITY);
  return useMemo(() => ({
    compositionProps: {
      onCompositionStart: () => { composing.current = true; },
      onCompositionEnd: () => {
        composing.current = false;
        endedAt.current = performance.now();
      },
    },
    composing: () => composing.current,
    isComposing: event => composing.current
      || isImeKeyEvent(event)
      || performance.now() - endedAt.current < COMPOSITION_END_GRACE_MS,
  }), []);
}
