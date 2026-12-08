import { useEffect, useState } from 'react';
import { requestJson } from '@/api/http';
import { fetchKeyBalance, patchKey, type KeyView } from '@/api/keys';
import { Button } from '@/components/ui/button';
import { SecretInput } from '@/components/ui/secret-input';
import { errorText } from '@/lib/errorText';
import { KEYS_CHANGED_EVENT } from '@/lib/announcements';

export function PippitStatus({ provider, onSaved }: { provider: KeyView; onSaved: () => void }) {
  const [status, setStatus] = useState<{ installed: boolean; logged_in: boolean }>();
  const [balance, setBalance] = useState<number | null>(null);
  const [ak, setAk] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [check, setCheck] = useState(0);
  const base = '/api/pippit-cli/' + encodeURIComponent(provider.alias);
  useEffect(() => {
    let active = true;
    void requestJson<{ installed: boolean; logged_in: boolean }>(base + '/status', '检测小云雀')
      .then(async next => {
        if (!active) return;
        setStatus(next); setBalance(null);
        if (next.logged_in) {
          const result = await fetchKeyBalance(provider.alias, true);
          if (active) setBalance(result.value);
        }
      }).catch(e => { if (active) setMessage(errorText(e)); });
    return () => { active = false; };
  }, [base, check, provider.alias]);
  async function save(value: string) {
    setBusy(true); setMessage('');
    try { await patchKey(provider.alias, { access_key: value }); setAk(''); setCheck(c => c + 1); onSaved(); }
    catch (e) { setMessage(errorText(e)); } finally { setBusy(false); }
  }
  async function refresh() {
    setBusy(true); setMessage('');
    try {
      const data = await requestJson<{ models: unknown[] }>(base + '/models', '刷新模型', { method: 'POST' });
      setMessage(`已刷新 ${data.models.length} 个模型`); onSaved();
      window.dispatchEvent(new Event(KEYS_CHANGED_EVENT));
    } catch (e) { setMessage(errorText(e)); } finally { setBusy(false); }
  }
  return <div className="space-y-3">
    <p>{!status ? '检测中…' : !status.installed ? '未安装' : status.logged_in ? '已登录' : '未登录'}{balance != null && ` · ${balance} 积分`}</p>
    {status && !status.installed && <code>npx --prefer-online @pippit-dev/cli@latest install</code>}
    <div className="flex flex-wrap items-center gap-2">
      <SecretInput aria-label="小云雀 AK" value={ak} placeholder={provider.access_key || 'AK（可选）'} onChange={e => setAk(e.target.value)} />
      <Button size="sm" variant="outline" disabled={busy || !ak.trim()} onClick={() => void save(ak.trim())}>保存</Button>
      {provider.access_key && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void save('')}>清除 AK</Button>}
      <a href="https://xyq.jianying.com/cli?tab=api" target="_blank" rel="noreferrer" className="underline">获取 AK</a>
    </div>
    {status && !status.logged_in && !provider.access_key && <p>填 AK，或在终端运行 pippit-tool-cli login</p>}
    <Button size="sm" variant="outline" disabled={busy} onClick={() => setCheck(c => c + 1)}>重新检测</Button>
    <Button size="sm" variant="outline" disabled={busy || !status?.installed} onClick={() => void refresh()}>刷新模型</Button>
    {message && <p role="status">{message}</p>}
  </div>;
}
