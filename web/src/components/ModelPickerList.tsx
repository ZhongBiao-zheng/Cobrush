import { isRunningHubMedia } from '@/lib/runninghub';
import { CloseIcon, SearchIcon, WorkflowIcon } from '@/components/ui/icons';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { modelModality, type ModelModality } from '@/api/keys';
import { modelBrand, modelCatalog, sortModels } from '@/lib/modelCatalog';
import { filterAndRankModels } from '@/lib/modelSearch';
import { modelPickerName } from '@/lib/modelVariants';
import { useModelPickerMetrics, type ModelPickerChoice } from '@/lib/useModelPickerMetrics';
import type { JobParams } from '@/schema/jobs';
import { ModelLogo } from './ProviderBrandIcon';
import { MetaTag } from './MetaTag';
import { formatGenerationCost, videoEstimateDuration } from '@/lib/generationCost';
import { routeChannel } from '@/lib/modelRoutes';
import { formatModelDuration } from '@/lib/modelMetricFormat';
import { audioCapsOf, audioPriceUnitLabel } from '@/lib/audioCaps';
import { Button } from '@/components/ui/button';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { useScrollFade } from '@/components/ui/scroll-fade';
import { useImeGuard } from '@/lib/ime';
import { prefersReducedMotion } from '@/lib/motion';
import { Hint } from '@/components/ui/tooltip';
import { VIP_ONLY_HINT, jimengModelVipOnly, useJimengVip } from '@/lib/jimengVip';
import { cn } from '@/lib/utils';

const KIND_LABELS: Record<ModelModality, string> = { image: '图片', video: '视频', text: '对话', audio: '音频' };
const MODALITY_ORDER: readonly ModelModality[] = ['image', 'video', 'text', 'audio'];

export function ModelPickerList({ choices, selected, initialKind, sections = false, params = {}, onSelect }: {
  choices: ModelPickerChoice[];
  selected: string;
  initialKind?: ModelModality;
  sections?: boolean;
  params?: Partial<Record<'image' | 'video', JobParams>>;
  onSelect: (choice: ModelPickerChoice) => void;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const fadeRef = useScrollFade<HTMLDivElement>();
  const attachScroll = useCallback((element: HTMLDivElement | null) => { scrollRef.current = element; fadeRef(element); }, [fadeRef]);
  const headers = useRef<Partial<Record<ModelModality, HTMLElement | null>>>({});
  const target = useRef<{ kind: ModelModality; top: number } | null>(null);
  const [query, setQuery] = useState('');
  const ime = useImeGuard();
  const { durations, prices } = useModelPickerMetrics(choices, params);

  const allGroups = useMemo(() => MODALITY_ORDER.map(kind => ({
    kind,
    choices: sortModels(choices.filter(choice => modelModality(choice.model, choice.key) === kind)
      .map(choice => ({ ...choice, id: choice.model.id, modality: kind }))),
  })).filter(group => group.choices.length > 0), [choices]);

  const trimmedQuery = query.trim();
  const searching = trimmedQuery.length > 0;

  // 有搜索词时跨全量模态模糊匹配，按最高命中分排序分组（例如停在「图片」Tab 搜视频模型，视频组自动置顶）。
  const groups = useMemo(() => {
    if (!searching) return allGroups;
    const ranked = filterAndRankModels(allGroups.flatMap(group => group.choices), trimmedQuery);
    const byKind = new Map<ModelModality, typeof ranked>();
    const kindOrder: ModelModality[] = [];
    for (const item of ranked) {
      const list = byKind.get(item.modality);
      if (list) list.push(item);
      else {
        byKind.set(item.modality, [item]);
        kindOrder.push(item.modality);
      }
    }
    return kindOrder.map(kind => ({ kind, choices: byKind.get(kind)! }));
  }, [allGroups, searching, trimmedQuery]);

  const [active, setActive] = useState(initialKind ?? allGroups[0]?.kind);
  const tabs = sections && allGroups.length > 1;
  const showSearch = tabs || choices.length > 1;
  const visibleKindSet = new Set(groups.map(group => group.kind));
  const activeTab = searching
    ? (active && visibleKindSet.has(active) ? active : groups[0]?.kind ?? active)
    : active;

  function sectionTop(kind: ModelModality) {
    const container = scrollRef.current, header = headers.current[kind];
    if (!container || !header) return 0;
    return header.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
  }
  function goTo(kind: ModelModality, smooth = true) {
    const container = scrollRef.current;
    if (!container) return;
    const top = Math.max(0, Math.min(sectionTop(kind), container.scrollHeight - container.clientHeight));
    setActive(kind);
    target.current = smooth ? { kind, top } : null;
    // 减弱动态效果时页签跳转直接到位，不平滑滚动。
    container.scrollTo?.({ top, behavior: smooth && !prefersReducedMotion() ? 'smooth' : 'instant' });
  }
  useLayoutEffect(() => { if (sections && initialKind) goTo(initialKind, false); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ToolbarPopover 在 Radix onEscapeKeyDown 里拦截首次 Esc 并派发此事件清空搜索词，不关弹层。
  useEffect(() => {
    const input = searchRef.current;
    if (!input) return;
    const onClear = () => setQuery('');
    input.addEventListener('cobrush:clear-search', onClear);
    return () => input.removeEventListener('cobrush:clear-search', onClear);
  }, [showSearch]);

  const prevSearching = useRef(false);
  // 搜索词变化时回到列表顶部并将 Tab 切到最相关分组；清空搜索时恢复当前分组对齐。
  useLayoutEffect(() => {
    const wasSearching = prevSearching.current;
    prevSearching.current = searching;
    if (searching) {
      target.current = null;
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
      if (groups[0]?.kind) setActive(groups[0].kind);
    } else if (wasSearching) {
      target.current = null;
      const restore = initialKind ?? allGroups[0]?.kind;
      if (restore) {
        if (sections) goTo(restore, false);
        else setActive(restore);
      }
    }
  }, [searching, trimmedQuery, groups]); // eslint-disable-line react-hooks/exhaustive-deps

  const flat = groups.flatMap(group => group.choices);
  const allFlat = allGroups.flatMap(group => group.choices);
  const accounts = allFlat.map(choice => routeChannel(choice.key, choice.model).key).filter(key => key.provider === 'jimeng_cli');
  const domesticVip = useJimengVip(accounts.some(key => key.cli_edition !== 'intl'));
  const overseasVip = useJimengVip(accounts.some(key => key.cli_edition === 'intl'), 'intl');

  function isVipOnly(choice: ModelPickerChoice, kind: ModelModality): boolean {
    const { key: channel, model: channelModel } = routeChannel(choice.key, choice.model);
    if (channel.provider !== 'jimeng_cli') return false;
    return jimengModelVipOnly(channel.cli_edition === 'intl' ? overseasVip : domesticVip, kind, channelModel.id, channel.cli_edition);
  }

  function focusFirstOption() {
    const first = scrollRef.current?.querySelector<HTMLButtonElement>('[role="option"]:not([aria-disabled="true"])');
    first?.focus();
  }

  return <div className="flex min-h-0 flex-1 flex-col gap-2">
    {tabs && <Tabs activationMode="manual" value={activeTab} onValueChange={value => goTo(value as ModelModality)}>
      <TabsList aria-label="模型类型" className="grid w-full shrink-0 grid-cols-2">
        {allGroups.map(group => <TabsTrigger
          key={group.kind}
          value={group.kind}
          disabled={searching && !visibleKindSet.has(group.kind)}
          className="text-xs"
        >
          {KIND_LABELS[group.kind]}
        </TabsTrigger>)}
      </TabsList>
    </Tabs>}
    {showSearch && (
      <InputGroup className="h-8 shrink-0 rounded-lg bg-popover">
        <InputGroupAddon className="pl-2.5 pr-1"><SearchIcon size="sm" aria-hidden /></InputGroupAddon>
        <InputGroupInput
          ref={searchRef}
          data-clear-on-esc=""
          aria-label="搜索模型"
          placeholder="搜索模型…"
          value={query}
          onChange={event => setQuery(event.target.value)}
          {...ime.compositionProps}
          onKeyDown={event => {
            if (ime.isComposing(event)) return;
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              focusFirstOption();
            } else if (event.key === 'Enter' && searching) {
              const first = flat.find(item => !isVipOnly(item, item.modality));
              if (first) {
                event.preventDefault();
                onSelect(first);
              }
            } else if (event.key === 'Escape' && query) {
              event.preventDefault();
              event.stopPropagation();
              setQuery('');
            }
          }}
          className="h-8 text-xs"
        />
        {query && (
          <InputGroupAddon align="inline-end" className="pr-1">
            <Button
              variant="ghost"
              size="icon"
              type="button"
              aria-label="清空搜索"
              onClick={() => { setQuery(''); searchRef.current?.focus(); }}
              className="size-6 rounded-sm border-0 text-muted-foreground hover:border-transparent hover:bg-secondary/70 hover:text-foreground hover:backdrop-blur-none"
            >
              <CloseIcon size="sm" aria-hidden />
            </Button>
          </InputGroupAddon>
        )}
      </InputGroup>
    )}
    <div ref={attachScroll} role="listbox" aria-label="选择模型列表" tabIndex={-1}
      data-testid="model-picker-scroll" className="scroll-fade-y min-h-0 overflow-y-auto overscroll-contain rounded-lg bg-popover p-1"
      onWheel={() => { target.current = null; }} onTouchStart={() => { target.current = null; }}
      onScroll={() => {
        const container = scrollRef.current;
        if (!container || !sections || !groups.length) return;
        if (target.current) {
          if (Math.abs(container.scrollTop - target.current.top) < 2) target.current = null;
          return;
        }
        const atBottom = container.scrollTop > 0
          && container.scrollTop + container.clientHeight >= container.scrollHeight - 2;
        const current = atBottom ? groups[groups.length - 1]
          : [...groups].reverse().find(group => sectionTop(group.kind) <= container.scrollTop + 8);
        if (current) setActive(current.kind);
      }}
      onKeyDown={event => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        target.current = null;
        const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]')];
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        if (event.key === 'ArrowUp' && index <= 0 && showSearch) {
          searchRef.current?.focus();
          return;
        }
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
          : Math.max(0, Math.min(buttons.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)));
        buttons[next]?.focus();
      }}>
      {groups.map(group => <section key={group.kind} className="flex flex-col gap-1">
        {(sections || (searching && groups.length > 1)) && <div ref={element => { headers.current[group.kind] = element; }} className="px-3 pb-1 pt-3 text-xs text-muted-foreground">
          {KIND_LABELS[group.kind]}
        </div>}
        {group.choices.map(choice => {
          const id = `${choice.key.alias}:${choice.model.id}`;
          const local = choice.model.workflow_inputs != null;
          const { key: channel, model: channelModel } = routeChannel(choice.key, choice.model);
          const jimeng = channel.provider === 'jimeng_cli';
          const vipOnly = isVipOnly(choice, group.kind);
          // 不可选时图标与文字置灰，「需会员」标签保持正常对比度：不悬停也能看出原因。
          const dim = vipOnly ? 'opacity-50' : undefined;
          const subscription = channel.provider === 'chatgpt' || channel.provider === 'workbuddy';
          const modelscope = channelModel.protocol?.startsWith('modelscope-');
          const entry = modelCatalog(choice.model.id);
          const name = modelPickerName(choice.model, (choice.key.models ?? []).map(model => model.id));
          const media = group.kind === 'image' || group.kind === 'video';
          const seconds = media ? durations[id] : null;
          const rawCost = media || group.kind === 'audio' ? prices[id] : null;
          // 视频按每秒展示单价（如 1.51¥/s），方便跨模型横向比价；音频按各自计费单位。
          const cost = group.kind === 'video' && rawCost != null
            ? rawCost / videoEstimateDuration(params.video)
            : rawCost;
          const costUnit = group.kind === 'video'
            ? '/s'
            : group.kind !== 'audio'
              ? ''
              : audioPriceUnitLabel(audioCapsOf(channelModel.id, channel.provider, channelModel.protocol));
          const approximate = Boolean(channelModel.price_approximate || choice.model.price_approximate);
          const isPrimaryOption = selected === id || (!flat.some(item => `${item.key.alias}:${item.model.id}` === selected) && flat[0] === choice);
          const option = <Button variant="bare" key={id} type="button" role="option" aria-selected={selected === id}
            aria-label={name} aria-disabled={vipOnly || undefined}
            data-autofocus={isPrimaryOption ? '' : undefined}
            tabIndex={isPrimaryOption ? 0 : -1}
            onClick={() => { if (!vipOnly) onSelect(choice); }}
            className={cn('flex w-full items-start gap-3 rounded-lg px-3 py-2.5 text-left transition-colors duration-150 hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary aria-selected:bg-secondary aria-selected:ring-1 aria-selected:ring-inset aria-selected:ring-primary/60',
              vipOnly && 'cursor-not-allowed hover:bg-transparent')}>
            <span className={cn(selected === id ? 'text-foreground' : 'text-muted-foreground', dim)}>{local ? <WorkflowIcon size="lg" aria-hidden /> : <ModelLogo brand={modelBrand(choice.model.id)} provider={choice.key} size="lg" />}</span>
            <span className="min-w-0 flex-1">
              <span className={cn('block truncate text-sm font-medium', dim)}>{name}</span>
              {entry && !subscription && <span className={cn('mt-1 block line-clamp-2 text-xs text-muted-foreground', dim)}>{entry.description}</span>}
              {(seconds != null || cost != null || jimeng || subscription || local || modelscope || channel.provider === 'web_account') && <span className="mt-2 flex justify-between gap-2 text-xs tabular-nums text-muted-foreground">
                {seconds != null && <MetaTag className={dim}>{formatModelDuration(seconds)}</MetaTag>}
                {channel.provider === 'web_account' ? <MetaTag className="ml-auto">{channelModel.price_label || '网页额度'}</MetaTag> : jimeng ? <MetaTag className="ml-auto">{vipOnly ? '需会员' : channel.cli_edition === 'intl' ? 'Dreamina 积分' : '即梦积分'}</MetaTag> : channelModel.protocol === 'pippit_cli' ? <MetaTag className="ml-auto">积分</MetaTag> : isRunningHubMedia(channelModel.protocol) ? <MetaTag className="ml-auto">实际扣费</MetaTag> : local ? <MetaTag className="ml-auto">本机</MetaTag> : subscription ? <MetaTag className="ml-auto">订阅</MetaTag> : modelscope ? <MetaTag className="ml-auto">免费额度</MetaTag> : cost != null && <MetaTag className="ml-auto">{cost === 0 && choice.model.protocol?.startsWith('agnes-') ? '免费' : `${approximate ? '≈' : ''}${formatGenerationCost(cost)}${costUnit}`}</MetaTag>}
              </span>}
            </span>
          </Button>;
          return vipOnly ? <Hint key={id} label={VIP_ONLY_HINT}>{option}</Hint> : option;
        })}
      </section>)}
      {!flat.length && <p className="px-3 py-2 text-sm text-muted-foreground">{searching ? '没有匹配的模型' : '暂无可用模型'}</p>}
    </div>
  </div>;
}
