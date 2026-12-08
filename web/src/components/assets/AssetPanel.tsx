import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { OPEN_FOLDER } from '@/api/library';
import { Button } from '@/components/ui/button';
import { CloseIcon, CollapseIcon, ExpandIcon, ListViewIcon, TidyGridIcon } from '@/components/ui/icons';
import { useRetained } from '@/components/ui/retained';
import { Hint } from '@/components/ui/tooltip';
import { MOTION_DURATION, MOTION_EASE, MOTION_SPRING, motionAvailable } from '@/lib/motion';
import { notify } from '@/lib/notify';
import { loadUiPrefs, saveUiPref } from '@/lib/uiPrefs';
import { cn } from '@/lib/utils';
import type { CreationAssetPanelProps } from './creationAssetPanelModel';
import { FolderPicker } from './FolderPicker';
import { HistoryPanel } from './HistoryPanel';
import { LibraryPanel } from './LibraryPanel';
import { OnlineAssetLibraryView } from './OnlineAssetLibraryView';
import { saveToLibrary } from './saveToLibrary';
import { TemplatesPanel } from './TemplatesPanel';
import { useAssetPanelBounds } from './useAssetPanelBounds';

type Source = 'mine' | 'online';
type Tab = 'history' | 'library' | 'templates';
type ViewMode = 'grid' | 'list';

let lastSource: Source = 'mine';
let lastTab: Tab | null = null;
let lastViewMode: ViewMode = 'grid';

const MINE_TABS: { value: Tab; label: string }[] = [
  { value: 'history', label: '生成历史' },
  { value: 'library', label: '素材库' },
  { value: 'templates', label: '模板' },
];

export function AssetPanel(props: CreationAssetPanelProps & {
  openTemplates?: boolean;
  templatesRefreshKey?: number;
  onAddTemplate?: (id: string) => Promise<void>;
  onApplyRecipe?: (recipeId: string, paramValues: Record<string, string | number | boolean>) => Promise<void>;
}) {
  const directed = Boolean(props.saveRequest || props.openLibrary);
  const [source, setSource] = useState<Source>(directed || props.openTemplates ? 'mine' : lastSource);
  const [tab, setTab] = useState<Tab | null>(directed ? 'library' : props.openTemplates ? 'templates' : lastTab);
  const [viewMode, setViewMode] = useState<ViewMode>(lastViewMode);
  const interacted = useRef(directed || Boolean(props.openTemplates));
  const shownOnce = useRef(tab !== null);
  useEffect(() => { if (tab) shownOnce.current = true; }, [tab]);
  const [target, setTarget] = useState<string | null>(null);
  const touchedTarget = useRef(false);
  const asideRef = useRef<HTMLElement>(null);

  const pinnedLeft = Boolean(props.className?.includes('left-20'));
  const {
    bounds,
    effectiveWidth,
    gridCols,
    resizing,
    activeEdge,
    expanded,
    startResize,
    toggleExpand,
    resetBounds,
  } = useAssetPanelBounds(asideRef, pinnedLeft);

  function navigate(id: string | null) {
    touchedTarget.current = true;
    setTarget(id);
    void saveUiPref('asset-library-position', id);
  }

  useEffect(() => {
    let active = true;
    void loadUiPrefs().then(prefs => {
      const saved = prefs?.['asset-library-position'];
      if (active && !touchedTarget.current && typeof saved === 'string') setTarget(saved);
      const savedMode = prefs?.['asset-panel-view-mode'];
      if (active && (savedMode === 'grid' || savedMode === 'list')) {
        lastViewMode = savedMode;
        setViewMode(savedMode);
      }
    });
    const open = (event: Event) => {
      interacted.current = true;
      navigate((event as CustomEvent<string>).detail);
      lastSource = 'mine';
      setSource('mine');
      lastTab = 'library';
      setTab('library');
      void saveUiPref('asset-panel', 'library');
    };
    window.addEventListener(OPEN_FOLDER, open);
    return () => {
      active = false;
      window.removeEventListener(OPEN_FOLDER, open);
    };
  }, []);

  useEffect(() => {
    let active = true;
    void loadUiPrefs().then(prefs => {
      if (!active || interacted.current) return;
      if (!prefs) {
        setTab(current => current ?? lastTab ?? 'history');
        return;
      }
      const pref = prefs['asset-panel'];
      const saved: Tab = pref === 'library' || pref === 'templates' ? pref : 'history';
      lastTab = saved;
      setTab(saved);
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (directed) {
      interacted.current = true;
      lastSource = 'mine';
      setSource('mine');
      setTab('library');
    }
  }, [directed]);

  const saveRequest = useRetained(props.saveRequest);

  function chooseSource(next: Source) {
    lastSource = next;
    setSource(next);
  }

  function chooseTab(next: Tab) {
    interacted.current = true;
    lastTab = next;
    setTab(next);
    void saveUiPref('asset-panel', next);
  }

  function chooseViewMode(next: ViewMode) {
    lastViewMode = next;
    setViewMode(next);
    void saveUiPref('asset-panel-view-mode', next);
  }

  const onCanvasHandler = props.projectId
    ? (items: Parameters<CreationAssetPanelProps['onHistoryReference']>[0]) => props.onHistoryReference(items, true)
    : undefined;

  return (
    <aside
      ref={asideRef}
      aria-label="创作资产"
      data-resizing={resizing ? 'true' : undefined}
      style={{
        width: `min(${bounds.width}px, calc(100vw - 2rem))`,
        top: `${bounds.top}px`,
        bottom: `${bounds.bottom}px`,
      }}
      className={cn(
        'fixed right-4 z-40 flex flex-col overflow-hidden rounded-xl border border-border bg-panel shell-glow',
        !resizing && 'transition-[width,top,bottom] duration-200 ease-out',
        resizing && 'select-none',
        props.className,
      )}
    >
      {/* 五向自由拖拽缩放热区：左缘（宽屏左侧停靠时改右缘）、上缘、下缘与两个角 */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="调整资产库宽度"
        onPointerDown={e => startResize('left', e)}
        className={cn(
          'group/resize absolute inset-y-3 z-30 w-2 cursor-ew-resize',
          pinnedLeft ? 'right-0' : 'left-0',
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute inset-y-2 w-0.5 rounded-full transition-colors duration-150',
            pinnedLeft ? 'right-0' : 'left-0',
            activeEdge === 'left' || activeEdge === 'top-left' || activeEdge === 'bottom-left'
              ? 'bg-primary'
              : 'bg-transparent group-hover/resize:bg-primary/60',
          )}
        />
      </div>
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="调整资产库上边缘"
        onPointerDown={e => startResize('top', e)}
        className="group/resize-t absolute inset-x-3 top-0 z-30 h-2 cursor-ns-resize"
      >
        <span
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute inset-x-2 top-0 h-0.5 rounded-full transition-colors duration-150',
            activeEdge === 'top' || activeEdge === 'top-left'
              ? 'bg-primary'
              : 'bg-transparent group-hover/resize-t:bg-primary/60',
          )}
        />
      </div>
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="调整资产库下边缘"
        onPointerDown={e => startResize('bottom', e)}
        className="group/resize-b absolute inset-x-3 bottom-0 z-30 h-2 cursor-ns-resize"
      >
        <span
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute inset-x-2 bottom-0 h-0.5 rounded-full transition-colors duration-150',
            activeEdge === 'bottom' || activeEdge === 'bottom-left'
              ? 'bg-primary'
              : 'bg-transparent group-hover/resize-b:bg-primary/60',
          )}
        />
      </div>
      <div
        aria-label="拖动左上角调整资产库大小"
        onPointerDown={e => startResize('top-left', e)}
        className={cn(
          'absolute top-0 z-30 size-3.5',
          pinnedLeft ? 'right-0 cursor-nesw-resize' : 'left-0 cursor-nwse-resize',
        )}
      />
      <div
        aria-label="拖动左下角调整资产库大小"
        onPointerDown={e => startResize('bottom-left', e)}
        className={cn(
          'absolute bottom-0 z-30 size-3.5',
          pinnedLeft ? 'right-0 cursor-nwse-resize' : 'left-0 cursor-nesw-resize',
        )}
      />

      {/* 顶栏标题行（双击还原默认尺寸） */}
      <div
        onDoubleClick={resetBounds}
        className="flex shrink-0 items-center justify-between px-4 pb-2 pt-3"
      >
        <h2 className="text-base font-medium text-foreground">资产</h2>
        <div className="flex items-center gap-0.5">
          <Hint label={expanded ? '还原侧栏' : '展开宽视图'}>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={expanded ? '还原侧栏' : '展开资产库'}
              className="size-8"
              onClick={toggleExpand}
            >
              {expanded ? <CollapseIcon /> : <ExpandIcon />}
            </Button>
          </Hint>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="关闭创作资产"
            className="size-8"
            onClick={props.onClose}
          >
            <CloseIcon />
          </Button>
        </div>
      </div>

      {/* 一级来源胶囊：我的资产 | 在线素材（对照参考图 2 / 3，内置无弹窗切换） */}
      <div className="shrink-0 px-3 pb-2.5">
        <div
          role="tablist"
          aria-label="资产来源"
          className="grid grid-cols-2 rounded-full border border-border bg-card p-0.5"
        >
          {([
            { value: 'mine', label: '我的资产' },
            { value: 'online', label: '在线素材' },
          ] as const).map(item => {
            const active = source === item.value;
            return (
              <Button
                key={item.value}
                type="button"
                role="tab"
                data-press="none"
                aria-selected={active}
                variant="ghost"
                size="sm"
                onClick={() => chooseSource(item.value)}
                className={cn(
                  'relative isolate h-7 rounded-full text-xs font-medium hover:bg-transparent',
                  active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {active && (
                  <motion.span
                    layoutId="asset-source-pill"
                    aria-hidden="true"
                    transition={MOTION_SPRING.snappy}
                    className="absolute inset-0 -z-10 rounded-full border border-border/70 bg-secondary"
                  />
                )}
                {item.label}
              </Button>
            );
          })}
        </div>
      </div>

      {/* 二级导航：我的资产下的下划线 Tab + 右侧列表/网格切换（对照参考图 1 / 2 / 3） */}
      {source === 'mine' && (
        <div className="flex shrink-0 items-center justify-between border-b border-border px-3">
          <div role="tablist" aria-label="资产" className="flex items-center gap-4">
            {MINE_TABS.map(item => {
              const active = tab === item.value;
              return (
                <Button
                  key={item.value}
                  type="button"
                  role="tab"
                  data-press="none"
                  aria-selected={active}
                  variant="ghost"
                  size="sm"
                  onMouseDown={() => chooseTab(item.value)}
                  onClick={() => chooseTab(item.value)}
                  className={cn(
                    'relative h-9 rounded-none px-0.5 text-sm font-medium hover:bg-transparent',
                    active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {item.label}
                  {active && (
                    <motion.span
                      layoutId="asset-subtab-line"
                      aria-hidden="true"
                      transition={MOTION_SPRING.snappy}
                      className="absolute inset-x-0 bottom-0 h-0.5 rounded-full bg-foreground"
                    />
                  )}
                </Button>
              );
            })}
          </div>
          <div role="group" aria-label="视图模式" className="flex items-center rounded-md border border-border bg-card p-0.5">
            <Hint label="列表视图">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="列表视图"
                aria-pressed={viewMode === 'list'}
                className={cn('size-6 rounded-sm', viewMode === 'list' ? 'bg-secondary text-foreground' : 'text-muted-foreground')}
                onClick={() => chooseViewMode('list')}
              >
                <ListViewIcon size="sm" />
              </Button>
            </Hint>
            <Hint label="网格视图">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="网格视图"
                aria-pressed={viewMode === 'grid'}
                className={cn('size-6 rounded-sm', viewMode === 'grid' ? 'bg-secondary text-foreground' : 'text-muted-foreground')}
                onClick={() => chooseViewMode('grid')}
              >
                <TidyGridIcon size="sm" />
              </Button>
            </Hint>
          </div>
        </div>
      )}

      {/* 内容区 */}
      <div className="relative min-h-0 flex-1">
        <AnimatePresence initial={false}>
          {source === 'online' ? (
            <motion.div
              key="online"
              className="absolute inset-0 flex min-h-0 flex-col bg-panel"
              initial={motionAvailable() ? { opacity: 0 } : false}
              animate={{ opacity: 1, pointerEvents: 'auto' }}
              exit={{ opacity: 0, pointerEvents: 'none' }}
              transition={{ duration: MOTION_DURATION.base, ease: MOTION_EASE.subtle }}
            >
              <OnlineAssetLibraryView
                panelWidth={effectiveWidth}
                onReference={props.onHistoryReference}
                onCanvas={onCanvasHandler}
              />
            </motion.div>
          ) : tab && (
            <motion.div
              key={tab}
              className="absolute inset-0 flex min-h-0 flex-col bg-panel"
              initial={shownOnce.current ? { opacity: 0 } : false}
              animate={{ opacity: 1, pointerEvents: 'auto' }}
              exit={{ opacity: 0, pointerEvents: 'none' }}
              transition={{ duration: MOTION_DURATION.base, ease: MOTION_EASE.subtle }}
            >
              {tab === 'history' ? (
                <HistoryPanel
                  columns={gridCols}
                  viewMode={viewMode}
                  onCanvas={onCanvasHandler}
                  onReference={props.onHistoryReference}
                />
              ) : tab === 'templates' ? (
                <TemplatesPanel
                  columns={gridCols}
                  viewMode={viewMode}
                  refreshKey={props.templatesRefreshKey}
                  onAdd={props.onAddTemplate}
                  onApplyRecipe={props.onApplyRecipe}
                />
              ) : (
                <LibraryPanel
                  columns={gridCols}
                  panelWidth={effectiveWidth}
                  viewMode={viewMode}
                  onSubject={props.onSubject}
                  onCanvas={onCanvasHandler}
                  target={target}
                  onTarget={navigate}
                  onReference={props.onHistoryReference}
                />
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {saveRequest && (
        <FolderPicker
          open={Boolean(props.saveRequest)}
          onClose={() => props.onSaveRequestHandled?.(saveRequest.requestId)}
          onChoose={async folder => {
            await saveToLibrary(folder.id, saveRequest);
            notify.info('已加入 ' + folder.name, { action: { label: '打开', onClick: () => navigate(folder.id) } });
          }}
        />
      )}
    </aside>
  );
}
