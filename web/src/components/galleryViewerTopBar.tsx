import { forwardRef, Fragment, type CSSProperties, type ReactNode } from 'react';
import { Link } from 'wouter';

import { Button } from '@/components/ui/button';
import { AddIcon, CloseIcon, DownloadIcon, FitScreenIcon, MinusIcon } from '@/components/ui/icons';
import { Hint } from '@/components/ui/tooltip';

export interface GalleryViewerAction {
  key: string;
  label: string;
  /** 窄屏时只显示图标（悬停出 label）。 */
  icon: ReactNode;
  href?: string;
  onSelect?: () => void;
  /** 这个动作会把当前这张从列表里拿掉：先翻到邻图（没有就原地淡出关闭），动画播完再调 onSelect。 */
  removesCurrent?: boolean;
}

const ACTION_CLASS = 'size-9 rounded-full';

/** 大图顶栏：计数（只有一张时不显示）、调用方的动作、缩放、下载、关闭。窄屏时文字动作收成图标，缩小 / 放大交给捏合。
 *  避让桌面壳的窗口按钮（desktop-clear-top）。 */
export const GalleryViewerTopBar = forwardRef<HTMLDivElement, {
  style?: CSSProperties;
  counter: string | null;
  narrow: boolean;
  actions?: GalleryViewerAction[];
  onAction: (action: GalleryViewerAction) => void;
  zoomState: 'fit' | 'zoomed' | 'max';
  onFit: () => void;
  onZoomOut: () => void;
  onZoomIn: () => void;
  downloadHref: string;
  downloadName?: string;
  onClose: () => void;
}>(function GalleryViewerTopBar({ style, counter, narrow, actions, onAction, zoomState, onFit, onZoomOut, onZoomIn, downloadHref, downloadName, onClose }, ref) {
  const renderAction = (action: GalleryViewerAction) => {
    const label = narrow ? action.label : undefined;
    const content = narrow ? action.icon : action.label;
    const size = narrow ? 'icon' : 'sm';
    const className = narrow ? ACTION_CLASS : undefined;
    const button = action.href
      ? <Button asChild size={size} variant="secondary" className={className}><Link href={action.href} aria-label={label}>{content}</Link></Button>
      : <Button size={size} variant="secondary" className={className} aria-label={label} onClick={() => onAction(action)}>{content}</Button>;
    return narrow ? <Hint key={action.key} label={action.label}>{button}</Hint> : <Fragment key={action.key}>{button}</Fragment>;
  };
  return (
    <div ref={ref} style={style} className="desktop-clear-top relative z-10 flex items-center justify-between gap-3 px-4 py-3">
      <span className="text-xs tabular-nums text-muted-foreground">{counter}</span>
      <div className="flex items-center gap-2">
        {actions?.map(renderAction)}
        <Hint label="适应"><Button variant="ghost" size="icon" className={ACTION_CLASS} aria-label="适应" disabled={zoomState === 'fit'} onClick={onFit}>
          <FitScreenIcon aria-hidden="true" />
        </Button></Hint>
        {!narrow && <>
          <Hint label="缩小"><Button variant="ghost" size="icon" className={ACTION_CLASS} aria-label="缩小" disabled={zoomState === 'fit'} onClick={onZoomOut}>
            <MinusIcon aria-hidden="true" />
          </Button></Hint>
          <Hint label="放大"><Button variant="ghost" size="icon" className={ACTION_CLASS} aria-label="放大" disabled={zoomState === 'max'} onClick={onZoomIn}>
            <AddIcon aria-hidden="true" />
          </Button></Hint>
        </>}
        {downloadName && (
          <Hint label="下载"><Button asChild variant="ghost" size="icon" className={ACTION_CLASS}>
            <a href={downloadHref} download={downloadName} aria-label="下载"><DownloadIcon aria-hidden="true" /></a>
          </Button></Hint>
        )}
        <Hint label="关闭"><Button variant="ghost" size="icon" className={ACTION_CLASS} aria-label="关闭" onClick={onClose}>
          <CloseIcon aria-hidden="true" />
        </Button></Hint>
      </div>
    </div>
  );
});
