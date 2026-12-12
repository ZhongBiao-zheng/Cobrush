import { useEffect, useState, type ClipboardEvent as ReactClipboardEvent } from 'react';
import { WebAccountCard } from './WebAccounts';
import { checkGateway } from '@/api/gateway';
import { getChatGPTSubscription, refreshChatGPTModels, refreshWorkBuddyModels, patchKey, reportKeyHealth, revealKey, type ChatGPTSubscriptionStatus, type KeyCreatePayload, type KeyView, type ModelsPreview, type ProviderHealth } from '@/api/keys';
import { AgyStatus } from '@/components/keys/AgyStatus';
import { PippitStatus } from '@/components/keys/PippitStatus';
import { JimengCliStatus, JimengDailyCredits } from '@/components/keys/JimengCliStatus';
import { TuziAccountRow } from '@/components/keys/TuziAccountRow';
import { VolcengineAccountRow } from '@/components/keys/VolcengineAccountRow';
import { ProviderStatusCell } from '@/components/keys/ProviderRow';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { Disclosure } from '@/components/ui/disclosure';
import { HelpIcon, HideIcon, ShowIcon } from '@/components/ui/icons';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SecretInput } from '@/components/ui/secret-input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { SwapIcon } from '@/components/ui/swap-icon';
import { SwapLabel } from '@/components/ui/swap-label';
import { Hint } from '@/components/ui/tooltip';
import { KEYS_CHANGED_EVENT } from '@/lib/announcements';
import { isLocalNetworkUrl } from '@/lib/localNetwork';
import { errorText } from '@/lib/errorText';
import { isHttpUrl, reportConnectionResult, testProviderConnection } from '@/lib/providerConnectionTest';
import { probeUnsupported } from '@/lib/providerProbes';
import type { ProviderStatus } from '@/lib/providerStatus';
import { AUTO_INTERFACE, INTERFACE_HELP, INTERFACE_OPTIONS, IssueText, autoInterfaceText } from '../KeyForm';
import { toIssue, type FormIssue } from '../keyFormNaming';
import { parseGatewayInvite } from '../lan-sharing/invite';
import { PROVIDER_PRESETS, providerPresetId } from '../providerPresets';

const GATEWAY_PROVIDER = 'atelier';

/** 站点 = 请求地址的 origin。密钥只属于填它时的站点；地址还不完整时按原文比较（同 KeyForm）。 */
const siteOf = (value: string) => {
  try { return new URL(value.trim()).origin; } catch { return value.trim(); }
};
const hostOf = (value?: string | null) => {
  try { return new URL(value ?? '').host; } catch { return ''; }
};
/** 掩码密钥（服务端给 `sk-...a2f`）的省略部分换成圆点：`sk-••••a2f`。 */
const maskedKey = (value: string) => value.replace(/\*+|\.{3}/g, '••••');

type Kind = 'keyed' | 'gateway' | 'comfy' | 'subscription' | 'jimeng';
const kindOf = (provider: string): Kind => provider === GATEWAY_PROVIDER ? 'gateway' : provider === 'comfyui' ? 'comfy'
  : provider === 'chatgpt' ? 'subscription' : provider === 'jimeng_cli' ? 'jimeng' : 'keyed';

interface Props {
  provider: KeyView;
  status: ProviderStatus;
  checking: boolean;
  onRetest: () => void;
  onDelete?: () => void;
  /** 保存成功：调用方重新读取 KEY。 */
  onSaved: () => void;
  /** 保存后自动测试连接的结果（已上报健康记录）。 */
  onHealth: (record: ProviderHealth) => void;
  /** 测试连接顺带拿到的上游模型列表：模型区直接用，不再重拉。 */
  onPreview: (preview: ModelsPreview) => void;
  /** 账号登录 / 退出后刷新余额。 */
  onBalanceChanged?: () => void;
}

/** 连接卡片（SPEC B2）：可用 / 未检测时收成一行摘要，待配置 / 调用失败时默认展开；字段与校验沿用 KeyForm。 */
export function ConnectionCard(props: Props) {
  const { provider: key, status } = props;
  const kind = kindOf(key.provider);
  const editable = kind === 'keyed' || kind === 'gateway' || kind === 'comfy';
  const failing = editable && (status.value === '待配置' || status.value === '调用失败');
  const [open, setOpen] = useState(failing);
  // 健康记录晚于挂载到达、或之后检测失败时也展开；用户点「取消」收起过就不再自动展开。
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => { if (failing && !dismissed) setOpen(true); }, [failing, dismissed]);
  // 每次展开换一个会话号：取消后再展开，字段从已保存的值重新开始。
  const [session, setSession] = useState(0);
  const close = () => { setOpen(false); setSession(value => value + 1); };
  const cancel = () => { setDismissed(true); close(); };

  const right = <div className="flex shrink-0 items-center gap-3">
    <ProviderStatusCell name={key.display_name || key.alias} status={status} muted={key.enabled === false}
      checking={props.checking} onRetest={props.onRetest} />
    {kind !== 'jimeng' && <Button variant="outline" size="sm" type="button" disabled={props.checking} onClick={props.onRetest}>
      <SwapLabel active={props.checking} on="检测中…" off="重新检测" />
    </Button>}
    {editable && !open && <Button variant="ghost" size="sm" type="button" onClick={() => setOpen(true)}>编辑</Button>}
  </div>;

  if (key.provider === 'web_account' && key.web_site && props.onDelete) return <WebAccountCard key={key.web_site} site={key.web_site} onDelete={props.onDelete} />;
  if (key.provider === 'workbuddy') return <WorkBuddyConnection {...props} />;
  if (key.provider === 'agy_cli') return <section aria-label="连接" className="rounded-lg border border-border bg-card p-4">
    <AgyStatus key={key.alias} alias={key.alias} />
  </section>;
  if (key.provider === 'pippit_cli') return <section aria-label="连接" className="rounded-lg border border-border bg-card p-4">
    <PippitStatus key={key.alias} provider={key} onSaved={props.onSaved} />
  </section>;
  return <section aria-label="连接" className="rounded-lg border border-border bg-card">
    <div className="flex flex-wrap items-center gap-3 px-4 py-3">
      <div className="min-w-0 flex-1 text-sm text-muted-foreground">
        {kind === 'subscription' ? <SubscriptionSummary checking={props.checking} alias={key.alias} onSaved={props.onSaved} /> : kind === 'jimeng' ? <JimengCliStatus key={key.alias} edition={key.cli_edition ?? undefined} onModels={() => props.onSaved()} />
          : <span className="block truncate font-mono text-xs">{summaryOf(key)}</span>}
      </div>
      {right}
    </div>
    {kind === 'jimeng' && (key.cli_edition ?? 'cn') === 'cn' && <JimengDailyCredits />}
    {providerPresetId(key) === 'tuzi' && <TuziAccountRow onChanged={props.onBalanceChanged} />}
    {key.provider === 'seedream' && <VolcengineAccountRow key={key.alias} provider={key} onSaved={props.onSaved} />}
    {editable && <Collapse open={open}>
      <div className="border-t border-border px-4 py-4">
        {kind === 'keyed' ? <KeyedFields key={session} {...props} onDone={close} onCancel={cancel} />
          : kind === 'gateway' ? <GatewayFields key={session} {...props} onDone={close} onCancel={cancel} />
          : <ComfyFields key={session} {...props} onDone={close} onCancel={cancel} />}
      </div>
    </Collapse>}
  </section>;
}

function WorkBuddyConnection({ provider, onSaved, onHealth }: Props) {
  const [accessKey, setAccessKey] = useState('');
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<FormIssue | null>(null);

  async function update(action: 'test' | 'save') {
    setBusy(action);
    setError(null);
    setMessage(null);
    try {
      if (action === 'save') {
        await patchKey(provider.alias, { access_key: accessKey.trim() });
        setAccessKey('');
      } else {
        const result = accessKey.trim()
          ? await testProviderConnection({ provider: 'workbuddy', baseUrl: '', accessKey })
          : await refreshWorkBuddyModels(provider.alias).then(value => ({ ok: true as const, message: `已找到 ${value.count} 个模型` }));
        if (!result.ok) {
          setError({ message: result.message, raw: result.raw, code: null });
          return;
        }
        setMessage(result.message);
        if (accessKey.trim()) return;
      }
      const record: ProviderHealth = { at: new Date().toISOString(), ok: true, source: 'test', error: null };
      void reportKeyHealth(provider.alias, { ok: true, error: null }).catch(() => undefined);
      onHealth(record);
      onSaved();
      window.dispatchEvent(new Event(KEYS_CHANGED_EVENT));
    } catch (error) {
      setError(toIssue(error));
    } finally {
      setBusy(null);
    }
  }

  return <section aria-label="连接" className="space-y-3 rounded-lg border border-border bg-card p-4">
    <div className={fieldGrid}>
      <Label htmlFor="workbuddy-key" className={fieldLabel}>Key / Token</Label>
      <div className="flex flex-wrap items-center gap-2">
        <SecretInput id="workbuddy-key" revealed={false} value={accessKey} placeholder={provider.access_key}
          disabled={Boolean(busy)} onChange={event => { setAccessKey(event.target.value); setMessage(null); setError(null); }}
          className="min-w-0 flex-1 font-mono" />
        <Button variant="outline" size="sm" type="button" disabled={Boolean(busy)} onClick={() => { void update('test'); }}>
          <SwapLabel active={busy === 'test'} on="检测中…" off="测试连接" />
        </Button>
        {accessKey.trim() && <Button size="sm" type="button" disabled={Boolean(busy)} onClick={() => { void update('save'); }}>
          <SwapLabel active={busy === 'save'} on="保存中…" off="保存" />
        </Button>}
      </div>
    </div>
    {message && <p role="status" className="text-xs text-muted-foreground">{message}</p>}
    <Collapse open={Boolean(error)}><IssueText issue={error} /></Collapse>
  </section>;
}

function summaryOf(key: KeyView) {
  const preset = PROVIDER_PRESETS.find(item => item.id === providerPresetId(key));
  const host = hostOf(key.base_url || preset?.defaultBaseUrl);
  return [key.provider === 'comfyui' ? '' : key.access_key ? maskedKey(key.access_key) : '', host,
    key.billing_group ? `分组 ${key.billing_group}` : ''].filter(Boolean).join(' · ');
}

function SubscriptionSummary({ checking, alias, onSaved }: { checking: boolean; alias: string; onSaved: () => void }) {
  const [subscription, setSubscription] = useState<ChatGPTSubscriptionStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [message, setMessage] = useState('');
  async function refresh() {
    setRefreshing(true);
    try {
      const result = await refreshChatGPTModels(alias);
      setMessage(result.hint ?? `已刷新 ${result.count} 个文字模型`);
      if (!result.hint) onSaved();
    } catch (error) {
      setMessage(errorText(error));
    } finally {
      setRefreshing(false);
    }
  }
  useEffect(() => {
    if (checking) return;
    let active = true;
    void getChatGPTSubscription().then(next => { if (active) { setSubscription(next); setError(null); } })
      .catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [checking]);
  return <div className="space-y-0.5">
    <div className="truncate">
      {error ? <span className="text-destructive">{error}</span>
        : !subscription ? <span>加载中…</span>
        : !subscription.available ? <span>请先在 Codex 里用 ChatGPT 登录</span>
        : <span className="text-foreground">{[subscription.email, subscription.plan].filter(Boolean).join(' · ') || '已登录'}</span>}
    </div>
    <Button variant="outline" size="sm" type="button" disabled={refreshing} onClick={refresh}>刷新模型</Button>
    {message && <span role="status" className="ml-2 text-xs">{message}</span>}
    <p className="text-xs text-muted-foreground">读取本机 Codex 登录，换号请在 Codex 重新登录后重新检测。</p>
  </div>;
}

/** onDone：保存并检测通过后收起；onCancel：用户取消（之后不再自动展开）。 */
type FieldsProps = Props & { onDone: () => void; onCancel: () => void };

/** 底部操作：「保存」只在有改动时出现（详情页唯一的 primary 按钮），「取消」收起并放弃改动。 */
function Actions({ dirty, saving, blocked, onSave, onCancel }: {
  dirty: boolean; saving: boolean; blocked: string | null; onSave: () => void; onCancel: () => void;
}) {
  return <div className="flex items-center justify-end gap-2 pt-1">
    {dirty && blocked && <span className="text-xs text-muted-foreground">{blocked}</span>}
    <Button variant="ghost" size="sm" type="button" disabled={saving} onClick={onCancel}>取消</Button>
    {dirty && <Button size="sm" type="button" disabled={saving || Boolean(blocked)} onClick={onSave}>
      <SwapLabel active={saving} on="保存中…" off="保存" />
    </Button>}
  </div>;
}

const fieldGrid = 'grid grid-cols-1 items-start gap-x-4 gap-y-3 sm:grid-cols-[104px_minmax(0,1fr)]';
const fieldLabel = 'pt-2 text-xs text-muted-foreground';

/** 填密钥的供应商：密钥（自定义的请求地址与对话接口在上），「高级」里放请求地址与计费分组。 */
function KeyedFields({ provider: key, onSaved, onHealth, onPreview, onDone, onCancel }: FieldsProps) {
  const preset = PROVIDER_PRESETS.find(item => item.id === providerPresetId(key)) ?? PROVIDER_PRESETS[0];
  const custom = key.provider === 'custom' && preset.id === 'custom';
  const initialBaseUrl = key.base_url ?? preset.defaultBaseUrl ?? '';
  const [baseUrl, setBaseUrl] = useState(initialBaseUrl);
  const [accessKey, setAccessKey] = useState(key.access_key ?? '');
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [revealing, setRevealing] = useState(false);
  const [billingGroup, setBillingGroup] = useState(key.billing_group ?? '');
  const [homepage, setHomepage] = useState(key.homepage_url ?? '');
  const [textProtocol, setTextProtocol] = useState<string | null>(key.text_protocol ?? null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<FormIssue | null>(null);

  const effective = (value: string) => value.trim() || preset.defaultBaseUrl || '';
  // 这次填的密钥：不含掩码回显与「显示密钥」取回的原值。
  const keyEdited = Boolean(accessKey.trim()) && accessKey !== key.access_key && accessKey !== revealedKey;
  // 没重填密钥时，存储的密钥只能用在它原来的站点；换了站点要重填。
  const storedKeyUsable = siteOf(effective(baseUrl)) === siteOf(effective(initialBaseUrl));
  const localOllama = preset.id === 'ollama' && isLocalNetworkUrl(baseUrl);
  const keyMissing = !localOllama && !accessKey.trim() && !storedKeyUsable;
  const baseUrlInvalid = Boolean(baseUrl.trim()) && !isHttpUrl(baseUrl.trim());
  const changeBaseUrl = (next: string) => {
    if (accessKey && siteOf(effective(next)) !== siteOf(effective(baseUrl))) {
      setAccessKey('');
      setShowKey(false);
    }
    setBaseUrl(next);
  };
  const toggleShowKey = async () => {
    // 首次「显示」先向后端取真实密钥（前端只持有掩码）。
    if (!showKey && accessKey === key.access_key) {
      setRevealing(true);
      try {
        const { access_key } = await revealKey(key.alias);
        setAccessKey(access_key);
        setRevealedKey(access_key);
        setShowKey(true);
      } catch (e) { setError(toIssue(e)); }
      finally { setRevealing(false); }
      return;
    }
    setShowKey(value => !value);
  };

  const patch: Partial<KeyCreatePayload> = {};
  if (baseUrl.trim() !== initialBaseUrl.trim()) patch.base_url = baseUrl.trim() || null;
  if (billingGroup.trim() !== (key.billing_group ?? '')) patch.billing_group = billingGroup.trim() || null;
  if (custom && homepage.trim() !== (key.homepage_url ?? '')) patch.homepage_url = homepage.trim() || null;
  if (localOllama && !storedKeyUsable) patch.access_key = '';
  else if (keyEdited) patch.access_key = accessKey.trim();
  if (textProtocol !== (key.text_protocol ?? null)) patch.text_protocol = textProtocol;
  const dirty = Object.keys(patch).length > 0;
  const blocked = custom && !baseUrl.trim() ? '填写请求地址'
    : baseUrlInvalid ? '请求地址要以 http:// 或 https:// 开头'
    : keyMissing ? '填写密钥' : null;

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await patchKey(key.alias, patch);
      window.dispatchEvent(new Event(KEYS_CHANGED_EVENT));
    } catch (e) {
      setError(toIssue(e));
      setSaving(false);
      return;
    }
    // 保存后自动测一次已保存的连接，结果写健康记录（SPEC B2）。
    // 未支持生成的预置只走免费探针，探不出结果（unknown）不写健康记录。
    let failure: FormIssue | null = null;
    const unsupported = await probeUnsupported({ alias: key.alias, provider: key.provider, base_url: effective(baseUrl) });
    if (unsupported === undefined) {
      const result = await testProviderConnection({ alias: key.alias, provider: key.provider,
        baseUrl: effective(baseUrl), textProtocol });
      reportConnectionResult(key.alias, result);
      onHealth({ at: new Date().toISOString(), ok: result.ok, source: 'test', error: result.ok ? null : result.message });
      if (result.ok && result.preview) onPreview(result.preview);
      if (!result.ok) failure = { message: result.message, raw: result.raw, code: null };
    } else if (unsupported) {
      onHealth(unsupported);
      if (!unsupported.ok) failure = { message: unsupported.error ?? '密钥无效', raw: null, code: null };
    }
    setSaving(false);
    onSaved();
    // 检测失败不收起：已经保存了，错误留在表单下方，改完再保存。
    if (failure) setError({ ...failure, message: `已保存，检测未通过：${failure.message}` });
    else onDone();
  };

  const baseUrlField = <div className="space-y-1">
    <Input id="connection-base-url" value={baseUrl} aria-invalid={baseUrlInvalid || undefined}
      placeholder={custom ? 'https://api.example.com/v1' : undefined}
      onChange={event => changeBaseUrl(event.target.value)} className="font-mono" />
    <Collapse open={baseUrlInvalid}><p className="text-xs text-destructive">要以 http:// 或 https:// 开头</p></Collapse>
  </div>;
  const autoText = custom ? autoInterfaceText(null, key.models) : '';
  return <div className="space-y-4">
    <div className={fieldGrid}>
      {(custom || localOllama) && <>
        <Label htmlFor="connection-base-url" className={fieldLabel}>请求地址</Label>
        {baseUrlField}
      </>}
      {!localOllama && <><Label htmlFor="connection-key" className={fieldLabel}>密钥</Label>
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <SecretInput id="connection-key" revealed={showKey} value={accessKey} placeholder="留空则保留原密钥"
            onChange={event => setAccessKey(event.target.value)} className="pr-10 font-mono" />
          <Button variant="ghost" size="icon" type="button" aria-label={showKey ? '隐藏密钥' : '显示密钥'} disabled={revealing} onClick={() => { void toggleShowKey(); }}
            className="absolute inset-y-0 right-0 h-full w-10 text-muted-foreground">
            <SwapIcon swapKey={showKey}>{showKey ? <HideIcon /> : <ShowIcon />}</SwapIcon>
          </Button>
        </div>
        {(key.api_key_url || preset.apiKeyUrl) && <a href={key.api_key_url || preset.apiKeyUrl} target="_blank" rel="noreferrer"
          className="whitespace-nowrap text-xs text-primary">获取密钥 ↗</a>}
      </div></>}
      {custom && <>
        <Label htmlFor="connection-text-protocol" className={fieldLabel}>对话接口</Label>
        <div className="flex items-center gap-2">
          <Select value={textProtocol ?? AUTO_INTERFACE} onValueChange={value => setTextProtocol(value === AUTO_INTERFACE ? null : value)}>
            <SelectTrigger id="connection-text-protocol" className="w-56"><SelectValue>{!textProtocol && autoText ? `自动 · ${autoText}` : undefined}</SelectValue></SelectTrigger>
            <SelectContent>{INTERFACE_OPTIONS.map(([value, label]) => <SelectItem key={value} value={value}>{label}</SelectItem>)}</SelectContent>
          </Select>
          <Hint label={INTERFACE_HELP}><span tabIndex={0} aria-label="对话接口说明" className="text-muted-foreground"><HelpIcon size="sm" /></span></Hint>
        </div>
      </>}
    </div>
    {!localOllama && <Disclosure summary="高级" className="border-t border-border pt-3">
      <div className={`mt-3 ${fieldGrid}`}>
        {!custom && <>
          <Label htmlFor="connection-base-url" className={fieldLabel}>请求地址</Label>
          {baseUrlField}
        </>}
        <Label htmlFor="connection-billing-group" className={fieldLabel}>计费分组（可选）</Label>
        <Input id="connection-billing-group" value={billingGroup} placeholder="default" onChange={event => setBillingGroup(event.target.value)} />
        {custom && <>
          <Label htmlFor="connection-homepage" className={fieldLabel}>官网链接</Label>
          <Input id="connection-homepage" value={homepage} onChange={event => setHomepage(event.target.value)} />
        </>}
      </div>
    </Disclosure>}
    <Collapse open={Boolean(error)}><IssueText issue={error} /></Collapse>
    <Actions dirty={dirty} saving={saving} blocked={blocked} onSave={() => { void save(); }} onCancel={onCancel} />
  </div>;
}

/** 团队网关：地址 + 网关密钥；保存时先连一次网关，模型以网关给的为准。 */
function GatewayFields({ provider: key, onSaved, onHealth, onDone, onCancel }: FieldsProps) {
  const [baseUrl, setBaseUrl] = useState(key.base_url ?? '');
  const [accessKey, setAccessKey] = useState(key.access_key ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<FormIssue | null>(null);
  const keyEdited = Boolean(accessKey.trim()) && accessKey !== key.access_key;
  const sameSite = siteOf(baseUrl) === siteOf(key.base_url ?? '');
  const dirty = baseUrl.trim() !== (key.base_url ?? '').trim() || keyEdited;
  const blocked = !baseUrl.trim() ? '填写团队网关地址' : !accessKey.trim() || (!keyEdited && !sameSite) ? '填写网关密钥' : null;
  /** 在任一框里粘贴主机给的邀请（地址 + 密钥一段文字）：拆进两个字段。 */
  const pasteInvite = (event: ReactClipboardEvent) => {
    const invite = parseGatewayInvite(event.clipboardData.getData('text'));
    if (!invite) return;
    event.preventDefault();
    setBaseUrl(invite.baseUrl);
    setAccessKey(invite.token);
  };
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const result = await checkGateway({ base_url: baseUrl.trim(), ...(keyEdited ? { access_key: accessKey.trim() } : {}), alias: key.alias });
      if (result.models.length === 0) throw new Error('这把密钥当前没有可用模型');
      await patchKey(key.alias, { base_url: baseUrl.trim(), ...(keyEdited ? { access_key: accessKey.trim() } : {}), models: result.models });
      window.dispatchEvent(new Event(KEYS_CHANGED_EVENT));
      void reportKeyHealth(key.alias, { ok: true, error: null }).catch(() => undefined);
      onHealth({ at: new Date().toISOString(), ok: true, source: 'test', error: null });
      onSaved();
      onDone();
    } catch (e) {
      setError(toIssue(e));
    } finally {
      setSaving(false);
    }
  };
  return <div className="space-y-4">
    <div className={fieldGrid}>
      <Label htmlFor="connection-gateway-url" className={fieldLabel}>团队网关地址</Label>
      <Input id="connection-gateway-url" value={baseUrl} onPaste={pasteInvite} onChange={event => setBaseUrl(event.target.value)}
        className="font-mono" placeholder="http://192.168.1.20:5180" />
      <Label htmlFor="connection-gateway-key" className={fieldLabel}>网关密钥</Label>
      <SecretInput id="connection-gateway-key" revealed={false} value={accessKey} onPaste={pasteInvite}
        onChange={event => setAccessKey(event.target.value)} className="font-mono" placeholder="留空则保留原密钥" />
    </div>
    <Collapse open={Boolean(error)}><IssueText issue={error} /></Collapse>
    <Actions dirty={dirty} saving={saving} blocked={blocked} onSave={() => { void save(); }} onCancel={onCancel} />
  </div>;
}

/** ComfyUI：只有地址；保存后自动检测一次。 */
function ComfyFields({ provider: key, onSaved, onHealth, onDone, onCancel }: FieldsProps) {
  const [baseUrl, setBaseUrl] = useState(key.base_url ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<FormIssue | null>(null);
  const dirty = baseUrl.trim() !== (key.base_url ?? '').trim();
  const blocked = !baseUrl.trim() ? '填写 ComfyUI 地址' : !isHttpUrl(baseUrl.trim()) ? '请求地址要以 http:// 或 https:// 开头' : null;
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await patchKey(key.alias, { base_url: baseUrl.trim() });
      window.dispatchEvent(new Event(KEYS_CHANGED_EVENT));
    } catch (e) {
      setError(toIssue(e));
      setSaving(false);
      return;
    }
    // 用这次保存的新地址检测（父组件的「重新检测」还拿着旧地址）；实时状态随新地址自动重测。
    const result = await testProviderConnection({ provider: 'comfyui', baseUrl: baseUrl.trim() });
    reportConnectionResult(key.alias, result);
    onHealth({ at: new Date().toISOString(), ok: result.ok, source: 'test', error: result.ok ? null : result.message });
    setSaving(false);
    onSaved();
    if (result.ok) onDone();
    else setError({ message: `已保存，检测未通过：${result.message}`, raw: result.raw, code: null });
  };
  return <div className="space-y-4">
    <div className={fieldGrid}>
      <Label htmlFor="connection-comfy-url" className={fieldLabel}>ComfyUI 地址</Label>
      <Input id="connection-comfy-url" value={baseUrl} onChange={event => setBaseUrl(event.target.value)} className="font-mono" />
    </div>
    <Collapse open={Boolean(error)}><IssueText issue={error} /></Collapse>
    <Actions dirty={dirty} saving={saving} blocked={blocked} onSave={() => { void save(); }} onCancel={onCancel} />
  </div>;
}
