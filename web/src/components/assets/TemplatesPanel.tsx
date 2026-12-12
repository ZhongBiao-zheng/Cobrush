import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useIsPresent } from 'motion/react';
import { deleteRecipe, listRecipes, updateRecipe, type CanvasRecipe, type RecipeParamSpec } from '@/api/recipes';
import { deleteTemplate, duplicateTemplate, listTemplates, renameTemplate, templateCoverUrl, type CanvasTemplate } from '@/api/templates';
import { restoreTrash } from '@/api/trash';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import {
  BackIcon,
  CloseIcon,
  CopyIcon,
  DeleteIcon,
  EditIcon,
  GridIcon,
  LoadingIcon,
  MoreIcon,
  ParamsIcon,
  SearchIcon,
} from '@/components/ui/icons';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useRetainedSession } from '@/components/ui/retained';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { errorText } from '@/lib/errorText';
import { MOTION_DURATION, MOTION_EASE, motionAvailable, prefersReducedMotion } from '@/lib/motion';
import { notify } from '@/lib/notify';
import { loadUiPrefs, saveUiPref } from '@/lib/uiPrefs';
import { cn } from '@/lib/utils';
import { TemplateNameDialog } from './TemplateNameDialog';

const scrollKey = 'asset-templates-scroll';
const cardTransition = { duration: MOTION_DURATION.slow, ease: MOTION_EASE.inOut };

const GRID_COLS_CLASS: Record<number, string> = {
  2: 'grid-cols-2',
  3: 'grid-cols-3',
  4: 'grid-cols-4',
  5: 'grid-cols-5',
};

type DetailSelection =
  | { kind: 'template'; item: CanvasTemplate }
  | { kind: 'recipe'; item: CanvasRecipe };

function initialParamValues(params: RecipeParamSpec[]): Record<string, string | boolean> {
  const result: Record<string, string | boolean> = {};
  for (const param of params) {
    if (param.type === 'boolean') result[param.name] = Boolean(param.default);
    else if (param.default === null || param.default === undefined) result[param.name] = '';
    else result[param.name] = String(param.default);
  }
  return result;
}

export function TemplatesPanel({
  refreshKey,
  onAdd,
  onApplyRecipe,
  columns = 2,
  viewMode = 'grid',
}: {
  refreshKey?: number;
  onAdd?: (id: string) => Promise<void>;
  onApplyRecipe?: (recipeId: string, paramValues: Record<string, string | number | boolean>) => Promise<void>;
  columns?: number;
  viewMode?: 'grid' | 'list';
}) {
  const [items, setItems] = useState<CanvasTemplate[] | null>(null);
  const [recipes, setRecipes] = useState<CanvasRecipe[] | null>(null);
  const [query, setQuery] = useState('');
  const [templateError, setTemplateError] = useState('');
  const [recipeError, setRecipeError] = useState('');
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deletingRecipeId, setDeletingRecipeId] = useState<string | null>(null);
  const [editing, setEditing] = useState<CanvasTemplate | null>(null);
  const [editingRecipe, setEditingRecipe] = useState<CanvasRecipe | null>(null);
  const [detail, setDetail] = useState<DetailSelection | null>(null);
  const [paramValues, setParamValues] = useState<Record<string, string | boolean>>({});
  const [paramError, setParamError] = useState('');

  const shownEditing = useRetainedSession(editing);
  const shownEditingRecipe = useRetainedSession(editingRecipe);
  const list = useRef<HTMLDivElement>(null);
  const scrollTop = useRef<number | null>(null);
  const [savedTop, setSavedTop] = useState(0);

  useEffect(() => {
    let active = true;
    setTemplateError('');
    setRecipeError('');
    void listTemplates().then(page => {
      if (active) setItems(page.items);
    }).catch(cause => {
      if (active) { setItems(null); setTemplateError(errorText(cause)); }
    });
    void listRecipes().then(page => {
      if (active) setRecipes(page.items);
    }).catch(cause => {
      if (active) { setRecipes(null); setRecipeError(errorText(cause)); }
    });
    void loadUiPrefs().then(prefs => {
      if (active) setSavedTop(Number(prefs?.[scrollKey] ?? 0));
    });
    return () => { active = false; };
  }, [reload, refreshKey]);

  useEffect(() => () => {
    if (scrollTop.current !== null) void saveUiPref(scrollKey, scrollTop.current);
  }, []);

  // 详情页打开时同步最新标题与列表数据
  const resolvedDetail = useMemo<DetailSelection | null>(() => {
    if (!detail) return null;
    if (detail.kind === 'template') {
      const latest = items?.find(t => t.id === detail.item.id);
      return latest ? { kind: 'template', item: latest } : null;
    }
    const latest = recipes?.find(r => r.id === detail.item.id);
    return latest ? { kind: 'recipe', item: latest } : null;
  }, [detail, items, recipes]);

  // 两栏可独立展示。等列表高度稳定后再恢复滚动位置，用户已滚动时优先用当前位置。
  useLayoutEffect(() => {
    if (list.current && !resolvedDetail && (items || templateError) && (recipes || recipeError)) {
      list.current.scrollTop = scrollTop.current ?? savedTop;
    }
  }, [items, recipes, recipeError, templateError, resolvedDetail, savedTop]);

  function openDetail(next: DetailSelection) {
    setDetail(next);
    setParamError('');
    if (next.kind === 'recipe') {
      setParamValues(initialParamValues(next.item.params));
    }
  }

  async function action(run: () => Promise<unknown>) {
    setBusy(true);
    try { await run(); }
    catch (cause) { notify.error(errorText(cause)); }
    finally { setBusy(false); }
  }

  async function remove(id: string) {
    setDeletingId(id);
    if (detail?.kind === 'template' && detail.item.id === id) setDetail(null);
    try {
      const receipt = await deleteTemplate(id);
      setItems(current => current?.filter(item => item.id !== id) ?? null);
      setReload(value => value + 1);
      notify.undo('已移至回收站', () => {
        void action(async () => {
          await restoreTrash(receipt.trash_id);
          setReload(value => value + 1);
        });
      });
    } finally {
      setDeletingId(null);
    }
  }

  async function removeRecipe(id: string) {
    setDeletingRecipeId(id);
    if (detail?.kind === 'recipe' && detail.item.id === id) setDetail(null);
    try {
      const receipt = await deleteRecipe(id);
      setRecipes(current => current?.filter(item => item.id !== id) ?? null);
      setReload(value => value + 1);
      notify.undo('已移至回收站', () => {
        void action(async () => {
          await restoreTrash(receipt.trash_id);
          setReload(value => value + 1);
        });
      });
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

  async function submitRecipeDetail(recipe: CanvasRecipe) {
    if (!onApplyRecipe || busy) return;
    const parsed: Record<string, string | number | boolean> = {};
    for (const param of recipe.params) {
      const raw = paramValues[param.name];
      if (param.type === 'boolean') {
        parsed[param.name] = Boolean(raw);
      } else if (param.type === 'number') {
        const text = String(raw ?? '').trim();
        if (!text) {
          setParamError(`请填写数字参数「${param.label || param.name}」`);
          return;
        }
        const num = Number(text);
        if (!Number.isFinite(num)) {
          setParamError(`参数「${param.label || param.name}」需要合法数字`);
          return;
        }
        parsed[param.name] = num;
      } else {
        parsed[param.name] = String(raw ?? '');
      }
    }
    setParamError('');
    await action(() => onApplyRecipe(recipe.id, parsed));
  }

  function loadStatus(error: string) {
    if (!error) return <div role="status" aria-label="加载中" className="delayed-reveal grid place-items-center py-3">
      <LoadingIcon className="animate-spin text-muted-foreground" />
    </div>;
    return <div role="alert" className="break-words text-sm">
      {error}
      <Button variant="ghost" onClick={() => setReload(value => value + 1)}>重试</Button>
    </div>;
  }

  const q = query.trim().toLowerCase();
  const visibleItems = (items ?? []).filter(item => item.id !== deletingId && (!q || item.name.toLowerCase().includes(q)));
  const visibleRecipes = (recipes ?? []).filter(
    item => item.id !== deletingRecipeId && (!q || item.name.toLowerCase().includes(q) || item.description.toLowerCase().includes(q)),
  );
  const animated = motionAvailable();
  const reduced = prefersReducedMotion();
  const gridClass = GRID_COLS_CLASS[Math.min(5, Math.max(2, columns))] ?? 'grid-cols-2';

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <AnimatePresence initial={false}>
        {resolvedDetail ? (
          /* 面板内展开详情态（对照参考图 4：顶部返回 + 预览大图 + 标题/标签/节点数 + 底部固定「添加到当前画布」） */
          <motion.div
            key={`detail-${resolvedDetail.kind}-${resolvedDetail.item.id}`}
            initial={animated ? { opacity: 0, x: reduced ? 0 : 16 } : false}
            animate={{ opacity: 1, x: 0, pointerEvents: 'auto' }}
            exit={{ opacity: 0, x: reduced ? 0 : 16, pointerEvents: 'none', transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } }}
            transition={{ duration: MOTION_DURATION.base, ease: MOTION_EASE.out }}
            className="absolute inset-0 flex min-h-0 flex-col bg-panel"
          >
            <div className="flex shrink-0 items-center justify-between px-3 py-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="-ml-1.5 h-8 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
                onClick={() => setDetail(null)}
              >
                <BackIcon size="sm" />全部模板
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button type="button" variant="ghost" size="icon" aria-label="更多操作" className="size-7">
                    <MoreIcon size="sm" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {resolvedDetail.kind === 'template' ? (
                    <>
                      <DropdownMenuItem onSelect={() => setEditing(resolvedDetail.item)}><EditIcon />重命名</DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => void action(async () => {
                        await duplicateTemplate(resolvedDetail.item.id);
                        setReload(v => v + 1);
                      })}><CopyIcon />创建副本</DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem destructive onSelect={() => void action(() => remove(resolvedDetail.item.id))}><DeleteIcon />删除</DropdownMenuItem>
                    </>
                  ) : (
                    <>
                      <DropdownMenuItem onSelect={() => void copyRecipeJson(resolvedDetail.item)}><CopyIcon />复制 JSON</DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setEditingRecipe(resolvedDetail.item)}><EditIcon />重命名</DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem destructive onSelect={() => void action(() => removeRecipe(resolvedDetail.item.id))}><DeleteIcon />删除</DropdownMenuItem>
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 pb-4">
              {resolvedDetail.kind === 'template' ? (
                <>
                  <div className="media-edge relative grid aspect-[16/10] place-items-center overflow-hidden rounded-lg bg-card">
                    {resolvedDetail.item.cover ? (
                      <img src={templateCoverUrl(resolvedDetail.item.id)} alt="" className="size-full object-cover" />
                    ) : (
                      <GridIcon size="xl" className="text-muted-foreground" />
                    )}
                  </div>
                  <div className="space-y-2">
                    <h3 className="text-base font-medium text-foreground">{resolvedDetail.item.name}</h3>
                    <div className="flex items-center gap-2">
                      <Badge variant="secondary">workflow</Badge>
                    </div>
                    <p className="text-xs tabular-nums text-muted-foreground">{resolvedDetail.item.node_count} 个节点</p>
                  </div>
                </>
              ) : (
                <>
                  <div className="grid aspect-[16/9] place-items-center rounded-lg border border-border bg-card">
                    <div className="flex flex-col items-center gap-2 text-muted-foreground">
                      <ParamsIcon size="xl" />
                      <span className="text-xs tabular-nums">
                        {resolvedDetail.item.node_count} 个节点 · {resolvedDetail.item.connection_count} 条连线
                      </span>
                    </div>
                  </div>
                  <div className="space-y-2">
                    <h3 className="text-base font-medium text-foreground">{resolvedDetail.item.name}</h3>
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="secondary">参数化配方</Badge>
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {resolvedDetail.item.node_count} 个节点 · {resolvedDetail.item.params.length} 个参数
                      </span>
                    </div>
                    {resolvedDetail.item.description && (
                      <p className="text-xs text-muted-foreground">{resolvedDetail.item.description}</p>
                    )}
                  </div>

                  {resolvedDetail.item.params.length > 0 && (
                    <div className="space-y-3 border-t border-border/60 pt-3">
                      {resolvedDetail.item.params.map(param => {
                        const fieldId = `inline-recipe-param-${param.name}`;
                        const displayLabel = param.label || param.name;
                        if (param.type === 'boolean') {
                          return (
                            <div key={param.name} className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2">
                              <div className="min-w-0">
                                <Label htmlFor={fieldId}>{displayLabel}</Label>
                                {param.description && <p className="text-xs text-muted-foreground">{param.description}</p>}
                              </div>
                              <Switch
                                id={fieldId}
                                aria-label={displayLabel}
                                checked={Boolean(paramValues[param.name])}
                                disabled={busy}
                                onCheckedChange={checked => setParamValues(current => ({ ...current, [param.name]: checked }))}
                              />
                            </div>
                          );
                        }
                        const strVal = String(paramValues[param.name] ?? '');
                        const multiline = param.type === 'string' && (strVal.length > 48 || strVal.includes('\n'));
                        return (
                          <div key={param.name} className="grid gap-1.5">
                            <Label htmlFor={fieldId} className="text-xs">
                              {displayLabel}
                              <span className="ml-1.5 font-normal text-muted-foreground">${`{${param.name}}`}</span>
                            </Label>
                            {multiline ? (
                              <Textarea
                                id={fieldId}
                                aria-label={displayLabel}
                                value={strVal}
                                disabled={busy}
                                onChange={event => setParamValues(current => ({ ...current, [param.name]: event.target.value }))}
                              />
                            ) : (
                              <Input
                                id={fieldId}
                                aria-label={displayLabel}
                                inputMode={param.type === 'number' ? 'decimal' : undefined}
                                value={strVal}
                                disabled={busy}
                                onChange={event => setParamValues(current => ({ ...current, [param.name]: event.target.value }))}
                              />
                            )}
                          </div>
                        );
                      })}
                      {paramError && <p role="alert" className="text-xs text-destructive">{paramError}</p>}
                    </div>
                  )}
                </>
              )}
            </div>

            <div className="shrink-0 space-y-2 border-t border-border/80 bg-panel px-4 py-3">
              {resolvedDetail.kind === 'template' ? (
                <>
                  <Button
                    type="button"
                    className="w-full"
                    disabled={busy || !onAdd}
                    onClick={() => onAdd && void action(() => onAdd(resolvedDetail.item.id))}
                  >
                    添加到当前画布
                  </Button>
                  {!onAdd && (
                    <p className="text-center text-xs text-muted-foreground">请先打开可编辑的画布，再添加模板。</p>
                  )}
                </>
              ) : (
                <>
                  <Button
                    type="button"
                    className="w-full"
                    disabled={busy || !onApplyRecipe}
                    onClick={() => void submitRecipeDetail(resolvedDetail.item)}
                  >
                    添加到当前画布
                  </Button>
                  {!onApplyRecipe && (
                    <p className="text-center text-xs text-muted-foreground">请先打开可编辑的画布，再添加模板。</p>
                  )}
                </>
              )}
            </div>
          </motion.div>
        ) : (
          /* 列表视图（对照参考图 3：常驻搜索 + 干净图面缩略卡 + 卡下独立标题） */
          <motion.div
            key="templates-list"
            ref={list}
            initial={animated ? { opacity: 0 } : false}
            animate={{ opacity: 1, pointerEvents: 'auto' }}
            exit={{ opacity: 0, pointerEvents: 'none', transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } }}
            transition={{ duration: MOTION_DURATION.base, ease: MOTION_EASE.subtle }}
            onScroll={event => { scrollTop.current = event.currentTarget.scrollTop; }}
            className="min-h-0 flex-1 space-y-5 overflow-y-auto p-3"
          >
            <div className="relative">
              <SearchIcon size="sm" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label="搜索模板"
                placeholder="搜索模板"
                value={query}
                className="h-8 rounded-full bg-card/60 pl-8 pr-8 text-xs"
                onChange={e => setQuery(e.target.value)}
              />
              {query && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="清空搜索"
                  className="absolute right-1 top-1/2 size-6 -translate-y-1/2 rounded-full"
                  onClick={() => setQuery('')}
                >
                  <CloseIcon size="sm" />
                </Button>
              )}
            </div>

            <section aria-label="我的">
              <h3 className="mb-2 text-xs font-medium text-muted-foreground">我的模板</h3>
              {visibleItems.length > 0 && (
                <div className={cn(viewMode === 'list' ? 'space-y-1.5' : `grid gap-3 ${gridClass}`)}>
                  <AnimatePresence initial={false}>
                    {visibleItems.map(item => (
                      <motion.div
                        key={item.id}
                        initial={animated ? 'hidden' : false}
                        animate="shown"
                        exit={animated ? 'hidden' : undefined}
                        transition={cardTransition}
                      >
                        <TemplateCard
                          item={item}
                          busy={busy}
                          reduced={reduced}
                          listMode={viewMode === 'list'}
                          onOpen={() => openDetail({ kind: 'template', item })}
                          onAdd={onAdd && (() => void action(() => onAdd(item.id)))}
                          onEdit={() => setEditing(item)}
                          onDuplicate={() => void action(async () => {
                            await duplicateTemplate(item.id);
                            setReload(value => value + 1);
                          })}
                          onDelete={() => void action(() => remove(item.id))}
                        />
                      </motion.div>
                    ))}
                  </AnimatePresence>
                </div>
              )}
              {!items ? loadStatus(templateError) : visibleItems.length === 0 && (
                <div className="space-y-1 py-6 text-center">
                  <p className="text-sm">{q ? '没有匹配的模板' : '还没有模板'}</p>
                  {!q && <p className="text-xs text-muted-foreground">在画布里选中一个组，点「存为模板」</p>}
                </div>
              )}
            </section>

            <section aria-label="参数化配方">
                <h3 className="mb-2 text-xs font-medium text-muted-foreground">参数化配方</h3>
                {!recipes ? loadStatus(recipeError) : visibleRecipes.length > 0 ? (
                  <div className={cn(viewMode === 'list' ? 'space-y-1.5' : `grid gap-3 ${gridClass}`)}>
                    {visibleRecipes.map(recipe => (
                      <div key={recipe.id} role="group" aria-label={recipe.name} className="group min-w-0">
                        {viewMode === 'list' ? (
                          <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-2 transition-colors hover:bg-secondary/40">
                            <Button
                              type="button"
                              variant="ghost"
                              data-press="none"
                              className="flex h-auto min-w-0 flex-1 items-center justify-start gap-2 border-0 p-0 text-left font-normal hover:border-transparent hover:bg-transparent hover:backdrop-blur-none"
                              onClick={() => openDetail({ kind: 'recipe', item: recipe })}
                            >
                              <ParamsIcon size="sm" className="shrink-0 text-muted-foreground" />
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-sm font-medium text-foreground">{recipe.name}</span>
                                <span className="block truncate text-xs tabular-nums text-muted-foreground">
                                  {recipe.node_count} 个节点 · {recipe.params.length} 个参数
                                </span>
                              </span>
                            </Button>
                            {onApplyRecipe && (
                              <Button size="sm" variant="secondary" className="h-7 shrink-0" disabled={busy} onClick={() => openDetail({ kind: 'recipe', item: recipe })}>
                                应用
                              </Button>
                            )}
                            <RecipeMenu
                              recipe={recipe}
                              busy={busy}
                              onCopy={() => void copyRecipeJson(recipe)}
                              onRename={() => setEditingRecipe(recipe)}
                              onDelete={() => void action(() => removeRecipe(recipe.id))}
                            />
                          </div>
                        ) : (
                          <>
                            <div className="relative aspect-[4/3] overflow-hidden rounded-lg border border-border bg-card transition-colors duration-150 group-hover:border-input group-hover:bg-secondary/40">
                              <Button
                                type="button"
                                variant="ghost"
                                data-press="none"
                                aria-label={recipe.name}
                                className="grid size-full place-items-center rounded-lg border-0 p-0 hover:border-transparent hover:bg-transparent hover:backdrop-blur-none"
                                onClick={() => openDetail({ kind: 'recipe', item: recipe })}
                              >
                                <div className="flex flex-col items-center gap-1.5 text-muted-foreground">
                                  <ParamsIcon size="xl" />
                                  <span className="text-xs tabular-nums">{recipe.node_count} 个节点 · {recipe.params.length} 个参数</span>
                                </div>
                              </Button>
                              <div className="absolute right-1.5 top-1.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                                <RecipeMenu
                                  recipe={recipe}
                                  busy={busy}
                                  onCopy={() => void copyRecipeJson(recipe)}
                                  onRename={() => setEditingRecipe(recipe)}
                                  onDelete={() => void action(() => removeRecipe(recipe.id))}
                                />
                              </div>
                            </div>
                            <div className="mt-1.5 flex items-center justify-between gap-1 px-0.5">
                              <span className="truncate text-sm font-medium text-foreground">{recipe.name}</span>
                              {onApplyRecipe && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className="h-6 shrink-0 px-1.5 text-xs text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"
                                  disabled={busy}
                                  onClick={() => openDetail({ kind: 'recipe', item: recipe })}
                                >
                                  应用
                                </Button>
                              )}
                            </div>
                          </>
                        )}
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="py-3 text-center text-xs text-muted-foreground">{q ? '没有匹配的配方' : '在画布选中节点，右键「捕获为配方」'}</p>
                )}
            </section>

            <section aria-label="团队共享">
              <h3 className="mb-2 text-xs font-medium text-muted-foreground">团队共享</h3>
              <p className="py-3 text-center text-xs text-muted-foreground">还没有模板</p>
            </section>
          </motion.div>
        )}
      </AnimatePresence>

      {shownEditing && (
        <TemplateNameDialog
          key={shownEditing.session}
          open={Boolean(editing)}
          title="重命名"
          initialName={shownEditing.value.name}
          onClose={() => setEditing(null)}
          onSave={async name => { await renameTemplate(shownEditing.value.id, name); setReload(value => value + 1); }}
        />
      )}
      {shownEditingRecipe && (
        <TemplateNameDialog
          key={`recipe-${shownEditingRecipe.session}`}
          open={Boolean(editingRecipe)}
          title="重命名配方"
          initialName={shownEditingRecipe.value.name}
          onClose={() => setEditingRecipe(null)}
          onSave={async name => { await updateRecipe(shownEditingRecipe.value.id, { name }); setReload(value => value + 1); }}
        />
      )}
    </div>
  );
}

function RecipeMenu({
  recipe, busy, onCopy, onRename, onDelete,
}: {
  recipe: CanvasRecipe; busy: boolean; onCopy: () => void; onRename: () => void; onDelete: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="icon" variant="ghost" aria-label={`${recipe.name} 配方操作`} disabled={busy} className="size-7 rounded-full">
          <MoreIcon size="sm" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={onCopy}><CopyIcon />复制 JSON</DropdownMenuItem>
        <DropdownMenuItem onSelect={onRename}><EditIcon />重命名</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem destructive onSelect={onDelete}><DeleteIcon />删除</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function TemplateCard({
  item, busy, reduced, listMode, onOpen, onAdd, onEdit, onDuplicate, onDelete,
}: {
  item: CanvasTemplate;
  busy: boolean;
  reduced: boolean;
  listMode: boolean;
  onOpen: () => void;
  onAdd?: () => void;
  onEdit: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const present = useIsPresent();
  return (
    <motion.div
      className="overflow-hidden"
      transition={cardTransition}
      variants={{ shown: { opacity: 1, height: 'auto' }, hidden: reduced ? { opacity: 0 } : { opacity: 0, height: 0 } }}
    >
      <article aria-label={item.name} aria-hidden={!present} className="group min-w-0">
        {listMode ? (
          <div className="flex items-center gap-2.5 rounded-lg border border-border bg-card p-2 transition-colors hover:bg-secondary/40">
            <Button
              type="button"
              variant="ghost"
              data-press="none"
              className="flex h-auto min-w-0 flex-1 items-center justify-start gap-2.5 border-0 p-0 text-left font-normal hover:border-transparent hover:bg-transparent hover:backdrop-blur-none"
              disabled={busy || !present}
              onClick={onOpen}
            >
              <span className="media-edge grid size-12 shrink-0 place-items-center overflow-hidden rounded-md bg-muted">
                {item.cover ? <img className="size-full object-cover" alt="" loading="lazy" src={templateCoverUrl(item.id)} /> : <GridIcon className="text-muted-foreground" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-foreground">{item.name}</span>
                <span className="block text-xs tabular-nums text-muted-foreground">{item.node_count} 个节点</span>
              </span>
            </Button>
            {onAdd && (
              <Button size="sm" variant="secondary" className="h-7 shrink-0" disabled={busy || !present} onClick={onAdd}>
                添加到画布
              </Button>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="icon" variant="ghost" aria-label={`${item.name} 更多操作`} disabled={busy || !present} className="size-7 rounded-full">
                  <MoreIcon size="sm" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={onEdit}><EditIcon />重命名</DropdownMenuItem>
                <DropdownMenuItem onSelect={onDuplicate}><CopyIcon />创建副本</DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem destructive onSelect={onDelete}><DeleteIcon />删除</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ) : (
          <>
            <div className="media-edge relative isolate aspect-[4/3] overflow-hidden rounded-lg bg-card">
              <Button
                type="button"
                variant="ghost"
                data-press="none"
                aria-label={`查看模板 ${item.name}`}
                disabled={busy || !present}
                className="grid size-full place-items-center overflow-hidden rounded-lg border-0 p-0 hover:border-transparent hover:bg-transparent hover:backdrop-blur-none"
                onClick={onOpen}
              >
                {item.cover ? (
                  <img
                    className="size-full object-cover transition-transform duration-200 ease-out group-hover:scale-[1.03]"
                    alt=""
                    loading="lazy"
                    src={templateCoverUrl(item.id)}
                  />
                ) : (
                  <GridIcon size="xl" className="text-muted-foreground" />
                )}
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="icon"
                    variant="ghost"
                    aria-label={`${item.name} 更多操作`}
                    disabled={busy || !present}
                    className="absolute right-2 top-2 size-6 rounded-full bg-scrim text-white opacity-0 transition-opacity duration-150 hover:bg-scrim-strong hover:text-white group-hover:opacity-100 group-focus-within:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100"
                  >
                    <MoreIcon size="sm" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {onAdd && <DropdownMenuItem onSelect={onAdd}>添加到画布</DropdownMenuItem>}
                  <DropdownMenuItem onSelect={onEdit}><EditIcon />重命名</DropdownMenuItem>
                  <DropdownMenuItem onSelect={onDuplicate}><CopyIcon />创建副本</DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem destructive onSelect={onDelete}><DeleteIcon />删除</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            <div className="mt-1.5 flex items-center justify-between gap-1 px-0.5">
              <span className="truncate text-sm font-medium text-foreground">{item.name}</span>
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{item.node_count} 个节点</span>
            </div>
            {onAdd && (
              <div className="mt-1 px-0.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                <Button size="sm" variant="secondary" className="h-7 w-full text-xs" disabled={busy || !present} onClick={onAdd}>
                  添加到画布
                </Button>
              </div>
            )}
          </>
        )}
      </article>
    </motion.div>
  );
}
