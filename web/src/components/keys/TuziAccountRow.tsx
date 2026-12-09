import { useCallback, useEffect, useRef, useState } from 'react';
import {
  cancelTuziAccountLogin,
  fetchTuziAccountStatus,
  logoutTuziAccount,
  startTuziAccountLogin,
  type TuziAccountStatus,
} from '@/api/tuziAccount';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Button } from '@/components/ui/button';
import { SwapLabel } from '@/components/ui/swap-label';
import { errorText } from '@/lib/errorText';

const EMPTY_STATUS: TuziAccountStatus = {
  logged_in: false,
  pending: false,
  authorize_url: null,
  username: null,
  error: null,
};

function normalizeStatus(value: unknown): TuziAccountStatus {
  if (!value || typeof value !== 'object' || typeof (value as TuziAccountStatus).logged_in !== 'boolean') {
    return EMPTY_STATUS;
  }
  const raw = value as TuziAccountStatus;
  return {
    logged_in: raw.logged_in,
    pending: Boolean(raw.pending),
    authorize_url: typeof raw.authorize_url === 'string' ? raw.authorize_url : null,
    username: typeof raw.username === 'string' ? raw.username : null,
    error: typeof raw.error === 'string' ? raw.error : null,
  };
}

/** 兔子账号 OAuth 授权行：登录后经兔子 MCP 展示账户真实余额。 */
export function TuziAccountRow({ onChanged }: { onChanged?: () => void }) {
  const [status, setStatus] = useState<TuziAccountStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [confirmLogout, setConfirmLogout] = useState(false);
  const loggedInRef = useRef<boolean | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const applyStatus = useCallback((next: TuziAccountStatus) => {
    const previous = loggedInRef.current;
    loggedInRef.current = next.logged_in;
    setStatus(next);
    if (previous !== null && previous !== next.logged_in) onChanged?.();
  }, [onChanged]);

  const pollOnce = useCallback(async () => {
    try {
      const next = normalizeStatus(await fetchTuziAccountStatus());
      if (alive.current) applyStatus(next);
    } catch {
      if (alive.current && loggedInRef.current === null) {
        loggedInRef.current = false;
        setStatus(EMPTY_STATUS);
      }
    }
  }, [applyStatus]);

  useEffect(() => { void pollOnce(); }, [pollOnce]);

  const pending = status?.pending ?? false;
  useEffect(() => {
    if (!pending) return;
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const next = normalizeStatus(await fetchTuziAccountStatus());
        if (cancelled || !alive.current) return;
        applyStatus(next);
        if (next.pending) timer = window.setTimeout(() => { void tick(); }, 1000);
      } catch {
        if (!cancelled && alive.current) timer = window.setTimeout(() => { void tick(); }, 2000);
      }
    };
    const onFocus = () => { void pollOnce(); };
    timer = window.setTimeout(() => { void tick(); }, 1000);
    window.addEventListener('focus', onFocus);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [pending, applyStatus, pollOnce]);

  async function login() {
    setBusy(true);
    setActionError('');
    try {
      const next = normalizeStatus(await startTuziAccountLogin());
      if (!alive.current) return;
      applyStatus(next);
      if (next.authorize_url) window.open(next.authorize_url, '_blank', 'noopener,noreferrer');
    } catch (e) {
      if (alive.current) setActionError(errorText(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  async function cancel() {
    setBusy(true);
    setActionError('');
    try {
      const next = normalizeStatus(await cancelTuziAccountLogin());
      if (alive.current) applyStatus(next);
    } catch (e) {
      if (alive.current) setActionError(errorText(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  async function logout() {
    setConfirmLogout(false);
    setBusy(true);
    setActionError('');
    try {
      const next = normalizeStatus(await logoutTuziAccount());
      if (alive.current) applyStatus(next);
    } catch (e) {
      if (alive.current) setActionError(errorText(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  if (!status) return null;
  const error = actionError || status.error || '';
  return <div className="flex flex-wrap items-center gap-3 border-t border-border px-4 py-3 text-sm">
    <span className="flex-1">兔子账号</span>
    <div className="flex flex-wrap items-center gap-2 text-xs">
      {error ? (
        <span className="text-destructive">{error}</span>
      ) : status.pending ? (
        <>
          <span className="text-muted-foreground">等待网页授权</span>
          {status.authorize_url && (
            <a href={status.authorize_url} target="_blank" rel="noopener noreferrer" className="text-foreground underline">
              重新打开授权页
            </a>
          )}
        </>
      ) : status.logged_in ? (
        <span className="text-muted-foreground">{status.username || '已登录'}</span>
      ) : (
        <span className="text-muted-foreground">未登录</span>
      )}
    </div>
    {status.pending ? (
      <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={() => { void cancel(); }}>
        取消
      </Button>
    ) : status.logged_in ? (
      <Button size="sm" variant="ghost" type="button" disabled={busy} onClick={() => setConfirmLogout(true)}>
        退出登录
      </Button>
    ) : (
      <Button size="sm" variant="outline" type="button" disabled={busy} onClick={() => { void login(); }}>
        <SwapLabel active={busy} on="发起中…" off="登录查余额" />
      </Button>
    )}
    <ConfirmDialog
      open={confirmLogout}
      variant="destructive"
      title="退出兔子账号？"
      message="退出后不再显示账户余额，API 密钥与模型列表不受影响。"
      confirmText="退出登录"
      onCancel={() => setConfirmLogout(false)}
      onConfirm={() => { void logout(); }}
    />
  </div>;
}
