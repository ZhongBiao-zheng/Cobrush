import { useSyncExternalStore } from 'react';
import { useStore } from '@xyflow/react';
import type { CanvasSnapController, SnapMarks } from '@/pages/canvas/canvasSnapGuides';
import { cn } from '@/lib/utils';

/** 参考线两端越过相关节点的长度，屏幕像素。 */
const GUIDE_OVERHANG_PX = 6;
/** 间距标注两端短线的半长，屏幕像素。 */
const SPACING_TICK_PX = 4;
/** 屏幕间距窄于此值时数字放不进缝里，标签挪到两个节点外侧。 */
const NARROW_GAP_PX = 28;
/** 挪到外侧的标签离节点边的距离，屏幕像素。 */
const OUTSIDE_LABEL_OFFSET_PX = 4;

/** 屏幕坐标落到像素中线，1px 线不发虚。 */
const crisp = (value: number) => Math.round(value) + 0.5;

/** 拖动吸附的参考线与间距标注：屏幕坐标下画 1px 线，标签字号与缩放无关；没有标注时不订阅视口。 */
export function CanvasSnapGuides({ controller }: { controller: CanvasSnapController }) {
  const marks = useSyncExternalStore(controller.subscribe, controller.getMarks);
  return marks.guides.length || marks.spacings.length ? <SnapMarkLayer marks={marks} /> : null;
}

function SnapMarkLayer({ marks }: { marks: SnapMarks }) {
  const [tx, ty, zoom] = useStore(state => state.transform);
  const spacings = marks.spacings.map(spacing => {
    const horizontal = spacing.axis === 'x';
    const at = crisp(spacing.at * zoom + (horizontal ? ty : tx));
    const from = crisp(spacing.from * zoom + (horizontal ? tx : ty));
    const to = crisp(spacing.to * zoom + (horizontal ? tx : ty));
    const outer = spacing.outer * zoom + (horizontal ? ty : tx) + OUTSIDE_LABEL_OFFSET_PX;
    const narrow = to - from < NARROW_GAP_PX;
    return { key: `${spacing.axis}${spacing.from}:${spacing.at}`, horizontal, at, from, to, outer, narrow, gap: Math.round(spacing.gap) };
  });
  return (
    <>
      <svg className="pointer-events-none absolute inset-0 z-[5] h-full w-full" aria-hidden>
        <g className="stroke-primary" strokeWidth={1} shapeRendering="crispEdges">
          {marks.guides.map(guide => {
            const offset = guide.axis === 'x' ? tx : ty;
            const along = guide.axis === 'x' ? ty : tx;
            const at = crisp(guide.at * zoom + offset);
            const from = guide.from * zoom + along - GUIDE_OVERHANG_PX;
            const to = guide.to * zoom + along + GUIDE_OVERHANG_PX;
            return guide.axis === 'x'
              ? <line key={`x${guide.at}`} x1={at} x2={at} y1={from} y2={to} />
              : <line key={`y${guide.at}`} x1={from} x2={to} y1={at} y2={at} />;
          })}
          {spacings.map(({ key, horizontal, at, from, to }) => (
            horizontal ? (
              <g key={key}>
                <line x1={from} x2={to} y1={at} y2={at} />
                <line x1={from} x2={from} y1={at - SPACING_TICK_PX} y2={at + SPACING_TICK_PX} />
                <line x1={to} x2={to} y1={at - SPACING_TICK_PX} y2={at + SPACING_TICK_PX} />
              </g>
            ) : (
              <g key={key}>
                <line x1={at} x2={at} y1={from} y2={to} />
                <line x1={at - SPACING_TICK_PX} x2={at + SPACING_TICK_PX} y1={from} y2={from} />
                <line x1={at - SPACING_TICK_PX} x2={at + SPACING_TICK_PX} y1={to} y2={to} />
              </g>
            )
          ))}
        </g>
      </svg>
      <div className="pointer-events-none absolute inset-0 z-[5] overflow-hidden" aria-hidden>
        {spacings.map(({ key, horizontal, at, from, to, outer, narrow, gap }) => (
          <span
            key={key}
            className={cn(
              'absolute whitespace-nowrap rounded-sm bg-secondary px-1 text-xs tabular-nums text-secondary-foreground',
              !narrow ? '-translate-x-1/2 -translate-y-1/2' : horizontal ? '-translate-x-1/2' : '-translate-y-1/2',
            )}
            style={horizontal
              ? { left: (from + to) / 2, top: narrow ? outer : at }
              : { left: narrow ? outer : at, top: (from + to) / 2 }}>
            {gap}
          </span>
        ))}
      </div>
    </>
  );
}
