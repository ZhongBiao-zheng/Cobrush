import { useCallback, useEffect, useRef, useState } from 'react';

import { canWriteImageToClipboard, imageUrlAsPng, writeImageToClipboard } from './clipboardImage';
import { errorText } from './errorText';
import { notify } from './notify';

export type CopyState = 'idle' | 'copied' | 'failed';
const FEEDBACK_MS = 1500;

/** 复制到剪贴板并给出短暂反馈：浏览器拒绝剪贴板权限时显示失败，不静默。 */
export function useCopyFeedback(): [CopyState, (text: string) => void] {
  const [state, setState] = useFeedbackState();
  const copy = useCallback((text: string) => {
    Promise.resolve()
      .then(() => navigator.clipboard.writeText(text))
      .then(() => setState('copied'), () => setState('failed'));
  }, [setState]);
  return [state, copy];
}

/** 同上，复制的是图片地址指向的图片（转成 PNG）。剪贴板写入在点击里同步发起。
 *  反馈只对应发起时的那张图：翻到别的图后旧结果不显示；失败另弹提示（图标按钮的悬浮提示点一下就关了）。 */
export function useCopyImageFeedback(currentSrc: string): [CopyState, (src: string) => void] {
  const [state, setState] = useFeedbackState();
  const [copiedSrc, setCopiedSrc] = useState<string | null>(null);
  // 只有最后一次复制的结果能改反馈：先点 A 再点 B，A 迟到的结果不会让 B 显示「已复制」。
  const latestRequest = useRef(0);
  const copy = useCallback((src: string) => {
    const request = ++latestRequest.current;
    setCopiedSrc(src);
    setState('idle');
    const settle = (next: CopyState, error?: unknown) => {
      if (request !== latestRequest.current) return;
      setState(next);
      if (next === 'failed') notify.error(`复制失败：${errorText(error)}`);
    };
    if (!canWriteImageToClipboard()) {
      settle('failed', new Error('浏览器不支持复制图片'));
      return;
    }
    writeImageToClipboard(imageUrlAsPng(src)).then(() => settle('copied'), error => settle('failed', error));
  }, [setState]);
  return [copiedSrc === currentSrc ? state : 'idle', copy];
}

function useFeedbackState() {
  const [state, setState] = useState<CopyState>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    const timer = window.setTimeout(() => setState('idle'), FEEDBACK_MS);
    return () => window.clearTimeout(timer);
  }, [state]);
  return [state, setState] as const;
}
