import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useSearch } from 'wouter';
import { fetchGatewayMembers } from '@/api/gateway';
import { deleteKey, fetchKeyBalance, fetchKeyHealth, listKeys, patchKey, type KeyBalance, type KeyView,
  type ModelsPreview, type ProviderHealth } from '@/api/keys';
import { defaultIconUrl } from '@/api/providerIcons';
import { ProviderBalanceCell } from '@/components/keys/ProviderRow';
import { ProviderIconPicker } from '@/components/keys/ProviderIconPicker';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { EditableText } from '@/components/ui/editable-text';
import { ChevronDownIcon, MoreIcon } from '@/components/ui/icons';
import { Switch } from '@/components/ui/switch';
import { KEYS_CHANGED_EVENT } from '@/lib/announcements';
import { errorText } from '@/lib/errorText';
import { shakeOnError } from '@/lib/motion';
import { keyName, providerLabel } from '@/lib/providerLabels';
import { probeChatgpt, probeJimeng, retestProvider } from '@/lib/providerProbes';
import { providerStatus, type LiveProbe } from '@/lib/providerStatus';
import { normalizeComfyUrl, useComfyStatuses } from '@/lib/useComfyStatus';
import { aliasTaken } from '../keyFormNaming';
import { PROVIDER_PRESETS, providerPresetId } from '../providerPresets';
import { ConnectionCard } from './ConnectionCard';
import { DeleteProviderDialog } from './DeleteProviderDialog';
import { ProviderModels } from './ProviderModels';
import { rememberPreview } from './modelStore';

const LIST_PATH = '/settings/providers';
const detailPath = (alias: string) => `${LIST_PATH}/${encodeURIComponent(alias)}`;
const titleOf = (key: KeyView) => key.provider === 'chatgpt' ? providerLabel(key.provider, key.alias) : keyName(key);

/** 供应商详情（SPEC B1）：面包屑、页头、连接卡片、模型区。 */
export function ProviderDetailPage({ alias }: { alias: string }) {
  const [, setLocation] = useLocation();
  const focusModel = new URLSearchParams(useSearch()).get('model');
  const [keys, setKeys] = useState<KeyView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [health, setHealth] = useState<ProviderHealth | undefined>();
  const [balance, setBalance] = useState<KeyBalance | null | undefined>();
  const [balanceRefreshing, setBalanceRefreshing] = useState(false);
  const [overdue, setOverdue] = useState(false);
  const [live, setLive] = useState<LiveProbe>();
  const [checking, setChecking] = useState(false);
  const [deleting, setDeleting] = useState<KeyView | null>(null);
  const [removing, setRemoving] = useState(false);
  const [previewTick, setPreviewTick] = useState(0);
  const switchRef = useRef<HTMLSpanElement>(null);
  // 页面卸载后晚到的回包丢弃，不落进别的页面（或下一条用例）。
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const key = keys?.find(item => item.alias === alias) ?? null;

  const load = useCallback(async () => {
    try {
      const resp = await listKeys();
      if (alive.current) { setKeys(resp.keys); setError(null); }
    } catch (e) {
      if (alive.current) setError(errorText(e));
    }
  }, []);

  useEffect(() => {
    void load();
    // 状态的输入各自到了再补；读不到一律按「未检测」或「—」。
    void fetchKeyHealth().then(records => { if (alive.current) setHealth(records[alias]); }).catch(() => undefined);
    void fetchGatewayMembers().then(statuses => {
      if (alive.current) setOverdue(Boolean(statuses?.members.some(member => member.alias === alias && member.reason === 'insufficient_balance')));
    }).catch(() => undefined);
    void fetchKeyBalance(alias).then(next => { if (alive.current) setBalance(next); }).catch(() => { if (alive.current) setBalance(null); });
  }, [alias, load]);

  const provider = key?.provider;
  const edition = key?.cli_edition ?? undefined;
  useEffect(() => {
    if (provider !== 'chatgpt' && provider !== 'jimeng_cli') return;
    void (provider === 'chatgpt' ? probeChatgpt() : probeJimeng(false, edition)).then(probe => { if (alive.current) setLive(probe); });
  }, [provider, edition]);

  // 列表里没有这个 alias（已删除或地址写错）：回列表。
  useEffect(() => {
    if (keys && !key) setLocation(LIST_PATH, { replace: true });
  }, [keys, key, setLocation]);

  const comfyUrls = key?.provider === 'comfyui' && key.enabled !== false ? [normalizeComfyUrl(key.base_url)] : [];
  const { statuses: comfyStatuses, recheck: recheckComfy } = useComfyStatuses(comfyUrls);

  if (!key) return error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null;

  const comfyLive = (): LiveProbe | undefined => {
    if (key.enabled === false) return undefined;
    const comfy = comfyStatuses[normalizeComfyUrl(key.base_url)] ?? 'checking';
    return comfy === 'running' ? { state: 'ok' } : comfy === 'stopped' ? { state: 'down' } : { state: 'checking' };
  };
  const status = providerStatus({ provider: key.provider, base_url: key.base_url, keyMissing: !key.access_key,
    live: key.provider === 'comfyui' ? comfyLive() : live, overdue, balance, health });
  const name = titleOf(key);
  const enabled = key.enabled !== false;
  const preset = PROVIDER_PRESETS.find(item => item.id === providerPresetId(key));
  const homepage = key.homepage_url?.trim() || preset?.homepageUrl || '';

  const replaceKey = (next: Partial<KeyView>) =>
    setKeys(current => current?.map(item => item.alias === alias ? { ...item, ...next } : item) ?? current);
  const changed = () => window.dispatchEvent(new Event(KEYS_CHANGED_EVENT));

  // 「重新检测」与连接卡片保存后都顺带刷新额度：充值后不再停在「余额不足」。
  const retest = async () => {
    setChecking(true);
    refreshBalance();
    // ComfyUI 的「未启动」来自实时探测，要和测试连接一起重测。
    if (key?.provider === 'comfyui') recheckComfy();
    try {
      const record = await retestProvider(key, setLive);
      if (alive.current && record) setHealth(record);
    } finally {
      if (alive.current) setChecking(false);
    }
  };
  const refreshBalance = () => {
    setBalanceRefreshing(true);
    void fetchKeyBalance(alias, true).then(next => { if (alive.current) setBalance(next); }).catch(() => undefined)
      .finally(() => { if (alive.current) setBalanceRefreshing(false); });
  };
  const toggle = async (next: boolean) => {
    replaceKey({ enabled: next });
    try {
      await patchKey(alias, { enabled: next });
      changed();
    } catch (e) {
      replaceKey({ enabled: key.enabled });
      shakeOnError(switchRef.current);
      setError(errorText(e));
    }
  };
  // 改的是显示名，alias 是身份键不变（同 KeyForm 编辑）。
  const rename = async (value: string) => {
    const next = value.trim();
    const taken = new Set((keys ?? []).filter(item => item.alias !== alias)
      .flatMap(item => item.display_name ? [item.alias, item.display_name] : [item.alias]));
    if (!next) throw new Error('填写名称');
    if (aliasTaken(next, taken)) throw new Error(`名称「${next}」已被使用`);
    const displayName = next === alias ? null : next;
    if (displayName === (key.display_name ?? null)) return;
    await patchKey(alias, { display_name: displayName });
    replaceKey({ display_name: displayName });
    changed();
  };
  const changeIcon = async (icon: string | null) => {
    const previous = key.icon ?? null;
    replaceKey({ icon });
    try {
      await patchKey(alias, { icon });
      changed();
    } catch (e) {
      replaceKey({ icon: previous });
      setError(errorText(e));
    }
  };
  const remove = async (target: KeyView) => {
    setRemoving(true);
    try {
      await deleteKey(target.alias);
      changed();
      setLocation(LIST_PATH);
    } catch (e) {
      setError(errorText(e));
      setDeleting(null);
    } finally {
      if (alive.current) setRemoving(false);
    }
  };

  return <div className="space-y-6">
    <nav aria-label="面包屑" className="flex min-w-0 items-center gap-1.5 text-sm">
      <Link href={LIST_PATH} className="shrink-0 text-subtle-foreground hover:text-foreground">供应商</Link>
      <span aria-hidden className="text-subtle-foreground">/</span>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="sm" aria-label={`切换供应商：${name}`} className="-ml-1 min-w-0 gap-1 px-1.5 text-sm font-semibold">
            <span className="truncate">{name}</span><ChevronDownIcon size="sm" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-80 overflow-y-auto">
          {(keys ?? []).map(item => <DropdownMenuItem key={item.alias} onSelect={() => setLocation(detailPath(item.alias))}
            className={item.alias === alias ? 'font-medium' : 'text-muted-foreground'}>
            <span className="truncate">{titleOf(item)}</span>
          </DropdownMenuItem>)}
        </DropdownMenuContent>
      </DropdownMenu>
    </nav>

    {/* 连接状态只在连接卡片里（挨着「重新检测」）；页头留额度、启用开关和 ⋯。 */}
    <header className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <ProviderIconPicker icon={key.icon ?? null} onChange={icon => { void changeIcon(icon); }}
          defaultUrl={defaultIconUrl(homepage, key.base_url || preset?.defaultBaseUrl || '')}
          display={{ provider: key.provider, base_url: key.base_url, alias: name }} />
        <EditableText value={name} onSave={rename} triggerLabel={`重命名 ${name}`} inputLabel="名称" maxLength={60}
          size="lg" disabled={key.provider === 'chatgpt'} className="min-w-0 font-semibold" />
      </div>
      <div className="flex shrink-0 items-center gap-4 text-xs">
        {/* 没有额度值时不留孤立的「—」。 */}
        {balance?.value != null && <ProviderBalanceCell name={name} balance={balance} refreshing={balanceRefreshing} onRefresh={refreshBalance} />}
        <span ref={switchRef} className="inline-flex">
          <Switch size="sm" checked={enabled} aria-label={`启用 ${name}`} onCheckedChange={next => { void toggle(next); }} />
        </span>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label="更多操作" className="size-8"><MoreIcon size="sm" /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {key.provider !== 'web_account' && <DropdownMenuItem disabled={checking} onSelect={() => { void retest(); }}>重新检测</DropdownMenuItem>}
            {homepage && <DropdownMenuItem onSelect={() => window.open(homepage, '_blank', 'noopener,noreferrer')}>官网</DropdownMenuItem>}
            <DropdownMenuSeparator />
            <DropdownMenuItem destructive onSelect={() => setDeleting(key)}>删除</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>

    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

    <ConnectionCard provider={key} onDelete={() => setDeleting(key)} status={status} checking={checking} onRetest={() => { void retest(); }}
      onSaved={() => { void load(); refreshBalance(); }} onBalanceChanged={refreshBalance} onHealth={setHealth} onPreview={(preview: ModelsPreview) => { rememberPreview(alias, preview); setPreviewTick(tick => tick + 1); }} />

    <ProviderModels provider={key} focusModel={focusModel} previewTick={previewTick} onModelsChange={models => replaceKey({ models })} />

    <DeleteProviderDialog target={deleting} removing={removing} onClose={() => setDeleting(null)}
      onDelete={target => { void remove(target); }}
      onDisable={() => { setDeleting(null); void toggle(false); }} />
  </div>;
}
