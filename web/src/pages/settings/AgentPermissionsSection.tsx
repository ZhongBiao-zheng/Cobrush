import { useEffect, useState } from 'react';
import {
  approveAgentPermission,
  denyAgentPermission,
  fetchAgentPermissions,
  permissionAccessLabel,
  revokeAgentPermission,
  type AgentPermissionsState,
} from '@/api/agentPermissions';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmModeIcon, DeleteIcon } from '@/components/ui/icons';
import { errorText } from '@/lib/errorText';
import { notify } from '@/lib/notify';
import { formatBeijingTime } from '@/lib/time';

const POLL_MS = 5000;

export function AgentPermissionsSection() {
  const [state, setState] = useState<AgentPermissionsState | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const load = () =>
      fetchAgentPermissions().then(next => {
        if (active) {
          setState(next);
          setError(null);
        }
      });
    load().catch(cause => {
      if (active) setError(errorText(cause));
    });
    const timer = window.setInterval(() => {
      load().catch(() => {});
    }, POLL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  async function runAction(id: string, work: () => Promise<AgentPermissionsState>, successText: string) {
    setBusyId(id);
    setError(null);
    try {
      const next = await work();
      setState(next);
      notify.info(successText);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section aria-label="外部路径与域名权限" className="space-y-4 rounded-xl border border-border bg-card p-5">
      <div className="space-y-1">
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          <ConfirmModeIcon size="sm" />
          外部路径与域名权限审批
        </h2>
        <p className="text-xs text-muted-foreground">
          Agent 访问工作区外路径或外部域名仅能提交待审申请，必须在此或对话审批卡手动批准；~/.ssh、~/.aws、~/.config/gh、浏览器配置、系统钥匙串与任意 .env 文件永久禁止授权。
        </p>
      </div>

      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

      {state && (
        <div className="space-y-4">
          <div className="space-y-2">
            <h3 className="text-xs font-medium text-muted-foreground">
              待审批申请（{state.pending.length}）
            </h3>
            {state.pending.length === 0 ? (
              <p className="text-xs text-muted-foreground">当前没有待审批的外部权限申请</p>
            ) : (
              <ul className="space-y-2">
                {state.pending.map(item => (
                  <li
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/40 p-3"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center gap-2">
                        <Badge variant="secondary">{permissionAccessLabel(item.kind, item.access)}</Badge>
                        <span className="min-w-0 break-all font-mono text-xs">{item.target}</span>
                      </div>
                      {item.reason && <p className="text-xs text-muted-foreground">{item.reason}</p>}
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busyId === item.id}
                        onClick={() => void runAction(item.id, () => denyAgentPermission(item.id), '已拒绝权限申请')}
                      >
                        拒绝
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        disabled={busyId === item.id}
                        onClick={() => void runAction(item.id, () => approveAgentPermission(item.id), '已批准权限申请')}
                      >
                        批准
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="space-y-2">
            <h3 className="text-xs font-medium text-muted-foreground">
              已授权白名单（{state.grants.length}）
            </h3>
            {state.grants.length === 0 ? (
              <p className="text-xs text-muted-foreground">暂无额外授权</p>
            ) : (
              <ul className="space-y-2">
                {state.grants.map(grant => (
                  <li
                    key={grant.id}
                    className="flex items-center justify-between gap-3 rounded-lg border border-border p-3"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center gap-2">
                        <Badge variant="secondary">{permissionAccessLabel(grant.kind, grant.access)}</Badge>
                        <span className="min-w-0 break-all font-mono text-xs">{grant.target}</span>
                      </div>
                      <p className="text-xs text-muted-foreground tabular-nums">
                        {formatBeijingTime(grant.approved_at)}
                        {grant.reason ? ` · ${grant.reason}` : ''}
                      </p>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busyId === grant.id}
                      onClick={() => void runAction(grant.id, () => revokeAgentPermission(grant.id), '已撤销授权')}
                    >
                      <DeleteIcon />撤销
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
