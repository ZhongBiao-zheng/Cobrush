import { useEffect, useState } from 'react';

import { fetchRemoteAccess, updateRemoteAccess, type RemoteAccess } from '@/api/remoteAccess';
import { Button } from '@/components/ui/button';
import { SwapLabel } from '@/components/ui/swap-label';
import { Switch } from '@/components/ui/switch';
import { errorText } from '@/lib/errorText';
import { useCopyFeedback } from '@/lib/useCopyFeedback';

export function RemoteAccessRow() {
  const [state, setState] = useState<RemoteAccess | null>(null);
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copyState, copy] = useCopyFeedback();

  async function refresh() {
    setChecking(true);
    setError(null);
    try {
      setState(await fetchRemoteAccess());
    } catch (e) {
      setError(errorText(e));
    } finally {
      setChecking(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  async function toggle(next: boolean) {
    setSaving(true);
    setError(null);
    try {
      setState(await updateRemoteAccess(next));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  }

  const detected = state ? state.detected !== false : null;
  const unavailable = detected === false;
  const failed = error ?? (unavailable ? null : state?.error);
  const detail = failed
    ?? (unavailable ? 'Tailscale 未启动' : state?.url ?? '同一 Tailscale 网络里的设备可打开工坊');
  const checked = Boolean(state?.enabled && !unavailable);
  return <div className="flex items-center justify-between gap-3 px-4.5 py-3.5">
    <div className="min-w-0 space-y-1">
      <p className="text-sm">Tailscale</p>
      <p className={`truncate text-xs ${failed ? 'text-destructive' : 'text-muted-foreground'}`}>{detail}</p>
    </div>
    <div className="flex shrink-0 items-center gap-2">
      {state?.url && !unavailable && <Button variant="ghost" size="sm" type="button" onClick={() => copy(state.url!)}>
        <SwapLabel active={copyState === 'copied'} on="已复制" off="复制" />
      </Button>}
      {unavailable && <Button variant="ghost" size="sm" type="button" disabled={checking} onClick={() => void refresh()}>
        <SwapLabel active={checking} on="检测中…" off="重新检测" />
      </Button>}
      <Switch checked={checked} aria-label="Tailscale 远程访问" disabled={!state || unavailable || saving || checking}
        onCheckedChange={(next) => void toggle(next)} />
    </div>
  </div>;
}

/** 通用 → 远程访问：打开后同一 Tailscale 网络里的设备用 url 打开完整工坊。 */
export function RemoteAccessSection() {
  return <section id="remote" aria-labelledby="remote-title" className="scroll-mt-6 space-y-2">
    <h2 id="remote-title" className="px-1 text-xs font-normal text-muted-foreground">远程访问</h2>
    <div className="rounded-xl border border-border bg-card">
      <RemoteAccessRow />
    </div>
  </section>;
}
