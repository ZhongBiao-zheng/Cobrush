import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'wouter';
import { useImeGuard } from '@/lib/ime';
import { AnimatePresence, motion } from 'motion/react';
import { CloseIcon, SearchIcon } from '@/components/ui/icons';

import { KeyCard, type KeyRow } from '@/components/keys/KeyCard';
import { ProviderRow, ProviderTableHeader, providerHost } from '@/components/keys/ProviderRow';
import { keyName, providerLabel } from '@/lib/providerLabels';
import { normalizeComfyUrl, useComfyStatuses } from '@/lib/useComfyStatus';
import { fetchGatewayMembers } from '@/api/gateway';
import { KEYS_CHANGED_EVENT } from '@/lib/announcements';
import { openOnboarding } from '@/lib/onboardingGuide';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { KeyForm } from './KeyForm';
import { DeleteProviderDialog } from './providers/DeleteProviderDialog';
import { errorText } from '@/lib/errorText';
import { createAgyProvider, createJimengProvider, createPippitProvider, listKeys, deleteKey, patchKey, fetchKeyHealth, fetchKeyBalance,
  type KeyBalance, type ProviderHealth } from '@/api/keys';
import { probeChatgpt as probeChatgptLive, probeJimeng as probeJimengLive, retestProvider } from '@/lib/providerProbes';
import { compareProviders, providerStatus, type LiveProbe, type ProviderStatus } from '@/lib/providerStatus';
import { fetchKeyLastUsed } from '@/api/usage';
import type { KeyCreatePayload } from '@/api/keys';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { ProviderCatalogSection } from './ProviderCatalogSection';
import { AddProviderForm } from './providers/AddProviderForm';
import { presetInitial, type ProviderPreset } from './providerPresets';
import { Button } from '@/components/ui/button';
import { notify } from '@/lib/notify';
import { useRetained } from '@/components/ui/retained';
import { Collapse } from '@/components/ui/collapse';
import { Disclosure } from '@/components/ui/disclosure';
import { MOTION_DURATION, MOTION_EASE, motionAvailable, prefersReducedMotion, SKELETON_DELAY_MS } from '@/lib/motion';

/** 首次读取超过 250ms 才出骨架：本机毫秒级就绪时直接淡入内容，不闪骨架。 */

interface Props {
  /** 首启向导复用同一个供应商表单。 */
  mode?: 'onboarding';
  onComplete?: () => void;
  embedded?: boolean;
}

export function KeysPage({ mode, onComplete, embedded = false }: Props = {}) {
  const [keys, setKeys] = useState<KeyRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [showSkeleton, setShowSkeleton] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lastError = useRef<string | null>(null);
  if (error) lastError.current = error;
  const hasLoadedOnce = useRef(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const catalogTrigger = useRef<HTMLElement | null>(null);
  const [, setLocation] = useLocation();
  const [showForm, setShowForm] = useState(mode === 'onboarding');
  const [formPreset, setFormPreset] = useState<{ preset: ProviderPreset; initial: Partial<KeyCreatePayload> } | null>(null);
  // 每次打开表单换一个会话号作 key：关闭后表单留着播完退场，再打开时状态从头来。
  const [formSession, setFormSession] = useState(0);
  // 刚保存的那一行原位打勾 2 秒（成功不发 toast，DESIGN.md「成功与失败」）。
  const [savedAlias, setSavedAlias] = useState<string | null>(() => new URLSearchParams(window.location.search).get('saved'));
  useEffect(() => {
    if (!savedAlias) return;
    const timer = window.setTimeout(() => setSavedAlias(null), 1500);
    return () => window.clearTimeout(timer);
  }, [savedAlias]);
  const [query, setQuery] = useState('');
  const ime = useImeGuard();
  const [listMotion, setListMotion] = useState<'reveal' | 'instant'>('reveal');
  const [overdue, setOverdue] = useState<Set<string>>(new Set());
  // 状态列的输入（SPEC A2–A4）：健康记录、额度、没存密钥的供应商、订阅与即梦 CLI 的实时探测。
  const [health, setHealth] = useState<Record<string, ProviderHealth>>({});
  const [balances, setBalances] = useState<Record<string, KeyBalance | null>>({});
  const listRequest = useRef<AbortController | null>(null);
  const balanceRequests = useRef(new Map<string, Promise<KeyBalance>>());
  const [balanceRefreshing, setBalanceRefreshing] = useState<Set<string>>(new Set());
  const [checking, setChecking] = useState<Set<string>>(new Set());
  const [missingKey, setMissingKey] = useState<Set<string>>(new Set());
  const [chatgptLive, setChatgptLive] = useState<LiveProbe>();
  const [jimengLive, setJimengLive] = useState<Record<string, LiveProbe>>({});
  const [showAdd, setShowAdd] = useState(false);
  // 添加弹窗里选中的预置：有值时弹窗切到精简表单（SPEC C1）。
  const [adding, setAdding] = useState<ProviderPreset | null>(null);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [failedTicks, setFailedTicks] = useState<Record<string, number>>({});
  // 按加载时的启用状态分组：页面内刚关掉的行留在原位，开关点完不会跳走。
  const [closedAliases, setClosedAliases] = useState<Set<string>>(new Set());
  const [showClosed, setShowClosed] = useState(false);
  // 删除确认：删供应商不可恢复，给更轻的「改为停用」（规格 2.1）。
  const [deleting, setDeleting] = useState<KeyRow | null>(null);
  // 删除请求期间确认框留着，按钮显示「删除中…」，成功后再关。
  const [removing, setRemoving] = useState(false);
  const formView = useRetained(showForm ? { session: formSession, preset: formPreset } : null);

  useEffect(() => {
    if (!loading) {
      setShowSkeleton(false);
      return;
    }
    const timer = window.setTimeout(() => setShowSkeleton(true), SKELETON_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [loading]);

  const refresh = useCallback(async () => {
    listRequest.current?.abort();
    listRequest.current = new AbortController();
    const { signal } = listRequest.current;
    // 只有首次加载进入 loading；后续保存/删除静默刷新，旧内容留在原地直接过渡到新状态，不闪骨架。
    if (!hasLoadedOnce.current) setLoading(true);
    setError(null);
    try {
      const resp = await listKeys();
      if (signal.aborted) return;
      setMissingKey(new Set(resp.keys.filter(key => !key.access_key).map(key => key.alias)));
      const rows = resp.keys.map(toKeyRow);
      setListMotion('reveal');
      setKeys(rows);
      setClosedAliases(new Set(rows.filter(row => !row.enabled).map(row => row.alias)));
      if (embedded) {
        // 辅助列晚到时只补自己的字段，保留用户已经切换的启用状态。
        void fetchKeyLastUsed().then(lastUsed => {
          if (!signal.aborted) setKeys(current => current.map(row => ({ ...row, last_used_at: lastUsed[row.alias] ?? null })));
        }).catch(() => undefined);
        void fetchGatewayMembers().then(({ members }) => {
          if (!signal.aborted) setOverdue(new Set(members.filter(member => member.reason === 'insufficient_balance').map(member => member.alias)));
        }).catch(() => undefined);
        void fetchKeyHealth().then(records => {
          if (!signal.aborted) setHealth(records);
        }).catch(() => undefined);
        if (rows.some(row => row.provider === 'chatgpt')) void probeChatgpt();
        for (const row of rows.filter(row => row.provider === 'jimeng_cli')) void probeJimeng(row);
        // 额度可能要等上游数秒。本机 HTTP 连接还要供导航、事件流和编辑心跳使用。
        const queue = rows.values();
        async function loadNext() {
          for (const row of queue) {
            if (signal.aborted) return;
            await loadBalance(row.alias, false, signal);
          }
        }
        for (let i = 0; i < 3; i++) void loadNext();
      }
    } catch (e: unknown) {
      if (!signal.aborted) setError(errorText(e));
    } finally {
      if (!signal.aborted) {
        hasLoadedOnce.current = true;
        setLoading(false);
      }
    }
  }, [embedded]);

  useEffect(() => {
    void refresh();
    return () => listRequest.current?.abort();
  }, [refresh]);

  async function loadBalance(alias: string, refresh = false, signal?: AbortSignal) {
    if (refresh) setBalanceRefreshing(current => new Set(current).add(alias));
    const request = refresh ? fetchKeyBalance(alias, true) : fetchKeyBalance(alias, false, signal);
    balanceRequests.current.set(alias, request);
    const balance = await request.catch(() => null);
    // 「重新检测」可能抢在初次探测之前返回，旧结果不能把它覆盖掉。
    if (balanceRequests.current.get(alias) !== request) return;
    balanceRequests.current.delete(alias);
    if (!signal?.aborted && (balance || !refresh)) setBalances(current => ({ ...current, [alias]: balance }));
    if (refresh) setBalanceRefreshing(current => { const next = new Set(current); next.delete(alias); return next; });
  }
  async function probeChatgpt() { setChatgptLive(await probeChatgptLive()); }
  async function probeJimeng(row: KeyRow) {
    const probe = await probeJimengLive(false, row.cli_edition ?? undefined);
    setJimengLive(prev => ({ ...prev, [row.alias]: probe }));
  }
  /** 「重新检测」：订阅、即梦 CLI 重新探测，其余做一次测试连接；结果记进健康记录。 */
  const retest = async (key: KeyRow) => {
    setChecking(current => new Set(current).add(key.alias));
    // 顺带刷新额度：充值后不再停在「余额不足」。
    loadBalance(key.alias, true);
    // ComfyUI 的「未启动」来自实时探测，要和测试连接一起重测。
    if (key.provider === 'comfyui') recheckComfy();
    try {
      const record = await retestProvider(key, probe => key.provider === 'chatgpt' ? setChatgptLive(probe) : setJimengLive(prev => ({ ...prev, [key.alias]: probe })));
      if (record) setHealth(current => ({ ...current, [key.alias]: record }));
    } finally {
      setChecking(current => { const next = new Set(current); next.delete(key.alias); return next; });
    }
  };

  /** 新建成功直接进详情页（SPEC B1）。 */
  const onSaved = (alias: string) => {
    window.dispatchEvent(new Event(KEYS_CHANGED_EVENT));
    setShowForm(false);
    setFormPreset(null);
    if (mode === 'onboarding' && onComplete) { setSavedAlias(alias); void refresh(); onComplete(); return; }
    openDetail(alias);
  };
  const openDetail = (alias: string) => setLocation(`/settings/providers/${encodeURIComponent(alias)}`);

  const openCreate = () => {
    setFormPreset(null);
    setFormSession(session => session + 1);
    setShowForm(true);
  };
  const openPreset = (preset: ProviderPreset) => {
    if (preset.id === 'pippit_cli' || preset.id === 'agy_cli') {
      void (preset.id === 'agy_cli' ? createAgyProvider() : createPippitProvider()).then(row => onSaved(row.alias)).catch(e => setError(errorText(e)));
      return;
    }
    if (preset.id === 'jimeng_cli' || preset.id === 'dreamina-intl') {
      void createJimengProvider(preset.id === 'dreamina-intl').then(row => onSaved(row.alias)).catch(e => setError(errorText(e)));
      return;
    }
    setFormPreset({ preset, initial: presetInitial(preset) });
    setFormSession(session => session + 1);
    setShowForm(true);
  };
  const closeForm = () => {
    setShowForm(false);
    setFormPreset(null);
  };

  const toggleKey = async (key: KeyRow, enabled: boolean) => {
    setPending(current => new Set(current).add(key.alias));
    setError(null);
    setKeys(current => current.map(row => row.alias === key.alias ? { ...row, enabled } : row));
    try {
      await patchKey(key.alias, { enabled });
      window.dispatchEvent(new Event(KEYS_CHANGED_EVENT));
    } catch (e) {
      setKeys(current => current.map(row => row.alias === key.alias ? { ...row, enabled: key.enabled } : row));
      setFailedTicks(current => ({ ...current, [key.alias]: (current[key.alias] ?? 0) + 1 }));
      setError(errorText(e));
    } finally {
      setPending(current => { const next = new Set(current); next.delete(key.alias); return next; });
    }
  };

  const comfyUrls = embedded
    ? keys.filter(key => key.provider === 'comfyui' && key.enabled !== false).map(key => normalizeComfyUrl(key.base_url))
    : [];
  const { statuses: comfyStatuses, recheck: recheckComfy } = useComfyStatuses(comfyUrls);

  const liveFor = (key: KeyRow): LiveProbe | undefined => {
    if (key.provider === 'chatgpt') return chatgptLive;
    if (key.provider === 'jimeng_cli') return jimengLive[key.alias];
    if (key.provider !== 'comfyui' || key.enabled === false) return undefined;
    const comfy = comfyStatuses[normalizeComfyUrl(key.base_url)] ?? 'checking';
    return comfy === 'running' ? { state: 'ok' } : comfy === 'stopped' ? { state: 'down' } : { state: 'checking' };
  };
  const statusOf = (key: KeyRow): ProviderStatus => providerStatus({ provider: key.provider, base_url: key.base_url,
    keyMissing: missingKey.has(key.alias), live: liveFor(key), overdue: overdue.has(key.alias),
    balance: balances[key.alias], health: health[key.alias] });
  const statuses = new Map(keys.map(key => [key.alias, statusOf(key)]));
  const sortKey = (key: KeyRow) => ({ name: keyName(key), lastUsed: key.last_used_at ?? null, status: statuses.get(key.alias)!.value });
  const filteredKeys = keys.filter(key => [key.alias, key.display_name ?? '', providerLabel(key.provider, key.alias),
    key.provider === 'custom' ? '自定义' : '', providerHost(key),
    ...(key.models ?? []).flatMap(model => [model.id, model.name])].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a, b) => compareProviders(sortKey(a), sortKey(b)));
  const activeKeys = filteredKeys.filter(key => !closedAliases.has(key.alias));
  const closedKeys = filteredKeys.filter(key => closedAliases.has(key.alias));
  const closedOpen = showClosed;
  const animateRows = listMotion === 'reveal';
  const reduced = prefersReducedMotion();
  const updateQuery = (next: string) => {
    setListMotion('instant');
    // 开始搜索时展开已关闭的分组；之后折叠与否听用户的。
    if (next.trim() && !query.trim()) setShowClosed(true);
    setQuery(next);
  };
  const providerRow = (key: KeyRow) => <ProviderRow key={key.alias} row={key} saved={savedAlias === key.alias}
    status={statuses.get(key.alias)!} balance={balances[key.alias]}
    checking={checking.has(key.alias)} balanceRefreshing={balanceRefreshing.has(key.alias)}
    pending={pending.has(key.alias)}
    failedTick={failedTicks[key.alias] ?? 0}
    animateHeight={animateRows}
    onRetest={() => { void retest(key); }}
    onRefreshBalance={() => loadBalance(key.alias, true)}
    onToggle={enabled => { void toggleKey(key, enabled); }}
    onEdit={() => openDetail(key.alias)} />;

  const keyRows = keys.map((k) => (
    <KeyCard
      key={k.alias}
      row={k}
      saved={savedAlias === k.alias}
      onEdit={() => openDetail(k.alias)}
      onDelete={() => setDeleting(k)}
    />
  ));

  const content = (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        {!embedded && <h1 className="font-display text-display text-foreground">供应商</h1>}
        {embedded && <div aria-label="面包屑" className="flex items-center gap-1.5 text-sm">
          <span className="text-subtle-foreground">模型 /</span><h1 className="text-sm font-semibold">供应商</h1>
        </div>}
        <div className="flex flex-wrap items-center gap-2">
          {embedded ? (
            <InputGroup className="w-56">
              <InputGroupAddon><SearchIcon aria-hidden /></InputGroupAddon>
              <InputGroupInput ref={searchRef} aria-label="搜索供应商" placeholder="搜索供应商" value={query}
                onChange={event => updateQuery(event.target.value)}
                {...ime.compositionProps}
                onKeyDown={event => {
                  if (event.key !== 'Escape' || ime.isComposing(event) || !query) return;
                  event.preventDefault();
                  updateQuery('');
                }} />
              <AnimatePresence>
                {query.length > 0 && (
                  <InputGroupAddon align="inline-end" className="px-1.5">
                    <motion.span
                      initial={motionAvailable() ? (reduced ? { opacity: 0 } : { opacity: 0, scale: 0.75 }) : false}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.75 }}
                      transition={{ duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle }}
                      className="inline-flex"
                    >
                      <Button
                        variant="ghost"
                        size="icon"
                        type="button"
                        aria-label="清空搜索"
                        onClick={() => { updateQuery(''); searchRef.current?.focus(); }}
                        className="size-6 rounded-sm border-0 text-muted-foreground hover:border-transparent hover:bg-secondary/70 hover:text-foreground hover:backdrop-blur-none"
                      >
                        <CloseIcon size="sm" aria-hidden />
                      </Button>
                    </motion.span>
                  </InputGroupAddon>
                )}
              </AnimatePresence>
            </InputGroup>
          ) : null}
          {embedded ? (
            <Button variant="default" type="button" onClick={() => setShowAdd(true)}>添加供应商</Button>
          ) : (
            <Button variant="default" type="button" onClick={openCreate}>
              + 新建供应商
            </Button>
          )}
        </div>
      </div>

      {loading && showSkeleton && (
        <div className="content-swap-in space-y-2">
          {[0, 1].map((i) => (
            <div key={i} data-skeleton className="h-12 w-full rounded-lg bg-card/40" />
          ))}
        </div>
      )}

      <Collapse open={!loading && Boolean(error)} appear>
        <div role="alert" className="pb-3 text-sm text-destructive">{error ?? lastError.current}</div>
      </Collapse>

      {!loading && (keys.length > 0 || !error) && (
        <div className="content-reveal space-y-8">
          <div className="space-y-3">
            {embedded && keys.length > 0 && filteredKeys.length === 0 && (
              <p className="text-sm text-muted-foreground">没有匹配的供应商</p>
            )}
            {!(embedded && activeKeys.length === 0 && closedKeys.length > 0)
              && !(embedded && keys.length > 0 && filteredKeys.length === 0) && (
              <div className="overflow-hidden rounded-xl border border-border bg-card">
                {keys.length === 0 ? (
                  embedded ? (
                    <div className="content-swap-in flex flex-wrap items-center justify-between gap-3 px-4 py-4 text-sm text-muted-foreground">
                      <span>还没有配置供应商</span>
                      <Button variant="outline" size="sm" type="button" onClick={() => openOnboarding('providers')}>引导配置</Button>
                    </div>
                  ) : (
                    <div className="flex flex-col items-center gap-3 px-4 py-10 text-center text-sm text-muted-foreground">
                      还没有配置供应商
                    </div>
                  )
                ) : (
                  <div className="divide-y divide-border">
                    {embedded ? (
                      <>
                      <ProviderTableHeader />
                      <ul aria-label="供应商列表" className="divide-y divide-border">
                        <AnimatePresence initial={false}>
                          {activeKeys.map(providerRow)}
                        </AnimatePresence>
                      </ul>
                      </>
                    ) : (
                      <>{keyRows}</>
                    )}
                  </div>
                )}
              </div>
            )}
            {embedded && (
              <Collapse open={closedKeys.length > 0}>
                <section aria-label="已停用的供应商分组">
                  <Disclosure
                    open={closedOpen}
                    onOpenChange={setShowClosed}
                    triggerClassName="py-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                    summary={<>已停用<span className="ml-1 tabular-nums">{closedKeys.length}</span></>}
                  >
                    <div className="mt-2 overflow-hidden rounded-xl border border-border bg-card/60">
                      {/* 主表在上方时列名已经出现过，这里不重复；主表不显示时才补一行表头。 */}
                      {activeKeys.length === 0 && <ProviderTableHeader />}
                      <ul aria-label="已停用的供应商" className="divide-y divide-border">
                        <AnimatePresence initial={false}>
                          {closedKeys.map(providerRow)}
                        </AnimatePresence>
                      </ul>
                    </div>
                  </Disclosure>
                </section>
              </Collapse>
            )}
          </div>
        </div>
      )}

      {embedded && (
        <Dialog open={showAdd} onOpenChange={open => { setShowAdd(open); if (!open) setAdding(null); }}>
          <DialogContent className={adding ? 'max-w-2xl' : 'max-w-3xl'} onEscapeKeyDown={event => {
            // Radix 在捕获阶段处理 Escape，先让有搜索词的输入框自行清空。
            if (event.target instanceof HTMLInputElement && event.target.hasAttribute('data-catalog-search') && event.target.value) {
              event.preventDefault();
            }
          }}>
            <DialogHeader><DialogTitle>添加供应商</DialogTitle></DialogHeader>
            <div hidden={Boolean(adding)} className="min-w-0">
              <ProviderCatalogSection keys={keys} onSelect={preset => {
                // 即梦 CLI 直接建；团队网关与自定义供应商进入完整配置表单（协议、图标、按类获取模型）。
                if ((preset.id === 'jimeng_cli' || preset.id === 'dreamina-intl') || preset.id === 'pippit_cli' || preset.id === 'agy_cli' || preset.kind === 'team' || preset.id === 'custom') { setShowAdd(false); openPreset(preset); return; }
                catalogTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
                setAdding(preset);
              }} />
            </div>
            {adding && <AddProviderForm key={adding.id} preset={adding} onBack={() => {
              setAdding(null);
              requestAnimationFrame(() => catalogTrigger.current?.focus({ preventScroll: true }));
            }}
              taken={new Set(keys.flatMap(key => key.display_name ? [key.alias, key.display_name] : [key.alias]))}
              onCreated={alias => { setShowAdd(false); setAdding(null); onSaved(alias); }} />}
          </DialogContent>
        </Dialog>
      )}

      {formView && (
        <KeyForm
          key={formView.session}
          open={showForm}
          presetId={formView.preset?.preset.id}
          initial={formView.preset?.initial}
          mode="create"
          autoDetect
          existingAliases={keys.flatMap(key => key.display_name ? [key.alias, key.display_name] : [key.alias])}
          onCreated={onSaved}
          onCancel={closeForm}
          submitLabel={mode === 'onboarding' ? '保存并开始工作' : '保存'}
        />
      )}
    </>
  );

  const removeKey = async (target: KeyRow) => {
    setRemoving(true);
    try {
      await deleteKey(target.alias);
      setDeleting(null);
      window.dispatchEvent(new Event(KEYS_CHANGED_EVENT));
      void refresh();
    } catch (e) {
      // 表单弹窗会挡住页面顶部的报错条：失败走提示。
      setDeleting(null);
      notify.error(errorText(e));
    } finally {
      setRemoving(false);
    }
  };
  const disableKey = (target: KeyRow) => {
    setDeleting(null);
    void toggleKey(target, false);
  };
  const deleteDialog = <DeleteProviderDialog target={deleting} removing={removing} onClose={() => setDeleting(null)}
    onDelete={target => { void removeKey(target); }} onDisable={disableKey} />;

  if (embedded) return <>{content}{deleteDialog}</>;

  return (
    <div className="px-6 py-8 max-w-3xl mx-auto">
      {content}
      {deleteDialog}
    </div>
  );
}

function toKeyRow(k: {
  cli_edition?: KeyRow["cli_edition"];
  alias: string;
  enabled?: boolean;
  provider: string;
  base_url?: string | null;
  billing_group?: string | null;
  access_key: string;
  models?: {
    name: string;
    id: string;
    modality?: 'text' | 'image' | 'video' | 'audio' | null;
    protocol?: string | null;
    input_modalities?: Array<'text' | 'image' | 'video' | 'audio'>;
  }[];
  capabilities?: string[];
  homepage_url?: string | null;
  docs_url?: string | null;
  api_key_url?: string | null;
  modalities?: string[];
  notes?: string;
  last_used_at?: string | null;
  created_at?: string | null;
  icon?: string | null;
  text_protocol?: string | null;
  display_name?: string | null;
}): KeyRow {
  return {
    alias: k.alias, cli_edition: k.cli_edition,
    enabled: k.enabled !== false,
    provider: k.provider,
    base_url: k.base_url ?? null,
    billing_group: k.billing_group ?? null,
    masked_secret: k.access_key ?? '****',
    models: k.models ?? [],
    capabilities: k.capabilities ?? [],
    homepage_url: k.homepage_url ?? null,
    docs_url: k.docs_url ?? null,
    api_key_url: k.api_key_url ?? null,
    modalities: k.modalities ?? [],
    notes: k.notes ?? '',
    last_used_at: k.last_used_at ?? null,
    created_at: k.created_at ?? null,
    icon: k.icon ?? null,
    text_protocol: k.text_protocol ?? null,
    display_name: k.display_name ?? null,
  };
}
