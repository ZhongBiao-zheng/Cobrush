import { useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { NumberInput } from '@/components/ui/number-input';
import { PopoverContent } from '@/components/ui/popover';
import { Segmented, SegmentedItem } from '@/components/ui/segmented';
import { Slider } from '@/components/ui/slider';
import {
  parseSmartUpscaleChoice,
  SMART_UPSCALE_PREF_KEY,
  upscaleAspectSupportedForEngine,
  upscaleTargetsForEngine,
  upscaleTargetStatus,
  type SmartUpscaleChoice,
  type UpscaleEngineOption,
} from '@/lib/smartUpscale';
import { loadUiPrefs, saveUiPref } from '@/lib/uiPrefs';
import type { CanvasUpscaleEngine, CanvasUpscaleTarget } from '@/schema/canvas';

// 本次运行里记住的上次选择：再打开浮层首帧就对，不等偏好读回来。偏好本身存在 ui-prefs。
let remembered: SmartUpscaleChoice | null = null;

function resolveEngineOption(
  engines: readonly UpscaleEngineOption[],
  choice: SmartUpscaleChoice,
  width: number,
  height: number,
): UpscaleEngineOption | null {
  if (!engines.length) return null;
  const preferredEngine = choice.engine ?? 'jimeng';
  const matched = engines.find(option => (
    option.engine === preferredEngine
    && (!choice.alias || option.alias === choice.alias)
    && upscaleAspectSupportedForEngine(option.engine, width, height)
  ));
  if (matched) return matched;
  return engines.find(option => upscaleAspectSupportedForEngine(option.engine, width, height)) ?? engines[0];
}

function resolveChoiceForEngine(
  option: UpscaleEngineOption | null,
  raw: SmartUpscaleChoice,
  width: number,
  height: number,
): SmartUpscaleChoice {
  const engine: CanvasUpscaleEngine = option?.engine ?? 'jimeng';
  const targets = upscaleTargetsForEngine(engine);
  const allowed = (target: CanvasUpscaleTarget) => upscaleTargetStatus(engine, target, width, height).allowed;
  const target = targets.includes(raw.target) && allowed(raw.target)
    ? raw.target
    : targets.find(allowed) ?? targets[targets.length - 1];
  return {
    target,
    detail: raw.detail,
    ...(engine !== 'jimeng' ? { engine, alias: option?.alias } : {}),
  };
}

/** 智能超清浮层：支持即梦智能超清（4K/8K + 细节程度）与 Nano Banana 3 原生超分（Google 直连 / EvoLink，2K/4K/8K）。 */
export function CanvasSmartUpscalePopover({
  sourceWidth,
  sourceHeight,
  engines,
  configured,
  onSubmit,
  onConfigure,
  onReturnFocus,
}: {
  sourceWidth: number;
  sourceHeight: number;
  engines: readonly UpscaleEngineOption[];
  configured: boolean;
  onSubmit: (
    target: CanvasUpscaleTarget,
    detail: number,
    options?: { engine: CanvasUpscaleEngine; alias?: string },
  ) => void;
  onConfigure: () => void;
  onReturnFocus: () => void;
}) {
  const returnFocus = useRef(true);
  const touched = useRef(false);
  const [selectedEngineId, setSelectedEngineId] = useState<string>(() => (
    resolveEngineOption(engines, remembered ?? parseSmartUpscaleChoice(null), sourceWidth, sourceHeight)?.id ?? ''
  ));
  const selectedEngine = engines.find(option => option.id === selectedEngineId)
    ?? resolveEngineOption(engines, remembered ?? parseSmartUpscaleChoice(null), sourceWidth, sourceHeight);
  const [choice, setChoice] = useState<SmartUpscaleChoice>(() => (
    resolveChoiceForEngine(selectedEngine, remembered ?? parseSmartUpscaleChoice(null), sourceWidth, sourceHeight)
  ));

  useEffect(() => {
    if (remembered) return;
    let active = true;
    void loadUiPrefs().then(prefs => {
      if (!active || !prefs) return;
      remembered = parseSmartUpscaleChoice(prefs[SMART_UPSCALE_PREF_KEY]);
      if (!touched.current) {
        const option = resolveEngineOption(engines, remembered, sourceWidth, sourceHeight);
        setSelectedEngineId(option?.id ?? '');
        setChoice(resolveChoiceForEngine(option, remembered, sourceWidth, sourceHeight));
      }
    });
    return () => { active = false; };
    // 只在打开时读一次；源图尺寸变了浮层会重新挂载。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const activeEngine: CanvasUpscaleEngine = selectedEngine?.engine ?? 'jimeng';
  const targets = upscaleTargetsForEngine(activeEngine);
  const activeStatus = upscaleTargetStatus(activeEngine, choice.target, sourceWidth, sourceHeight);
  const needs2kFor8k = activeEngine !== 'jimeng'
    && upscaleTargetStatus(activeEngine, '8K', sourceWidth, sourceHeight).allowed === false
    && (upscaleTargetStatus(activeEngine, '8K', sourceWidth, sourceHeight) as { allowed: false; reason: string }).reason === 'requires_2k';

  function update(patch: Partial<SmartUpscaleChoice>) {
    touched.current = true;
    setChoice(current => ({ ...current, ...patch }));
  }

  function selectEngine(option: UpscaleEngineOption) {
    touched.current = true;
    setSelectedEngineId(option.id);
    setChoice(current => resolveChoiceForEngine(option, current, sourceWidth, sourceHeight));
  }

  function submit() {
    if (!selectedEngine || !activeStatus.allowed) return;
    returnFocus.current = false;
    const saved: SmartUpscaleChoice = {
      target: choice.target,
      detail: choice.detail,
      ...(selectedEngine.engine !== 'jimeng' ? { engine: selectedEngine.engine, alias: selectedEngine.alias } : {}),
    };
    remembered = saved;
    void saveUiPref(SMART_UPSCALE_PREF_KEY, saved);
    if (selectedEngine.engine === 'jimeng') {
      onSubmit(choice.target, choice.detail);
    } else {
      onSubmit(choice.target, choice.detail, { engine: selectedEngine.engine, alias: selectedEngine.alias });
    }
  }

  return <PopoverContent side="top" align="center" sideOffset={8} aria-label="智能超清"
    className="nodrag w-64 rounded-xl border border-border bg-card p-3 shell-glow"
    onPointerDown={event => event.stopPropagation()}
    onKeyDown={event => event.stopPropagation()}
    onEscapeKeyDown={event => event.stopPropagation()}
    onInteractOutside={() => { returnFocus.current = false; }}
    onOpenAutoFocus={() => { returnFocus.current = true; }}
    onCloseAutoFocus={event => { event.preventDefault(); if (returnFocus.current) onReturnFocus(); }}>
    {configured && selectedEngine ? <>
      {engines.length > 1 && (
        <div className="mb-3 space-y-1">
          <div className="px-0.5 text-xs text-muted-foreground">引擎</div>
          <Segmented aria-label="超清引擎" className="grid-cols-1 gap-0.5">
            {engines.map(option => {
              const supported = upscaleAspectSupportedForEngine(option.engine, sourceWidth, sourceHeight);
              return (
                <SegmentedItem
                  key={option.id}
                  value={option.id}
                  selected={selectedEngine.id === option.id}
                  disabled={!supported}
                  aria-label={supported ? option.label : `${option.label}（当前比例不支持）`}
                  onSelect={() => selectEngine(option)}
                  className="h-8 truncate px-2 text-left text-xs"
                >
                  {option.label}
                </SegmentedItem>
              );
            })}
          </Segmented>
        </div>
      )}
      <Segmented aria-label="超清分辨率" className={targets.length === 3 ? 'grid-cols-3' : 'grid-cols-2'}>
        {targets.map(target => {
          const status = upscaleTargetStatus(activeEngine, target, sourceWidth, sourceHeight);
          const ariaLabel = status.allowed
            ? target
            : status.reason === 'requires_2k'
              ? '8K 需 2K 以上原图'
              : `已达 ${target}`;
          return (
            <SegmentedItem key={target} value={target} selected={choice.target === target && status.allowed}
              disabled={!status.allowed} aria-label={ariaLabel}
              onSelect={() => update({ target })}>{target}</SegmentedItem>
          );
        })}
      </Segmented>
      {needs2kFor8k && (
        <p className="mt-2 px-0.5 text-xs text-muted-foreground">8K 需 2K 以上原图，可先超清到 2K</p>
      )}
      {activeEngine === 'jimeng' && <>
        <div className="mt-4 flex items-center justify-between text-sm">
          <span>细节程度</span>
          <NumberInput aria-label="细节程度数值" className="h-7 w-14" stepper={false} live min={0} max={100} value={choice.detail}
            onValueChange={detail => update({ detail })} />
        </div>
        <Slider className="mt-2.5" aria-label="细节程度" min={0} max={100} step={1} value={[choice.detail]}
          onValueChange={([value]) => update({ detail: value })} />
        <div aria-hidden="true" className="mt-1.5 flex justify-between text-xs text-muted-foreground">
          <span>贴近原图</span><span>补充细节</span>
        </div>
      </>}
      <Button className="mt-4 w-full" disabled={!activeStatus.allowed} onClick={submit}>超清</Button>
    </> : (
      <Button className="w-full" onClick={() => { returnFocus.current = false; onConfigure(); }}>配置即梦密钥</Button>
    )}
  </PopoverContent>;
}
