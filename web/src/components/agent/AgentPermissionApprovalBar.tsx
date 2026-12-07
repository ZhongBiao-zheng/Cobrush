import { useEffect, useState } from 'react';
import {
  approveAgentPermission,
  denyAgentPermission,
  fetchAgentPermissions,
  permissionAccessLabel,
  type PendingPermission,
} from '@/api/agentPermissions';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmModeIcon } from '@/components/ui/icons';
import { errorText } from '@/lib/errorText';
import { notify } from '@/lib/notify';

const ACTIVE_POLL_MS = 4000;

export function AgentPermissionApprovalBar({
  active = false,
  refreshTrigger,
}: {
  active?: boolean;
  refreshTrigger?: string | number;
}) {
  const [pending, setPending] = useState<PendingPermission[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    const load = () => {
      void fetchAgentPermissions()
        .then(state => {
          if (mounted && Array.isArray(state?.pending)) {
            setPending(state.pending);
          }
        })
        .catch(() => {});
    };
    load();
    if (!active) return () => { mounted = false; };
    const timer = window.setInterval(load, ACTIVE_POLL_MS);
    return () => {
      mounted = false;
      window.clearInterval(timer);
    };
  }, [active, refreshTrigger]);

  async function decide(id: string, decision: 'approve' | 'deny') {
    setBusyId(id);
    try {
      const next = decision === 'approve'
        ? await approveAgentPermission(id)
        : await denyAgentPermission(id);
      setPending(next.pending);
      notify.info(decision === 'approve' ? '已批准该权限申请' : '已拒绝该权限申请');
    } catch (cause) {
      notify.error(errorText(cause));
    } finally {
      setBusyId(null);
    }
  }

  if (pending.length === 0) return null;

  return (
    <section
      aria-label="外部权限审批"
      className="mx-3 mb-2 space-y-2 rounded-lg border border-border bg-card p-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-medium">
          <ConfirmModeIcon size="sm" className="text-primary" />
          待确认权限（{pending.length}）
        </span>
        <span className="text-xs text-muted-foreground">口头同意无效，需手动确认</span>
      </div>
      <div className="space-y-2">
        {pending.map(item => (
          <div
            key={item.id}
            className="space-y-1.5 rounded-md border border-border bg-muted/40 p-2"
          >
            <div className="flex items-center gap-1.5">
              <Badge variant="secondary">{permissionAccessLabel(item.kind, item.access)}</Badge>
              <span className="min-w-0 flex-1 break-all font-mono text-xs">{item.target}</span>
            </div>
            {item.reason && <p className="text-xs text-muted-foreground">{item.reason}</p>}
            <div className="flex items-center justify-end gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7"
                disabled={busyId === item.id}
                onClick={() => void decide(item.id, 'deny')}
              >
                拒绝
              </Button>
              <Button
                type="button"
                size="sm"
                className="h-7"
                disabled={busyId === item.id}
                onClick={() => void decide(item.id, 'approve')}
              >
                批准
              </Button>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
