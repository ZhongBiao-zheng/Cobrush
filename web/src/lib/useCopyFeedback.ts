import { useCallback, useEffect, useState } from 'react';

import { imageUrlAsPng, writeImageToClipboard } from './clipboardImage';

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

/** 同上，复制的是图片地址指向的图片（转成 PNG）。剪贴板写入在点击里同步发起。 */
export function useCopyImageFeedback(): [CopyState, (src: string) => void] {
  const [state, setState] = useFeedbackState();
  const copy = useCallback((src: string) => {
    writeImageToClipboard(imageUrlAsPng(src)).then(() => setState('copied'), () => setState('failed'));
  }, [setState]);
  return [state, copy];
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
