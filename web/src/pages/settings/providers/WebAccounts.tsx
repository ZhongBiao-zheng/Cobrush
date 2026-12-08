import { useEffect, useState } from 'react';
import { checkWebAccount, createWebAccount, listWebAccounts, openWindow, saveBrowser, showUnverified,
  type CheckItem } from '@/api/webAccounts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { errorText } from '@/lib/errorText';
import type { ProviderPreset } from '../providerPresets';
import { ProviderTile } from '../ProviderCatalogSection';

function useCatalog() {
  const [catalog, setCatalog] = useState<Awaited<ReturnType<typeof listWebAccounts>> | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    void listWebAccounts().then(data => { if (live) setCatalog(data); })
      .catch(e => { if (live) setError(errorText(e)); });
    return () => { live = false; };
  }, []);
  const [busy, setBusy] = useState(false);
  async function act(action: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    try { await action(); setCatalog(await listWebAccounts()); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return { catalog, error, busy, act };
}

export function WebAccountsGroup({ onSelect, keyword, capabilities, settings }: {
  onSelect: (preset: ProviderPreset) => void; keyword: string; capabilities: string[]; settings: boolean;
}) {
  const { catalog, busy, error, act } = useCatalog();
  const [path, setPath] = useState<string | null>(null);
  const showUnverifiedSites = catalog?.show_unverified ?? true;
  const rows = (catalog?.sites ?? []).filter(s => (s.verified || Boolean(s.alias) || showUnverifiedSites)
    && (s.name.toLowerCase().includes(keyword) || s.site.includes(keyword))
    && (!capabilities.length || s.capabilities.some(c => capabilities.includes(c === 'text' ? 'llm' : c))));
  if (!settings && !rows.length) return null;
  return <section aria-label="网页账号目录" className="space-y-3 py-2">
    <div className="space-y-1">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs text-muted-foreground">网页账号</h3>
        {settings && <Label className="flex items-center gap-2 text-xs text-muted-foreground">显示未核对的网站
          <Switch size="sm" disabled={busy || !catalog} checked={catalog?.show_unverified ?? true}
            onCheckedChange={value => { void act(() => showUnverified(value)); }} />
        </Label>}
      </div>
      {settings && (
        <p className="text-xs text-muted-foreground">
          免 API Key，复用本机浏览器已登录的 AI 网页版额度（仅本机手动生成，建议使用小号）。
        </p>
      )}
    </div>
    {rows.length > 0 ? (
      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
        {rows.map(s => <ProviderTile key={s.site} added={Boolean(s.alias)} disabled={Boolean(s.alias)}
          preset={{ id: 'web-' + s.site, value: 'web_account', webSite: s.site, kind: 'web', label: s.name,
            modalities: s.capabilities.map(c => c === 'text' ? 'llm' : c), defaultModels: [] }}
          badge={!s.verified && <Badge variant="secondary" className="px-1.5 py-0 font-normal">实验</Badge>}
          onSelect={onSelect} />)}
      </div>
    ) : settings && catalog ? (
      <p className="rounded-lg border border-border bg-card/50 px-3 py-2.5 text-xs text-muted-foreground">
        {keyword || capabilities.length
          ? '没有匹配的网页账号'
          : '当前内置网站均为实验接入，开启右上角「显示未核对的网站」即可查看。'}
      </p>
    ) : null}
    {settings && catalog && <>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {path === null ? <>
          <span className="break-all">浏览器：{catalog.browser || '未找到'}</span>
          <Button size="sm" variant="ghost" onClick={() => setPath(catalog.browser || '')}>更改</Button>
        </> : <>
          <Input className="min-w-0 flex-1" aria-label="浏览器路径" value={path} onChange={e => setPath(e.target.value)} />
          <Button size="sm" disabled={busy} onClick={() => { void act(async () => { await saveBrowser(path); setPath(null); }); }}>保存</Button>
          <Button size="sm" variant="ghost" onClick={() => setPath(null)}>取消</Button>
        </>}
      </div>
      {!catalog.browser && <p className="flex flex-wrap items-center gap-2 text-sm">需要安装 Chrome 或 Edge
        <a href="https://www.google.com/chrome/" target="_blank" rel="noreferrer" className="underline">Chrome</a>
        <a href="https://www.microsoft.com/edge" target="_blank" rel="noreferrer" className="underline">Edge</a>
      </p>}
    </>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </section>;
}

export function AddWebAccount({ preset, onBack, onCreated }: {
  preset: ProviderPreset; onBack: () => void; onCreated: (alias: string) => void;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function add() {
    if (!preset.webSite) return;
    setBusy(true);
    try { const row = await createWebAccount(preset.webSite, preset.label); onCreated(row.alias); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return <div className="space-y-3">
    <h3 className="font-medium">{preset.label}</h3><p className="text-sm text-muted-foreground">建议使用小号</p>
    {error && <p role="alert">{error}</p>}
    <div className="flex justify-end gap-2"><Button variant="outline" onClick={onBack}>返回</Button>
      <Button disabled={busy} onClick={() => { void add(); }}>添加</Button></div>
  </div>;
}

const checkLabels: Record<string, string> = {
  prompt: '输入框', send: '发送按钮', image: '出图按钮', upload: '上传控件', stop: '停止按钮', check: '网页状态',
  new_chat: '新建对话', assistant_message: '生成结果', result_image: '成图', result_video: '视频',
  choose_first: '第一个回复', cookie: 'Cookie 选项', login: '登录入口', think_toggle: '深度思考',
  think_block: '思考区块', search_toggle: '联网搜索', attach: '附件入口', upload_ready: '附件预览',
  tools: '工具菜单', image_entry: '图片工具', video_entry: '视频工具', landing_entry: '介绍页入口',
  project_list: '项目列表', project: 'Cobrush 项目', current_project: '当前项目', new_project: '新建项目',
  project_name: '项目名称', create_project: '创建项目', count: '生成数量', one: '单个结果', google_login_refused: 'Google 登录',
};

export function WebAccountCard({ site, onDelete }: { site: string; onDelete: () => void }) {
  const { catalog, busy, error, act } = useCatalog();
  const [items, setItems] = useState<CheckItem[]>([]);
  const row = catalog?.sites.find(s => s.site === site);
  const status = !catalog ? '读取中…' : !catalog.browser ? '未找到浏览器' : row?.error || (row?.connected ? '已连接' : '未登录');
  return <section aria-label="网页账号连接" className="space-y-3 rounded-lg border border-border bg-card p-4">
    <p className="text-sm">{status}</p>
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="outline" disabled={busy || !catalog?.browser} onClick={() => { void act(() => openWindow(site)); }}>打开窗口</Button>
      <Button size="sm" variant="outline" disabled={busy || !catalog?.browser}
        onClick={() => { void act(async () => setItems((await checkWebAccount(site)).items)); }}>自检</Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={onDelete}>删除</Button>
    </div>
    {items.length > 0 && <ul className="space-y-1 text-sm">{items.map(item =>
      <li key={item.step}>{item.ok ? '✓' : '×'} {checkLabels[item.step] || item.step} · {item.detail}</li>)}</ul>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </section>;
}
