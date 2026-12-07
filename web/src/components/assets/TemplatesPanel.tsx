import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AnimatePresence, LayoutGroup, motion, useIsPresent } from 'motion/react';
import { deleteRecipe, listRecipes, updateRecipe, type CanvasRecipe } from '@/api/recipes';
import { deleteTemplate, duplicateTemplate, listTemplates, renameTemplate, templateCoverUrl, type CanvasTemplate } from '@/api/templates';
import { restoreTrash } from '@/api/trash';
import { CanvasRecipeApplyDialog } from '@/components/canvas/CanvasRecipeApplyDialog';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { AddIcon, CopyIcon, DeleteIcon, EditIcon, GridIcon, MoreIcon, ParamsIcon } from '@/components/ui/icons';
import { errorText } from '@/lib/errorText';
import { MOTION_DURATION, MOTION_EASE, motionAvailable, prefersReducedMotion } from '@/lib/motion';
import { notify } from '@/lib/notify';
import { loadUiPrefs, saveUiPref } from '@/lib/uiPrefs';
import { TemplateNameDialog } from './TemplateNameDialog';
import { useRetainedSession } from '@/components/ui/retained';

const reveal = 'opacity-0 group-hover:opacity-100 group-has-[:focus-visible]:opacity-100 [@media(hover:none)]:opacity-100';
const scrollKey = 'asset-templates-scroll';

export function TemplatesPanel({
  refreshKey,
  onAdd,
  onApplyRecipe,
}: {
  refreshKey?: number;
  onAdd?: (id: string) => Promise<void>;
  onApplyRecipe?: (recipeId: string, paramValues: Record<string, string | number | boolean>) => Promise<void>;
}) {
  const [items, setItems] = useState<CanvasTemplate[] | null>(null);
  const [recipes, setRecipes] = useState<CanvasRecipe[]>([]);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deletingRecipeId, setDeletingRecipeId] = useState<string | null>(null);
  const [editing, setEditing] = useState<CanvasTemplate | null>(null);
  const [editingRecipe, setEditingRecipe] = useState<CanvasRecipe | null>(null);
  const [applyingRecipe, setApplyingRecipe] = useState<CanvasRecipe | null>(null);
  const shownEditing = useRetainedSession(editing);
  const shownEditingRecipe = useRetainedSession(editingRecipe);
  const shownApplyingRecipe = useRetainedSession(applyingRecipe);
  const list = useRef<HTMLDivElement>(null);
  const scrollTop = useRef<number | null>(null);
  const restoreTop = useRef<number | null>(null);
  useEffect(() => {
    let active = true;
    void Promise.all([
      listTemplates(),
      listRecipes().catch(() => ({ items: [] as CanvasRecipe[] })),
      loadUiPrefs(),
    ]).then(([page, recipePage, prefs]) => {
      if (!active) return;
      restoreTop.current = scrollTop.current ?? Number(prefs?.[scrollKey] ?? 0);
      setItems(page.items);
      setRecipes(recipePage.items);
      setError('');
    }).catch(cause => { if (active) setError(errorText(cause)); });
    return () => { active = false; };
  }, [reload, refreshKey]);
  useLayoutEffect(() => {
    if (list.current && restoreTop.current !== null) list.current.scrollTop = restoreTop.current;
    restoreTop.current = null;
  }, [items]);
  useEffect(() => () => { if (scrollTop.current !== null) void saveUiPref(scrollKey, scrollTop.current); }, []);

  async function action(run: () => Promise<unknown>) {
    setBusy(true);
    try { await run(); }
    catch (cause) { notify.error(errorText(cause)); }
    finally { setBusy(false); }
  }
  async function remove(id: string) {
    setDeletingId(id);
    try {
      const receipt = await deleteTemplate(id);
      setItems(current => current?.filter(item => item.id !== id) ?? null);
      setReload(value => value + 1);
      notify.undo('已移至回收站', () => { void action(async () => {
        await restoreTrash(receipt.trash_id);
        setReload(value => value + 1);
      }); });
    } finally {
      setDeletingId(null);
    }
  }
  async function removeRecipe(id: string) {
    setDeletingRecipeId(id);
    try {
      const receipt = await deleteRecipe(id);
      setRecipes(current => current.filter(item => item.id !== id));
      setReload(value => value + 1);
      notify.undo('已移至回收站', () => { void action(async () => {
        await restoreTrash(receipt.trash_id);
        setReload(value => value + 1);
      }); });
    } finally {
      setDeletingRecipeId(null);
    }
  }
  async function copyRecipeJson(recipe: CanvasRecipe) {
    try {
      await navigator.clipboard.writeText(JSON.stringify(recipe, null, 2));
      notify.info('已复制配方 JSON');
    } catch (cause) {
      notify.error(errorText(cause));
    }
  }
  if (error) return <div role="alert" className="p-3 text-sm">{error}
    <Button variant="ghost" onClick={() => setReload(value => value + 1)}>重试</Button></div>;
  if (!items) return null;
  const visibleItems = items.filter(item => item.id !== deletingId);
  const visibleRecipes = recipes.filter(item => item.id !== deletingRecipeId);
  const animated = motionAvailable();
  const reduced = prefersReducedMotion();
  return <div ref={list} onScroll={event => { scrollTop.current = event.currentTarget.scrollTop; }}
    className="min-h-0 flex-1 space-y-6 overflow-y-auto p-3">
    {/* 删除时退场卡片被 popLayout 移出布局，网格当帧变矮；下方「参数化配方」「团队共享」和补位的卡片在同一个
        LayoutGroup 里用同一组过渡平移，不会先跳上去再被卡片压住。 */}
    <LayoutGroup>
    <section aria-label="我的"><h3 className="mb-2 text-sm font-medium">我的</h3>
      <div className="relative grid grid-cols-2 gap-2">
        <AnimatePresence initial={false} mode="popLayout">{visibleItems.map(item =>
          <motion.div key={item.id} layout={animated && !reduced ? 'position' : false}
            initial={animated ? 'hidden' : false} animate="shown" exit={animated ? 'hidden' : undefined}
            transition={cardTransition}>
            <TemplateCard item={item} busy={busy} reduced={reduced} onEdit={() => setEditing(item)}
              onAdd={onAdd && (() => void action(() => onAdd(item.id)))}
              onDuplicate={() => void action(async () => {
                await duplicateTemplate(item.id);
                setReload(value => value + 1);
              })}
              onDelete={() => void action(() => remove(item.id))} />
          </motion.div>
        )}</AnimatePresence>
      </div>
      {visibleItems.length === 0 && <div className="space-y-1 py-6 text-center">
        <p className="text-sm">还没有模板</p>
        <p className="text-xs text-muted-foreground">在画布里选中一个组，点「存为模板」</p>
      </div>}
    </section>
    <motion.section aria-label="参数化配方" layout={animated && !reduced ? 'position' : false} transition={cardTransition}>
      <h3 className="mb-2 text-sm font-medium">参数化配方</h3>
      {visibleRecipes.length > 0 ? (
        <div className="grid gap-2">
          {visibleRecipes.map(recipe => (
            <div key={recipe.id} role="group" aria-label={recipe.name}
              className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-2">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <ParamsIcon size="sm" className="shrink-0 text-muted-foreground" />
                  <span className="truncate text-sm font-medium">{recipe.name}</span>
                </div>
                <p className="mt-0.5 truncate text-xs text-muted-foreground tabular-nums">
                  {recipe.node_count} 个节点 · {recipe.params.length} 个参数
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {onApplyRecipe && (
                  <Button size="sm" variant="secondary" className="h-7" disabled={busy}
                    onClick={() => setApplyingRecipe(recipe)}>应用</Button>
                )}
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button size="icon" variant="ghost" aria-label={`${recipe.name} 配方操作`} disabled={busy} className="size-7">
                      <MoreIcon />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onSelect={() => void copyRecipeJson(recipe)}><CopyIcon />复制 JSON</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setEditingRecipe(recipe)}><EditIcon />重命名</DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem destructive onSelect={() => void action(() => removeRecipe(recipe.id))}><DeleteIcon />删除</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <p className="py-3 text-center text-xs text-muted-foreground">在画布选中节点，右键「捕获为配方」</p>
      )}
    </motion.section>
    <motion.section aria-label="团队共享" layout={animated && !reduced ? 'position' : false} transition={cardTransition}>
      <h3 className="mb-2 text-sm font-medium">团队共享</h3>
      <p className="py-3 text-center text-xs text-muted-foreground">还没有模板</p>
    </motion.section>
    </LayoutGroup>
    {shownEditing && <TemplateNameDialog key={shownEditing.session} open={Boolean(editing)} title="重命名" initialName={shownEditing.value.name}
      onClose={() => setEditing(null)}
      onSave={async name => { await renameTemplate(shownEditing.value.id, name); setReload(value => value + 1); }} />}
    {shownEditingRecipe && <TemplateNameDialog key={`recipe-${shownEditingRecipe.session}`} open={Boolean(editingRecipe)} title="重命名配方" initialName={shownEditingRecipe.value.name}
      onClose={() => setEditingRecipe(null)}
      onSave={async name => { await updateRecipe(shownEditingRecipe.value.id, { name }); setReload(value => value + 1); }} />}
    {shownApplyingRecipe && onApplyRecipe && <CanvasRecipeApplyDialog key={`apply-${shownApplyingRecipe.session}`} open={Boolean(applyingRecipe)} recipe={shownApplyingRecipe.value}
      onClose={() => setApplyingRecipe(null)}
      onApply={onApplyRecipe} />}
  </div>;
}


const cardTransition = { duration: MOTION_DURATION.slow, ease: MOTION_EASE.inOut };

function TemplateCard({ item, busy, reduced, onAdd, onEdit, onDuplicate, onDelete }: {
  item: CanvasTemplate; busy: boolean; reduced: boolean; onAdd?: () => void;
  onEdit: () => void; onDuplicate: () => void; onDelete: () => void;
}) {
  const present = useIsPresent();
  return <motion.div className="overflow-hidden" transition={cardTransition}
    variants={{ shown: { opacity: 1, height: 'auto' }, hidden: reduced ? { opacity: 0 } : { opacity: 0, height: 0 } }}>
    <article aria-label={item.name} aria-hidden={!present} className="group media-edge relative isolate grid aspect-[4/3] place-items-center overflow-hidden rounded-md bg-muted">
      {item.cover ? <img className="absolute inset-0 size-full object-cover" alt="" loading="lazy" src={templateCoverUrl(item.id)} />
        : <GridIcon size="xl" className="text-muted-foreground" />}
      <span aria-hidden="true" className={`pointer-events-none absolute inset-0 bg-scrim transition-opacity ${reveal}`}
        style={{ transitionDuration: `${MOTION_DURATION.fast}s` }} />
      <span className="absolute bottom-1.5 left-1.5 max-w-[90%] truncate rounded-sm bg-scrim px-1.5 py-0.5 text-sm font-medium text-white">{item.name}</span>
      <span className="absolute right-1.5 top-1.5 rounded-sm bg-scrim px-1.5 py-0.5 text-xs tabular-nums text-white">{item.node_count} 个节点</span>
      {onAdd && <Button size="sm" className={`relative h-7 ${reveal}`} disabled={busy || !present}
        onClick={onAdd}><AddIcon />添加到画布</Button>}
      <DropdownMenu><DropdownMenuTrigger asChild>
        <Button size="icon" variant="ghost" aria-label={`${item.name} 更多操作`} disabled={busy || !present}
          className={`absolute left-1.5 top-1.5 size-6 rounded-full bg-scrim text-white data-[state=open]:opacity-100 ${reveal}`}><MoreIcon /></Button>
      </DropdownMenuTrigger><DropdownMenuContent align="start">
        <DropdownMenuItem onSelect={onEdit}><EditIcon />重命名</DropdownMenuItem>
        <DropdownMenuItem onSelect={onDuplicate}><CopyIcon />创建副本</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem destructive onSelect={onDelete}><DeleteIcon />删除</DropdownMenuItem>
      </DropdownMenuContent></DropdownMenu>
    </article>
  </motion.div>;
}
