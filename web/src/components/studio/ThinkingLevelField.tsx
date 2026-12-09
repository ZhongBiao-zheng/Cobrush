import type { JobParams } from '@/schema/jobs';
import {
  THINKING_LEVEL_LABELS,
  type ImageControlCaps,
  type ThinkingLevel,
} from '@/lib/imageControlCaps';
import { Segmented, SegmentedItem } from '@/components/ui/segmented';

/** Nano Banana 3 / 2.1（Google 直连 / EvoLink）的思考等级：低(minimal) / 中(medium，默认) / 高(high)。
 *  只在 caps.thinkingLevels 时渲染；换模型时由 normalizeImageSizeParams 清掉。 */
export function ThinkingLevelField({ caps, params, onPatch }: {
  caps: ImageControlCaps;
  params: JobParams;
  onPatch: (patch: JobParams) => void;
}) {
  if (!caps.thinkingLevels?.length) return null;
  const level: ThinkingLevel = params.thinking_level ?? 'medium';
  return (
    <section className="w-full">
      <div className="py-1 px-1 text-xs text-muted-foreground">思考</div>
      <Segmented aria-label="选择思考等级" className="grid h-9 grid-cols-3 rounded-lg bg-popover p-0.5">
        {caps.thinkingLevels.map(item => (
          <SegmentedItem key={item} value={item} selected={level === item}
            onSelect={() => onPatch({ thinking_level: item })}>
            {THINKING_LEVEL_LABELS[item]}
          </SegmentedItem>
        ))}
      </Segmented>
    </section>
  );
}
