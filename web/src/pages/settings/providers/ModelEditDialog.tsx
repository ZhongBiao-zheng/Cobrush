import { useEffect, useRef, useState } from 'react';
import type { KeyModel, ModelModality } from '@/api/keys';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { HelpIcon } from '@/components/ui/icons';
import { Input } from '@/components/ui/input';
import { revealInvalidField } from '@/components/ui/invalid-field';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Hint } from '@/components/ui/tooltip';
import { modelCatalog } from '@/lib/modelCatalog';
import { PRICE_HELP, TEXT_PRICE_HELP, parsePrice } from '../KeyForm';
import { withTextInput } from './modelStore';

export const MODALITY_LABELS: Record<ModelModality, string> = { image: '图片', video: '视频', audio: '音频', text: '对话' };
const MODALITIES = ['image', 'video', 'audio', 'text'] as const;

export interface ModelEditTarget {
  /** 已启用的模型；手动添加时为 null。 */
  model: KeyModel | null;
  /** 手动添加的模型：模型 ID 可改，底部有「删除」。 */
  manual: boolean;
  /** 上游判出了类型：类型只读（同 KeyForm 已存模型的类型锁定）。 */
  typeLocked: boolean;
  defaultModality: ModelModality;
  /** 打开时聚焦单价（用量页「未计价」跳转）。 */
  focusPrice?: boolean;
}

const priceText = (value?: number | null) => (value != null ? String(value) : '');

/** 单个模型编辑（SPEC B3）：替代原来的「模型详情」折叠区。受控 open，关闭期间沿用最后一份目标。 */
export function ModelEditDialog({ target, open, fixedPrice = false, existingIds, onClose, onSave, onDelete }: {
  target: ModelEditTarget;
  open: boolean;
  fixedPrice?: boolean;
  existingIds: ReadonlySet<string>;
  onClose: () => void;
  onSave: (model: KeyModel, previousId: string | null) => void;
  onDelete: (id: string) => void;
}) {
  const { model } = target;
  const [name, setName] = useState(model && model.name !== model.id ? model.name : '');
  const [id, setId] = useState(model?.id ?? '');
  const [modality, setModality] = useState<ModelModality>(model?.modality ?? target.defaultModality);
  const [price, setPrice] = useState(priceText(model?.per_call_cny));
  // 视频按秒手设（per_second_cny）；已存的 per_call_cny 对视频不再参与估价，原样保留不删。
  const [perSecond, setPerSecond] = useState(priceText(model?.per_second_cny));
  const [priceIn, setPriceIn] = useState(priceText(model?.input_cny_per_m));
  const [priceOut, setPriceOut] = useState(priceText(model?.output_cny_per_m));
  const [error, setError] = useState<string | null>(null);
  const priceRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!open || !target.focusPrice) return;
    const timer = window.setTimeout(() => priceRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [open, target.focusPrice]);

  const text = modality === 'text';
  const video = modality === 'video';
  const invalid = (value: string) => parsePrice(value) === undefined;
  const save = () => {
    const nextId = id.trim();
    if (!nextId) { setError('填写模型 ID'); return; }
    if (nextId !== model?.id && existingIds.has(nextId)) { setError(`模型「${nextId}」已存在`); return; }
    const prices = text ? [priceIn, priceOut] : [video ? perSecond : price];
    if (!fixedPrice && prices.some(invalid)) {
      setError('单价请填 0 到 10000 之间的数字');
      revealInvalidField(priceRef.current?.parentElement?.querySelector<HTMLInputElement>('input[aria-invalid="true"]') ?? null);
      return;
    }
    const { per_call_cny: call, per_second_cny: _second, input_cny_per_m: _in, output_cny_per_m: _out, price_approximate: wasApprox, ...rest } = model ?? { name: '', id: '' };
    const manualFixed = (video && parsePrice(perSecond) != null)
      || (!text && !video && parsePrice(price) != null)
      || (text && parsePrice(priceIn) != null && parsePrice(priceOut) != null);
    const next: KeyModel = {
      ...rest,
      id: nextId,
      // 显示名留空：存 ID，界面按目录名显示（modelDisplayName）。
      name: name.trim() || nextId,
      modality,
      protocol: model && model.modality === modality ? model.protocol ?? null : null,
      input_modalities: withTextInput(modality, model?.modality === modality ? model.input_modalities : []),
      ...(wasApprox && !manualFixed ? { price_approximate: true } : {}),
      ...(video && call != null && model?.modality === 'video' ? { per_call_cny: call } : {}),
      ...(video && parsePrice(perSecond) != null ? { per_second_cny: parsePrice(perSecond) } : {}),
      ...(!text && !video && parsePrice(price) != null ? { per_call_cny: parsePrice(price) } : {}),
      ...(text && parsePrice(priceIn) != null ? { input_cny_per_m: parsePrice(priceIn) } : {}),
      ...(text && parsePrice(priceOut) != null ? { output_cny_per_m: parsePrice(priceOut) } : {}),
    };
    onSave(next, model?.id ?? null);
  };

  return <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
    <DialogContent aria-describedby={undefined} className="max-w-md">
      <DialogHeader><DialogTitle>{model ? '编辑模型' : '手动添加模型'}</DialogTitle></DialogHeader>
      <form autoComplete="off" onSubmit={event => { event.preventDefault(); save(); }}
        className="grid grid-cols-1 items-center gap-x-4 gap-y-3 sm:grid-cols-[72px_minmax(0,1fr)]">
        <Label htmlFor="model-edit-name" className="text-xs text-muted-foreground">显示名</Label>
        <Input id="model-edit-name" value={name} onChange={event => setName(event.target.value)}
          placeholder={modelCatalog(id)?.name ?? id} />
        <Label htmlFor="model-edit-id" className="text-xs text-muted-foreground">模型 ID</Label>
        <Input id="model-edit-id" value={id} readOnly={!target.manual} onChange={event => { setId(event.target.value); setError(null); }}
          className="font-mono" />
        <Label htmlFor="model-edit-type" className="text-xs text-muted-foreground">类型</Label>
        <Select value={modality} disabled={target.typeLocked} onValueChange={value => { setModality(value as ModelModality); setError(null); }}>
          <SelectTrigger id="model-edit-type"><SelectValue /></SelectTrigger>
          <SelectContent>{MODALITIES.map(item => <SelectItem key={item} value={item}>{MODALITY_LABELS[item]}</SelectItem>)}</SelectContent>
        </Select>
        {!fixedPrice && <><Label htmlFor="model-edit-price" className="text-xs text-muted-foreground">单价</Label>
        <div className="flex items-center gap-1.5" onChange={() => setError(null)}>
          {text ? <>
            <Input id="model-edit-price" ref={priceRef} aria-label="输入单价" aria-invalid={invalid(priceIn) || undefined} inputMode="decimal"
              value={priceIn} onChange={event => setPriceIn(event.target.value)} placeholder="输入" className="w-20" />
            <Input aria-label="输出单价" aria-invalid={invalid(priceOut) || undefined} inputMode="decimal"
              value={priceOut} onChange={event => setPriceOut(event.target.value)} placeholder="输出" className="w-20" />
            <span className="text-xs text-muted-foreground">元/百万 token</span>
          </> : video ? <>
            <Input id="model-edit-price" ref={priceRef} aria-invalid={invalid(perSecond) || undefined} inputMode="decimal"
              value={perSecond} onChange={event => setPerSecond(event.target.value)} className="w-24" />
            <span className="text-xs text-muted-foreground">元/秒</span>
          </> : <>
            <Input id="model-edit-price" ref={priceRef} aria-invalid={invalid(price) || undefined} inputMode="decimal"
              value={price} onChange={event => setPrice(event.target.value)} className="w-24" />
            <span className="text-xs text-muted-foreground">元/次</span>
          </>}
          <Hint label={text ? TEXT_PRICE_HELP : PRICE_HELP}><span tabIndex={0} aria-label="单价说明" className="text-muted-foreground"><HelpIcon size="sm" /></span></Hint>
        </div></>}
      </form>
      <Collapse open={Boolean(error)}><p role="alert" className="text-sm text-destructive">{error}</p></Collapse>
      <DialogFooter className="items-center">
        {target.manual && model && <Button variant="ghost" type="button" onClick={() => onDelete(model.id)}
          className="mr-auto text-destructive">删除</Button>}
        <Button variant="ghost" type="button" onClick={onClose}>取消</Button>
        <Button type="button" onClick={save}>保存</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
