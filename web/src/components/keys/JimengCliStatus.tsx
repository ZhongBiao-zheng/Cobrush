import { useCallback, useEffect, useState } from 'react';
import { cliLogin, cliStatus, refreshModels, type CliStatus, type LoginState } from '@/api/jimengCli';
import type { KeyModel } from '@/api/keys';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { CopyIcon } from '@/components/ui/icons';
import { KEYS_CHANGED_EVENT } from '@/lib/announcements';
import { errorText } from '@/lib/errorText';
import { rememberJimengVip } from '@/lib/jimengVip';

const installCommands = navigator.userAgent.includes('Windows') ? [
  ['PowerShell', 'irm https://jimeng.jianying.com/canvas-cli/install.ps1 | iex'],
  ['CMD', 'curl.exe -fsSLO https://jimeng.jianying.com/canvas-cli/install.bat && install.bat'],
] : [['', 'curl -fsSL https://jimeng.jianying.com/canvas-cli/install.sh | bash']];

function Copy({ value }: { value: string }) {
  return <Button variant="ghost" size="sm" aria-label="复制" onClick={() => void navigator.clipboard.writeText(value)}>
    <CopyIcon size="sm" aria-hidden />
  </Button>;
}

export function JimengCliStatus({ onModels }: { onModels?: (models: KeyModel[]) => void }) {
  const [status, setStatus] = useState<CliStatus>();
  const [login, setLogin] = useState<LoginState>({ state: 'idle' });
  const [error, setError] = useState('');
  const [install, setInstall] = useState(false);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async (authorized = false) => {
    setBusy(true);
    setError('');
    try {
      const next = await cliStatus(true);
      setStatus(next);
      rememberJimengVip(next.logged_in ? next.account?.is_vip : null);
      if (authorized || next.logged_in) {
        const { models } = await refreshModels();
        onModels?.(models);
        window.dispatchEvent(new Event(KEYS_CHANGED_EVENT));
      }
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }, [onModels]);

  useEffect(() => {
    let active = true;
    void Promise.all([cliStatus(), cliLogin()]).then(([next, current]) => {
      if (active) { setStatus(next); setLogin(current); rememberJimengVip(next.logged_in ? next.account?.is_vip : null); }
    }).catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (login.state !== 'pending') return;
    let active = true;
    let timer: number;
    const poll = async () => {
      try {
        const current = await cliLogin();
        if (!active) return;
        setLogin(current);
        if (current.state === 'logged_in') await refresh(true);
        if (active && current.state === 'pending') timer = window.setTimeout(poll, 1000);
      } catch (e) { if (active) { setError(errorText(e)); setLogin({ state: 'failed' }); } }
    };
    timer = window.setTimeout(poll, 700);
    return () => { active = false; window.clearTimeout(timer); };
  }, [login.state, refresh]);

  async function changeLogin(method: string) {
    setBusy(true);
    setError('');
    try {
      const next = await cliLogin(method);
      setLogin(next);
      if (next.state === 'logged_in') await refresh(true);
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }

  const failure = error || status?.error;
  const pending = login.state === 'pending';
  const account = status?.logged_in ? status.account : null;
  const label = failure || (pending ? '等待网页授权' : !status ? '…' : !status.installed ? '未安装'
    : account ? [account.membership, account.credits + ' 积分'].filter(Boolean).join(' · ') : '未登录');
  const needsInstall = !status?.installed || (!error && status?.error_action === 'install');
  const action = failure ? (needsInstall ? '安装方法' : '重试') : pending ? '取消' : !status ? null
    : needsInstall ? '安装方法' : status.logged_in ? '刷新' : '授权登录';
  return <div className="flex items-center gap-3 text-xs">
    <div className={failure ? 'text-destructive' : 'text-muted-foreground'}>
      <span>{label}</span>
      {pending && <div className="flex items-center gap-2">
        <a href={login.verification_url} target="_blank" rel="noreferrer" className="underline">重新打开授权页</a>
        {login.user_code && <><span>验证码 {login.user_code}</span><Copy value={login.user_code} /></>}
      </div>}
      {login.error && <div className="text-destructive">{login.error}</div>}
    </div>
    {action && <Button size="sm" variant="outline" disabled={busy} onClick={() => {
      if (action === '安装方法') setInstall(true);
      else if (action === '授权登录' || action === '取消') void changeLogin(pending ? 'DELETE' : 'POST');
      else void refresh();
    }}>{action}</Button>}
    <Dialog open={install} onOpenChange={setInstall}><DialogContent>
      <DialogHeader><DialogTitle>安装方法</DialogTitle></DialogHeader>
      {installCommands.map(([platform, cmd]) => <div key={platform}>
        {platform && <p>{platform}</p>}
        <div className="flex items-center gap-2"><code className="min-w-0 flex-1 break-all">{cmd}</code><Copy value={cmd} /></div>
      </div>)}
      <DialogFooter><Button disabled={busy} onClick={async () => { await refresh(); setInstall(false); }}>重新检测</Button></DialogFooter>
    </DialogContent></Dialog>
  </div>;
}
