import { useEffect, useRef, useState } from 'react';
import { deleteVolcengineBilling, saveVolcengineBilling, type KeyView } from '@/api/keys';
import { getJimengKeyStatus, type JimengKeyStatus } from '@/api/toolKeys';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { HideIcon, ShowIcon } from '@/components/ui/icons';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useRetained, useRetainedSession } from '@/components/ui/retained';
import { SecretInput } from '@/components/ui/secret-input';
import { SwapIcon } from '@/components/ui/swap-icon';
import { SwapLabel } from '@/components/ui/swap-label';
import { KEYS_CHANGED_EVENT } from '@/lib/announcements';
import { errorText } from '@/lib/errorText';

const IAM_KEY_URL = 'https://console.volcengine.com/iam/keymanage';

/** 火山引擎费用中心只读 IAM 密钥绑定行：绑定后通过 QueryBalanceAcct 显示账户余额。 */
export function VolcengineAccountRow({
  provider,
  onSaved,
}: {
  provider: KeyView;
  onSaved: () => void;
}) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [confirmUnbind, setConfirmUnbind] = useState(false);
  const [busy, setBusy] = useState(false);
  const [rowError, setRowError] = useState('');
  const [jimengStatus, setJimengStatus] = useState<JimengKeyStatus | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  useEffect(() => {
    if (!dialogOpen) return;
    void getJimengKeyStatus().then(next => { if (alive.current) setJimengStatus(next); }).catch(() => undefined);
  }, [dialogOpen]);

  const hint = provider.billing_access_key_hint ?? null;
  const session = useRetainedSession(dialogOpen ? true : null);

  async function unbind() {
    setConfirmUnbind(false);
    setBusy(true);
    setRowError('');
    try {
      await deleteVolcengineBilling(provider.alias);
      if (!alive.current) return;
      window.dispatchEvent(new Event(KEYS_CHANGED_EVENT));
      onSaved();
    } catch (e) {
      if (alive.current) setRowError(errorText(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-3 border-t border-border px-4 py-3 text-sm">
      <span className="flex-1">火山账号</span>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        {rowError ? (
          <span className="text-destructive">{rowError}</span>
        ) : hint ? (
          <span className="font-mono text-muted-foreground">{hint}</span>
        ) : (
          <span className="text-muted-foreground">未绑定</span>
        )}
      </div>
      {hint ? (
        <div className="flex items-center gap-1">
          <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={() => { setRowError(''); setDialogOpen(true); }}>
            更换
          </Button>
          <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={() => setConfirmUnbind(true)}>
            解绑
          </Button>
        </div>
      ) : (
        <Button size="sm" variant="outline" type="button" disabled={busy} onClick={() => { setRowError(''); setDialogOpen(true); }}>
          绑定查余额
        </Button>
      )}

      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="max-w-md" aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>火山余额密钥</DialogTitle>
            <div className="flex flex-wrap items-center gap-3 text-xs">
              <a href={IAM_KEY_URL} target="_blank" rel="noreferrer" className="text-primary">获取 IAM 密钥 ↗</a>
              <span className="text-muted-foreground">需 billing:QueryBalanceAcct 只读权限</span>
            </div>
          </DialogHeader>
          <VolcengineBillingForm
            key={session?.session ?? 0}
            alias={provider.alias}
            jimengHint={jimengStatus?.configured ? (jimengStatus.access_key_id_hint ?? '已配置') : null}
            onSaved={() => {
              setDialogOpen(false);
              window.dispatchEvent(new Event(KEYS_CHANGED_EVENT));
              onSaved();
            }}
          />
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmUnbind}
        variant="destructive"
        title="解绑火山余额密钥？"
        message="解绑后不再显示账户余额，方舟 API 密钥与模型列表不受影响。"
        confirmText="解绑"
        onCancel={() => setConfirmUnbind(false)}
        onConfirm={() => { void unbind(); }}
      />
    </div>
  );
}

function VolcengineBillingForm({
  alias,
  jimengHint,
  onSaved,
}: {
  alias: string;
  jimengHint: string | null;
  onSaved: () => void;
}) {
  const [accessKeyId, setAccessKeyId] = useState('');
  const [secret, setSecret] = useState('');
  const [revealed, setRevealed] = useState(false);
  const [error, setError] = useState('');
  const shownError = useRetained(error || null);
  const [saving, setSaving] = useState<'form' | 'reuse' | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (saving) return;
    setSaving('form');
    setError('');
    try {
      await saveVolcengineBilling(alias, { access_key_id: accessKeyId.trim(), secret_access_key: secret.trim() });
      onSaved();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setSaving(null);
    }
  }

  async function reuseJimeng() {
    if (saving) return;
    setSaving('reuse');
    setError('');
    try {
      await saveVolcengineBilling(alias, { reuse_jimeng: true });
      onSaved();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setSaving(null);
    }
  }

  return (
    <form autoComplete="off" onSubmit={submit} className="grid gap-4">
      {jimengHint && (
        <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
          <span className="min-w-0 truncate text-muted-foreground">
            本机即梦超清密钥（<span className="font-mono">{jimengHint}</span>）
          </span>
          <Button size="sm" variant="outline" type="button" disabled={Boolean(saving)} onClick={() => { void reuseJimeng(); }}>
            <SwapLabel active={saving === 'reuse'} on="验证中…" off="直接复用" />
          </Button>
        </div>
      )}
      <div className="grid gap-2">
        <Label htmlFor="volc-billing-ak">Access Key ID</Label>
        <Input
          id="volc-billing-ak"
          className="font-mono"
          value={accessKeyId}
          maxLength={200}
          disabled={Boolean(saving)}
          onChange={event => setAccessKeyId(event.target.value)}
        />
      </div>
      <div className="grid gap-2">
        <Label htmlFor="volc-billing-sk">Secret Access Key</Label>
        <div className="relative">
          <SecretInput
            id="volc-billing-sk"
            className="pr-10 font-mono"
            revealed={revealed}
            value={secret}
            maxLength={400}
            disabled={Boolean(saving)}
            onChange={event => setSecret(event.target.value)}
          />
          <Button
            variant="ghost"
            size="icon"
            type="button"
            aria-label={revealed ? '隐藏密钥' : '显示密钥'}
            onClick={() => setRevealed(!revealed)}
            className="absolute right-0 top-0 text-muted-foreground hover:text-foreground"
          >
            <SwapIcon swapKey={revealed}>{revealed ? <HideIcon /> : <ShowIcon />}</SwapIcon>
          </Button>
        </div>
      </div>
      <Collapse open={Boolean(error)}><p role="alert" className="text-sm text-destructive">{shownError}</p></Collapse>
      <DialogFooter>
        <Button type="submit" disabled={Boolean(saving) || !accessKeyId.trim() || !secret.trim()}>
          <SwapLabel active={saving === 'form'} on="验证中…" off="验证并绑定" />
        </Button>
      </DialogFooter>
    </form>
  );
}
