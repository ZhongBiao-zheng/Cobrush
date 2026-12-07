import { useState } from 'react';
import type { CanvasRecipe, RecipeParamSpec } from '@/api/recipes';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { CopyIcon } from '@/components/ui/icons';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { errorText } from '@/lib/errorText';
import { notify } from '@/lib/notify';

function initialValuesFor(params: RecipeParamSpec[]): Record<string, string | boolean> {
  const result: Record<string, string | boolean> = {};
  for (const param of params) {
    if (param.type === 'boolean') {
      result[param.name] = Boolean(param.default);
    } else if (param.default === null || param.default === undefined) {
      result[param.name] = '';
    } else {
      result[param.name] = String(param.default);
    }
  }
  return result;
}

export function CanvasRecipeApplyDialog({
  open = true,
  recipe,
  onClose,
  onApply,
}: {
  open?: boolean;
  recipe: CanvasRecipe;
  onClose: () => void;
  onApply: (recipeId: string, values: Record<string, string | number | boolean>) => Promise<void>;
}) {
  const [values, setValues] = useState<Record<string, string | boolean>>(() => initialValuesFor(recipe.params));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function copyJson() {
    try {
      await navigator.clipboard.writeText(JSON.stringify(recipe, null, 2));
      notify.info('已复制配方 JSON');
    } catch (cause) {
      notify.error(errorText(cause));
    }
  }

  async function submit() {
    if (busy) return;
    const parsed: Record<string, string | number | boolean> = {};
    for (const param of recipe.params) {
      const raw = values[param.name];
      if (param.type === 'boolean') {
        parsed[param.name] = Boolean(raw);
      } else if (param.type === 'number') {
        const text = String(raw ?? '').trim();
        if (!text) {
          setError(`请填写数字参数「${param.label || param.name}」`);
          return;
        }
        const num = Number(text);
        if (!Number.isFinite(num)) {
          setError(`参数「${param.label || param.name}」需要合法数字`);
          return;
        }
        parsed[param.name] = num;
      } else {
        parsed[param.name] = String(raw ?? '');
      }
    }

    setBusy(true);
    setError('');
    try {
      await onApply(recipe.id, parsed);
      onClose();
    } catch (cause) {
      setError(errorText(cause));
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={next => { if (!next && !busy) onClose(); }}>
      <DialogContent className="max-w-md" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{recipe.name}</DialogTitle>
        </DialogHeader>
        <form
          autoComplete="off"
          className="grid gap-4"
          onSubmit={event => {
            event.preventDefault();
            void submit();
          }}
        >
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground tabular-nums">
              {recipe.node_count} 个节点 · {recipe.connection_count} 条连线
              {recipe.params.length > 0 ? ` · ${recipe.params.length} 个参数` : ''}
            </p>
            {recipe.description && <p className="text-sm text-muted-foreground">{recipe.description}</p>}
          </div>

          {recipe.params.length > 0 ? (
            <div className="grid max-h-72 gap-3 overflow-y-auto pr-1">
              {recipe.params.map(param => {
                const fieldId = `recipe-param-${param.name}`;
                const displayLabel = param.label || param.name;
                if (param.type === 'boolean') {
                  return (
                    <div key={param.name} className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2">
                      <div className="min-w-0">
                        <Label htmlFor={fieldId}>{displayLabel}</Label>
                        {param.description && <p className="text-xs text-muted-foreground">{param.description}</p>}
                      </div>
                      <Switch
                        id={fieldId}
                        aria-label={displayLabel}
                        checked={Boolean(values[param.name])}
                        disabled={busy}
                        onCheckedChange={checked => setValues(current => ({ ...current, [param.name]: checked }))}
                      />
                    </div>
                  );
                }
                const strVal = String(values[param.name] ?? '');
                const multiline = param.type === 'string' && (strVal.length > 48 || strVal.includes('\n'));
                return (
                  <div key={param.name} className="grid gap-1.5">
                    <Label htmlFor={fieldId}>
                      {displayLabel}
                      <span className="ml-1.5 text-xs font-normal text-muted-foreground">${`{${param.name}}`}</span>
                    </Label>
                    {multiline ? (
                      <Textarea
                        id={fieldId}
                        aria-label={displayLabel}
                        value={strVal}
                        disabled={busy}
                        onChange={event => setValues(current => ({ ...current, [param.name]: event.target.value }))}
                      />
                    ) : (
                      <Input
                        id={fieldId}
                        aria-label={displayLabel}
                        inputMode={param.type === 'number' ? 'decimal' : undefined}
                        value={strVal}
                        disabled={busy}
                        onChange={event => setValues(current => ({ ...current, [param.name]: event.target.value }))}
                      />
                    )}
                    {param.description && <p className="text-xs text-muted-foreground">{param.description}</p>}
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">按配方结构直接注入当前画布</p>
          )}

          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter className="sm:justify-between">
            <Button type="button" variant="ghost" disabled={busy} onClick={() => void copyJson()}>
              <CopyIcon />复制 JSON
            </Button>
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" disabled={busy} onClick={onClose}>取消</Button>
              <Button type="submit" disabled={busy}>应用到画布</Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
