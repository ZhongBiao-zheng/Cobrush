import { useState } from 'react';

import { deleteJimengKey } from '@/api/toolKeys';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { JimengKeyDialog } from '@/components/JimengKeyDialog';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { useRetained } from '@/components/ui/retained';
import { errorText } from '@/lib/errorText';
import { setJimengKeyStatus, useJimengKeyStatus } from '@/lib/jimengKey';

/** 只服务单项工具的密钥，不进供应商列表：目前只有即梦智能超清。 */
export function ToolKeysSection() {
  const status = useJimengKeyStatus();
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState('');
  const shownError = useRetained(error || null);
  const configured = Boolean(status?.configured);

  async function remove() {
    setRemoving(false);
    setError('');
    try {
      setJimengKeyStatus(await deleteJimengKey());
    } catch (reason) {
      setError(errorText(reason));
    }
  }

  return (
    <section aria-label="工具密钥" className="space-y-2 border-t border-border pt-6">
      <h2 className="text-sm font-medium text-foreground">工具密钥</h2>
      <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3">
        <div className="min-w-0">
          <p className="text-sm text-foreground">即梦 · 智能超清</p>
          <p className="truncate font-mono text-xs text-muted-foreground">
            {status === null ? '…' : configured ? status.access_key_id_hint : '未配置'}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {configured && <Button variant="ghost" size="sm" type="button" onClick={() => setRemoving(true)}>移除</Button>}
          <Button variant="outline" size="sm" type="button" disabled={status === null} onClick={() => setEditing(true)}>
            {configured ? '更换' : '配置'}
          </Button>
        </div>
      </div>
      <Collapse open={Boolean(error)}><p role="alert" className="text-sm text-destructive">{shownError}</p></Collapse>
      <JimengKeyDialog open={editing} onOpenChange={setEditing} />
      <ConfirmDialog
        open={removing}
        title="移除即梦密钥？"
        message="移除后画布无法使用智能超清，需重新填写才能恢复。"
        confirmText="移除"
        variant="destructive"
        onConfirm={() => void remove()}
        onCancel={() => setRemoving(false)}
      />
    </section>
  );
}
