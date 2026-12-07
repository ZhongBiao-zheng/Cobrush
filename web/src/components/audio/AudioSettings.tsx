import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ParamsIcon } from '@/components/ui/icons';
import {
  ToolbarPopover,
  type ToolbarPopoverMenuProps,
} from '@/components/studio/ToolbarPopover';
import {
  AUDIO_SPEED_PRESETS,
  CUSTOM_VOICE_MAX_LENGTH,
  audioFormatLabel,
  audioSpeedLabel,
  audioVoiceLabel,
  normalizeSpeechParams,
  type AudioCaps,
} from '@/lib/audioCaps';
import { isImeKeyEvent } from '@/lib/ime';
import { cn } from '@/lib/utils';
import type { JobParams } from '@/schema/jobs';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Segmented, SegmentedItem } from '@/components/ui/segmented';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';

export const AUDIO_TASK_LABELS: Record<string, string> = {
  generate: '生成',
  separate: '分轨',
  dub: '翻配',
};

export const AUDIO_LOUDNESS_OPTIONS = [
  { value: -50, label: '0.5x' },
  { value: -25, label: '0.75x' },
  { value: 0, label: '1x' },
  { value: 50, label: '1.5x' },
  { value: 100, label: '2x' },
] as const;

export const AUDIO_PITCH_OPTIONS = [
  { value: -6, label: '-6' },
  { value: -3, label: '-3' },
  { value: 0, label: '0' },
  { value: 3, label: '+3' },
  { value: 6, label: '+6' },
] as const;

/** 翻配目标语言显示名（顺序与契约一致）。 */
export const DUB_LANGUAGE_LABELS: Record<string, string> = {
  zh: '中文',
  en: '英语',
  ja: '日语',
  ko: '韩语',
  de: '德语',
  fr: '法语',
  'pt-BR': '葡萄牙语（巴西）',
  th: '泰语',
  id: '印尼语',
  vi: '越南语',
  ms: '马来语',
  fil: '菲律宾语',
  it: '意大利语',
  ru: '俄语',
  nl: '荷兰语',
  pl: '波兰语',
  tr: '土耳其语',
  sv: '瑞典语',
  'es-ES': '西班牙语（西班牙）',
  'es-MX': '西班牙语（墨西哥）',
  ar: '阿拉伯语',
  'pt-PT': '葡萄牙语（葡萄牙）',
  fi: '芬兰语',
  da: '丹麦语',
  no: '挪威语',
  cs: '捷克语',
  hu: '匈牙利语',
  el: '希腊语',
  ro: '罗马尼亚语',
  hi: '印地语',
};

const AUTO_VOICE_VALUE = '__auto__';

export interface AudioSettingsProps extends ToolbarPopoverMenuProps {
  caps: AudioCaps;
  params: JobParams;
  onPatch: (patch: JobParams) => void;
  /** 是否已连入 / 附上参考视频（生成任务含视频时显示「成品视频」开关）。 */
  hasVideoReference?: boolean;
  /** 生成偏好里只留可记住的参数：不出现任务、字幕、目标语言、成品视频。 */
  rememberedOnly?: boolean;
}

export function AudioSettings({
  caps,
  params,
  onPatch,
  hasVideoReference = false,
  rememberedOnly = false,
  menuDirection = 'up',
  portalContainerRef,
}: AudioSettingsProps) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const settings = normalizeSpeechParams(caps, params as Record<string, unknown>);
  const rawTask = settings.audio_task ?? params.audio_task;
  const task: 'generate' | 'separate' | 'dub' = rememberedOnly
    ? 'generate'
    : rawTask === 'separate' && caps.tasks.includes('separate')
      ? 'separate'
      : rawTask === 'dub' && caps.tasks.includes('dub')
        ? 'dub'
        : 'generate';
  const generating = task === 'generate';
  const separating = task === 'separate';
  const dubbing = task === 'dub';

  const voice = settings.voice ?? '';
  const format = settings.response_format ?? '';
  const speed = settings.speed ?? 1;
  const instructions = settings.instructions ?? '';

  const loudnessRange = caps.loudnessRange ?? null;
  const rawLoudness = typeof settings.loudness === 'number'
    ? settings.loudness
    : typeof params.loudness === 'number'
      ? params.loudness
      : 0;
  const loudness = loudnessRange
    ? Math.max(loudnessRange[0], Math.min(loudnessRange[1], Math.round(rawLoudness)))
    : 0;

  const pitchRange = caps.pitchRange ?? null;
  const rawPitch = typeof settings.pitch === 'number'
    ? settings.pitch
    : typeof params.pitch === 'number'
      ? params.pitch
      : 0;
  const pitch = pitchRange
    ? Math.max(pitchRange[0], Math.min(pitchRange[1], Math.round(rawPitch)))
    : 0;

  const subtitles = settings.subtitles === true || params.subtitles === true;
  const dubLanguages = caps.dubLanguages ?? [];
  const rawDubLanguage = typeof settings.dub_language === 'string'
    ? settings.dub_language
    : typeof params.dub_language === 'string'
      ? params.dub_language
      : '';
  const dubLanguage = dubLanguages.includes(rawDubLanguage) ? rawDubLanguage : '';
  const dubVideo = settings.dub_video !== false && params.dub_video !== false;

  const hasTasks = !rememberedOnly && caps.tasks.length > 1;
  const hasVoice = generating && caps.controls.has('voice') && (caps.voices.length > 0 || caps.customVoice);
  const hasFormat = caps.controls.has('format');
  const hasSpeed = generating && caps.controls.has('speed');
  const hasLoudness = generating && loudnessRange != null;
  const hasPitch = generating && pitchRange != null;
  const hasSubtitles = !rememberedOnly && Boolean(caps.subtitles) && (generating || dubbing);
  const hasDubLanguage = !rememberedOnly && dubbing && dubLanguages.length > 0;
  const hasDubVideo = !rememberedOnly && (dubbing || (generating && hasVideoReference && (caps.maxReferenceVideos ?? 0) > 0));
  const hasInstructions = generating && caps.instructions;

  const requiresVoiceId = caps.protocol === 'dashscope-tts' && caps.customVoice;
  const supportsAutoVoice = caps.defaultVoice === '' && !requiresVoiceId;
  const discreteSpeeds = caps.speeds.length > 0;
  const builtinVoice = caps.voices.some(item => item.id === voice);
  const customVoice = builtinVoice ? '' : voice;
  const [speedDraft, setSpeedDraft] = useState(String(speed));
  const [instructionsDraft, setInstructionsDraft] = useState(instructions);
  const [customVoiceDraft, setCustomVoiceDraft] = useState(customVoice);
  const committedRef = useRef({ speed, instructions, customVoice });

  useEffect(() => {
    committedRef.current.speed = speed;
    setSpeedDraft(String(speed));
  }, [speed]);
  useEffect(() => {
    committedRef.current.instructions = instructions;
    setInstructionsDraft(instructions);
  }, [instructions]);
  useEffect(() => {
    committedRef.current.customVoice = customVoice;
    setCustomVoiceDraft(customVoice);
  }, [customVoice]);

  function commitDrafts(fields: { speed: boolean; instructions: boolean; customVoice: boolean }) {
    const patch: JobParams = {};
    if (fields.speed && hasSpeed) {
      const parsed = Number(speedDraft);
      const normalizedSpeed = Number.isFinite(parsed) && speedDraft.trim() !== ''
        ? Number(Math.max(caps.speedMin, Math.min(caps.speedMax, parsed)).toFixed(2))
        : committedRef.current.speed;
      setSpeedDraft(String(normalizedSpeed));
      if (normalizedSpeed !== committedRef.current.speed) {
        patch.speed = normalizedSpeed;
        committedRef.current.speed = normalizedSpeed;
      }
    }
    if (fields.instructions && hasInstructions) {
      const normalizedInstructions = instructionsDraft.trim();
      setInstructionsDraft(normalizedInstructions);
      if (normalizedInstructions !== committedRef.current.instructions) {
        patch.instructions = normalizedInstructions || undefined;
        committedRef.current.instructions = normalizedInstructions;
      }
    }
    if (fields.customVoice && hasVoice && caps.customVoice) {
      const normalizedVoice = customVoiceDraft.trim();
      setCustomVoiceDraft(normalizedVoice);
      if (normalizedVoice && normalizedVoice !== committedRef.current.customVoice) {
        patch.voice = normalizedVoice;
        committedRef.current.customVoice = normalizedVoice;
      } else if (!normalizedVoice && committedRef.current.customVoice && (supportsAutoVoice || requiresVoiceId)) {
        // 支持「自动」音色的协议清空自定义音色即回到自动。
        patch.voice = undefined;
        committedRef.current.customVoice = '';
      }
    }
    if (Object.keys(patch).length) onPatch(patch);
  }

  function close() {
    commitDrafts({ speed: true, instructions: true, customVoice: true });
    setOpen(false);
  }

  function toggle() {
    if (open) close();
    else setOpen(true);
  }

  const speedPresets = discreteSpeeds
    ? caps.speeds
    : AUDIO_SPEED_PRESETS.filter(value => value >= caps.speedMin && value <= caps.speedMax);
  const loudnessOptions = loudnessRange
    ? AUDIO_LOUDNESS_OPTIONS.filter(item => item.value >= loudnessRange[0] && item.value <= loudnessRange[1])
    : [];
  const pitchOptions = pitchRange
    ? AUDIO_PITCH_OPTIONS.filter(item => item.value >= pitchRange[0] && item.value <= pitchRange[1])
    : [];
  const voiceOptions = [
    ...(supportsAutoVoice ? [{ value: AUTO_VOICE_VALUE, label: '自动' }] : []),
    ...caps.voices.map(item => ({ value: item.id, label: item.label })),
  ];
  const selectedVoice = voice === '' && supportsAutoVoice ? AUTO_VOICE_VALUE : voice;

  const summary = dubbing
    ? [AUDIO_TASK_LABELS.dub, dubLanguage ? (DUB_LANGUAGE_LABELS[dubLanguage] ?? dubLanguage) : null]
        .filter(Boolean)
        .join(' · ')
    : [
        hasTasks && separating ? AUDIO_TASK_LABELS.separate : null,
        hasVoice && voice ? audioVoiceLabel(caps, voice) : null,
        hasFormat ? audioFormatLabel(format) : null,
        hasSpeed ? audioSpeedLabel(speed) : null,
      ].filter(Boolean).join(' · ') || '默认设置';

  return (
    <div ref={anchorRef} className="relative min-w-0">
      <Button variant="bare"
        type="button"
        aria-label="音频设置"
        aria-expanded={open}
        onClick={toggle}
        className="flex h-9 max-w-full items-center gap-1.5 rounded-md border border-border px-3 text-xs font-medium text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
      >
        <ParamsIcon size="sm" className="shrink-0" aria-hidden="true" />
        <span className="truncate">
          {summary}
        </span>
      </Button>
      <ToolbarPopover
        open={open}
        onClose={close}
        anchorRef={anchorRef}
        autoFocus
        direction={menuDirection}
        portalContainerRef={portalContainerRef}
        data-testid="canvas-audio-settings-popover"
        className={cn(
          portalContainerRef ? 'max-h-[55vh]' : 'max-h-[70vh]',
          'w-[22.25rem] overflow-y-auto rounded-xl border border-border bg-card p-3',
        )}
      >
        <div className="space-y-4">
          {hasTasks && (
            <Section title="任务">
              <Track
                label="选择音频任务"
                values={caps.tasks}
                selected={task}
                getLabel={value => AUDIO_TASK_LABELS[value] ?? value}
                onSelect={value => onPatch({
                  audio_task: value === 'generate' ? undefined : (value as 'separate' | 'dub'),
                })}
              />
            </Section>
          )}
          {hasDubLanguage && (
            <Section title="目标语言">
              <Select
                value={dubLanguage || ''}
                onValueChange={value => onPatch({ dub_language: value || undefined })}
              >
                <SelectTrigger aria-label="目标语言" size="sm">
                  <SelectValue placeholder="目标语言" />
                </SelectTrigger>
                <SelectContent>
                  {dubLanguages.map(code => (
                    <SelectItem key={code} value={code}>
                      {DUB_LANGUAGE_LABELS[code] ?? code}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Section>
          )}
          {hasVoice && (
            <Section title="音色">
              <Grid
                label="选择音色"
                values={voiceOptions}
                selected={selectedVoice}
                onSelect={value => onPatch({ voice: value === AUTO_VOICE_VALUE ? undefined : value })}
              />
              {caps.customVoice && (
                <Input
                  aria-label="自定义音色 ID"
                  placeholder={requiresVoiceId ? '已创建的音色 ID' : '音色 ID'}
                  maxLength={CUSTOM_VOICE_MAX_LENGTH}
                  value={customVoiceDraft}
                  onChange={event => setCustomVoiceDraft(event.target.value)}
                  onBlur={() => commitDrafts({ speed: false, instructions: false, customVoice: true })}
                  onKeyDown={event => {
                    if (event.key === 'Enter' && !isImeKeyEvent(event)) event.currentTarget.blur();
                  }}
                  className="mt-2 w-full"
                />
              )}
            </Section>
          )}
          {hasFormat && (
            <Section title="格式">
              <Grid
                label="选择音频格式"
                values={caps.formats.map(value => ({ value, label: audioFormatLabel(value) }))}
                selected={format}
                onSelect={value => onPatch({ response_format: value })}
              />
            </Section>
          )}
          {hasSpeed && (
            <Section title="语速">
              <Track
                label="选择语速预设"
                values={speedPresets}
                selected={String(speed)}
                getLabel={value => audioSpeedLabel(value)}
                onSelect={value => onPatch({ speed: value })}
              />
              {!discreteSpeeds && (
                <Input
                  type="number"
                  aria-label="自定义语速"
                  min={caps.speedMin}
                  max={caps.speedMax}
                  step={0.05}
                  value={speedDraft}
                  onChange={event => setSpeedDraft(event.target.value)}
                  onBlur={() => commitDrafts({ speed: true, instructions: false, customVoice: false })}
                  onKeyDown={event => {
                    if (event.key === 'Enter') event.currentTarget.blur();
                  }}
                  className="mt-2 w-full text-center"
                />
              )}
            </Section>
          )}
          {hasLoudness && loudnessOptions.length > 0 && (
            <Section title="音量">
              <Track
                label="选择音量"
                values={loudnessOptions.map(item => item.value)}
                selected={String(loudness)}
                getLabel={value => loudnessOptions.find(item => item.value === value)?.label ?? String(value)}
                onSelect={value => onPatch({ loudness: value === 0 ? undefined : value })}
              />
            </Section>
          )}
          {hasPitch && pitchOptions.length > 0 && (
            <Section title="音调">
              <Track
                label="选择音调"
                values={pitchOptions.map(item => item.value)}
                selected={String(pitch)}
                getLabel={value => pitchOptions.find(item => item.value === value)?.label ?? String(value)}
                onSelect={value => onPatch({ pitch: value === 0 ? undefined : value })}
              />
            </Section>
          )}
          {hasSubtitles && (
            <div className="flex items-center justify-between px-1 py-1">
              <span className="text-xs text-muted-foreground">字幕</span>
              <Switch
                aria-label="字幕"
                checked={subtitles}
                onCheckedChange={checked => onPatch({ subtitles: checked })}
              />
            </div>
          )}
          {hasDubVideo && (
            <div className="flex items-center justify-between px-1 py-1">
              <span className="text-xs text-muted-foreground">成品视频</span>
              <Switch
                aria-label="成品视频"
                checked={dubVideo}
                onCheckedChange={checked => onPatch({ dub_video: checked })}
              />
            </div>
          )}
          {hasInstructions && (
            <Section title="朗读指令">
              <Textarea
                aria-label="朗读指令"
                rows={3}
                value={instructionsDraft}
                placeholder="例如：语气温柔、语速平稳，句尾稍作停顿"
                onChange={event => setInstructionsDraft(event.target.value)}
                onBlur={() => commitDrafts({ speed: false, instructions: true, customVoice: false })}
                className="w-full resize-none leading-relaxed field-sizing-fixed"
              />
            </Section>
          )}
        </div>
      </ToolbarPopover>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <div className="px-1 py-1 text-xs text-muted-foreground">{title}</div>
      {children}
    </section>
  );
}

function Track<T extends string | number>({
  label,
  values,
  selected,
  getLabel = String,
  onSelect,
}: {
  label: string;
  values: readonly T[];
  selected: string;
  getLabel?: (value: T) => string;
  onSelect: (value: T) => void;
}) {
  return (
    <Segmented aria-label={label} className="grid auto-cols-fr grid-flow-col rounded-lg bg-popover p-0.5">
      {values.map(value => (
        <SegmentedItem
          key={value}
          value={String(value)}
          selected={selected === String(value)}
          onSelect={() => {
            if (selected !== String(value)) onSelect(value);
          }}
          className="h-8 rounded-md px-2 text-center text-sm transition-colors hover:bg-secondary/60"
        >
          {getLabel(value)}
        </SegmentedItem>
      ))}
    </Segmented>
  );
}

function Grid<T extends string>({
  label,
  values,
  selected,
  onSelect,
}: {
  label: string;
  values: ReadonlyArray<{ value: T; label: string }>;
  selected: string;
  onSelect: (value: T) => void;
}) {
  return (
    <Segmented aria-label={label} className="grid grid-cols-3 gap-y-1 rounded-lg bg-popover p-1">
      {values.map(item => (
        <SegmentedItem
          key={item.value}
          value={String(item.value)}
          selected={selected === item.value}
          onSelect={() => {
            if (selected !== item.value) onSelect(item.value);
          }}
          className="h-8 rounded-md px-2 text-center text-sm transition-colors hover:bg-secondary/60"
        >
          {item.label}
        </SegmentedItem>
      ))}
    </Segmented>
  );
}
