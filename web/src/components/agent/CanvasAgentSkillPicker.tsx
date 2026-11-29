import { useMemo, useRef, useState } from 'react';
import { ArchiveFileIcon, DeleteIcon, FolderOpenIcon, SkillIcon } from '@/components/ui/icons';
import { deleteCanvasAgentSkill, importCanvasAgentSkill } from '@/api/canvas';
import { ApiError } from '@/api/http';
import { ToolbarPopover } from '@/components/studio/ToolbarPopover';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { cn } from '@/lib/utils';
import { errorText } from '@/lib/errorText';
import type { CanvasAgentSkill } from '@/schema/canvas';
import { FileInput } from '@/components/ui/file-input';
import { Input } from '@/components/ui/input';
import { Hint } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { SwapLabel } from '@/components/ui/swap-label';
import { useRetained } from '@/components/ui/retained';

/** 文件夹选择器给的是相对路径（含选中的那层目录名），服务端以 SKILL.md 所在目录为根。 */
function relativePath(file: File): string {
  return (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
}

export function CanvasAgentSkillPicker({ skills, selected, triggerClassName, direction = 'up', disabled, onSelect, onChanged, label }: {
  label?: string;
  skills: CanvasAgentSkill[];
  selected: string | null;
  triggerClassName?: string;
  direction?: 'up' | 'down';
  disabled?: boolean;
  onSelect: (name: string) => void;
  /** 导入或删除之后重新读取列表。 */
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  // 触发导入的那个按钮：导入期间换成「导入中…」。
  const [importing, setImporting] = useState<'archive' | 'folder' | null>(null);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  const [confirming, setConfirming] = useState<{
    title: string; message: string; confirmText: string; destructive: boolean; resolve: (ok: boolean) => void;
  } | null>(null);
  // 关闭的退场期间沿用最后一份确认内容，不闪成空的。
  const shownConfirm = useRetained(confirming);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const archiveRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);

  const userSkills = useMemo(() => skills.filter(item => !item.builtin), [skills]);

  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle
      ? userSkills.filter(item => `${item.name} ${item.description}`.toLowerCase().includes(needle))
      : userSkills;
  }, [userSkills, query]);

  function ask(title: string, message: string, confirmText: string, destructive = false) {
    return new Promise<boolean>(resolve => setConfirming({ title, message, confirmText, destructive, resolve }));
  }

  function settle(ok: boolean) {
    confirming?.resolve(ok);
    setConfirming(null);
  }

  async function importFiles(files: File[], paths: string[], source: 'archive' | 'folder') {
    if (!files.length) return;
    setBusy(true);
    setImporting(source);
    setNotice(null);
    try {
      let installed: CanvasAgentSkill;
      try {
        installed = await importCanvasAgentSkill(files, paths);
      } catch (error) {
        if (!(error instanceof ApiError && error.code === 'SKILL_EXISTS')) throw error;
        if (!await ask('覆盖 Skill？', error.reason ?? '已有同名 Skill', '覆盖')) return;
        installed = await importCanvasAgentSkill(files, paths, true);
      }
      const notes = installed.diagnostics ?? (installed.has_scripts ? ['自带脚本不会执行'] : []);
      const extra = notes.length > 1 ? ` 等 ${notes.length} 条` : '';
      setNotice({
        text: notes.length ? `已导入 ${installed.name}（${notes[0]}${extra}）` : `已导入 ${installed.name}`,
        error: false,
      });
      onChanged();
    } catch (error) {
      setNotice({ text: errorText(error), error: true });
    } finally {
      setBusy(false);
      setImporting(null);
    }
  }

  async function remove(name: string) {
    if (!await ask('删除 Skill？', `删除 Skill「${name}」`, '删除', true)) return;
    setBusy(true);
    setNotice(null);
    try {
      await deleteCanvasAgentSkill(name);
      onChanged();
    } catch (error) {
      setNotice({ text: errorText(error), error: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Hint label="Skill"><Button variant="bare"
        ref={anchorRef}
        type="button"
        aria-label="选择 Skill"
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        // 每次打开都从空搜索开始；关闭时不清，退场期间列表内容不变。
        onClick={() => { if (!open) setQuery(''); setOpen(!open); }}
        className={cn(
          'grid size-7 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-40',
          selected && 'text-primary',
          label && 'flex w-auto gap-1 px-2 text-xs',
          triggerClassName,
        )}
      ><SkillIcon />{label}</Button></Hint>
      <ToolbarPopover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={anchorRef}
        direction={direction}
        align="start"
        autoFocus
        maxHeight={400}
        aria-label="Skill"
        className="flex w-72 flex-col gap-2 rounded-xl border border-border bg-card p-2"
      >
        <Input
          value={query}
          onChange={event => setQuery(event.target.value)}
          placeholder="搜索 Skill"
          aria-label="搜索 Skill"
        />
        <div role="listbox" aria-label="Skill 列表" className="min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-lg bg-popover p-1">
          {userSkills.length === 0 && <p className="px-2 py-3 text-xs text-muted-foreground">还没有导入 Skill</p>}
          {userSkills.length > 0 && matches.length === 0 && <p className="px-2 py-3 text-xs text-muted-foreground">没有匹配的 Skill</p>}
          {matches.map(item => (
            <div key={item.name} className="group flex items-start gap-1 rounded-md hover:bg-secondary">
              <Button variant="bare"
                type="button"
                role="option"
                aria-selected={item.name === selected}
                onClick={() => { onSelect(item.name); setOpen(false); }}
                className={cn('min-w-0 flex-1 px-2 py-1.5 text-left', item.name === selected && 'text-primary')}
              >
                <span className="block truncate text-xs font-medium">{item.name}</span>
                <span className="line-clamp-2 text-xs text-muted-foreground">{item.description}</span>
              </Button>
              <Hint label="删除"><Button variant="bare"
                type="button"
                aria-label={`删除 Skill ${item.name}`}
                disabled={busy}
                onClick={() => void remove(item.name)}
                className="mt-1 grid size-6 shrink-0 place-items-center rounded text-muted-foreground opacity-0 transition-[opacity,color] hover:text-destructive focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"
              ><DeleteIcon size="sm" /></Button></Hint>
            </div>
          ))}
        </div>
        {notice && (
          <p role={notice.error ? 'alert' : 'status'} className={cn('px-2 py-1.5 text-xs', notice.error ? 'text-destructive' : 'text-muted-foreground')}>{notice.text}</p>
        )}
        <div className="mt-1 flex gap-1 border-t border-border pt-1.5">
          <Button variant="bare" type="button" disabled={busy} onClick={() => archiveRef.current?.click()} className="flex flex-1 items-center justify-center gap-1.5 rounded-md py-1.5 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-40">
            <ArchiveFileIcon size="sm" /><SwapLabel active={importing === 'archive'} on="导入中…" off="导入 zip / SKILL.md" />
          </Button>
          <Button variant="bare" type="button" disabled={busy} onClick={() => folderRef.current?.click()} className="flex flex-1 items-center justify-center gap-1.5 rounded-md py-1.5 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-40">
            <FolderOpenIcon size="sm" /><SwapLabel active={importing === 'folder'} on="导入中…" off="导入文件夹" />
          </Button>
        </div>
        <FileInput
          ref={archiveRef}
          accept=".zip,.md"
          aria-label="选择 Skill 压缩包或 SKILL.md"
          className="sr-only"
          onChange={event => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = '';
            void importFiles(files, [], 'archive');
          }}
        />
        <FileInput
          ref={folderRef}
          aria-label="选择 Skill 文件夹"
          className="sr-only"
          // 非标准属性：React 的类型里没有 webkitdirectory，用展开对象传进去。
          {...{ webkitdirectory: '', directory: '' }}
          onChange={event => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = '';
            void importFiles(files, files.map(relativePath), 'folder');
          }}
        />
      </ToolbarPopover>
      <ConfirmDialog
        open={confirming !== null}
        title={shownConfirm?.title ?? ''}
        message={shownConfirm?.message ?? ''}
        confirmText={shownConfirm?.confirmText ?? ''}
        variant={shownConfirm?.destructive ? 'destructive' : 'default'}
        onConfirm={() => settle(true)}
        onCancel={() => settle(false)}
      />
    </>
  );
}
