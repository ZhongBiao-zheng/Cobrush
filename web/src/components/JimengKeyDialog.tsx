import { useState } from 'react';

import { saveJimengKey } from '@/api/toolKeys';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useRetained, useRetainedSession } from '@/components/ui/retained';
import { SecretInput } from '@/components/ui/secret-input';
import { SwapLabel } from '@/components/ui/swap-label';
import { setJimengKeyStatus } from '@/lib/jimengKey';
import { errorText } from '@/lib/errorText';

const KEY_CONSOLE_URL = 'https://console.volcengine.com/iam/keymanage';

/** 填写即梦 AI 的 Access Key ID 与 Secret Access Key（只用于智能超清）。设置页与画布浮层共用。 */
export function JimengKeyDialog({ open, onOpenChange, onSaved }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: () => void;
}) {
  const session = useRetainedSession(open ? true : null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>即梦密钥</DialogTitle>
          <DialogDescription>只用于画布智能超清。</DialogDescription>
        </DialogHeader>
        <JimengKeyForm key={session?.session ?? 0} onSaved={() => { onOpenChange(false); onSaved?.(); }} />
      </DialogContent>
    </Dialog>
  );
}

function JimengKeyForm({ onSaved }: { onSaved: () => void }) {
  const [accessKeyId, setAccessKeyId] = useState('');
  const [secret, setSecret] = useState('');
  const [error, setError] = useState('');
  const shownError = useRetained(error || null);
  const [saving, setSaving] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      setJimengKeyStatus(await saveJimengKey(accessKeyId.trim(), secret.trim()));
      onSaved();
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form autoComplete="off" onSubmit={submit} className="grid gap-4">
      <div className="grid gap-2">
        <Label htmlFor="jimeng-access-key-id">Access Key ID</Label>
        <Input id="jimeng-access-key-id" className="font-mono" value={accessKeyId} maxLength={200}
          onChange={event => setAccessKeyId(event.target.value)} />
      </div>
      <div className="grid gap-2">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor="jimeng-secret-access-key">Secret Access Key</Label>
          <a href={KEY_CONSOLE_URL} target="_blank" rel="noreferrer" className="text-xs text-primary">获取密钥 ↗</a>
        </div>
        <SecretInput id="jimeng-secret-access-key" className="font-mono" value={secret} maxLength={400}
          onChange={event => setSecret(event.target.value)} />
      </div>
      <Collapse open={Boolean(error)}><p role="alert" className="text-sm text-destructive">{shownError}</p></Collapse>
      <DialogFooter>
        <Button type="submit" disabled={saving || !accessKeyId.trim() || !secret.trim()}>
          <SwapLabel active={saving} on="保存中…" off="保存" />
        </Button>
      </DialogFooter>
    </form>
  );
}
