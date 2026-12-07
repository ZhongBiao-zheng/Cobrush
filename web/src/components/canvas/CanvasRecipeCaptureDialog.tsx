import { useState } from 'react';
import {
  captureRecipe,
  type CanvasRecipe,
  type RecipeParamSpec,
  type RecipeParamType,
  type RecipeReplacementInput,
} from '@/api/recipes';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { AddIcon, DeleteIcon } from '@/components/ui/icons';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { errorText } from '@/lib/errorText';

interface ParamDraftRow {
  key: string;
  find: string;
  name: string;
  label: string;
  type: RecipeParamType;
  defaultValue: string;
}

const PARAM_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,47}$/;

function parseDefaultValue(type: RecipeParamType, raw: string): string | number | boolean {
  if (type === 'boolean') return raw.trim().toLowerCase() === 'true';
  if (type === 'number') {
    const parsed = Number(raw.trim());
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return raw;
}

export function CanvasRecipeCaptureDialog({
  open = true,
  projectId,
  nodeIds,
  initialName,
  onClose,
  onBeforeCapture,
  onCaptured,
}: {
  open?: boolean;
  projectId: string;
  nodeIds: string[];
  initialName: string;
  onClose: () => void;
  onBeforeCapture?: () => Promise<void>;
  onCaptured: (recipe: CanvasRecipe) => void;
}) {
  const [name, setName] = useState(initialName);
  const [description, setDescription] = useState('');
  const [rows, setRows] = useState<ParamDraftRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  function addParamRow() {
    setRows(current => [
      ...current,
      {
        key: `p-${Date.now()}-${current.length}`,
        find: '',
        name: `param_${current.length + 1}`,
        label: '',
        type: 'string',
        defaultValue: '',
      },
    ]);
  }

  function updateRow(key: string, patch: Partial<ParamDraftRow>) {
    setRows(current => current.map(row => (row.key === key ? { ...row, ...patch } : row)));
  }

  function removeRow(key: string) {
    setRows(current => current.filter(row => row.key !== key));
  }

  async function submit() {
    if (busy || !name.trim() || nodeIds.length === 0) return;
    const params: RecipeParamSpec[] = [];
    const replacements: RecipeReplacementInput[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const paramName = row.name.trim();
      if (!paramName) continue;
      if (!PARAM_NAME_RE.test(paramName)) {
        setError(`参数名「${paramName}」仅支持字母、数字和下划线，且不能以数字开头`);
        return;
      }
      if (seen.has(paramName)) {
        setError(`参数名「${paramName}」重复`);
        return;
      }
      seen.add(paramName);
      const findText = row.find.trim();
      if (findText) replacements.push({ find: findText, param: paramName });
      const rawDefault = row.defaultValue !== '' ? row.defaultValue : findText;
      params.push({
        name: paramName,
        label: row.label.trim() || paramName,
        type: row.type,
        default: parseDefaultValue(row.type, rawDefault),
      });
    }

    setBusy(true);
    setError('');
    try {
      await onBeforeCapture?.();
      const recipe = await captureRecipe({
        project_id: projectId,
        node_ids: nodeIds,
        name: name.trim(),
        description: description.trim(),
        ...(params.length ? { params } : {}),
        ...(replacements.length ? { replacements } : {}),
      });
      onCaptured(recipe);
      onClose();
    } catch (cause) {
      setError(errorText(cause));
      setBusy(false);
    }
  }

  const dirty = name !== initialName || description.length > 0 || rows.length > 0;

  return (
    <Dialog open={open} onOpenChange={next => { if (!next && !busy) onClose(); }}>
      <DialogContent className="max-w-lg" aria-describedby={undefined} dirty={dirty}>
        <DialogHeader>
          <DialogTitle>捕获为配方</DialogTitle>
        </DialogHeader>
        <form
          autoComplete="off"
          className="grid gap-4"
          onSubmit={event => {
            event.preventDefault();
            void submit();
          }}
        >
          <p className="text-xs text-muted-foreground tabular-nums">
            已选 {nodeIds.length} 个节点，导出时自动剥离辅助与注释节点
          </p>
          <div className="grid gap-1.5">
            <Label htmlFor="recipe-capture-name">名称</Label>
            <Input
              id="recipe-capture-name"
              aria-label="配方名称"
              autoFocus
              maxLength={80}
              value={name}
              disabled={busy}
              onFocus={event => event.target.select()}
              onChange={event => setName(event.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="recipe-capture-desc">说明（可选）</Label>
            <Input
              id="recipe-capture-desc"
              aria-label="配方说明"
              maxLength={400}
              placeholder="简述用途或输入要求"
              value={description}
              disabled={busy}
              onChange={event => setDescription(event.target.value)}
            />
          </div>
          <div className="grid gap-2">
            <div className="flex items-center justify-between">
              <Label>参数提取（可选）</Label>
              <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={addParamRow}>
                <AddIcon />添加参数
              </Button>
            </div>
            {rows.length > 0 && (
              <div className="grid max-h-52 gap-2 overflow-y-auto pr-1">
                {rows.map((row, index) => (
                  <div key={row.key} className="grid grid-cols-[1fr_1fr_5.5rem_auto] items-center gap-1.5 rounded-md border border-border p-2">
                    <Input
                      aria-label={`参数 ${index + 1} 替换原文`}
                      placeholder="原文（替换为占位符）"
                      value={row.find}
                      disabled={busy}
                      onChange={event => updateRow(row.key, { find: event.target.value })}
                    />
                    <Input
                      aria-label={`参数 ${index + 1} 标识`}
                      placeholder="参数名，如 subject"
                      value={row.name}
                      disabled={busy}
                      onChange={event => updateRow(row.key, { name: event.target.value })}
                    />
                    <Select
                      value={row.type}
                      disabled={busy}
                      onValueChange={value => updateRow(row.key, { type: value as RecipeParamType })}
                    >
                      <SelectTrigger aria-label={`参数 ${index + 1} 类型`} className="h-8">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="string">文本</SelectItem>
                        <SelectItem value="number">数字</SelectItem>
                        <SelectItem value="boolean">开关</SelectItem>
                      </SelectContent>
                    </Select>
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      aria-label={`移除参数 ${index + 1}`}
                      disabled={busy}
                      onClick={() => removeRow(row.key)}
                    >
                      <DeleteIcon />
                    </Button>
                    <Input
                      aria-label={`参数 ${index + 1} 标签`}
                      placeholder="显示名称（可选）"
                      value={row.label}
                      disabled={busy}
                      onChange={event => updateRow(row.key, { label: event.target.value })}
                    />
                    <Input
                      aria-label={`参数 ${index + 1} 默认值`}
                      className="col-span-3"
                      placeholder="默认值（留空则沿用替换原文）"
                      value={row.defaultValue}
                      disabled={busy}
                      onChange={event => updateRow(row.key, { defaultValue: event.target.value })}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button>
            <Button type="submit" disabled={busy || !name.trim() || nodeIds.length === 0}>保存配方</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
