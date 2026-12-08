import type { ComponentProps, ReactNode } from 'react';
import { ModelLogo } from '@/components/ProviderBrandIcon';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Collapse } from '@/components/ui/collapse';
import { ChevronRightIcon } from '@/components/ui/icons';
import { cn } from '@/lib/utils';
import type { FamilyView } from './modelSections';

/** 家族行：品牌图标、家族名、「已启用 N / M」（按系列计），没有开关；展开后是它的系列行。 */
export function ModelFamilyRow({ family, provider, expanded, onExpand, batch, selected, selectDisabled, onSelect, children }: {
  family: FamilyView;
  provider: ComponentProps<typeof ModelLogo>['provider'];
  expanded: boolean;
  onExpand: (open: boolean) => void;
  batch: boolean;
  /** 批量里勾家族 = 勾它下面的全部系列。 */
  selected: boolean;
  selectDisabled: boolean;
  onSelect: (checked: boolean) => void;
  children: ReactNode;
}) {
  const { key, name, brand, all, enabledSeries } = family;
  return <li data-family={key} className="border-b border-border last:border-b-0">
    <div className="flex items-center gap-3 px-4 py-3">
      {batch && <Checkbox aria-label={`选择 ${name}`} checked={selected} disabled={selectDisabled}
        onCheckedChange={next => onSelect(next === true)} />}
      <Button variant="ghost" size="icon" type="button" aria-expanded={expanded} aria-label={`${expanded ? '收起' : '展开'} ${name}`}
        onClick={() => onExpand(!expanded)} className="size-5 shrink-0 text-muted-foreground">
        <ChevronRightIcon size="sm" className={cn('transition-transform duration-150', expanded && 'rotate-90')} />
      </Button>
      <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-md bg-secondary/50">
        <ModelLogo brand={brand} provider={provider} size="md" />
      </span>
      <div className="flex min-w-0 flex-1 cursor-pointer flex-wrap items-baseline gap-x-2" onClick={() => onExpand(!expanded)}>
        <span className="min-w-0 max-w-full truncate text-sm font-medium text-foreground">{name}</span>
        <span className={cn('shrink-0 text-xs tabular-nums', enabledSeries > 0 ? 'text-foreground' : 'text-muted-foreground')}>
          已启用 {enabledSeries} / {all.length}
        </span>
      </div>
    </div>
    <Collapse open={expanded}>
      <ul className="border-t border-border pl-8">{children}</ul>
    </Collapse>
  </li>;
}
