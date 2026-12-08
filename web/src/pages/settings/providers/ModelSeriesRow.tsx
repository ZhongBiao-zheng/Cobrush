import { useRef, type ComponentProps, type ReactNode } from 'react';
import { ModelLogo } from '@/components/ProviderBrandIcon';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Collapse } from '@/components/ui/collapse';
import { ChevronRightIcon, EditIcon } from '@/components/ui/icons';
import { Switch } from '@/components/ui/switch';
import { Hint } from '@/components/ui/tooltip';
import { modelDisplayName } from '@/lib/modelCatalog';
import { cn } from '@/lib/utils';
import { familyShortName, seriesUnusable, variantUnusable, type SeriesView } from './modelSections';

const UNUSABLE_REASON = '不能用于生成';

export interface SeriesRowProps {
  view: SeriesView;
  provider: ComponentProps<typeof ModelLogo>['provider'];
  expanded: boolean;
  onExpand: (open: boolean) => void;
  /** 3D：开关禁用（当前不支持 3D 生成）。 */
  locked: boolean;
  batch: boolean;
  /** 批量里勾系列 = 选它的默认变体（同系列开关）；变体子行单独勾。 */
  seriesSelected: boolean;
  onSelectSeries: (checked: boolean) => void;
  selected: ReadonlySet<string>;
  onSelect: (id: string, checked: boolean) => void;
  priceOf: (id: string) => ReactNode;
  /** 开关操作；el 是开关外层，保存失败时在它上面抖动。 */
  onSeries: (on: boolean, el: HTMLElement | null) => void;
  onVariant: (id: string, on: boolean, el: HTMLElement | null) => void;
  onEdit: (id: string) => void;
  /** 在家族行里时：显示去掉家族名前缀的短名（读屏标签仍用完整名）。 */
  familyName?: string;
}

/** 系列行（SPEC B3）：品牌图标、显示名、「已启用 M / N」、一句话描述、系列开关；多个版本时展开出变体子行。 */
export function ModelSeriesRow({ view, provider, expanded, onExpand, locked, batch, seriesSelected, onSelectSeries, selected, onSelect, priceOf, onSeries, onVariant, onEdit, familyName }: SeriesRowProps) {
  const { series, full, entries, enabledCount } = view;
  const multi = full.variants.length > 1;
  const single = full.variants[0];
  const singleModel = entries[single.id]?.enabled;
  const name = !multi && singleModel ? modelDisplayName(singleModel) : series.name;
  const label = familyName ? familyShortName(name, familyName) : name;
  const switchRef = useRef<HTMLSpanElement>(null);
  const unusable = (id: string) => variantUnusable(entries, id);
  const wholeUnusable = seriesUnusable(view);
  const defaultId = full.variants.find(variant => variant.isDefault)!.id;
  const onlyDefault = enabledCount === 1 && Boolean(entries[defaultId]?.enabled);

  return <li data-series={full.key} data-model={multi ? undefined : single.id} className="border-b border-border last:border-b-0">
    <div className="flex items-center gap-3 px-4 py-3">
      {batch && <Checkbox aria-label={`选择 ${name}`} checked={seriesSelected}
        disabled={locked || wholeUnusable} onCheckedChange={next => onSelectSeries(next === true)} />}
      {multi
        ? <Button variant="ghost" size="icon" type="button" aria-expanded={expanded} aria-label={`${expanded ? '收起' : '展开'} ${name}`}
          onClick={() => onExpand(!expanded)} className="size-5 shrink-0 text-muted-foreground">
          <ChevronRightIcon size="sm" className={cn('transition-transform duration-150', expanded && 'rotate-90')} />
        </Button>
        : <span aria-hidden className="size-5 shrink-0" />}
      <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-md bg-secondary/50">
        <ModelLogo brand={full.brand} provider={provider} size="md" />
      </span>
      <div className={cn('min-w-0 flex-1', multi && 'cursor-pointer')} onClick={multi ? () => onExpand(!expanded) : undefined}>
        {/* 窄屏时计数换到名称下一行，名称不被挤成省略号。 */}
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className="min-w-0 max-w-full truncate text-sm font-medium text-foreground">{label}</span>
          <span className={cn('shrink-0 text-xs tabular-nums', enabledCount > 0 ? 'text-foreground' : 'text-muted-foreground')}>
            已启用 {enabledCount} / {full.variants.length}
          </span>
        </div>
        {full.description && <p className="mt-0.5 truncate text-xs text-muted-foreground">{full.description}</p>}
        {!full.description && !multi && single.id !== name && <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">{single.id}</p>}
      </div>
      {!multi && <VariantMeta id={single.id} enabled={Boolean(singleModel)} priceOf={priceOf} onEdit={onEdit} />}
      {/* 收起时只启用了默认变体：价格列显示默认变体的价格（编辑在展开后的变体行里）。 */}
      {multi && !expanded && onlyDefault && <div className="flex shrink-0 items-center gap-1">
        <span className="text-xs tabular-nums">{priceOf(defaultId)}</span>
        <span aria-hidden className="size-7" />
      </div>}
      <Hint label={wholeUnusable ? UNUSABLE_REASON : undefined}><span ref={switchRef} className="inline-flex shrink-0">
        <Switch size="sm" checked={enabledCount > 0} disabled={locked || wholeUnusable} aria-label={`启用 ${name}`}
          className={wholeUnusable ? 'pointer-events-none' : undefined}
          onCheckedChange={on => (multi ? onSeries(on, switchRef.current) : onVariant(single.id, on, switchRef.current))} />
      </span></Hint>
    </div>
    {multi && <Collapse open={expanded}>
      <ul className="pb-2">
        {series.variants.map(variant => <VariantRow key={variant.id} id={variant.id} label={variant.label}
          enabled={Boolean(entries[variant.id]?.enabled)} locked={locked} unusable={unusable(variant.id)} batch={batch} checked={selected.has(variant.id)}
          onSelect={checked => onSelect(variant.id, checked)} priceOf={priceOf} onVariant={onVariant} onEdit={onEdit} />)}
      </ul>
    </Collapse>}
  </li>;
}

function VariantMeta({ id, enabled, priceOf, onEdit }: { id: string; enabled: boolean; priceOf: (id: string) => ReactNode; onEdit: (id: string) => void }) {
  return <div className="flex shrink-0 items-center gap-1">
    <span className="text-xs tabular-nums">{priceOf(id)}</span>
    {/* 编辑只给已启用的模型：单价、显示名存在已启用模型上。占位保持各行开关对齐。 */}
    {enabled
      ? <Button variant="ghost" size="icon" type="button" aria-label={`编辑 ${id}`} onClick={() => onEdit(id)} className="size-7 text-muted-foreground">
        <EditIcon size="sm" />
      </Button>
      : <span aria-hidden className="size-7" />}
  </div>;
}

function VariantRow({ id, label, enabled, locked, unusable, batch, checked, onSelect, priceOf, onVariant, onEdit }: {
  id: string;
  label: string;
  enabled: boolean;
  locked: boolean;
  unusable: boolean;
  batch: boolean;
  checked: boolean;
  onSelect: (checked: boolean) => void;
  priceOf: (id: string) => ReactNode;
  onVariant: (id: string, on: boolean, el: HTMLElement | null) => void;
  onEdit: (id: string) => void;
}) {
  const switchRef = useRef<HTMLSpanElement>(null);
  return <li data-model={id} className="flex items-center gap-3 py-1.5 pl-11 pr-4">
    {batch && <Checkbox aria-label={`选择 ${id}`} checked={checked} disabled={locked || unusable} onCheckedChange={next => onSelect(next === true)} />}
    <span className="shrink-0 rounded-sm bg-secondary px-1.5 py-0.5 text-xs">{label}</span>
    <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{id}</span>
    <VariantMeta id={id} enabled={enabled} priceOf={priceOf} onEdit={onEdit} />
    <Hint label={unusable ? UNUSABLE_REASON : undefined}><span ref={switchRef} className="inline-flex shrink-0">
      <Switch size="sm" checked={enabled} disabled={locked || unusable} aria-label={`启用 ${id}`}
        className={unusable ? 'pointer-events-none' : undefined}
        onCheckedChange={on => onVariant(id, on, switchRef.current)} />
    </span></Hint>
  </li>;
}
