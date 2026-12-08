import { useEffect, useRef, useState, type FormEvent } from 'react';
import { getChatGPTSubscription, previewModels } from '@/api/keys';
import { ProviderBrandIcon } from '@/components/ProviderBrandIcon';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { HideIcon, ShowIcon } from '@/components/ui/icons';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useRetained } from '@/components/ui/retained';
import { SecretInput } from '@/components/ui/secret-input';
import { SwapIcon } from '@/components/ui/swap-icon';
import { SwapLabel } from '@/components/ui/swap-label';
import { isLocalNetworkUrl } from '@/lib/localNetwork';
import { errorText } from '@/lib/errorText';
import { isHttpUrl, testProviderConnection } from '@/lib/providerConnectionTest';
import { IssueText } from '../KeyForm';
import { toIssue, type FormIssue } from '../keyFormNaming';
import type { ProviderPreset } from '../providerPresets';
import { AddWebAccount } from './WebAccounts';
import { RunningHubConnection } from './RunningHub';
import { verifyAndCreate, VerifyError } from './addProvider';

const fieldGrid = 'grid grid-cols-1 items-start gap-x-4 gap-y-3 sm:grid-cols-[72px_minmax(0,1fr)]';
const fieldLabel = 'pt-2 text-xs text-muted-foreground';

interface Props {
  preset: ProviderPreset;
  /** 已有供应商的 alias 与显示名。 */
  taken: ReadonlySet<string>;
  onBack: () => void;
  onCreated: (alias: string) => void;
}

/** 添加弹窗里选中卡片后的精简表单（SPEC C1）：只有必填项，「验证并添加」通过才保存。 */
export function AddProviderForm(props: Props) {
  return props.preset.value === 'web_account' ? <AddWebAccount {...props} /> : <KeyProviderForm {...props} />;
}

function KeyProviderForm({ preset, taken, onBack, onCreated }: Props) {
  const custom = preset.id === 'custom';
  const subscription = preset.value === 'chatgpt';
  const workbuddy = preset.id === 'workbuddy-key';
  const comfy = preset.value === 'comfyui';
  const [baseUrl, setBaseUrl] = useState(preset.defaultBaseUrl ?? '');
  const [accessKey, setAccessKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState<FormIssue | null>(null);
  const shownError = useRetained(error);
  const [note, setNote] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [testing, setTesting] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const loadSubscription = async () => {
    setRefreshing(true);
    try {
      const status = await getChatGPTSubscription();
      if (alive.current) {
        setNote(status.available ? [status.email, status.plan].filter(Boolean).join(' · ') || '已登录' : '请先在 Codex 里用 ChatGPT 登录');
      }
    } catch (e) {
      if (alive.current) setNote(errorText(e));
    } finally {
      if (alive.current) setRefreshing(false);
    }
  };

  // 订阅型显示登录状态；本机型打开就探测一次默认地址。
  useEffect(() => {
    if (subscription) void loadSubscription();
    if (comfy && isHttpUrl(baseUrl)) {
      void testProviderConnection({ provider: 'comfyui', baseUrl }).then(result => { if (alive.current) setNote(result.message); });
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- 打开时探测一次

  const needsUrl = !subscription && !workbuddy;
  const needsKey = !subscription && !comfy && !(preset.id === 'ollama' && isLocalNetworkUrl(baseUrl));
  const ready = (!needsUrl || baseUrl.trim()) && (!needsKey || accessKey.trim());

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || verifying || testing) return;
    setVerifying(true);
    setError(null);
    try {
      const alias = await verifyAndCreate({ preset, baseUrl, accessKey: needsKey ? accessKey : '', taken });
      onCreated(alias);
    } catch (e) {
      if (alive.current) {
        setError(e instanceof VerifyError ? e.issue : toIssue(e));
        if (subscription) void loadSubscription();
      }
    } finally {
      if (alive.current) setVerifying(false);
    }
  };

  if (preset.id === 'runninghub' || preset.id === 'runninghub-cn') {
    return <RunningHubConnection domestic={preset.id === 'runninghub-cn'} onBack={onBack} onCreated={onCreated} />;
  }
  const testWorkBuddy = async () => {
    setTesting(true);
    setNote(null);
    setError(null);
    try {
      const preview = await previewModels({ provider: 'workbuddy', access_key: accessKey.trim() });
      if (alive.current) setNote(`已找到 ${preview.total} 个模型`);
    } catch (error) {
      if (alive.current) setError(toIssue(error));
    } finally {
      if (alive.current) setTesting(false);
    }
  };
  const label = custom ? '其他中转' : preset.label;
  const urlField = <>
    <Label htmlFor="add-provider-url" className={fieldLabel}>请求地址</Label>
    <Input id="add-provider-url" value={baseUrl} autoFocus={custom || comfy} placeholder={custom ? 'https://api.example.com/v1' : undefined}
      onChange={event => setBaseUrl(event.target.value)} className="font-mono" />
  </>;

  return <form aria-label={`添加 ${label}`} autoComplete="off" onSubmit={event => { void submit(event); }} className="space-y-5">
    <div className="flex items-center gap-2.5">
      <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-md bg-secondary/60">
        <ProviderBrandIcon size="md" provider={{ provider: preset.value, base_url: baseUrl || preset.defaultBaseUrl, alias: label }} />
      </span>
      <span className="truncate text-sm font-medium text-foreground">{label}</span>
    </div>

    {(needsUrl || needsKey) && <div className={fieldGrid}>
      {(custom || comfy) && urlField}
      {needsKey && <>
        <Label htmlFor="add-provider-key" className={fieldLabel}>{workbuddy ? 'Key / Token' : '密钥'}</Label>
        <div className="relative">
          <SecretInput id="add-provider-key" revealed={showKey} value={accessKey} autoFocus={!custom}
            disabled={testing || verifying} onChange={event => { setAccessKey(event.target.value); if (workbuddy) { setNote(null); setError(null); } }} className="pr-10 font-mono" />
          <Button variant="ghost" size="icon" type="button" aria-label={showKey ? '隐藏密钥' : '显示密钥'} onClick={() => setShowKey(value => !value)}
            className="absolute inset-y-0 right-0 h-full w-10 text-muted-foreground">
            <SwapIcon swapKey={showKey}>{showKey ? <HideIcon /> : <ShowIcon />}</SwapIcon>
          </Button>
        </div>
      </>}
      {needsUrl && !custom && !comfy && urlField}
    </div>}

    {subscription ? (
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm text-foreground">{note ?? '加载中…'}</p>
          <Button variant="ghost" size="sm" type="button" disabled={refreshing || verifying} onClick={() => { setError(null); void loadSubscription(); }}>
            <SwapLabel active={refreshing} on="刷新中…" off="刷新" />
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">读取本机 Codex 登录，换号请在 Codex 重新登录后刷新。</p>
      </div>
    ) : note ? <p role="status" className="text-xs text-muted-foreground">{note}</p> : null}
    <Collapse open={Boolean(error)}><IssueText issue={shownError} /></Collapse>

    <div className="flex items-center justify-end gap-2">
      <Button variant="ghost" type="button" onClick={onBack} disabled={verifying || testing}>返回</Button>
      {workbuddy && <Button variant="outline" type="button" disabled={!ready || verifying || testing} onClick={() => { void testWorkBuddy(); }}>
        <SwapLabel active={testing} on="检测中…" off="测试连接" />
      </Button>}
      <Button type="submit" disabled={!ready || verifying || testing}>
        <SwapLabel active={verifying} on="验证中…" off="验证并添加" />
      </Button>
    </div>
  </form>;
}
