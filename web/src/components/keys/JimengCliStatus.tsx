import { useCallback, useEffect, useState } from 'react';
import { cliLogin, cliStatus, dailyCredits, forgetDailyCredits, refreshModels, type DailyCredits, type DailyOutcome, type Edition, type CliStatus, type LoginState } from '@/api/jimengCli';
import type { KeyModel } from '@/api/keys';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { WebLoginDialog } from '@/components/keys/WebLoginDialog';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { CopyIcon } from '@/components/ui/icons';
import { KEYS_CHANGED_EVENT } from '@/lib/announcements';
import { errorText } from '@/lib/errorText';
import { rememberJimengVip } from '@/lib/jimengVip';

const cnCommands = navigator.userAgent.includes('Windows') ? [
  ['PowerShell', 'irm https://jimeng.jianying.com/canvas-cli/install.ps1 | iex'],
  ['CMD', 'curl.exe -fsSLO https://jimeng.jianying.com/canvas-cli/install.bat && install.bat'],
] : [['', 'curl -fsSL https://jimeng.jianying.com/canvas-cli/install.sh | bash']];

function Copy({ value }: { value: string }) {
  return <Button variant="ghost" size="sm" aria-label="复制" onClick={() => void navigator.clipboard.writeText(value)}>
    <CopyIcon size="sm" aria-hidden />
  </Button>;
}

export function JimengCliStatus({ edition = 'cn', onModels }: { edition?: Edition; onModels?: (models: KeyModel[]) => void }) {
  const installCommands = edition === 'cn' ? cnCommands : navigator.userAgent.includes('Windows') ? []
    : [['', `DREAMINA_CANVAS_INSTALL_DIR="$HOME/.local/share/cobrush/dreamina-intl/bin" DREAMINA_CANVAS_SKILL_DIR="$HOME/.local/share/cobrush/dreamina-intl/skills" bash -c 'curl -fsSL https://dreamina.capcut.com/canvas-cli/install.sh | bash'`]];
  const [status, setStatus] = useState<CliStatus>();
  const [login, setLogin] = useState<LoginState>({ state: 'idle' });
  const [error, setError] = useState('');
  const [install, setInstall] = useState(false);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async (authorized = false) => {
    setBusy(true);
    setError('');
    try {
      const next = await cliStatus(true, edition);
      setStatus(next);
      rememberJimengVip(next.logged_in ? next.account?.is_vip : null, edition);
      if (authorized || next.logged_in) {
        const { models } = await refreshModels(edition);
        onModels?.(models);
        window.dispatchEvent(new Event(KEYS_CHANGED_EVENT));
      }
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }, [onModels, edition]);

  useEffect(() => {
    let active = true;
    void Promise.all([cliStatus(false, edition), cliLogin('GET', edition)]).then(([next, current]) => {
      if (active) { setStatus(next); setLogin(current); rememberJimengVip(next.logged_in ? next.account?.is_vip : null, edition); }
    }).catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [edition]);

  useEffect(() => {
    if (login.state !== 'pending') return;
    let active = true;
    let timer: number;
    const poll = async () => {
      try {
        const current = await cliLogin('GET', edition);
        if (!active) return;
        setLogin(current);
        if (current.state === 'logged_in') await refresh(true);
        if (active && current.state === 'pending') timer = window.setTimeout(poll, 1000);
      } catch (e) { if (active) { setError(errorText(e)); setLogin({ state: 'failed' }); } }
    };
    timer = window.setTimeout(poll, 700);
    return () => { active = false; window.clearTimeout(timer); };
  }, [login.state, refresh, edition]);

  async function changeLogin(method: string) {
    setBusy(true);
    setError('');
    try {
      const next = await cliLogin(method, edition);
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
      {!installCommands.length && <p>暂不支持 Windows</p>}
      {installCommands.map(([platform, cmd]) => <div key={platform}>
        {platform && <p>{platform}</p>}
        <div className="flex items-center gap-2"><code className="min-w-0 flex-1 break-all">{cmd}</code><Copy value={cmd} /></div>
      </div>)}
      <DialogFooter><Button disabled={busy} onClick={async () => { await refresh(); setInstall(false); }}>重新检测</Button></DialogFooter>
    </DialogContent></Dialog>
  </div>;
}

const DAILY_LABEL: Record<DailyOutcome, string> = {
  claimed: '今天已领取',
  already: '今天已领过',
  not_seen: '没看到领取，稍后再试',
  login_required: '需要在网页里登录',
  captcha: '网页要求验证',
  failed: '领取失败，稍后再试',
};

/** 每日免费积分：在 Cobrush 里登录一次即梦网页，之后检测余额时后台自动领取。 */
export function JimengDailyCredits() {
  const [state, setState] = useState<DailyCredits>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [loginOpen, setLoginOpen] = useState(false);

  // 读状态时到期会立刻开始领取（登录弹窗关闭、窗口重新获得焦点时都重读）；领取中每 2 秒看一次结果。
  useEffect(() => {
    let active = true;
    const load = () => void dailyCredits().then(next => { if (active) setState(next); }).catch(e => { if (active) setError(errorText(e)); });
    load();
    window.addEventListener('focus', load);
    return () => { active = false; window.removeEventListener('focus', load); };
  }, []);
  const running = state?.running ?? false;
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => void dailyCredits().then(setState).catch(() => {}), 2000);
    return () => window.clearInterval(timer);
  }, [running]);

  async function act(call: () => Promise<DailyCredits>) {
    setBusy(true);
    setError('');
    try { setState(await call()); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }

  if (!state && !error) return null;
  const needsUser = !running && (state?.today === 'login_required' || state?.today === 'captcha');
  const label = error || (!state?.enabled ? '未开启' : state.running ? '领取中…'
    : state.today ? DAILY_LABEL[state.today] : '检测余额时自动领取');
  return <div className="flex flex-wrap items-center gap-3 border-t border-border px-4 py-3 text-sm">
    <span className="flex-1">每日积分</span>
    <span className={`text-xs ${error || needsUser ? 'text-destructive' : 'text-muted-foreground'}`}>{label}</span>
    {!state?.enabled
      ? <Button size="sm" variant="outline" disabled={busy} onClick={() => setLoginOpen(true)}>登录开启</Button>
      : <>
        {needsUser && <Button size="sm" variant="outline" disabled={busy || running} onClick={() => setLoginOpen(true)}>重新登录</Button>}
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmLogout(true)}>退出登录</Button>
      </>}
    <WebLoginDialog site="jimeng" title="登录即梦" provider={{ provider: 'jimeng_cli' }} open={loginOpen}
      onOpenChange={next => { setLoginOpen(next); if (!next) void act(dailyCredits); }} />
    <ConfirmDialog open={confirmLogout} variant="destructive" title="退出即梦网页登录？"
      message="不再自动领取每日积分。重新开启需要再登录一次。" confirmText="退出登录"
      onCancel={() => setConfirmLogout(false)}
      onConfirm={() => { setConfirmLogout(false); void act(forgetDailyCredits); }} />
  </div>;
}
