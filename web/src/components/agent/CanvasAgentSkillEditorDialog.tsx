import { useEffect, useMemo, useState } from 'react';
import { saveCanvasAgentSkill } from '@/api/canvas';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { errorText } from '@/lib/errorText';
import { cn } from '@/lib/utils';

const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RESERVED_NAMES = new Set([
  'core', 'system', 'cobrush', 'cobrush-core', 'always-on', 'default', 'builtin',
]);
const MAX_DESCRIPTION_CHARS = 1024;
const MAX_PERSONAL_BYTES = 128 * 1024;
const encoder = new TextEncoder();

export interface SkillEditorTarget {
  mode: 'create' | 'edit' | 'override';
  name: string;
  description: string;
  body: string;
  overridesBuiltin?: boolean;
}

function draftKey(target: SkillEditorTarget): string {
  return `cobrush:skill-draft:${target.mode}:${target.name || '__new__'}`;
}

function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function readDraft(key: string): { name: string; description: string; body: string } | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed.name === 'string'
      && typeof parsed.description === 'string'
      && typeof parsed.body === 'string'
    ) {
      return { name: parsed.name, description: parsed.description, body: parsed.body };
    }
  } catch {
    // 忽略损坏草稿
  }
  return null;
}

function writeDraft(key: string, value: { name: string; description: string; body: string }) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 隐私模式或存储满时静默降级
  }
}

function clearDraft(key: string) {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // noop
  }
}

export function CanvasAgentSkillEditorDialog({
  target,
  otherPersonalBytes,
  onClose,
  onSaved,
}: {
  target: SkillEditorTarget | null;
  /** 除当前正在编辑的同名个人 Skill 之外，其余个人 Skill 已占用的 UTF-8 字节数。 */
  otherPersonalBytes: number;
  onClose: () => void;
  onSaved: (name: string) => void;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [body, setBody] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restoredDraft, setRestoredDraft] = useState(false);

  useEffect(() => {
    if (!target) return;
    const key = draftKey(target);
    const saved = readDraft(key);
    if (saved) {
      setName(target.mode === 'create' ? saved.name : target.name);
      setDescription(saved.description);
      setBody(saved.body);
      setRestoredDraft(true);
    } else {
      setName(target.name);
      setDescription(target.description);
      setBody(target.body);
      setRestoredDraft(false);
    }
    setError(null);
  }, [target]);

  const dirty = useMemo(() => {
    if (!target) return false;
    return name !== target.name || description !== target.description || body !== target.body;
  }, [target, name, description, body]);

  useEffect(() => {
    if (!target) return;
    const key = draftKey(target);
    if (dirty) {
      writeDraft(key, { name, description, body });
    } else {
      clearDraft(key);
    }
  }, [target, dirty, name, description, body]);

  const trimmedName = name.trim();
  const trimmedDesc = description.trim();
  const trimmedBody = body.trim();
  const currentBytes = utf8Bytes(trimmedDesc) + utf8Bytes(trimmedBody);
  const totalBytes = otherPersonalBytes + currentBytes;
  const overQuota = totalBytes > MAX_PERSONAL_BYTES;

  const validationError = useMemo(() => {
    if (!trimmedName) return '请输入 Skill 名称';
    if (!NAME_PATTERN.test(trimmedName)) return '名称须为小写字母、数字或连字符（1–64 字符）';
    if (RESERVED_NAMES.has(trimmedName)) return '该名称为系统保留名称';
    if (!trimmedDesc) return '请输入触发说明';
    if (trimmedDesc.length > MAX_DESCRIPTION_CHARS) return `触发说明不能超过 ${MAX_DESCRIPTION_CHARS} 字`;
    if (!trimmedBody) return '请输入 Skill 正文';
    if (overQuota) return `个人 Skill 文本总量超出上限（${MAX_PERSONAL_BYTES / 1024} KB）`;
    return null;
  }, [trimmedName, trimmedDesc, trimmedBody, overQuota]);

  async function handleSave() {
    if (!target || validationError) {
      if (validationError) setError(validationError);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await saveCanvasAgentSkill(trimmedName, { description: trimmedDesc, body: trimmedBody });
      clearDraft(draftKey(target));
      onSaved(trimmedName);
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  function handleDiscard() {
    if (target) clearDraft(draftKey(target));
    onClose();
  }

  const title = !target
    ? ''
    : target.mode === 'create'
      ? '新建个人 Skill'
      : target.mode === 'override'
        ? `自定义覆盖「${target.name}」`
        : `编辑 Skill「${target.name}」`;

  return (
    <Dialog open={target !== null} onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent dirty={dirty} className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          {restoredDraft && (
            <div className="flex items-center justify-between rounded-lg border border-border bg-popover px-3 py-1.5 text-xs text-muted-foreground">
              <span>已恢复上次未保存草稿</span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-6 px-2 text-xs"
                onClick={() => {
                  if (!target) return;
                  clearDraft(draftKey(target));
                  setName(target.name);
                  setDescription(target.description);
                  setBody(target.body);
                  setRestoredDraft(false);
                }}
              >
                还原
              </Button>
            </div>
          )}
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="skill-editor-name">名称</Label>
            <Input
              id="skill-editor-name"
              value={name}
              disabled={target?.mode !== 'create' || saving}
              placeholder="例如 my-poster-style"
              onChange={event => setName(event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <Label htmlFor="skill-editor-desc">触发说明</Label>
              <span className={cn(
                'text-xs tabular-nums text-muted-foreground',
                trimmedDesc.length > MAX_DESCRIPTION_CHARS && 'text-destructive',
              )}>
                {trimmedDesc.length} / {MAX_DESCRIPTION_CHARS}
              </span>
            </div>
            <Input
              id="skill-editor-desc"
              value={description}
              disabled={saving}
              placeholder="何时按需加载这份 Skill"
              onChange={event => setDescription(event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <Label htmlFor="skill-editor-body">正文（Markdown）</Label>
              <span className={cn(
                'text-xs tabular-nums text-muted-foreground',
                overQuota && 'text-destructive',
              )}>
                个人配额 {formatBytes(totalBytes)} / {MAX_PERSONAL_BYTES / 1024} KB
              </span>
            </div>
            <Textarea
              id="skill-editor-body"
              value={body}
              disabled={saving}
              rows={10}
              placeholder="写下可复用的视觉配方、结构步骤与约束…"
              onChange={event => setBody(event.target.value)}
            />
          </div>
          {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={saving} onClick={handleDiscard}>
            取消
          </Button>
          <Button type="button" disabled={saving || Boolean(validationError)} onClick={() => void handleSave()}>
            {saving ? '保存中…' : target?.mode === 'override' ? '保存覆盖' : '保存'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
