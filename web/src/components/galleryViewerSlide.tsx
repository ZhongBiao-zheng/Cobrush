import { forwardRef } from 'react';

import { ErrorIcon } from '@/components/ui/icons';
import { RevealImage } from '@/components/ui/reveal-image';
import { cn } from '@/lib/utils';

/** 大图横排里的一张：外层按轨道定位，里面依次是尺寸格（布局框）、缩放层、媒体（共享元素飞行的那一层，带发丝边）。
 *  加载失败显示失败占位，不留浏览器裂图。 */
export const GalleryViewerSlide = forwardRef<HTMLDivElement, {
  index: number;
  current: boolean;
  left: number;
  width: number;
  height: number;
  src: string;
  alt: string;
  failed: boolean;
  /** 打开前的当前张：不走解码淡入，要不透明地从墙上的位置放大出来。 */
  instant: boolean;
  imageRef: (element: HTMLImageElement | null) => void;
  onReady: () => void;
}>(function GalleryViewerSlide({ index, current, left, width, height, src, alt, failed, instant, imageRef, onReady }, ref) {
  return (
    <div
      ref={ref}
      data-gallery-slide={current ? 'current' : 'neighbor'}
      data-gallery-index={index}
      style={{ left, width }}
      className="absolute inset-y-0 flex items-center"
    >
      <div style={{ width, height }} className="relative">
        <div data-gallery-zoom="" className="size-full">
          <div data-gallery-media="" className="media-edge size-full overflow-hidden rounded-md">
            {failed ? (
              <div className="flex size-full flex-col items-center justify-center gap-2 bg-card text-xs text-muted-foreground">
                <ErrorIcon size="lg" aria-hidden="true" />
                加载失败
              </div>
            ) : (
              <RevealImage
                ref={imageRef}
                src={src}
                alt={alt}
                draggable={false}
                onReady={onReady}
                className={cn('media-checker block size-full object-contain', instant && 'transition-none')}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
});
