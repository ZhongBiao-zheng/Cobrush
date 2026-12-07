import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { DeleteIcon } from '@/components/ui/icons';
import type { JobParams } from '@/schema/jobs';

type Rows = NonNullable<JobParams['loras']>;
export function LoraList({ value = [], onChange }: { value?: Rows; onChange: (rows: Rows) => void }) {
  const patch = (index: number, changes: Partial<Rows[number]>) =>
    onChange(value.map((row, i) => i === index ? { ...row, ...changes } : row));
  return <section className="space-y-2" aria-label="LoRA">
    <div className="text-xs text-muted-foreground">LoRA</div>
    {value.map((row, i) => <div className="flex items-center gap-1" key={i}>
      <Input aria-label={`LoRA 模型 ID ${i + 1}`} placeholder="LoRA 模型 ID" value={row.id}
        onChange={e => patch(i, { id: e.target.value })} />
      {value.length > 1 && <Input className="w-16 shrink-0" type="number" min={0.1} max={1} step={0.1}
        aria-label={`LoRA 权重 ${i + 1}`} value={row.weight}
        onChange={e => patch(i, { weight: e.target.valueAsNumber })} />}
      <Button type="button" size="icon" variant="ghost" aria-label={`删除 LoRA ${i + 1}`}
        onClick={() => onChange(value.filter((_, j) => i !== j))}><DeleteIcon size="sm" /></Button>
    </div>)}
    {value.length < 6 && <Button type="button" size="sm" variant="ghost"
      onClick={() => onChange([...value, { id: '', weight: 1 }])}>添加 LoRA</Button>}
  </section>;
}
