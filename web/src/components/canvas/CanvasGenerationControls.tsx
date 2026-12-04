import { keyName } from '@/lib/providerLabels';
import { WorkflowParameters } from '@/components/studio/WorkflowParameters';
import { useVipResolutionFallback } from '@/lib/jimengVip';
import type { WorkflowInput } from '@/api/keys';
import { ProviderBrandIcon } from '@/components/ProviderBrandIcon';
import { ModelBrandIcon } from '@/components/ModelBrandIcon';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { HelpIcon, ImagesIcon, ParamsIcon, WorkflowIcon } from '@/components/ui/icons';

import { prefetchModelPickerMetrics } from '@/lib/useModelPickerMetrics';
import { ModelPickerList } from '@/components/ModelPickerList';
import { modelBrand, sortModels } from '@/lib/modelCatalog';
import { modelPickerName } from '@/lib/modelVariants';
import { modelModality, type KeyView } from '@/api/keys';
import { AUTO_PROVIDER_ALIAS, isAutoProvider } from '@/lib/modelRoutes';
import { ImageSizeFields } from '@/components/studio/ImageSizeFields';
import { GptImage26Fields, gifSummary } from '@/components/studio/GptImage26Fields';
import { TransparentBackgroundField } from '@/components/studio/TransparentBackgroundField';
import { defaultResolution } from '@/lib/studioSize';
import { imageSizeMode, imageSizeSummary } from '@/lib/imageSizeMode';
import {
  ToolbarPopover,
  type ToolbarPopoverMenuProps,
} from '@/components/studio/ToolbarPopover';
import { QUALITY_LABELS, type ImageControlCaps, type Quality } from '@/lib/imageControlCaps';
import { cn } from '@/lib/utils';
import { isImeKeyEvent } from '@/lib/ime';
import {
  AUDIO_SPEED_PRESETS,
  CUSTOM_VOICE_MAX_LENGTH,
  audioFormatLabel,
  audioSpeedLabel,
  audioVoiceLabel,
  normalizeMusicParams,
  normalizeSpeechParams,
  supportsInstrumental,
  type AudioCaps,
} from '@/lib/audioCaps';
import { Hint } from '@/components/ui/tooltip';
import type { JobParams } from '@/schema/jobs';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Button } from '@/components/ui/button';
import { Segmented, SegmentedItem } from '@/components/ui/segmented';

const REASONING_OPTIONS = ['auto', 'low', 'medium', 'high', 'xhigh'] as const;
const REASONING_LABELS: Record<(typeof REASONING_OPTIONS)[number], string> = {
  auto: '自动',
  low: '轻度',
  medium: '中',
  high: '高',
  xhigh: '极高',
};
const TEXT_TEMPERATURE_OPTIONS = ['auto', 0.2, 0.7, 1, 1.3] as const;
const TEXT_TEMPERATURE_LABELS: Record<string, string> = {
  auto: '自动',
  '0.2': '严谨',
  '0.7': '均衡',
  '1': '灵活',
  '1.3': '发散',
};
const TEXT_MAX_TOKEN_OPTIONS = ['auto', 512, 1024, 2048, 4096] as const;

export interface CanvasModelChoice {
  key: KeyView;
  model: KeyView['models'][number];
}

export function CanvasModelPicker({ choices, alias, model, onSelect, params = {},
  menuDirection = 'up', portalContainerRef, fit = 'fill',
}: {
  fit?: 'fill' | 'content';
  choices: CanvasModelChoice[];
  alias: string | null;
  model: string;
  params?: JobParams;
  onSelect: (choice: CanvasModelChoice) => void;
} & ToolbarPopoverMenuProps) {
  const [open, setOpen] = useState<'provider' | 'model' | null>(null);
  const providerRef = useRef<HTMLDivElement>(null);
  const modelRef = useRef<HTMLDivElement>(null);
  const selectedAlias = alias ?? AUTO_PROVIDER_ALIAS;
  const selected = choices.find(choice => choice.key.alias === selectedAlias && choice.model.id === model);
  const providers = [...new Map(choices.map(choice => [choice.key.alias, choice.key])).values()]
    .sort((a, b) => Number(isAutoProvider(b)) - Number(isAutoProvider(a)));
  const provider = providers.find(key => key.alias === selectedAlias) ?? providers[0];
  const models = choices.filter(choice => choice.key.alias === provider?.alias);
  const kind = selected ? modelModality(selected.model, selected.key)
    : models[0] ? modelModality(models[0].model, models[0].key) : 'image';
  const pickerParams = kind === 'image' || kind === 'video' ? { [kind]: params } : {};
  const buttonClass = 'flex h-9 w-full min-w-0 items-center gap-1.5 rounded-md border border-border px-3 text-xs font-medium text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary';
  return <div className={cn('flex min-w-0 gap-1.5', fit === 'content' ? 'flex-none flex-nowrap' : 'flex-1 basis-64 flex-wrap')}>
    <div ref={providerRef} className={cn('min-w-0', fit === 'content' ? 'max-w-36' : 'flex-1 basis-24')}>
      <Button variant="bare" type="button" aria-label="选择生成供应商" aria-expanded={open === 'provider'}
        onClick={() => setOpen(open === 'provider' ? null : 'provider')} className={buttonClass}>
        <ProviderBrandIcon provider={provider} size="sm" />
        <span className="truncate">{provider ? groupLabel(provider) : '供应商'}</span>
      </Button>
      <ToolbarPopover open={open === 'provider'} onClose={() => setOpen(null)} anchorRef={providerRef}
        autoFocus direction={menuDirection} portalContainerRef={portalContainerRef} maxHeight={400}
        role="listbox" aria-label="选择生成供应商列表" className="w-80 rounded-xl border border-border bg-card p-2">
        {providers.map(key => <Button variant="bare" key={key.alias} type="button" role="option"
          aria-selected={key.alias === selectedAlias}
          onClick={() => {
            const available = sortModels(choices.filter(choice => choice.key.alias === key.alias)
              .map(choice => ({ ...choice, id: choice.model.id })));
            const next = available.find(choice => choice.model.id === model) ?? available[0];
            if (next) onSelect(next);
            setOpen(null);
            providerRef.current?.querySelector('button')?.focus();
          }} className="flex w-full items-center gap-3 rounded-md px-3 py-3 text-left text-sm hover:bg-secondary/60 aria-selected:bg-secondary aria-selected:ring-1 aria-selected:ring-inset aria-selected:ring-primary/50">
          <ProviderBrandIcon provider={key} />
          <span className="min-w-0 truncate">{groupLabel(key)}</span>
        </Button>)}
      </ToolbarPopover>
    </div>
    <div ref={modelRef} className={cn('min-w-0', fit === 'content' ? 'max-w-44' : 'flex-1 basis-32')}>
      <Button variant="bare" type="button" aria-label="选择生成模型" aria-expanded={open === 'model'}
        onPointerEnter={() => void prefetchModelPickerMetrics(models, pickerParams)}
        onFocus={() => void prefetchModelPickerMetrics(models, pickerParams)}
        onClick={() => setOpen(open === 'model' ? null : 'model')} className={buttonClass}>
        {selected?.model.id.startsWith('comfyui-') ? <WorkflowIcon size="sm" aria-hidden /> : <ModelBrandIcon brand={modelBrand(selected?.model.id ?? '')} size="sm" />}
        <span className="truncate">{selected ? modelPickerName(selected.model, (selected.key.models ?? []).map(item => item.id)) : '选择模型'}</span>
      </Button>
      <ToolbarPopover open={open === 'model'} onClose={() => setOpen(null)} anchorRef={modelRef}
        autoFocus direction={menuDirection} portalContainerRef={portalContainerRef}
        maxHeight={window.innerHeight * (portalContainerRef ? 0.45 : 0.6)}
        data-testid="canvas-model-popover" className="flex w-80 flex-col rounded-xl border border-border bg-card p-2">
        <ModelPickerList choices={models} selected={`${selectedAlias}:${model}`}
          params={pickerParams}
          onSelect={choice => {
            onSelect(choice);
            setOpen(null);
            modelRef.current?.querySelector('button')?.focus();
          }} />
      </ToolbarPopover>
    </div>
  </div>;
}

export function CanvasImageSettings({
  workflowInputs,
  caps,
  model,
  baseUrl,
  params,
  onPatch,
  menuDirection = 'up',
  portalContainerRef,
}: {
  caps: ImageControlCaps;
  workflowInputs?: WorkflowInput[] | null;
  model: string;
  baseUrl?: string | null;
  params: JobParams;
  onPatch: (patch: JobParams) => void;
} & ToolbarPopoverMenuProps) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  useVipResolutionFallback(caps.vipResolutions, caps.resolutions.map(String), params.resolution,
    resolution => onPatch({ resolution, size: undefined }));
  const fixedWorkflowSeed = workflowInputs?.some(input => input.type === 'seed' && params.workflow_inputs?.[input.id] != null) ?? false;
  const count = fixedWorkflowSeed ? 1 : caps.family === 'midjourney'
    ? 4
    : Math.max(caps.minCount ?? 1, Math.min(caps.maxCount ?? 4, Number(params.n) || 1));
  const summary = [
    caps.ratios.length || caps.showAutoSize || caps.showCustomSize ? imageSizeSummary(params) : null,
    caps.showResolution && imageSizeMode(params) === 'ratio'
      ? params.resolution ?? (caps.sizeKind === 'ratio' ? null : defaultResolution(caps.resolutions))
      : null,
    caps.qualities ? QUALITY_LABELS[(params.quality as Quality) ?? caps.qualities[0]] : null,
    caps.gifOutput ? gifSummary(params) : null,
    caps.transparentBackground && params.background === 'transparent' ? '透明背景' : null,
    `${count} 张`,
  ].filter(Boolean).join(' · ');

  return (
    <>
    <div ref={anchorRef} className="relative min-w-0">
      <Button variant="bare"
        type="button"
        aria-label={workflowInputs != null ? '选择出图数量' : '图片设置'}
        disabled={fixedWorkflowSeed}
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
        className="flex h-9 max-w-full items-center gap-1.5 rounded-md border border-border px-3 text-xs font-medium text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50 disabled:cursor-not-allowed"
      >
        <span aria-hidden="true">{workflowInputs != null ? <ImagesIcon size="sm" /> : <ParamsIcon size="sm" />}</span>
        <span className="truncate">{summary}</span>
      </Button>
      <ToolbarPopover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={anchorRef}
        autoFocus
        direction={menuDirection}
        portalContainerRef={portalContainerRef}
        data-testid="canvas-image-settings-popover"
        className={cn(
          portalContainerRef ? 'max-h-[55vh]' : 'max-h-[70vh]',
          'w-80 overflow-y-auto rounded-xl border border-border bg-card p-3',
        )}
      >
        <div className="space-y-4">
          {(caps.ratios.length > 0 || caps.showAutoSize || caps.showCustomSize) && <ImageSizeFields caps={caps} model={model} baseUrl={baseUrl} params={params} onPatch={onPatch} />}

          {caps.qualities && (
            <SettingsSection title="质量">
              <OptionTrack
                label="选择图片质量"
                values={caps.qualities}
                selected={String(params.quality ?? caps.qualities[0])}
                getLabel={value => QUALITY_LABELS[value as Quality]}
                onSelect={value => onPatch({ quality: value })}
              />
            </SettingsSection>
          )}

          <GptImage26Fields caps={caps} params={params} onPatch={onPatch} />
          <TransparentBackgroundField caps={caps} params={params} onPatch={onPatch} />

          <SettingsSection title="生成数量">
            {caps.family === 'midjourney' ? (
              <p className="rounded-lg bg-popover px-3 py-2 text-xs text-muted-foreground">
                Midjourney 每次任务固定返回 4 张方案。
              </p>
            ) : (
              <OptionTrack
                label="选择图片生成数量"
                values={[1, 2, 3, 4].filter(value => value >= (caps.minCount ?? 1) && value <= (caps.maxCount ?? 4))}
                selected={String(count)}
                getLabel={value => `${value} 张`}
                onSelect={value => onPatch({ n: Number(value) })}
              />
            )}
          </SettingsSection>
        </div>
      </ToolbarPopover>
    </div>
    {workflowInputs != null && <WorkflowParameters inputs={workflowInputs} params={params} onPatch={onPatch} menuDirection={menuDirection} portalContainerRef={portalContainerRef} />}
    </>
  );
}

export function CanvasTextSettings({
  supportsReasoning,
  params,
  onPatch,
  menuDirection = 'up',
  portalContainerRef,
}: {
  supportsReasoning: boolean;
  params: JobParams;
  onPatch: (patch: JobParams) => void;
} & ToolbarPopoverMenuProps) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const reasoning = REASONING_OPTIONS.includes(params.reasoning_effort as (typeof REASONING_OPTIONS)[number])
    ? params.reasoning_effort as (typeof REASONING_OPTIONS)[number]
    : 'auto';
  const temperature = typeof params.temperature === 'number'
    ? String(params.temperature)
    : 'auto';
  const maxTokens = typeof params.max_tokens === 'number'
    ? String(params.max_tokens)
    : 'auto';
  const count = Math.max(1, Math.min(4, Number(params.n) || 1));
  const summary = supportsReasoning
    ? `推理 ${REASONING_LABELS[reasoning]} · ${count} 个`
    : `${TEXT_TEMPERATURE_LABELS[temperature] ?? temperature} · ${count} 个`;
  return (
    <div ref={anchorRef} className="relative min-w-0">
      <Button variant="bare"
        type="button"
        aria-label="文本设置"
        aria-expanded={open}
        onClick={() => setOpen(current => !current)}
        className="flex h-9 max-w-full items-center gap-1.5 rounded-md border border-border px-3 text-xs font-medium text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
      >
        <ParamsIcon size="sm" className="shrink-0" aria-hidden="true" />
        <span className="truncate">{summary}</span>
      </Button>
      <ToolbarPopover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={anchorRef}
        autoFocus
        direction={menuDirection}
        portalContainerRef={portalContainerRef}
        data-testid="canvas-text-settings-popover"
        className="w-80 rounded-xl border border-border bg-card p-3"
      >
        <div className="space-y-4">
          {supportsReasoning && (
            <SettingsSection title="推理强度">
              <OptionTrack
                label="选择推理强度"
                values={REASONING_OPTIONS}
                selected={reasoning}
                getLabel={value => REASONING_LABELS[value]}
                onSelect={value => onPatch({ reasoning_effort: value })}
              />
            </SettingsSection>
          )}
          {!supportsReasoning && (
            <SettingsSection title="对话随机性">
              <OptionTrack
                label="选择对话随机性"
                values={TEXT_TEMPERATURE_OPTIONS}
                selected={temperature}
                getLabel={value => TEXT_TEMPERATURE_LABELS[String(value)] ?? String(value)}
                onSelect={value => onPatch({
                  temperature: value === 'auto' ? undefined : Number(value),
                })}
              />
            </SettingsSection>
          )}
          <SettingsSection title="最大输出长度">
            <OptionTrack
              label="选择最大输出长度"
              values={TEXT_MAX_TOKEN_OPTIONS}
              selected={maxTokens}
              getLabel={value => value === 'auto' ? '自动' : String(value)}
              onSelect={value => onPatch({
                max_tokens: value === 'auto' ? undefined : Number(value),
              })}
            />
          </SettingsSection>
          <SettingsSection title="生成数量">
            <OptionTrack
              label="选择文本生成数量"
              values={[1, 2, 3, 4]}
              selected={String(count)}
              getLabel={value => `${value} 个`}
              onSelect={value => onPatch({ n: Number(value) })}
            />
          </SettingsSection>
        </div>
      </ToolbarPopover>
    </div>
  );
}

const AUDIO_TASK_LABELS: Record<string, string> = { generate: '生成', separate: '分轨' };

export function CanvasAudioSettings({
  caps,
  params,
  onPatch,
  rememberedOnly = false,
  menuDirection = 'up',
  portalContainerRef,
}: {
  caps: AudioCaps;
  params: JobParams;
  onPatch: (patch: JobParams) => void;
  /** 生成偏好里不出现任务切换：生成还是分轨是每次的决定。 */
  rememberedOnly?: boolean;
} & ToolbarPopoverMenuProps) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const settings = normalizeSpeechParams(caps, params as Record<string, unknown>);
  const voice = settings.voice ?? '';
  const format = settings.response_format ?? '';
  const speed = settings.speed ?? 1;
  const separating = settings.audio_task === 'separate';
  const hasTasks = !rememberedOnly && caps.tasks.length > 1;
  // 音色只靠参考音频决定的模型（Seed Audio）没有可选音色。
  const hasVoice = caps.controls.has('voice') && (caps.voices.length > 0 || caps.customVoice);
  const hasFormat = caps.controls.has('format');
  // 分轨不调语速（官方：分轨传语速报错）。
  const hasSpeed = caps.controls.has('speed') && !separating;
  const discreteSpeeds = caps.speeds.length > 0;
  const instructions = settings.instructions ?? '';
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
    if (fields.speed) {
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
    if (fields.instructions && caps.instructions) {
      const normalizedInstructions = instructionsDraft.trim();
      setInstructionsDraft(normalizedInstructions);
      if (normalizedInstructions !== committedRef.current.instructions) {
        patch.instructions = normalizedInstructions || undefined;
        committedRef.current.instructions = normalizedInstructions;
      }
    }
    if (fields.customVoice && caps.customVoice) {
      const normalizedVoice = customVoiceDraft.trim();
      setCustomVoiceDraft(normalizedVoice);
      // 清空自定义音色等于不用它：保留当前已选的内置音色。
      if (normalizedVoice && normalizedVoice !== committedRef.current.customVoice) {
        patch.voice = normalizedVoice;
        committedRef.current.customVoice = normalizedVoice;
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
  const summary = [
    hasTasks && separating ? AUDIO_TASK_LABELS.separate : null,
    hasVoice ? audioVoiceLabel(caps, voice) : null,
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
          {hasTasks && <SettingsSection title="任务">
            <OptionTrack
              label="选择音频任务"
              values={caps.tasks}
              selected={separating ? 'separate' : 'generate'}
              getLabel={value => AUDIO_TASK_LABELS[value] ?? value}
              onSelect={value => onPatch({ audio_task: value === 'separate' ? 'separate' : undefined })}
            />
          </SettingsSection>}
          {hasVoice && <SettingsSection title="音色">
            <OptionGrid
              label="选择音色"
              values={caps.voices.map(item => ({ value: item.id, label: item.label }))}
              selected={voice}
              onSelect={value => onPatch({ voice: value })}
            />
            {caps.customVoice && (
              <Input
                aria-label="自定义音色 ID"
                placeholder="自定义音色 ID"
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
          </SettingsSection>}
          {hasFormat && <SettingsSection title="格式">
            <OptionGrid
              label="选择音频格式"
              values={caps.formats.map(value => ({ value, label: audioFormatLabel(value) }))}
              selected={format}
              onSelect={value => onPatch({ response_format: value })}
            />
          </SettingsSection>}
          {hasSpeed && <SettingsSection title="语速">
            <OptionTrack
              label="选择语速预设"
              values={speedPresets}
              selected={String(speed)}
              getLabel={value => audioSpeedLabel(value)}
              onSelect={value => onPatch({ speed: value })}
            />
            {!discreteSpeeds && <Input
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
            />}
          </SettingsSection>}
          {caps.instructions && (
            <SettingsSection title="朗读指令">
              <Textarea
                aria-label="朗读指令"
                rows={3}
                value={instructionsDraft}
                placeholder="例如：语气温柔、语速平稳，句尾稍作停顿"
                onChange={event => setInstructionsDraft(event.target.value)}
                onBlur={() => commitDrafts({ speed: false, instructions: true, customVoice: false })}
                className="w-full resize-none leading-relaxed field-sizing-fixed"
              />
            </SettingsSection>
          )}
        </div>
      </ToolbarPopover>
    </div>
  );
}

const MUSIC_KINDS = ['song', 'instrumental'] as const;
const MUSIC_KIND_LABELS = { song: '歌曲', instrumental: '纯音乐' } as const;

export function CanvasMusicSettings({
  caps,
  modelId,
  params,
  onPatch,
  rememberedOnly = false,
  menuDirection = 'up',
  portalContainerRef,
}: {
  caps: AudioCaps;
  modelId: string;
  params: JobParams;
  onPatch: (patch: JobParams) => void;
  /** 生成偏好里只记纯音乐开关：歌词与首数是每次的决定，不在这里出现。 */
  rememberedOnly?: boolean;
} & ToolbarPopoverMenuProps) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);
  const settings = normalizeMusicParams(caps, modelId, params as Record<string, unknown>);
  const lyrics = settings.lyrics ?? '';
  const [lyricsDraft, setLyricsDraft] = useState(lyrics);
  const committedLyrics = useRef(lyrics);
  const canInstrumental = supportsInstrumental(caps, modelId);

  useEffect(() => {
    committedLyrics.current = lyrics;
    setLyricsDraft(lyrics);
  }, [lyrics]);

  function commitLyrics() {
    const next = lyricsDraft.trim();
    setLyricsDraft(next);
    if (next === committedLyrics.current) return;
    committedLyrics.current = next;
    onPatch({ lyrics: next || undefined });
  }

  function close() {
    if (!settings.instrumental) commitLyrics();
    setOpen(false);
  }

  const kind = settings.instrumental ? 'instrumental' : 'song';
  const summary = settings.instrumental ? '纯音乐' : lyrics ? '自定义歌词' : '歌曲';

  return (
    <div ref={anchorRef} className="relative min-w-0">
      <Button
        variant="outline"
        type="button"
        aria-label="音乐设置"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
        className="h-9 max-w-full gap-1.5 px-3 text-xs"
      >
        <ParamsIcon size="sm" className="shrink-0" aria-hidden="true" />
        <span className="truncate">{rememberedOnly ? (settings.instrumental ? '纯音乐' : '歌曲') : `${summary} · ${settings.n} 首`}</span>
      </Button>
      <ToolbarPopover
        open={open}
        onClose={close}
        anchorRef={anchorRef}
        autoFocus
        direction={menuDirection}
        portalContainerRef={portalContainerRef}
        data-testid="canvas-music-settings-popover"
        className={cn(
          portalContainerRef ? 'max-h-[55vh]' : 'max-h-[70vh]',
          'w-[22.25rem] overflow-y-auto rounded-xl border border-border bg-card p-3',
        )}
      >
        <div className="space-y-4">
          {canInstrumental && (
            <SettingsSection title="类型">
              <OptionTrack
                label="选择音乐类型"
                values={MUSIC_KINDS}
                selected={kind}
                getLabel={value => MUSIC_KIND_LABELS[value]}
                onSelect={value => {
                  if (value === 'instrumental') commitLyrics();
                  onPatch({ instrumental: value === 'instrumental' });
                }}
              />
            </SettingsSection>
          )}
          {!settings.instrumental && !rememberedOnly && caps.maxLyricsChars > 0 && (
            <section>
              <div className="flex items-center gap-1 px-1 py-1 text-xs text-muted-foreground">
                歌词
                <Hint label="留空由模型作词；可用 [VERSE]、[CHORUS] 标出段落">
                  <span className="inline-flex"><HelpIcon size="sm" aria-hidden="true" /></span>
                </Hint>
              </div>
              <Textarea
                aria-label="歌词"
                rows={5}
                maxLength={caps.maxLyricsChars}
                value={lyricsDraft}
                placeholder="留空由模型作词"
                onChange={event => setLyricsDraft(event.target.value)}
                onBlur={commitLyrics}
                className="w-full resize-none leading-relaxed field-sizing-fixed"
              />
            </section>
          )}
          {!rememberedOnly && caps.maxCount > 1 && (
            <SettingsSection title="数量">
              <OptionTrack
                label="选择生成首数"
                values={Array.from({ length: caps.maxCount }, (_, index) => index + 1)}
                selected={String(settings.n)}
                getLabel={value => `${value} 首`}
                onSelect={value => onPatch({ n: value })}
              />
            </SettingsSection>
          )}
        </div>
      </ToolbarPopover>
    </div>
  );
}

function SettingsSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <div className="px-1 py-1 text-xs text-muted-foreground">{title}</div>
      {children}
    </section>
  );
}

export function OptionTrack<T extends string | number>({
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
        <SegmentedItem key={value} value={String(value)} selected={selected === String(value)} onSelect={() => {
            if (selected !== String(value)) onSelect(value);
          }} className="h-8 rounded-md px-2 text-center text-sm transition-colors hover:bg-secondary/60">
          {getLabel(value)}
        </SegmentedItem>
      ))}
    </Segmented>
  );
}

function OptionGrid<T extends string>({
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
        <SegmentedItem key={item.value} value={String(item.value)} selected={selected === item.value} onSelect={() => {
            if (selected !== item.value) onSelect(item.value);
          }} className="h-8 rounded-md px-2 text-center text-sm transition-colors hover:bg-secondary/60">
          {item.label}
        </SegmentedItem>
      ))}
    </Segmented>
  );
}

function groupLabel(key: KeyView) {
  return isAutoProvider(key) ? '智能路由' : keyName(key);
}
