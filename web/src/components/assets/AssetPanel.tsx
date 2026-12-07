import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Button } from '@/components/ui/button';
import { CloseIcon, ExpandIcon } from '@/components/ui/icons';
import { Hint } from '@/components/ui/tooltip';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { MOTION_DURATION, MOTION_EASE } from '@/lib/motion';
import { loadUiPrefs, saveUiPref } from '@/lib/uiPrefs';
import { cn } from '@/lib/utils';
import { useRetained } from '@/components/ui/retained';
import type { CreationAssetPanelProps } from './creationAssetPanelModel';
import { FolderPicker } from './FolderPicker';
import { saveToLibrary } from './saveToLibrary';
import { notify } from '@/lib/notify';
import { LibraryPanel } from './LibraryPanel';
import { OPEN_FOLDER } from '@/api/library';
import { HistoryPanel } from './HistoryPanel';
import { TemplatesPanel } from './TemplatesPanel';
import { AssetLibraryDialog, type AssetLibraryTab } from './AssetLibraryDialog';

type Tab = 'history' | 'library' | 'templates';
/** 本次运行里上次选中的页签：再打开面板首帧就对，不先闪一下「历史」。偏好本身仍存在 ui-prefs。 */
let lastTab: Tab | null = null;

export function AssetPanel(props: CreationAssetPanelProps & {
  openTemplates?: boolean;
  templatesRefreshKey?: number;
  onAddTemplate?: (id: string) => Promise<void>;
  onApplyRecipe?: (recipeId: string, paramValues: Record<string, string | number | boolean>) => Promise<void>;
}) {
  const directed = Boolean(props.saveRequest || props.openLibrary);
  // 还没读到偏好时为 null：内容区先空着，读到后直接落到对的页签。
  const [tab, setTab] = useState<Tab | null>(directed ? 'library' : props.openTemplates ? 'templates' : lastTab);
  const interacted = useRef(directed || Boolean(props.openTemplates));
  // 有缓存时首帧用缓存，偏好照样读一次（别处改过就跟上）。
  const shownOnce = useRef(tab !== null);
  useEffect(() => { if (tab) shownOnce.current = true; }, [tab]);
  const [target, setTarget] = useState<string | null>(null);
  const [libraryModal, setLibraryModal] = useState<AssetLibraryTab | null>(null);
  const touchedTarget = useRef(false);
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
    });
    const open = (event: Event) => {
      interacted.current = true; navigate((event as CustomEvent<string>).detail);
      lastTab = 'library'; setTab('library'); void saveUiPref('asset-panel', 'library');
    };
    window.addEventListener(OPEN_FOLDER, open);
    return () => { active = false; window.removeEventListener(OPEN_FOLDER, open); };
  }, []);

  useEffect(() => {
    let active = true;
    void loadUiPrefs().then(prefs => {
      // 只认早于用户操作、面板仍开着时回来的读取：慢请求不改刚选的页签，也不改下次首帧用的缓存。
      if (!active || interacted.current) return;
      // 读取失败（null）沿用有效缓存，不把「素材库」改回「历史」。
      if (!prefs) { setTab(current => current ?? lastTab ?? 'history'); return; }
      const pref = prefs['asset-panel'];
      const saved: Tab = pref === 'library' || pref === 'templates' ? pref : 'history';
      lastTab = saved;
      setTab(saved);
    });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (directed) { interacted.current = true; setTab('library'); }
  }, [directed]);
  // 选择器受控开合：关闭期间沿用最后一份请求，退场动画带着原内容播完。
  const saveRequest = useRetained(props.saveRequest);
  function choose(value: string) {
    if (value !== 'history' && value !== 'library' && value !== 'templates') return;
    interacted.current = true;
    lastTab = value; setTab(value); void saveUiPref('asset-panel', value);
  }
  return <aside aria-label="创作资产" className={cn('fixed bottom-56 right-4 top-24 z-40 flex w-[min(25rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-xl border border-border bg-panel', props.className)}>
    <Tabs value={tab ?? ''} onValueChange={choose} className="shrink-0">
      <div className="flex items-center justify-between border-b border-border px-3 py-2">
        <TabsList aria-label="资产"><TabsTrigger value="history">历史</TabsTrigger><TabsTrigger value="library">素材库</TabsTrigger><TabsTrigger value="templates">模板</TabsTrigger></TabsList>
        <div className="flex items-center gap-0.5">
          <Hint label="展开资产库">
            <Button variant="ghost" size="icon" aria-label="展开资产库" onClick={() => setLibraryModal('online')}><ExpandIcon /></Button>
          </Hint>
          <Button variant="ghost" size="icon" aria-label="关闭创作资产" onClick={props.onClose}><CloseIcon /></Button>
        </div>
      </div>
    </Tabs>
    <div className="relative min-h-0 flex-1">
      <AnimatePresence initial={false}>
        {tab && <motion.div key={tab} className="absolute inset-0 flex min-h-0 flex-col bg-panel"
          initial={shownOnce.current ? { opacity: 0 } : false} animate={{ opacity: 1, pointerEvents: 'auto' }} exit={{ opacity: 0, pointerEvents: 'none' }}
          transition={{ duration: MOTION_DURATION.base, ease: MOTION_EASE.subtle }}>
          {tab === 'history' ? <HistoryPanel onCanvas={props.projectId ? items => props.onHistoryReference(items, true) : undefined} onReference={props.onHistoryReference} /> : tab === 'templates' ? <TemplatesPanel refreshKey={props.templatesRefreshKey} onAdd={props.onAddTemplate} onApplyRecipe={props.onApplyRecipe} /> : <LibraryPanel onOpenDialog={setLibraryModal} onSubject={props.onSubject} onCanvas={props.projectId ? items => props.onHistoryReference(items, true) : undefined} target={target} onTarget={navigate} onReference={props.onHistoryReference} />}
        </motion.div>}
      </AnimatePresence>
    </div>
    {saveRequest && <FolderPicker open={Boolean(props.saveRequest)} onClose={() => props.onSaveRequestHandled?.(saveRequest.requestId)}
      onChoose={async folder => {
        await saveToLibrary(folder.id, saveRequest);
        notify.info('已加入 ' + folder.name, { action: { label: '打开', onClick: () => navigate(folder.id) } });
      }} />}
    <AssetLibraryDialog
      open={Boolean(libraryModal)}
      initialTab={libraryModal ?? 'online'}
      onClose={() => setLibraryModal(null)}
      onReference={props.onHistoryReference}
      onCanvas={props.projectId ? items => props.onHistoryReference(items, true) : undefined}
      onSubject={props.onSubject}
    />
  </aside>;
}
