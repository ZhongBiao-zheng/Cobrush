import { useEffect, useRef, useState, type ReactNode } from 'react';
import { HelpIcon, MuteIcon, VideoIcon, VolumeIcon } from '@/components/ui/icons';
import {
  videoModeLabel,
  VIDEO_QUALITY_LABELS,
  VIDEO_TASK_LABELS,
  durationRangeOf,
  ratioLabel,
  type VideoControlCaps,
  type VideoMode,
  type VideoQuality,
  type VideoTask,
} from '@/lib/videoControlCaps';
import { RatioIcon } from './RatioIcon';
import { ToolbarPopover, type ToolbarPopoverMenuProps } from './ToolbarPopover';
import { cn } from '@/lib/utils';
import { SwapIcon } from '@/components/ui/swap-icon';
import { Hint } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { Segmented, SegmentedItem } from '@/components/ui/segmented';
import { Slider, SliderMarks } from '@/components/ui/slider';
import { NumberInput } from '@/components/ui/number-input';
import { VIP_ONLY_HINT, firstUnlocked, useJimengVip, vipLocked } from '@/lib/jimengVip';

interface Props extends ToolbarPopoverMenuProps {
  extraControls?: ReactNode;
  caps: VideoControlCaps;
  mode: VideoMode;
  videoTask?: VideoTask;
  duration: number;
  resolution: string;
  ratio: string;
  quality?: VideoQuality;
  generateAudio: boolean;
  watermark?: boolean;
  seed?: number | null;
  onClearSeed?: () => void;
  onModeChange: (mode: VideoMode) => void;
  onVideoTaskChange?: (task: VideoTask) => void;
  onDurationChange: (duration: number) => void;
  onResolutionChange: (resolution: string) => void;
  onRatioChange: (ratio: string) => void;
  onQualityChange?: (quality: VideoQuality) => void;
  onGenerateAudioChange: (generateAudio: boolean) => void;
  onWatermarkChange?: (watermark: boolean) => void;
  referenceLimitLabel?: (mode: VideoMode) => string;
  /** fill：占满剩余宽度、放不下时截断参数摘要（画布节点单排底栏）；content：按内容宽，交给外层横滚。 */
  fit?: 'fill' | 'content';
}

/** 生成方式 / 比例 / 清晰度（或档位）/ 生成时长 / 生成音频 多合一：
 * 收起态是一颗摘要按钮（首尾帧 · 16:9 · 480p · 5s · 🔊），点击弹出分区面板。
 * 分区按 caps 渲染：modes 只有一种隐藏生成方式；resolutions 为空隐藏清晰度；qualities 存在显示档位。
 */
export function VideoControls({
  extraControls, caps,
  mode,
  videoTask,
  duration,
  resolution,
  ratio,
  quality,
  generateAudio,
  watermark = false,
  seed,
  onClearSeed,
  onModeChange,
  onVideoTaskChange,
  onDurationChange,
  onResolutionChange,
  onRatioChange,
  onQualityChange,
  onGenerateAudioChange,
  onWatermarkChange,
  referenceLimitLabel,
  menuDirection = 'up',
  portalContainerRef,
  fit = 'content',
}: Props) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const isVip = useJimengVip(Boolean(caps.vipResolutions?.length), caps.cliEdition);
  // 非会员停在会员清晰度上：换到第一个不需要会员的档。
  const fallbackResolution = vipLocked(isVip, caps.vipResolutions, resolution)
    ? firstUnlocked(isVip, caps.resolutions, caps.vipResolutions) : undefined;
  useEffect(() => { if (fallbackResolution) onResolutionChange(fallbackResolution); }, [fallbackResolution, onResolutionChange]);
  const effectiveQuality = quality ?? caps.qualities?.[0];
  const effectiveTask: VideoTask = (videoTask && caps.videoTasks?.includes(videoTask))
    ? videoTask
    : (caps.videoTasks?.[0] ?? 'generate');
  const isVideoEdit = effectiveTask === 'edit';
  const isVideoExtend = effectiveTask === 'extend';
  const showRatios = caps.ratios.length > 0 && !isVideoEdit && !isVideoExtend;
  const showDurations = caps.durations.length > 0 && !isVideoEdit;
  const durationRange = durationRangeOf(caps.durations);
  const fixedSeed = seed != null && seed >= 0;
  const canRestoreSeed = caps.supportsSeed ?? ['seedance', 'happyhorse', 'openrouter', 'vidu'].includes(caps.family);
  const leadLabel = isVideoEdit || isVideoExtend
    ? VIDEO_TASK_LABELS[effectiveTask]
    : videoModeLabel(caps, mode);
  const summary = [
    fixedSeed && !canRestoreSeed ? '种子支持未确认' : null,
    showRatios ? ratioLabel(ratio) : null,
    caps.resolutions.length > 0 ? resolution : null,
    caps.qualities && effectiveQuality ? VIDEO_QUALITY_LABELS[effectiveQuality] : null,
    showDurations ? `${duration}s` : null,
  ].filter(Boolean).join(' · ');

  return (
    <div ref={wrapRef} className={cn('relative', fit === 'fill' && 'min-w-0 flex-1')}>
      <Button variant="bare"
        type="button"
        aria-label="视频设置"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex min-w-0 max-w-full h-9 items-center gap-1.5 rounded-md border px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${
          open ? 'border-border bg-secondary text-foreground' : 'border-border text-foreground hover:bg-secondary'
        }`}
      >
        <VideoIcon size="sm" className="shrink-0" aria-hidden />
        <span className="shrink-0">{leadLabel}</span>
        {referenceLimitLabel && (
          <Hint label={referenceLimitLabel(mode)}><span className="shrink-0">
            <HelpIcon size="sm" className="text-muted-foreground" aria-hidden="true" />
          </span></Hint>
        )}
        {summary && <span className="truncate">{' · '}{summary}</span>}
        {caps.supportsAudio && (
          <SwapIcon swapKey={Boolean(generateAudio)}>
            {generateAudio
              ? <VolumeIcon size="sm" aria-hidden className="shrink-0" />
              : <MuteIcon size="sm" aria-hidden className="shrink-0 text-muted-foreground" />}
          </SwapIcon>
        )}
      </Button>

      <ToolbarPopover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={wrapRef}
        autoFocus
        direction={menuDirection}
        portalContainerRef={portalContainerRef}
        data-testid="video-settings-popover"
        className={cn(
          portalContainerRef ? 'max-h-[55vh]' : 'max-h-[70vh]',
          'w-[320px] overflow-y-auto rounded-xl border border-border bg-card p-3',
        )}
      >
        <div className="space-y-4">
            {caps.videoTasks && caps.videoTasks.length > 1 && onVideoTaskChange && (
              <Section title="任务">
                <Segmented aria-label="选择视频任务" className="grid h-9 auto-cols-fr grid-flow-col rounded-lg bg-popover p-0.5">
                  {caps.videoTasks.map((t) => (
                    <SegmentedItem key={t} value={t} selected={effectiveTask === t} onSelect={() => onVideoTaskChange(t)}>
                      {VIDEO_TASK_LABELS[t]}
                    </SegmentedItem>
                  ))}
                </Segmented>
              </Section>
            )}

            {caps.modes.length > 1 && !isVideoEdit && !isVideoExtend && (
              <Section title="生成方式">
                <Segmented aria-label="选择生成方式" className="grid h-9 grid-cols-2 rounded-lg bg-popover p-0.5">
                  {caps.modes.map((m) => (
                    <SegmentedItem key={m} value={String(m)} selected={mode === m} onSelect={() => onModeChange(m)}>
                      {videoModeLabel(caps, m)}
                    </SegmentedItem>
                  ))}
                </Segmented>
              </Section>
            )}

            {showRatios && (
              <Section title="比例">
                <Segmented aria-label="选择比例" className={`grid ${caps.ratios.length > 5 ? 'grid-cols-4' : 'grid-cols-5'} gap-y-1 rounded-lg bg-popover p-1`}>
                  {caps.ratios.map((item) => (
                    <SegmentedItem key={item} value={String(item)} selected={ratio === item} onSelect={() => onRatioChange(item)} className="flex h-[43px] min-w-0 flex-col items-center justify-center gap-0.5 rounded-lg text-xs hover:bg-secondary/60 transition-colors">
                      <RatioIcon ratio={item} box={16} />
                      <span>{ratioLabel(item)}</span>
                    </SegmentedItem>
                  ))}
                </Segmented>
              </Section>
            )}

            {caps.resolutions.length > 0 && (
              <Section title="清晰度">
                <Segmented aria-label="选择清晰度" className="grid h-9 auto-cols-fr grid-flow-col rounded-lg bg-popover p-0.5">
                  {caps.resolutions.map((item) => {
                    const locked = vipLocked(isVip, caps.vipResolutions, item);
                    const option = (
                      <SegmentedItem key={item} value={String(item)} selected={resolution === item} aria-disabled={locked || undefined}
                        onSelect={() => { if (!locked) onResolutionChange(item); }}
                        className={cn(locked && 'cursor-not-allowed text-subtle-foreground opacity-50 hover:bg-transparent')}>
                        {item}
                      </SegmentedItem>
                    );
                    return locked ? <Hint key={item} label={VIP_ONLY_HINT}>{option}</Hint> : option;
                  })}
                </Segmented>
              </Section>
            )}

            {caps.qualities && (
              <Section title="生成档位">
                <Segmented aria-label="选择生成档位" className="grid h-9 grid-cols-2 rounded-lg bg-popover p-0.5">
                  {caps.qualities.map((item) => (
                    <SegmentedItem key={item} value={String(item)} selected={effectiveQuality === item} onSelect={() => onQualityChange?.(item)}>
                      {VIDEO_QUALITY_LABELS[item]}
                    </SegmentedItem>
                  ))}
                </Segmented>
              </Section>
            )}

            {showDurations && (
              <Section title="生成时长">
                {durationRange ? (
                  <div className="flex items-start gap-3 px-1">
                    <div className="min-w-0 flex-1 pt-3.5">
                      <Slider
                        aria-label="生成时长"
                        min={durationRange.min}
                        max={durationRange.max}
                        step={1}
                        value={[duration]}
                        onValueChange={([next]) => { if (next !== duration) onDurationChange(next); }}
                      />
                      <SliderMarks
                        className="mt-2"
                        min={durationRange.min}
                        max={durationRange.max}
                        marks={durationMarks(durationRange.min, durationRange.max)}
                        value={duration}
                      />
                    </div>
                    <NumberInput
                      aria-label="生成时长（秒）"
                      min={durationRange.min}
                      max={durationRange.max}
                      unit="s"
                      value={duration}
                      onValueChange={onDurationChange}
                    />
                  </div>
                ) : (
                  <Segmented aria-label="选择生成时长" className="grid h-9 auto-cols-fr grid-flow-col rounded-lg bg-popover p-0.5">
                    {caps.durations.map((item) => (
                      <SegmentedItem key={item} value={String(item)} selected={duration === item} onSelect={() => onDurationChange(item)}>
                        {item}s
                      </SegmentedItem>
                    ))}
                  </Segmented>
                )}
              </Section>
            )}

            {fixedSeed && (
              <Section title="随机种子">
                <div className="flex items-center justify-between">
                  <span>{seed}</span>
                  <Button variant="ghost" size="sm" onClick={onClearSeed}>清除种子</Button>
                </div>
                {!canRestoreSeed && <p className="text-xs text-muted-foreground">当前接口未声明支持固定种子，可清除种子或更换模型。</p>}
              </Section>
            )}

            {caps.supportsAudio && (
              <Section title="生成音频">
                <Segmented aria-label="生成音频开关" className="grid h-9 grid-cols-2 rounded-lg bg-popover p-0.5">
                  <SegmentedItem selected={generateAudio} onSelect={() => onGenerateAudioChange(true)} value="开启">
                    开启
                  </SegmentedItem>
                  <SegmentedItem selected={!generateAudio} onSelect={() => onGenerateAudioChange(false)} value="关闭">
                    关闭
                  </SegmentedItem>
                </Segmented>
              </Section>
            )}

            {extraControls}
            {caps.supportsWatermark && onWatermarkChange && (
              <Section title="视频水印">
                <Segmented aria-label="视频水印开关" className="grid h-9 grid-cols-2 rounded-lg bg-popover p-0.5">
                  <SegmentedItem selected={watermark} onSelect={() => onWatermarkChange(true)} value="开启">
                    开启
                  </SegmentedItem>
                  <SegmentedItem selected={!watermark} onSelect={() => onWatermarkChange(false)} value="关闭">
                    关闭
                  </SegmentedItem>
                </Segmented>
              </Section>
            )}
          </div>
      </ToolbarPopover>
    </div>
  );
}

/** 刻度：两端 + 区间内 5 的倍数（3–15 → 3 5 10 15）；离两端不足 10% 的中间刻度省掉，免得数字挤在一起（3–30 → 3 10 15 …）。 */
function durationMarks(min: number, max: number): number[] {
  const gap = (max - min) * 0.1;
  const marks = [min];
  for (let mark = Math.ceil((min + 1) / 5) * 5; mark < max; mark += 5) {
    if (mark - min >= gap && max - mark >= gap) marks.push(mark);
  }
  return [...marks, max];
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="w-[296px]">
      <div className="py-1 px-1 text-xs text-muted-foreground">{title}</div>
      {children}
    </section>
  );
}
