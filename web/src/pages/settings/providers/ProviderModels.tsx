import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { modelModality, previewModels, type KeyModel, type KeyView, type ModelModality, type RemoteModel } from '@/api/keys';
import { ModelLogo } from '@/components/ProviderBrandIcon';
import { Button } from '@/components/ui/button';
import { Disclosure } from '@/components/ui/disclosure';
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { MoreIcon, SearchIcon } from '@/components/ui/icons';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { SwapLabel } from '@/components/ui/swap-label';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Hint } from '@/components/ui/tooltip';
import { audioCapsOf, audioPriceUnitLabel } from '@/lib/audioCaps';
import { formatGenerationCost } from '@/lib/generationCost';
import { useImeGuard } from '@/lib/ime';
import { modelBrand, modelDisplayName } from '@/lib/modelCatalog';
import { shakeOnError } from '@/lib/motion';
import { formatClock } from '@/lib/providerStatus';
import { useModelPickerMetrics, type ModelPickerChoice } from '@/lib/useModelPickerMetrics';
import { useVideoRates, videoRateLabel, videoRateRows, type VideoRate } from '@/lib/videoRates';
import { RunningHubWorkflows } from './RunningHub';
import { ComfyWorkflows } from '../ComfyWorkflows';
import { IssueText } from '../KeyForm';
import { toIssue, type FormIssue } from '../keyFormNaming';
import { PROVIDER_PRESETS, providerPresetId } from '../providerPresets';
import { ModelEditDialog, type ModelEditTarget } from './ModelEditDialog';
import { ModelFamilyRow } from './ModelFamilyRow';
import { ModelSeriesRow } from './ModelSeriesRow';
import { buildSections, defaultTab, hiddenCount, modelEntries, seriesUnusable, tabCounts, TAB_LABELS, TAB_ORDER,
  type FamilyView, type ModelGroup, type ModelTab, type SeriesView } from './modelSections';
import { cachedPreview, rememberPreview, storedFromRemote, useModelSaver } from './modelStore';

const EMPTY: KeyModel[] = [];
const EMPTY_REMOTE: RemoteModel[] = [];
// 模型由网关、订阅或即梦 CLI 决定，这里只列出来（团队网关在连接卡片里重新连接后更新）。
const READ_ONLY_PROVIDERS = new Set(['atelier', 'chatgpt', 'workbuddy', 'jimeng_cli', 'pippit_cli', 'web_account']);
const MODALITY_TABS = new Set<ModelTab>(['image', 'video', 'audio', 'text']);
/** 批量里勾中的系列：启用时只加默认变体，停用时关掉它已启用的全部变体（同系列开关）。 */
interface BatchSeries { defaultId: string; ids: readonly string[] }

interface Props {
  provider: KeyView;
  /** 用量页「未计价」跳来时带的模型 id：打开它的编辑弹窗并聚焦单价。 */
  focusModel: string | null;
  /** 连接卡片测试连接时更新了上游列表缓存：递增后重读缓存。 */
  previewTick: number;
  onModelsChange: (models: KeyModel[]) => void;
}

/** 详情页模型区（SPEC B3）。ComfyUI 是工作流；网关、订阅、即梦 CLI 只读列出。 */
export function ProviderModels(props: Props) {
  const { provider } = props;
  if (['https://www.runninghub.ai', 'https://www.runninghub.cn'].includes((provider.base_url ?? '').replace(/\/$/, ''))) {
    return <RunningHubWorkflows provider={provider} onChange={props.onModelsChange} />;
  }
  if (provider.provider === 'comfyui') {
    return <section aria-label="工作流" className="space-y-3"><ComfyWorkflows alias={provider.alias} /></section>;
  }
  if (READ_ONLY_PROVIDERS.has(provider.provider)) return <ReadOnlyModels provider={provider} models={provider.models ?? EMPTY} subscription={provider.provider === 'workbuddy'} />;
  // 还没有调用代码的预置（SPEC C2）：只存配置，不拉模型、不能启用。
  if (PROVIDER_PRESETS.find(preset => preset.id === providerPresetId(provider))?.executable === false) {
    return <section aria-label="模型">
      <p className="rounded-lg border border-border bg-card px-4 py-10 text-center text-sm text-muted-foreground">当前不支持生成</p>
    </section>;
  }
  return <EditableModels {...props} />;
}

function ReadOnlyModels({ provider, models, subscription }: { provider: Props['provider']; models: readonly KeyModel[]; subscription: boolean }) {
  if (!models.length) return null;
  return <section aria-label="模型">
    <ul className="rounded-lg border border-border bg-card">
      {models.map(model => <li key={model.id} className="flex items-center gap-3 border-b border-border px-4 py-3 last:border-b-0">
        <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-md bg-secondary/50">
          <ModelLogo brand={modelBrand(model.id)} provider={provider} size="md" />
        </span>
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{modelDisplayName(model)}</span>
        <span className="shrink-0 text-xs text-muted-foreground">{subscription ? '订阅' : TAB_LABELS[model.modality ?? 'image']}</span>
      </li>)}
    </ul>
  </section>;
}

function Unpriced() {
  return <span className="text-[color:var(--status-running)]">未计价</span>;
}

const APPROXIMATE_PRICE_HINT = '参考估算价，可编辑手动修正';

function VideoRateTable({ rate }: { rate: VideoRate }) {
  return <div className="space-y-1">
    <div className="grid grid-cols-[auto_auto_auto] gap-x-3 gap-y-0.5 text-xs tabular-nums">
      <span /><span>无声</span><span>有声</span>
      {videoRateRows(rate).map(row => <div key={row.resolution} className="contents">
        <span>{row.resolution}</span><span>{row.silent}</span><span>{row.sound}</span>
      </div>)}
    </div>
    {rate.approximate && <p className="text-xs text-muted-foreground">{APPROXIMATE_PRICE_HINT}</p>}
  </div>;
}

function EditableModels({ provider, focusModel, previewTick, onModelsChange }: Props) {
  const alias = provider.alias;
  const manualOnly = provider.provider === 'agy_cli';
  const saver = useModelSaver(alias, provider.models ?? EMPTY, onModelsChange);
  const { reset } = saver;
  useEffect(() => { reset(provider.models ?? EMPTY); }, [provider.models, reset]);

  const [cache, setCache] = useState(() => cachedPreview(alias));
  useEffect(() => { if (previewTick > 0) setCache(cachedPreview(alias)); }, [alias, previewTick]);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<FormIssue | null>(null);
  const [showUnsupported, setShowUnsupported] = useState(() => cache?.includeAll ?? false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const sync = useCallback(async (includeAll: boolean) => {
    setSyncing(true);
    setSyncError(null);
    try {
      // 不发密钥：服务端按 alias 取存储的密钥（同 KeyForm 编辑态）。
      const preview = await previewModels({ alias, provider: provider.provider, base_url: provider.base_url ?? null,
        access_key: null, include_all: includeAll, text_protocol: provider.text_protocol ?? null });
      const entry = rememberPreview(alias, preview, includeAll);
      if (alive.current) setCache(entry);
    } catch (e) {
      if (alive.current) setSyncError(toIssue(e));
    } finally {
      if (alive.current) setSyncing(false);
    }
  }, [alias, provider.provider, provider.base_url, provider.text_protocol]);
  // 进详情页没有缓存才拉一次；之后由「同步模型」刷新。
  useEffect(() => { if (!manualOnly && !cachedPreview(alias)) void sync(false); }, [alias, sync, manualOnly]);

  const [tab, setTab] = useState<ModelTab | null>(null);
  const [query, setQuery] = useState('');
  const ime = useImeGuard();
  const [onlyEnabled, setOnlyEnabled] = useState(false);
  const [disabledOpen, setDisabledOpen] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [batch, setBatch] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [selectedSeries, setSelectedSeries] = useState<ReadonlyMap<string, BatchSeries>>(new Map());
  const [edit, setEdit] = useState<{ target: ModelEditTarget; session: number } | null>(null);
  const [editOpen, setEditOpen] = useState(false);

  const remote = manualOnly ? EMPTY_REMOTE : cache?.preview.models ?? EMPTY_REMOTE;
  const entries = useMemo(() => modelEntries(saver.models, remote, showUnsupported), [saver.models, remote, showUnsupported]);
  const entryOf = useMemo(() => new Map(entries.map(entry => [entry.id, entry])), [entries]);
  const counts = tabCounts(entries);
  const tabs = TAB_ORDER.filter(item => counts[item] > 0);
  const current: ModelTab = tab && counts[tab] > 0 ? tab : defaultTab(entries);
  // 上游列表到了（或拉失败）就把默认页签定下来：之后停用完一类模型，页签也不跟着跳走。
  const settled = manualOnly || Boolean(cache) || syncError !== null;
  useEffect(() => { if (settled && tab === null) setTab(current); }, [settled, tab, current]);
  const locked = current === '3d';
  const searching = query.trim() !== '';
  // 段归属：进页面、切页签、改搜索、切「仅看已启用」时重算；页面上开关不让行在「已启用 / 未启用」之间跳。
  // 新出现的行（上游列表到了）第一次出现时按启用状态放，之后同样固定。
  const placement = useRef<{ scope: string; pinned: Map<string, boolean> }>({ scope: '', pinned: new Map() });
  const sections = useMemo(() => {
    const scope = JSON.stringify([alias, current, query, onlyEnabled]);
    if (placement.current.scope !== scope) placement.current = { scope, pinned: new Map() };
    const { pinned } = placement.current;
    const built = buildSections(entries, current, query, onlyEnabled, pinned);
    for (const group of built.enabled) if (!pinned.has(group.key)) pinned.set(group.key, true);
    for (const group of built.disabled) if (!pinned.has(group.key)) pinned.set(group.key, false);
    return built;
  }, [alias, entries, current, query, onlyEnabled]);

  const familyOpen = (group: Extract<ModelGroup, { kind: 'family' }>) => expanded.has(group.key) || group.family.autoOpen;
  // 单价：已启用的模型，加上看得见的系列里展开着的（和单版本系列的）上游模型。
  const choices = useMemo<ModelPickerChoice[]>(() => {
    const ids = new Set(saver.models.map(model => model.id));
    const shown = [...sections.enabled, ...sections.disabled]
      .flatMap(group => group.kind === 'series' ? [group.view]
        : expanded.has(group.key) || group.family.autoOpen ? group.family.members : [])
      .filter(view => expanded.has(view.full.key) || view.full.variants.length === 1)
      .flatMap(view => view.full.variants.map(variant => view.entries[variant.id]))
      .filter(entry => !ids.has(entry.id) && entry.remote?.modality)
      .map(entry => storedFromRemote(entry.remote!, entry.remote!.modality!));
    return [...saver.models, ...shown].map(model => ({ key: provider, model }));
  }, [saver.models, sections, expanded, provider]);
  // 视频按秒出价（/api/pricing/video-rates），其余模态照旧按次估价。
  const isVideo = (choice: ModelPickerChoice) => modelModality(choice.model, choice.key) === 'video';
  const { prices } = useModelPickerMetrics(
    choices.filter(choice => !isVideo(choice)),
    { image: { size_mode: 'ratio', ratio: '1:1' } },
  );
  const videoRates = useVideoRates(choices.filter(isVideo).map(choice => ({ alias, model_id: choice.model.id })));

  const priceOf = (id: string): ReactNode => {
    const entry = entryOf.get(id);
    const model = entry?.enabled;
    if (provider.provider === 'chatgpt') return <span className="text-muted-foreground">订阅</span>;
    if (provider.provider === 'jimeng_cli' || provider.provider === 'pippit_cli') return <span className="text-muted-foreground">积分</span>;
    if (entry?.tab === 'text') {
      if (providerPresetId(provider) === 'ollama') return <span className="text-muted-foreground">本地</span>;
      if (model?.input_cny_per_m != null && model.output_cny_per_m != null) {
        return <Hint label="元/百万 token"><span className="text-muted-foreground">{model.input_cny_per_m} / {model.output_cny_per_m}</span></Hint>;
      }
      return model?.unpriced ? <Unpriced /> : null;
    }
    if (entry?.tab === 'video') {
      // 「未计价」只看接口返回 null；还没取到时不显示。
      const rate = videoRates[`${alias}:${id}`];
      if (rate) return <Hint label={<VideoRateTable rate={rate} />}><span className="text-muted-foreground">{videoRateLabel(rate)}</span></Hint>;
      return model && rate === null ? <Unpriced /> : null;
    }
    const price = prices[`${alias}:${id}`];
    if (price != null) {
      const unit = entry?.tab === 'image' ? '/张' : entry?.tab === 'audio'
        ? audioPriceUnitLabel(audioCapsOf(id, provider.provider, model?.protocol ?? entry.remote?.protocol)) : '/次';
      const approximate = Boolean(model?.price_approximate);
      const label = <span className="text-muted-foreground">{approximate ? '≈' : ''}{formatGenerationCost(price)}{unit}</span>;
      return approximate ? <Hint label={APPROXIMATE_PRICE_HINT}>{label}</Hint> : label;
    }
    return model && (model.unpriced || price === null) ? <Unpriced /> : null;
  };

  const editTargetOf = (id: string, focusPrice = false): ModelEditTarget | null => {
    const model = saver.models.find(item => item.id === id);
    if (!model) return null;
    const upstream = entryOf.get(id)?.remote;
    return { model, manual: !upstream, typeLocked: manualOnly || Boolean(upstream?.modality), defaultModality: model.modality ?? 'image', focusPrice };
  };
  const openEdit = (target: ModelEditTarget | null) => {
    if (!target) return;
    setEdit(previous => ({ target, session: (previous?.session ?? 0) + 1 }));
    setEditOpen(true);
  };

  const enable = (ids: readonly string[], el: HTMLElement | null) => {
    const adding = ids.map(id => entryOf.get(id)?.remote).filter((model): model is RemoteModel => Boolean(model?.modality));
    if (!adding.length) return;
    void saver.commit(list => [...list, ...adding.filter(model => !list.some(item => item.id === model.id))
      .map(model => storedFromRemote(model, model.modality!))], () => shakeOnError(el));
  };
  const disable = (ids: readonly string[], el: HTMLElement | null) => {
    const removing = new Set(ids);
    void saver.commit(list => list.filter(model => !removing.has(model.id)), () => shakeOnError(el));
  };
  const toggleVariant = (id: string, on: boolean, el: HTMLElement | null) => {
    if (!on) { disable([id], el); return; }
    const upstream = entryOf.get(id)?.remote;
    // 上游没判出类型：先在弹窗里选类型再启用。
    if (upstream && !upstream.modality) {
      openEdit({ model: { id, name: upstream.name, input_modalities: [] }, manual: false, typeLocked: false, defaultModality: 'image' });
      return;
    }
    enable([id], el);
  };
  const toggleSeries = (view: SeriesView, on: boolean, el: HTMLElement | null) => {
    if (!on) { disable(view.full.variants.map(variant => variant.id), el); return; }
    toggleVariant(view.full.variants.find(variant => variant.isDefault)!.id, true, el);
  };

  const saveModel = (model: KeyModel, previousId: string | null) => {
    if (manualOnly) model = { ...model, modality: 'text', protocol: 'agy_cli', input_modalities: ['text'] };
    if (provider.base_url === 'https://llm.runninghub.ai/v1') model = { ...model, modality: 'text', protocol: 'openai-chat' };
    setEditOpen(false);
    void saver.commit(list => previousId !== null && list.some(item => item.id === previousId)
      ? list.map(item => item.id === previousId ? model : item) : [...list, model]);
  };
  const deleteModel = (id: string) => {
    setEditOpen(false);
    void saver.commit(list => list.filter(item => item.id !== id));
  };

  // 用量页「未计价」跳来：切到它所在的页签、展开它的家族和系列、滚到那一行，打开编辑弹窗并聚焦单价。
  // 等上游列表到了（或拉失败）再开：之前开的话，同步来的模型会被当成手动模型（ID 可改、能删）。
  const focused = useRef(false);
  useEffect(() => {
    if (focused.current || !focusModel || !settled) return;
    const entry = entryOf.get(focusModel);
    if (!entry) return;
    focused.current = true;
    setTab(entry.tab);
    const owner = buildSections(entries, entry.tab, '', false);
    const seriesOf = (group: ModelGroup) => (group.kind === 'series' ? [group.view] : group.family.all)
      .find(item => item.entries[focusModel]);
    const group = [...owner.enabled, ...owner.disabled].find(item => seriesOf(item));
    if (group) {
      setExpanded(previous => {
        const next = new Set(previous).add(seriesOf(group)!.full.key);
        if (group.kind === 'family') next.add(group.key);
        return next;
      });
      if (owner.disabled.includes(group)) setDisabledOpen(true);
    }
    window.requestAnimationFrame(() => {
      const row = [...document.querySelectorAll<HTMLElement>('[data-model]')].find(item => item.dataset.model === focusModel);
      row?.scrollIntoView?.({ block: 'center' });
    });
    openEdit(editTargetOf(focusModel, true));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 数据到齐后只跑一次
  }, [focusModel, entryOf, settled]);

  const select = (id: string, checked: boolean) => setSelected(previous => {
    const next = new Set(previous);
    if (checked) next.add(id); else next.delete(id);
    return next;
  });
  const selectSeries = (view: SeriesView, checked: boolean) => setSelectedSeries(previous => {
    const next = new Map(previous);
    if (checked) next.set(view.full.key, { defaultId: view.full.variants.find(variant => variant.isDefault)!.id,
      ids: view.full.variants.map(variant => variant.id) });
    else next.delete(view.full.key);
    return next;
  });
  // 勾家族 = 勾它下面的全部系列（不能生成的除外）；每个系列照旧只开默认变体。
  const familyPickable = (family: FamilyView) => family.all.filter(view => !seriesUnusable(view));
  const selectFamily = (family: FamilyView, checked: boolean) => setSelectedSeries(previous => {
    const next = new Map(previous);
    for (const view of familyPickable(family)) {
      if (checked) next.set(view.full.key, { defaultId: view.full.variants.find(variant => variant.isDefault)!.id,
        ids: view.full.variants.map(variant => variant.id) });
      else next.delete(view.full.key);
    }
    return next;
  });
  const clearSelection = () => { setSelected(new Set()); setSelectedSeries(new Map()); };
  const enabledIds = new Set(saver.models.map(model => model.id));
  const enableable = (id: string) => !enabledIds.has(id) && Boolean(entryOf.get(id)?.remote?.modality);
  // 勾系列和系列开关一致：未启用的系列启用默认变体，已启用的系列停用全部变体；按系列计数。
  const seriesPicked = [...selectedSeries.values()];
  const seriesToEnable = seriesPicked.filter(item => !item.ids.some(id => enabledIds.has(id)) && enableable(item.defaultId));
  const seriesToDisable = seriesPicked.filter(item => item.ids.some(id => enabledIds.has(id)));
  // 已被勾选的系列覆盖的变体不重复计。
  const covered = new Set(seriesPicked.flatMap(item => item.ids));
  const variantsToEnable = [...selected].filter(id => !covered.has(id) && enableable(id));
  const variantsToDisable = [...selected].filter(id => !covered.has(id) && enabledIds.has(id));
  const toEnable = [...seriesToEnable.map(item => item.defaultId), ...variantsToEnable];
  const toDisable = [...seriesToDisable.flatMap(item => item.ids.filter(id => enabledIds.has(id))), ...variantsToDisable];
  const enableCount = seriesToEnable.length + variantsToEnable.length;
  const disableCount = seriesToDisable.length + variantsToDisable.length;

  const hidden = hiddenCount(remote, cache?.preview.excluded ?? 0, showUnsupported);
  const syncHint = cache ? `上次同步 ${formatClock(cache.at)} · 已隐藏 ${hidden} 个不支持的模型` : undefined;
  const addTarget = (): ModelEditTarget => manualOnly || provider.base_url === 'https://llm.runninghub.ai/v1'
    ? { model: null, manual: true, typeLocked: true, defaultModality: 'text' } : ({ model: null, manual: true, typeLocked: false,
    defaultModality: MODALITY_TABS.has(current) ? current as ModelModality : 'image' });
  const setOpen = (key: string, open: boolean) => setExpanded(previous => {
    const next = new Set(previous);
    if (open) next.add(key); else next.delete(key);
    return next;
  });

  const seriesRow = (view: SeriesView, familyName?: string) => <ModelSeriesRow key={view.full.key} view={view} familyName={familyName} provider={provider}
      // 搜索只命中部分变体时直接展开，命中的那几行看得见。
      expanded={expanded.has(view.full.key) || (searching && view.series.variants.length < view.full.variants.length)}
      onExpand={open => setOpen(view.full.key, open)}
      locked={locked} batch={batch} seriesSelected={selectedSeries.has(view.full.key)}
      onSelectSeries={checked => selectSeries(view, checked)} selected={selected} onSelect={select} priceOf={priceOf}
      onSeries={(on, el) => toggleSeries(view, on, el)} onVariant={toggleVariant} onEdit={id => openEdit(editTargetOf(id))} />;
  const rows = (groups: ModelGroup[]) => <ul className="rounded-lg border border-border bg-card">
    {groups.map(group => {
      if (group.kind === 'series') return seriesRow(group.view);
      const pickable = familyPickable(group.family);
      return <ModelFamilyRow key={group.key} family={group.family} provider={provider} expanded={familyOpen(group)}
        onExpand={open => setOpen(group.key, open)} batch={batch}
        selected={pickable.length > 0 && pickable.every(view => selectedSeries.has(view.full.key))}
        selectDisabled={locked || !pickable.length} onSelect={checked => selectFamily(group.family, checked)}>
        {group.family.members.map(view => seriesRow(view, group.family.name))}
      </ModelFamilyRow>;
    })}
  </ul>;
  const sectionTitle = 'mb-2 text-xs text-muted-foreground';
  const disabledShown = disabledOpen || searching;
  const disabledRendered = useRef(false);
  if (disabledShown) disabledRendered.current = true;

  return <section aria-label="模型" className="space-y-4">
    {tabs.length > 0 && <Tabs value={current} onValueChange={value => setTab(value as ModelTab)}>
      <TabsList variant="line">
        {tabs.map(item => <TabsTrigger key={item} variant="line" value={item}>
          {TAB_LABELS[item]}<span className="tabular-nums text-muted-foreground">{counts[item]}</span>
        </TabsTrigger>)}
      </TabsList>
    </Tabs>}

    <div className="flex flex-wrap items-center gap-3">
      <InputGroup className="w-56">
        <InputGroupAddon><SearchIcon aria-hidden /></InputGroupAddon>
        <InputGroupInput aria-label="搜索模型" placeholder="搜索模型" value={query} onChange={event => setQuery(event.target.value)}
          {...ime.compositionProps}
          onKeyDown={event => {
            if (event.key !== 'Escape' || ime.isComposing(event) || !query) return;
            event.preventDefault();
            setQuery('');
          }} />
      </InputGroup>
      <div className="flex items-center gap-2">
        <Switch id="models-only-enabled" size="sm" checked={onlyEnabled} onCheckedChange={setOnlyEnabled} />
        <Label htmlFor="models-only-enabled" className="text-xs text-muted-foreground">仅看已启用</Label>
      </div>
      <div className="ml-auto flex items-center gap-1">
        {!manualOnly && <Hint label={syncHint}>
          <Button variant="outline" size="sm" type="button" disabled={syncing} onClick={() => { void sync(showUnsupported); }}>
            <SwapLabel active={syncing} on="同步中…" off="同步模型" />
          </Button>
        </Hint>}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label="模型操作" className="size-8"><MoreIcon size="sm" /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {!manualOnly && <DropdownMenuCheckboxItem checked={showUnsupported} onCheckedChange={next => {
              setShowUnsupported(next);
              // 服务端过滤掉的那些要带 include_all 重新拉一次才有。
              if (next && !cache?.includeAll) void sync(true);
            }}>显示不支持的模型</DropdownMenuCheckboxItem>}
            <DropdownMenuItem onSelect={() => openEdit(addTarget())}>手动添加</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setBatch(true)}>批量管理</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>

    <IssueText issue={syncError} />
    {saver.error && <p role="alert" className="text-sm text-destructive">{saver.error}</p>}
    {locked && <p className="text-xs text-muted-foreground">当前不支持 3D 生成</p>}
    {(searching || onlyEnabled) && !sections.enabled.length && !sections.disabled.length
      && <p className="text-sm text-muted-foreground">没有匹配的模型</p>}

    {sections.enabled.length > 0 && <div><h3 className={sectionTitle}>已启用</h3>{rows(sections.enabled)}</div>}
    {/* 未启用段可能有几百行：展开过一次才渲染。 */}
    {sections.disabled.length > 0 && <Disclosure open={disabledShown} onOpenChange={setDisabledOpen} triggerClassName="mb-2"
      summary={<>未启用 <span className="tabular-nums">{sections.disabled.length}</span></>}>
      {(disabledShown || disabledRendered.current) && rows(sections.disabled)}
    </Disclosure>}

    {batch && <div role="toolbar" aria-label="批量管理"
      className="sticky bottom-4 z-10 mx-auto flex w-fit items-center gap-2 rounded-xl border border-border bg-glass p-2 backdrop-blur-glass">
      <Button variant="outline" size="sm" type="button" disabled={!enableCount} onClick={() => { enable(toEnable, null); clearSelection(); }}>
        启用 {enableCount}
      </Button>
      <Button variant="outline" size="sm" type="button" disabled={!disableCount} onClick={() => { disable(toDisable, null); clearSelection(); }}>
        停用 {disableCount}
      </Button>
      <Button variant="ghost" size="sm" type="button" onClick={() => { setBatch(false); clearSelection(); }}>完成</Button>
    </div>}

    {edit && <ModelEditDialog key={edit.session} target={edit.target} open={editOpen}
      fixedPrice={manualOnly} existingIds={enabledIds} onClose={() => setEditOpen(false)} onSave={saveModel} onDelete={deleteModel} />}
  </section>;
}
