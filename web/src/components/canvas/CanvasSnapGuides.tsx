import { useSyncExternalStore } from 'react';
import { useStore } from '@xyflow/react';
import type { CanvasSnapController, SnapGuide } from '@/pages/canvas/canvasSnapGuides';

/** 参考线两端越过相关节点的长度，屏幕像素。 */
const GUIDE_OVERHANG_PX = 6;

/** 拖动吸附的参考线：屏幕坐标下画 1px 线，与缩放无关；没有参考线时不订阅视口。 */
export function CanvasSnapGuides({ controller }: { controller: CanvasSnapController }) {
  const guides = useSyncExternalStore(controller.subscribe, controller.getGuides);
  return guides.length ? <SnapGuideLines guides={guides} /> : null;
}

function SnapGuideLines({ guides }: { guides: readonly SnapGuide[] }) {
  const [tx, ty, zoom] = useStore(state => state.transform);
  return (
    <svg className="pointer-events-none absolute inset-0 z-[5] h-full w-full" aria-hidden>
      <g className="stroke-primary" strokeWidth={1} shapeRendering="crispEdges">
        {guides.map(guide => {
          const offset = guide.axis === 'x' ? tx : ty;
          const along = guide.axis === 'x' ? ty : tx;
          const at = Math.round(guide.at * zoom + offset) + 0.5;
          const from = guide.from * zoom + along - GUIDE_OVERHANG_PX;
          const to = guide.to * zoom + along + GUIDE_OVERHANG_PX;
          return guide.axis === 'x'
            ? <line key={`x${guide.at}`} x1={at} x2={at} y1={from} y2={to} />
            : <line key={`y${guide.at}`} x1={from} x2={to} y1={at} y2={at} />;
        })}
      </g>
    </svg>
  );
}
