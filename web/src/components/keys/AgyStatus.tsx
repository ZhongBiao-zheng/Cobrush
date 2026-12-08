import { useEffect, useState } from 'react';
import { requestJson } from '@/api/http';
import { Button } from '@/components/ui/button';
import { errorText } from '@/lib/errorText';

export function AgyStatus({ alias }: { alias: string }) {
  const [installed, setInstalled] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    let active = true;
    void requestJson<{ installed: boolean }>('/api/agy-cli/status', '检测安装')
      .then(row => { if (active) setInstalled(row.installed); })
      .catch(error => { if (active) setMessage(errorText(error)); });
    return () => { active = false; };
  }, []);
  async function test() {
    setBusy(true);
    setMessage('');
    try {
      await requestJson('/api/agy-cli/' + encodeURIComponent(alias) + '/test', '测试连接', { method: 'POST' });
      setMessage('连接成功');
    } catch (error) { setMessage(errorText(error)); }
    finally { setBusy(false); }
  }
  return <div className="space-y-3">
    <p>{installed === undefined ? '检测中…' : installed ? '已安装' : '未安装'}
      {installed === false && <a className="ml-2 underline" href="https://antigravity.google/docs/cli" target="_blank" rel="noreferrer">安装说明</a>}
    </p>
    <p className="text-sm text-muted-foreground">登录在终端运行 agy 完成</p>
    <Button size="sm" variant="outline" disabled={!installed || busy} onClick={() => void test()}>{busy ? '测试中…' : '测试连接'}</Button>
    {message && <p role="status">{message}</p>}
  </div>;
}
