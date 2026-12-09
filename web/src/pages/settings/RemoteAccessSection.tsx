import { useEffect, useState } from 'react';

import { fetchRemoteAccess, updateRemoteAccess, type RemoteAccess } from '@/api/remoteAccess';
import { Button } from '@/components/ui/button';
import { SwapLabel } from '@/components/ui/swap-label';
import { Switch } from '@/components/ui/switch';
import { errorText } from '@/lib/errorText';
import { useCopyFeedback } from '@/lib/useCopyFeedback';

export function RemoteAccessRow() {
  const [state, setState] = useState<RemoteAccess | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copyState, copy] = useCopyFeedback();

  useEffect(() => {
    fetchRemoteAccess().then(setState).catch((e) => setError(errorText(e)));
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

  const failed = error ?? state?.error;
  const detail = failed ?? state?.url ?? '同一 Tailscale 网络里的设备可打开工坊';
  return <div className="flex items-center justify-between gap-3 px-4.5 py-3.5">
    <div className="min-w-0 space-y-1">
      <p className="text-sm">Tailscale</p>
      <p className={`truncate text-xs ${failed ? 'text-destructive' : 'text-muted-foreground'}`}>{detail}</p>
    </div>
    <div className="flex shrink-0 items-center gap-2">
      {state?.url && <Button variant="ghost" size="sm" type="button" onClick={() => copy(state.url!)}>
        <SwapLabel active={copyState === 'copied'} on="已复制" off="复制" />
      </Button>}
      <Switch checked={state?.enabled ?? false} aria-label="Tailscale 远程访问" disabled={!state || saving}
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
