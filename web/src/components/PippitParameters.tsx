import { useEffect, useState } from 'react';
import { requestJson } from '@/api/http';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { errorText } from '@/lib/errorText';
import type { JobParams } from '@/schema/jobs';

type Axes = Record<string, { value: string; label: string }[]>;
const names: Record<string, string> = { ratio: '比例', resolution: '分辨率', effort: '推理强度', duration: '时长' };
export function PippitParameters({ alias, model, kind, value, onChange }: { alias: string; model: string;
  kind: 'image' | 'video'; value?: JobParams['pippit_options']; onChange: (options: JobParams['pippit_options']) => void }) {
  const [open, setOpen] = useState(false);
  const [axes, setAxes] = useState<Axes>({});
  const [error, setError] = useState('');
  const selected = value?.model_id === model ? value : {};
  useEffect(() => {
    let active = true;
    setAxes({}); setError('');
    const path = '/api/pippit-cli/' + encodeURIComponent(alias) + '/describe?' + new URLSearchParams({ model, kind });
    void requestJson<Axes>(path, '读取小云雀模型参数').then(rows => { if (active) setAxes(rows); })
      .catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [alias, model, kind]);
  return <>
    <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>模型参数</Button>
    <Dialog open={open} onOpenChange={setOpen}><DialogContent>
      <DialogHeader><DialogTitle>模型参数</DialogTitle></DialogHeader>
      {Object.entries(axes).map(([field, options]) => <Label key={field}>{names[field] ?? field}
        <Select value={String(selected[field] ?? '@omit')} onValueChange={v => {
          const next = { ...selected, model_id: model } as Record<string, string | number>;
          if (v === '@omit') delete next[field]; else next[field] = v;
          onChange(next);
        }}><SelectTrigger aria-label={names[field]}><SelectValue /></SelectTrigger><SelectContent>
          <SelectItem value="@omit">未选择</SelectItem>
          {options.map(o => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}
        </SelectContent></Select>
      </Label>)}
      {error && <p role="alert">{error}</p>}
      <p className="text-xs text-muted-foreground">按小云雀积分扣费，提交前无法报价</p>
    </DialogContent></Dialog>
  </>;
}
