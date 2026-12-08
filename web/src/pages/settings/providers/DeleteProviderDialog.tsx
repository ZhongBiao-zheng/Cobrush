import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { SwapLabel } from '@/components/ui/swap-label';
import { useRetained } from '@/components/ui/retained';
import { keyName } from '@/lib/providerLabels';

interface Target { alias: string; provider?: string; display_name?: string | null; enabled?: boolean }

/** 删除供应商确认：不可恢复，给更轻的「改为停用」（规格 2.1）。删除请求发出后锁住取消与改为停用。 */
export function DeleteProviderDialog<T extends Target>({ target, removing, onClose, onDelete, onDisable }: {
  target: T | null;
  removing: boolean;
  onClose: () => void;
  onDelete: (target: T) => void;
  onDisable: (target: T) => void;
}) {
  const shown = useRetained(target);
  if (!shown) return null;
  return <AlertDialog open={Boolean(target)} onOpenChange={next => { if (!next && !removing) onClose(); }}>
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>删除供应商「{keyName(shown)}」？</AlertDialogTitle>
        <AlertDialogDescription>{shown.provider === 'web_account' ? '删除后需要重新登录' : '删除后不能恢复，它的模型会从智能路由里移除。只是暂时不用可以改为停用。'}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel disabled={removing}>取消</AlertDialogCancel>
        {shown.enabled !== false && <Button variant="outline" type="button" disabled={removing}
          onClick={() => onDisable(shown)}>改为停用</Button>}
        <AlertDialogAction destructive disabled={removing} onClick={event => { event.preventDefault(); onDelete(shown); }}>
          <SwapLabel active={removing} on="删除中…" off="删除" />
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}
