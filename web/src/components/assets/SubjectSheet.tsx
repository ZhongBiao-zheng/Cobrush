import { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { requestJson } from '@/api/http';
import { itemThumb, LIBRARY_CHANGED, type LibraryItem, type LibrarySubject } from '@/api/library';
import { BackIcon, CanvasIcon, CloseIcon, ImageIcon, UploadIcon } from '@/components/ui/icons';
import { Button } from '@/components/ui/button';
import { FileInput } from '@/components/ui/file-input';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { errorText } from '@/lib/errorText';
import { isImeKeyEvent } from '@/lib/ime';
import { MOTION_DURATION, MOTION_EASE, motionAvailable, prefersReducedMotion } from '@/lib/motion';
import { cn } from '@/lib/utils';
import { LibrarySourcePicker, sourceThumb, sourceTitle, type Source } from './LibrarySourcePicker';

export function SubjectSheet({ open, subject, items, onClose, onSaved }: {
  items: Record<string, LibraryItem>; open: boolean; subject?: LibrarySubject; onClose: () => void; onSaved: (id: string) => void;
}) {
  const [name, setName] = useState(subject?.name || '');
  const [handle, setHandle] = useState(subject?.handle || '');
  const [custom, setCustom] = useState(!!subject);
  const [description, setDescription] = useState(subject?.description || '');
  const [added, setAdded] = useState<Source[]>([]);
  const [cover, setCover] = useState(subject ? Math.max(0, subject.item_ids.indexOf(subject.cover_item_id || '')) : 0);
  const [picker, setPicker] = useState<'history' | 'canvas' | null>(null);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const urls = useRef<string[]>([]);
  const [removed, setRemoved] = useState<string[]>([]);
  const retained = (subject?.item_ids || []).filter(id => !removed.includes(id));
  const count = retained.length + added.length;
  const reduced = prefersReducedMotion();

  function removeItem(index: number) {
    if (index < retained.length) setRemoved(current => [...current, retained[index]]);
    else setAdded(current => current.filter((_, i) => i !== index - retained.length));
    setCover(current => current === index ? 0 : current > index ? current - 1 : current);
  }

  useEffect(() => {
    const held = urls.current;
    return () => held.forEach(url => URL.revokeObjectURL(url));
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || picker !== null || busy || isImeKeyEvent(event)) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, picker, busy, onClose]);

  useEffect(() => {
    if (custom || !name.trim()) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void requestJson<{ handle: string }>('/api/library/handle?name=' + encodeURIComponent(name), '读取标识', { signal: controller.signal })
        .then(r => { if (!controller.signal.aborted) setHandle(r.handle); }).catch(() => {});
    }, 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [name, custom]);

  function addFiles(files: File[]) {
    if (!files.length) return;
    if (count + files.length > 20) { setError('一个主体最多添加 20 个素材'); return; }
    setError('');
    setAdded(old => [...old, ...files.map(file => {
      const url = URL.createObjectURL(file); urls.current.push(url);
      return { type: 'upload' as const, file, url };
    })]);
  }

  async function save() {
    setBusy(true); setError('');
    try {
      const body = new FormData();
      let fileIndex = 0;
      const additions = added.map(s => {
        if (s.type === 'upload') { body.append('files', s.file); return { upload: fileIndex++ }; }
        if (s.type === 'library') return { item_id: s.item.id };
        if (s.type === 'canvas') return { project_id: s.project, version_id: s.version };
        return { job_id: s.row.job_id, output_index: s.row.output_index };
      });
      body.set('payload', JSON.stringify({ name, handle: custom ? handle : null, description, id: subject?.id,
        revision: subject?.revision, cover_index: count ? cover : null, additions, removed }));
      const saved = await requestJson<LibrarySubject>('/api/library/subject-editor', '保存主体', { method: 'POST', body });
      window.dispatchEvent(new Event(LIBRARY_CHANGED)); onSaved(saved.id); onClose();
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }

  if (!open) return null;

  const title = subject ? '编辑主体' : '新建主体';
  const previews = [
    ...retained.map(id => ({ url: items[id]?.kind === 'image' ? itemThumb(id) : undefined, title: items[id]?.title || '参考素材' })),
    ...added.map(s => ({ url: sourceThumb(s), title: sourceTitle(s) })),
  ];

  return (
    <motion.div
      role="region"
      aria-label={title}
      initial={motionAvailable() ? { opacity: 0, x: reduced ? 0 : 14 } : false}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: MOTION_DURATION.base, ease: MOTION_EASE.out }}
      className="absolute inset-0 z-20 flex min-h-0 flex-col bg-panel"
    >
      {/* 顶部返回导航（与文件夹详情保持一致，留在资产面板内部） */}
      <div aria-hidden={picker !== null} className="flex shrink-0 items-center gap-1 border-b border-border/60 px-2 py-1.5">
        <Button type="button" variant="ghost" size="icon" aria-label="返回" disabled={busy} className="size-8" onClick={onClose}>
          <BackIcon />
        </Button>
        <h3 className="truncate text-sm font-medium text-foreground">{title}</h3>
      </div>

      {/* 紧凑表单区 */}
      <div aria-hidden={picker !== null} className="min-h-0 flex-1 space-y-4 overflow-y-auto px-3 py-3">
        <div className="space-y-1.5">
          <div className="grid grid-cols-2 gap-2.5">
            <Label className="grid gap-1.5 text-xs text-muted-foreground">
              名称
              <Input
                autoFocus
                placeholder="如：红狐狸"
                className="h-8 text-xs text-foreground"
                value={name}
                maxLength={160}
                onChange={e => setName(e.target.value)}
              />
            </Label>
            <Label className="grid gap-1.5 text-xs text-muted-foreground">
              标识
              <span className="relative">
                <span aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 font-mono text-xs text-muted-foreground">@</span>
                <Input
                  placeholder="自动生成"
                  className="h-8 pl-7 font-mono text-xs text-foreground"
                  value={handle}
                  onChange={e => { setCustom(true); setHandle(e.target.value); }}
                />
              </span>
            </Label>
          </div>
          <p className="text-xs text-muted-foreground">
            提示词中输入 <span className="font-mono text-foreground">@{handle.trim() || '标识'}</span> 即可引用
          </p>
        </div>

        <Label className="grid gap-1.5 text-xs text-muted-foreground">
          描述
          <Textarea
            rows={3}
            placeholder="外貌、服装、画风等视觉特征…"
            className="min-h-20 resize-none text-xs text-foreground"
            value={description}
            onChange={e => setDescription(e.target.value)}
          />
        </Label>

        <div className="space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-muted-foreground">参考素材</span>
            <span className="tabular-nums text-muted-foreground">{count}/20</span>
          </div>

          <div
            className={cn(
              'rounded-lg border p-2.5 transition-colors',
              count ? 'border-border bg-card/60' : 'border-dashed border-border bg-card/40 py-4',
              dragging && 'border-primary bg-primary/10',
            )}
            onDragOver={e => { e.preventDefault(); setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={e => {
              e.preventDefault();
              setDragging(false);
              addFiles(Array.from(e.dataTransfer.files));
            }}
          >
            {previews.length > 0 && (
              <div className="mb-2.5 grid grid-cols-3 gap-1.5 sm:grid-cols-4">
                {previews.map((item, i) => (
                  <div key={i} className="group relative">
                    <Button
                      type="button"
                      variant="ghost"
                      data-press="none"
                      aria-label={'设为封面 ' + (i + 1)}
                      aria-pressed={cover === i}
                      className="relative aspect-square h-auto w-full overflow-hidden rounded-md border-0 bg-secondary p-0 hover:border-transparent hover:bg-transparent hover:backdrop-blur-none aria-pressed:ring-2 aria-pressed:ring-primary"
                      onClick={() => setCover(i)}
                    >
                      {item.url ? (
                        <img className="size-full object-cover media-edge" src={item.url} alt={item.title} />
                      ) : (
                        <span className="line-clamp-2 px-1.5 text-xs text-muted-foreground">{item.title}</span>
                      )}
                      {i === cover && (
                        <span className="pointer-events-none absolute bottom-1 left-1 rounded-sm bg-primary px-1 py-0.5 text-xs font-medium leading-none text-primary-foreground">
                          封面
                        </span>
                      )}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={'移除 ' + item.title}
                      disabled={busy}
                      className="absolute right-1 top-1 size-5 rounded-full border-0 bg-scrim text-white opacity-0 transition-opacity duration-150 hover:border-transparent hover:bg-scrim-strong hover:text-white hover:backdrop-blur-none group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"
                      onClick={() => removeItem(i)}
                    >
                      <CloseIcon size="sm" />
                    </Button>
                  </div>
                ))}
              </div>
            )}

            <FileInput ref={input} multiple onChange={e => { addFiles(Array.from(e.target.files || [])); e.target.value = ''; }} />

            <div className="flex flex-wrap items-center justify-center gap-1.5">
              <Button type="button" size="sm" variant="secondary" className="h-7 gap-1 px-2 text-xs" disabled={count >= 20} onClick={() => input.current?.click()}>
                <UploadIcon size="sm" />本地上传
              </Button>
              <Button type="button" size="sm" variant="outline" className="h-7 gap-1 px-2 text-xs" disabled={count >= 20} onClick={() => setPicker('history')}>
                <ImageIcon size="sm" />从历史选
              </Button>
              <Button type="button" size="sm" variant="outline" className="h-7 gap-1 px-2 text-xs" disabled={count >= 20} onClick={() => setPicker('canvas')}>
                <CanvasIcon size="sm" />从画布选
              </Button>
            </div>

            {count === 0 && (
              <p className="mt-2 text-center text-xs text-muted-foreground">
                支持拖拽图片到此，点击已选图可切换封面
              </p>
            )}
          </div>
        </div>

        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      </div>

      {/* 底部固定操作栏 */}
      <div aria-hidden={picker !== null} className="flex shrink-0 items-center justify-end gap-2 border-t border-border/60 bg-panel px-3 py-2.5">
        <Button type="button" variant="ghost" size="sm" className="h-8 text-xs" disabled={busy} onClick={onClose}>
          取消
        </Button>
        <Button type="button" size="sm" className="h-8 px-4 text-xs" disabled={!name.trim() || busy || (custom && !handle.trim())} onClick={() => void save()}>
          保存
        </Button>
      </div>

      {/* 内联二级选图视图（仍在面板内部，返回时完整保留已填表单） */}
      <LibrarySourcePicker
        open={picker !== null}
        initial={picker || 'history'}
        onClose={() => setPicker(null)}
        limit={20 - count}
        onChoose={rows => setAdded(a => [...a, ...rows])}
      />
    </motion.div>
  );
}
