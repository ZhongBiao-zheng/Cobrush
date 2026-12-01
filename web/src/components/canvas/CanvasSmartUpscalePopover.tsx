import { useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { PopoverContent } from '@/components/ui/popover';
import { Segmented, SegmentedItem } from '@/components/ui/segmented';
import { Slider } from '@/components/ui/slider';
import { formatGenerationCost } from '@/lib/generationCost';
import {
  parseSmartUpscaleChoice,
  SMART_UPSCALE_PREF_KEY,
  SMART_UPSCALE_TARGETS,
  type SmartUpscaleChoice,
} from '@/lib/smartUpscale';
import { loadUiPrefs, saveUiPref } from '@/lib/uiPrefs';
import type { CanvasUpscaleTarget } from '@/schema/canvas';

// 本次运行里记住的上次选择：再打开浮层首帧就对，不等偏好读回来。偏好本身存在 ui-prefs。
let remembered: SmartUpscaleChoice | null = null;

/** 智能超清浮层：分辨率 + 细节程度 + 提交（计费）。没接入即梦时只给去配置的入口。 */
export function CanvasSmartUpscalePopover({ sourceLongEdge, configured, cost, onSubmit, onConfigure, onReturnFocus }: {
  sourceLongEdge: number;
  configured: boolean;
  cost: number | null;
  onSubmit: (target: CanvasUpscaleTarget, detail: number) => void;
  onConfigure: () => void;
  onReturnFocus: () => void;
}) {
  const returnFocus = useRef(true);
  const touched = useRef(false);
  const allowed = (target: CanvasUpscaleTarget) => (
    SMART_UPSCALE_TARGETS.find(item => item.id === target)?.longEdge ?? 0) > sourceLongEdge;
  const pick = (choice: SmartUpscaleChoice): SmartUpscaleChoice => ({
    detail: choice.detail,
    target: allowed(choice.target) ? choice.target : SMART_UPSCALE_TARGETS.find(item => allowed(item.id))?.id ?? '8K',
  });
  const [choice, setChoice] = useState<SmartUpscaleChoice>(() => pick(remembered ?? parseSmartUpscaleChoice(null)));

  useEffect(() => {
    if (remembered) return;
    let active = true;
    void loadUiPrefs().then(prefs => {
      if (!active || !prefs) return;
      remembered = parseSmartUpscaleChoice(prefs[SMART_UPSCALE_PREF_KEY]);
      if (!touched.current) setChoice(pick(remembered));
    });
    return () => { active = false; };
    // 只在打开时读一次；sourceLongEdge 变了浮层会重新挂载。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function update(patch: Partial<SmartUpscaleChoice>) {
    touched.current = true;
    setChoice(current => ({ ...current, ...patch }));
  }

  function submit() {
    returnFocus.current = false;
    remembered = choice;
    void saveUiPref(SMART_UPSCALE_PREF_KEY, choice);
    onSubmit(choice.target, choice.detail);
  }

  return <PopoverContent side="top" align="center" sideOffset={8} aria-label="智能超清"
    className="nodrag w-64 rounded-xl border border-border bg-card p-3 shell-glow"
    onPointerDown={event => event.stopPropagation()}
    onKeyDown={event => event.stopPropagation()}
    onEscapeKeyDown={event => event.stopPropagation()}
    onInteractOutside={() => { returnFocus.current = false; }}
    onOpenAutoFocus={() => { returnFocus.current = true; }}
    onCloseAutoFocus={event => { event.preventDefault(); if (returnFocus.current) onReturnFocus(); }}>
    {configured ? <>
      <Segmented aria-label="超清分辨率" className="grid-cols-2">
        {SMART_UPSCALE_TARGETS.map(item => (
          <SegmentedItem key={item.id} value={item.id} selected={choice.target === item.id}
            disabled={!allowed(item.id)} aria-label={allowed(item.id) ? item.id : `已达 ${item.id}`}
            onSelect={() => update({ target: item.id })}>{item.id}</SegmentedItem>
        ))}
      </Segmented>
      <div className="mt-4 flex items-center justify-between text-sm">
        <span>细节程度</span>
        <span className="tabular-nums text-muted-foreground">{choice.detail}</span>
      </div>
      <Slider className="mt-2.5" aria-label="细节程度" min={0} max={100} step={1} value={[choice.detail]}
        onValueChange={([value]) => update({ detail: value })} />
      <div aria-hidden="true" className="mt-1.5 flex justify-between text-xs text-muted-foreground">
        <span>贴近原图</span><span>补充细节</span>
      </div>
      <Button className="mt-4 w-full tabular-nums" onClick={submit}>
        {cost != null ? `超清 · ${formatGenerationCost(cost)}` : '超清'}
      </Button>
    </> : (
      <Button className="w-full" onClick={() => { returnFocus.current = false; onConfigure(); }}>配置即梦密钥</Button>
    )}
  </PopoverContent>;
}
