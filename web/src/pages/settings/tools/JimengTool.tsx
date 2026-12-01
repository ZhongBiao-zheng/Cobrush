import { useState } from 'react';

import { deleteJimengKey } from '@/api/toolKeys';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { JimengKeyDialog } from '@/components/JimengKeyDialog';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { UpscaleIcon } from '@/components/ui/icons';
import { useRetained } from '@/components/ui/retained';
import { errorText } from '@/lib/errorText';
import { setJimengKeyStatus, useJimengKeyStatus } from '@/lib/jimengKey';
import { ToolRow } from './ToolRow';

/** 即梦智能超清：只有 AK/SK；分辨率与细节程度在画布浮层里每次选。 */
export function JimengTool() {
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

  return <ToolRow icon={UpscaleIcon} name="即梦智能超清" description="放大画布图片到 4K / 8K（图片工具条）"
    status={status === null ? '…' : configured ? <span className="font-mono">{status.access_key_id_hint}</span> : '未配置'}
    actions={<>
      {configured && <Button variant="ghost" size="sm" type="button" onClick={() => setRemoving(true)}>移除</Button>}
      <Button variant="outline" size="sm" type="button" disabled={status === null} onClick={() => setEditing(true)}>
        {configured ? '更换' : '配置'}
      </Button>
    </>}>
    <Collapse open={Boolean(error)}><p role="alert" className="text-sm text-destructive">{shownError}</p></Collapse>
    <JimengKeyDialog open={editing} onOpenChange={setEditing} />
    <ConfirmDialog
      open={removing}
      title="移除即梦密钥？"
      message="移除后画布无法使用智能超清。"
      confirmText="移除"
      variant="destructive"
      onConfirm={() => void remove()}
      onCancel={() => setRemoving(false)}
    />
  </ToolRow>;
}
