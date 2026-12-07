import { useState } from 'react';
import { requestJson } from '@/api/http';
import type { KeyModel, KeyView, WorkflowInput } from '@/api/keys';
import type { ComfyWorkflow, WorkflowInspection } from '@/api/comfyui';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SecretInput } from '@/components/ui/secret-input';
import { Segmented, SegmentedItem } from '@/components/ui/segmented';
import { Textarea } from '@/components/ui/textarea';
import { errorText } from '@/lib/errorText';
import { KEYS_CHANGED_EVENT } from '@/lib/announcements';
import { WorkflowMappings } from '../ComfyWorkflows';

const post = (value: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });

export function RunningHubConnection({ domestic, onBack, onCreated }: {
  domestic: boolean; onBack: () => void; onCreated: (alias: string) => void;
}) {
  const [cn, setCn] = useState(domestic);
  const [member, setMember] = useState('');
  const [enterprise, setEnterprise] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const link = 'https://www.runninghub.' + (cn ? 'cn' : 'ai') + '/enterprise-api/consumerApi';
  const switchSite = (next: boolean) => { setCn(next); setMember(''); setEnterprise(''); setError(''); };
  const save = async () => {
    setBusy(true); setError('');
    try {
      const { aliases } = await requestJson<{ aliases: string[] }>('/api/runninghub/connections', '添加 RunningHub', post({
        site: cn ? 'cn' : 'global', member_key: member, enterprise_key: cn ? '' : enterprise,
      }));
      onCreated(aliases[0]);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return <form autoComplete="off" className="space-y-4" aria-label="添加 RunningHub" onSubmit={e => { e.preventDefault(); if (!busy) void save(); }}>
    <h3 className="text-sm font-medium">RunningHub</h3>
    <Segmented aria-label="站点" className="grid-cols-2">
      <SegmentedItem value="global" disabled={busy} selected={!cn} onSelect={() => switchSite(false)}>国际站</SegmentedItem>
      <SegmentedItem value="cn" disabled={busy} selected={cn} onSelect={() => switchSite(true)}>国内站</SegmentedItem>
    </Segmented>
    {(cn ? ['member'] : ['member', 'enterprise']).map(type => <div key={type} className="space-y-1.5">
      <div className="flex items-center justify-between">
        <Label htmlFor={'rh-' + type}>{type === 'member' ? '会员 API Key' : '企业 API Key'}</Label>
        <a href={link} target="_blank" rel="noreferrer" className="text-xs text-muted-foreground underline">获取 Key</a>
      </div>
      <SecretInput id={'rh-' + type} autoComplete="off" value={type === 'member' ? member : enterprise}
        onChange={e => (type === 'member' ? setMember : setEnterprise)(e.target.value)} />
    </div>)}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <div className="flex justify-end gap-2"><Button variant="ghost" type="button" onClick={onBack} disabled={busy}>返回</Button>
      <Button type="submit" disabled={busy || !(member.trim() || !cn && enterprise.trim())}>添加</Button></div>
  </form>;
}

type Preview = WorkflowInspection & { graph: ComfyWorkflow['api_workflow'] };
type Kind = 'workflow' | 'app';

export function RunningHubWorkflows({ provider, onChange }: { provider: KeyView; onChange: (models: KeyModel[]) => void }) {
  const [kind, setKind] = useState<Kind | null>(null);
  const [id, setId] = useState('');
  const [sample, setSample] = useState('');
  const [name, setName] = useState('');
  const [mode, setMode] = useState<'image' | 'video'>('image');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [inputs, setInputs] = useState<WorkflowInput[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const base = '/api/runninghub/' + encodeURIComponent(provider.alias);
  const open = (value: Kind) => {
    setId(''); setSample(''); setName(''); setMode('image'); setPreview(null); setInputs([]); setError(''); setKind(value);
  };
  const submit = async () => {
    setError(''); setBusy(true);
    try {
      if (!preview) {
        const result = await requestJson<Preview>(base + '/inspect', '预览输入', post({ id: id.trim(), kind,
          ...(kind === 'app' ? { sample: JSON.parse(sample) } : {}) }));
        setInputs(result.inputs); setPreview(result);
      } else {
        const model = await requestJson<KeyModel>(base + '/models', '保存模型', post({ id: id.trim(), kind,
          name: name.trim(), modality: mode, graph: preview.graph, inputs }));
        onChange([...(provider.models ?? []).filter(item => item.id !== model.id), model]);
        window.dispatchEvent(new Event(KEYS_CHANGED_EVENT)); setKind(null);
      }
    } catch (e) { setError(e instanceof SyntaxError ? '请粘贴有效的 nodeInfoList JSON' : errorText(e)); }
    finally { setBusy(false); }
  };
  return <section className="space-y-3" aria-label="工作流和 AI 应用">
    <div className="flex gap-2"><Button variant="outline" onClick={() => open('workflow')}>导入工作流</Button>
      <Button variant="outline" onClick={() => open('app')}>导入 AI 应用</Button></div>
    <ul className="divide-y divide-border">{provider.models?.map(item => <li key={item.id} className="flex justify-between py-2 text-sm">
      {item.name}<span className="text-muted-foreground">{item.modality === 'video' ? '视频' : '图片'}</span></li>)}</ul>
    <Dialog open={!!kind} onOpenChange={value => { if (!value && !busy) setKind(null); }}>
      <DialogContent className="flex max-h-[85vh] max-w-3xl flex-col"><DialogTitle>{kind === 'workflow' ? '导入工作流' : '导入 AI 应用'}</DialogTitle>
        <div className="min-h-0 space-y-4 overflow-y-auto p-1">
          <Label className="block space-y-1">{kind === 'workflow' ? '工作流 ID' : 'AI 应用 ID'}<Input readOnly={!!preview} value={id} onChange={e => setId(e.target.value)} /></Label>
          {!preview && kind === 'app' && <Label className="block space-y-1">粘贴 nodeInfoList<Textarea value={sample} onChange={e => setSample(e.target.value)} /></Label>}
          {preview && <>
            <Label className="block space-y-1">名称<Input value={name} onChange={e => setName(e.target.value)} /></Label>
            <Segmented aria-label="输出类型" className="grid-cols-2"><SegmentedItem value="image" selected={mode === 'image'} onSelect={() => setMode('image')}>图片</SegmentedItem>
              <SegmentedItem value="video" selected={mode === 'video'} onSelect={() => setMode('video')}>视频</SegmentedItem></Segmented>
            <WorkflowMappings graph={preview.graph} inputs={inputs} onChange={setInputs} inspection={preview} />
          </>}
        </div>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <div className="flex justify-end gap-2"><Button variant="ghost" disabled={busy} onClick={() => setKind(null)}>取消</Button>
          <Button disabled={busy || !id.trim() || (preview ? !name.trim() : kind === 'app' && !sample.trim())}
            onClick={() => void submit()}>{preview ? '保存模型' : '预览输入'}</Button></div>
      </DialogContent>
    </Dialog>
  </section>;
}
