import { Link } from 'wouter';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { VideoMode } from '@/lib/videoControlCaps';
import { AudioIcon, ImageIcon, ResetIcon, SpeechIcon, TextIcon, VideoIcon } from '@/components/ui/icons';
import { useEffect, useMemo, useRef, useState } from 'react';

import type { KeyView } from '@/api/keys';
import {
  CanvasAudioSettings,
  CanvasImageSettings,
  CanvasMusicSettings,
  CanvasModelPicker,
  CanvasTextSettings,
  type CanvasModelChoice,
} from '@/components/canvas/CanvasGenerationControls';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { VideoControls } from '@/components/studio/VideoControls';
import { providerForAlias, routeChannel, selectionImageCaps } from '@/lib/modelRoutes';
import { audioCapsOf } from '@/lib/audioCaps';
import {
  CANVAS_GENERATION_MODE_LABELS,
  canvasGenerationModelSupportsMode,
  canvasGenerationPreferenceForModel,
  canvasGenerationSlotAudioFamily,
  canvasGenerationSlotMode,
  canvasVideoEditCaps,
  supportsCanvasTextReasoning,
} from '@/pages/canvasEditorModel';
import type {
  CanvasGenerationDefault,
  CanvasGenerationDefaults,
  CanvasGenerationDraft,
  CanvasGenerationSlot,
} from '@/schema/canvas';
import type { JobParams } from '@/schema/jobs';
import { SwapLabel } from '@/components/ui/swap-label';

const SLOTS = ['text', 'image', 'video', 'audio', 'music'] as const;
export type CanvasGenerationPreferencesTab = CanvasGenerationSlot;
const TABS: CanvasGenerationPreferencesTab[] = [...SLOTS];
const TAB_LABELS: Record<CanvasGenerationPreferencesTab, string> = {
  ...CANVAS_GENERATION_MODE_LABELS,
  audio: '语音',
  music: '音乐',
};
const TAB_ICONS = {
  text: TextIcon,
  image: ImageIcon,
  video: VideoIcon,
  audio: SpeechIcon,
  music: AudioIcon,
};

function cloneDefaults(value: CanvasGenerationDefaults): CanvasGenerationDefaults {
  return {
    text: { selection: value.text.selection && { ...value.text.selection }, params: { ...value.text.params } },
    image: { selection: value.image.selection && { ...value.image.selection }, params: { ...value.image.params } },
    video: { selection: value.video.selection && { ...value.video.selection }, params: { ...value.video.params } },
    audio: { selection: value.audio.selection && { ...value.audio.selection }, params: { ...value.audio.params } },
    music: { selection: value.music.selection && { ...value.music.selection }, params: { ...value.music.params } },
  };
}

function defaultsForSave(
  value: CanvasGenerationDefaults,
  keys: KeyView[],
): CanvasGenerationDefaults {
  function normalize<M extends CanvasGenerationSlot>(mode: M): CanvasGenerationDefault<M> {
    const current = value[mode];
    if (!current.selection) {
      const automatic = keys.flatMap(key => key.models.map(model => ({ key, model })))
        .find(choice => canvasGenerationModelSupportsMode(
          choice.key, choice.model, canvasGenerationSlotMode(mode),
          { audioFamily: canvasGenerationSlotAudioFamily(mode) },
        ));
      if (!automatic) return current;
      const normalized = canvasGenerationPreferenceForModel(
        automatic.key,
        automatic.model,
        mode,
        current.params as JobParams,
      );
      return { selection: null, params: normalized?.params ?? current.params };
    }
    const key = providerForAlias(keys, current.selection.alias);
    const model = key?.models.find(candidate => candidate.id === current.selection?.model);
    if (!key || !model || !canvasGenerationModelSupportsMode(
      key, model, canvasGenerationSlotMode(mode), { audioFamily: canvasGenerationSlotAudioFamily(mode) },
    )) {
      return { selection: null, params: {} };
    }
    return canvasGenerationPreferenceForModel(key, model, mode, current.params as JobParams)
      ?? { selection: null, params: {} };
  }
  return {
    text: normalize('text'),
    image: normalize('image'),
    video: normalize('video'),
    audio: normalize('audio'),
    music: normalize('music'),
  };
}

export function CanvasGenerationPreferencesDialog({
  open,
  value,
  keys,
  generationProviders,
  saving,
  error,
  initialTab = 'image',
  onOpenChange,
  onSave,
}: {
  open: boolean;
  value: CanvasGenerationDefaults;
  keys: KeyView[];
  /** 各生成类型的默认模型可选「自动」。缺省时同 keys。 */
  generationProviders?: KeyView[];
  saving: boolean;
  error: string | null;
  initialTab?: CanvasGenerationPreferencesTab;
  onOpenChange: (open: boolean) => void;
  onSave: (value: CanvasGenerationDefaults) => void;
}) {
  const [draft, setDraft] = useState(() => cloneDefaults(value));
  const [tab, setTab] = useState<CanvasGenerationPreferencesTab>(initialTab);
  const dialogContentRef = useRef<HTMLDivElement>(null);
  const activeTabRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    setDraft(cloneDefaults(value));
    setTab(initialTab);
  }, [initialTab, open, value]);

  const activeSlot: CanvasGenerationSlot = tab;
  const activeMode: CanvasGenerationDraft['mode'] = canvasGenerationSlotMode(activeSlot);
  const activeAudioFamily = canvasGenerationSlotAudioFamily(activeSlot);
  const preference = draft[activeSlot];

  const providers = generationProviders ?? keys;
  const choices = useMemo<CanvasModelChoice[]>(() => providers.flatMap(key => key.models
    .filter(model => canvasGenerationModelSupportsMode(key, model, activeMode, { audioFamily: activeAudioFamily }))
    .map(model => ({ key, model }))), [activeAudioFamily, activeMode, providers]);
  const selectedChoice = preference.selection
    ? choices.find(choice => (
        choice.key === providerForAlias(providers, preference.selection?.alias)
        && choice.model.id === preference.selection?.model
      )) ?? null
    : null;
  const effectiveChoice = selectedChoice ?? choices[0] ?? null;
  const stale = preference.selection !== null && selectedChoice === null;
  const effectivePreference = effectiveChoice
    ? canvasGenerationPreferenceForModel(
        effectiveChoice.key,
        effectiveChoice.model,
        activeSlot,
        selectedChoice || preference.selection === null ? preference.params as JobParams : {},
      )
    : null;
  const params = (effectivePreference?.params ?? {}) as JobParams;

  function setPreference(mode: CanvasGenerationSlot, next: CanvasGenerationDefault) {
    setDraft(current => ({ ...current, [mode]: next }));
  }

  function selectModel(choice: CanvasModelChoice) {
    const next = canvasGenerationPreferenceForModel(
      choice.key,
      choice.model,
      activeSlot,
      selectedChoice || preference.selection === null ? preference.params as JobParams : {},
    );
    if (next) setPreference(activeSlot, next);
  }

  function patchParams(patch: JobParams) {
    if (!effectiveChoice) return;
    const merged = { ...params, ...patch };
    const next = canvasGenerationPreferenceForModel(
      effectiveChoice.key,
      effectiveChoice.model,
      activeSlot,
      merged,
    );
    if (next) {
      setPreference(activeSlot, {
        selection: preference.selection,
        params: next.params,
      });
    }
  }

  // 「自动」按组内第一个成员算参数控件；图片可选范围取成员交集。
  const effectiveChannel = effectiveChoice ? routeChannel(effectiveChoice.key, effectiveChoice.model) : null;
  const audioCaps = activeMode === 'audio' && effectiveChannel
    ? audioCapsOf(effectiveChannel.model.id, effectiveChannel.key.provider, effectiveChannel.model.protocol)
    : null;
  const imageCaps = activeMode === 'image' && effectiveChoice
    ? selectionImageCaps(effectiveChoice.key, effectiveChoice.model.id)
    : null;
  // 生成方式不是偏好（新节点一律全能参考），这里只留模型支持的那一种，不显示切换。
  const rawVideoCaps = activeMode === 'video' && effectiveChannel
    ? canvasVideoEditCaps(effectiveChannel.model.id, effectiveChannel.model.protocol, effectiveChannel.key.cli_edition, effectiveChannel.model)
    : null;
  const videoMode: VideoMode = rawVideoCaps?.modes.includes('omni') ? 'omni' : 'firstlast';
  const videoCaps = rawVideoCaps ? { ...rawVideoCaps, modes: [videoMode] } : null;

  return (
    <Dialog open={open} onOpenChange={next => { if (!saving) onOpenChange(next); }}>
      <DialogContent
        ref={dialogContentRef}
        id="canvas-generation-preferences-dialog"
        className="h-[min(92dvh,44rem)] min-w-0 max-w-3xl grid-cols-1 grid-rows-[auto_minmax(0,1fr)_auto] overflow-visible"
        aria-busy={saving}
        onOpenAutoFocus={event => {
          event.preventDefault();
          activeTabRef.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>生成偏好</DialogTitle>
          <DialogDescription>
            为新建节点设置默认渠道、模型和参数。已有节点、运行快照与项目历史不会被改动。
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 space-y-4 overflow-x-hidden overflow-y-auto">
        <Tabs value={tab} onValueChange={value => setTab(value as typeof tab)}>
          <TabsList aria-label="生成类型" className="grid h-auto w-full grid-cols-5">
            {TABS.map(mode => {
              const Icon = TAB_ICONS[mode];
              return (
                <TabsTrigger key={mode} ref={tab === mode ? activeTabRef : undefined} value={mode} className="h-10 min-w-0">
                  <Icon aria-hidden="true" />
                  <span className="truncate">{TAB_LABELS[mode]}</span>
                </TabsTrigger>
              );
            })}
          </TabsList>
        </Tabs>

        <section
          id="canvas-generation-preference-panel"
          role="tabpanel"
          aria-label={`${TAB_LABELS[activeSlot]}生成偏好`}
          className="space-y-4 rounded-xl border border-border bg-card p-4"
        >
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="text-sm font-medium">默认模型</p>
                <p className="text-xs text-muted-foreground">只列出画布运行器当前可以执行的模型。</p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={preference.selection === null}
                onClick={() => setPreference(activeSlot, { selection: null, params })}
              >
                <ResetIcon aria-hidden="true" />恢复自动选择
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-secondary/20 p-2">
              <CanvasModelPicker
                choices={choices}
                params={preference.params as JobParams}
                alias={effectiveChoice?.key.alias ?? null}
                model={effectiveChoice?.model.id ?? ''}
                menuDirection="down"
                portalContainerRef={dialogContentRef}
                onSelect={selectModel}
              />
              <span className="shrink-0 rounded-full border border-border px-2 py-1 text-xs text-muted-foreground">
                {preference.selection ? '固定模型' : '自动选择'}
              </span>
            </div>
            {stale && (
              <p role="alert" className="text-sm text-destructive">
                已保存的默认模型不再可用。新建节点会自动选择首个可用模型，保存后即可更新偏好。
              </p>
            )}
            {!choices.length && (
              <p role="status" className="text-sm text-muted-foreground">
                当前没有可运行的{TAB_LABELS[activeSlot]}模型。
              </p>
            )}
          </div>

          {effectiveChoice && (
            <div className="space-y-2 border-t border-border pt-4">
              <div>
                <p className="text-sm font-medium">默认参数</p>
                <p className="text-xs text-muted-foreground">参数可与自动选模独立保存；节点内仍可单独修改。</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {activeMode === 'text' && (
                  <CanvasTextSettings
                    antigravity={effectiveChoice.model.protocol === 'agy_cli'}
                    reasoningLevels={effectiveChannel?.model.reasoning_levels}
                    supportsReasoning={supportsCanvasTextReasoning(effectiveChoice.model.protocol)}
                    params={params}
                    menuDirection="up"
                    portalContainerRef={dialogContentRef}
                    onPatch={patch => patchParams(patch)}
                  />
                )}
                {activeMode === 'image' && imageCaps && (
                  <CanvasImageSettings
                    caps={imageCaps}
                    model={effectiveChannel!.model.id}
                    baseUrl={effectiveChannel!.key.base_url}
                    params={params}
                    menuDirection="up"
                    portalContainerRef={dialogContentRef}
                    onPatch={patchParams}
                  />
                )}
                {activeMode === 'video' && videoCaps && (
                  <VideoControls
                    caps={videoCaps}
                    mode={videoMode}
                    duration={Number(params.duration ?? videoCaps.durations[0] ?? 5)}
                    resolution={String(params.resolution ?? videoCaps.resolutions[0] ?? '720p')}
                    ratio={String(params.ratio ?? videoCaps.ratios[0] ?? '16:9')}
                    quality={params.mode === 'pro' ? 'pro' : 'std'}
                    generateAudio={params.generate_audio !== false}
                    watermark={params.watermark === true}
                    menuDirection="up"
                    portalContainerRef={dialogContentRef}
                    onModeChange={() => undefined}
                    onDurationChange={duration => patchParams({ duration })}
                    onResolutionChange={resolution => patchParams({ resolution })}
                    onRatioChange={ratio => patchParams({ ratio })}
                    onQualityChange={quality => patchParams({ mode: quality })}
                    onGenerateAudioChange={generateAudio => patchParams({ generate_audio: generateAudio })}
                    onWatermarkChange={watermark => patchParams({ watermark })}
                  />
                )}
                {activeSlot === 'music' && audioCaps && effectiveChannel && (
                  <CanvasMusicSettings
                    caps={audioCaps}
                    modelId={effectiveChannel.model.id}
                    params={params}
                    rememberedOnly
                    menuDirection="up"
                    portalContainerRef={dialogContentRef}
                    onPatch={patch => patchParams(patch)}
                  />
                )}
                {activeSlot === 'audio' && audioCaps && (
                  <CanvasAudioSettings
                    caps={audioCaps}
                    params={params}
                    rememberedOnly
                    menuDirection="up"
                    portalContainerRef={dialogContentRef}
                    onPatch={patch => patchParams(patch)}
                  />
                )}
              </div>
            </div>
          )}
        </section>

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-secondary/20 px-4 py-3">
          <p className="text-xs text-muted-foreground">密钥、渠道和模型清单仍由全局设置统一管理。</p>
          <Button asChild type="button" variant="outline" size="sm">
            {/* 原生 <a> 会整页刷新，把画布上还没落盘的编辑一起带走。 */}
            <Link href="/settings/providers">管理供应商</Link>
          </Button>
        </div>

        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" disabled={saving} onClick={() => onOpenChange(false)}>取消</Button>
          <Button
            type="button"
            disabled={saving}
            onClick={() => onSave(defaultsForSave(draft, providers))}
          >
            <SwapLabel active={Boolean(saving)} on="保存中…" off="保存偏好" />
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
