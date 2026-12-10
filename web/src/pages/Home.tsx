import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AiIcon, CanvasIcon, FavoriteIcon, HideIcon } from '@/components/ui/icons';
import { Collapse } from '@/components/ui/collapse';
import { RevealImage } from '@/components/ui/reveal-image';
import { SwapIcon } from '@/components/ui/swap-icon';

import { fetchGalleryRecent, galleryFullUrl, galleryThumbUrl, setGalleryHidden, type GalleryItem } from '@/api/gallery';
import { HISTORY_CHANGED, HISTORY_JOB_FINISHED } from '@/api/history';
import { invalidateGalleryRecentCache, readCachedGalleryRecent, writeCachedGalleryRecent } from '@/api/pageCache';
import type { GalleryViewerAction } from '@/components/GalleryViewer';
import { displaySubjectPrompt } from '@/components/assets/SubjectMentions';
import { errorText } from '@/lib/errorText';
import { notify } from '@/lib/notify';
import { useGalleryFavorites } from '@/hooks/useGalleryFavorites';
import { HomeDottedBackground } from '@/components/HomeDottedBackground';
import { Studio } from './Studio';
import { Hint } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { MOTION_DURATION, SKELETON_DELAY_MS } from '@/lib/motion';

const GalleryViewer = lazy(() => import('@/components/GalleryViewer').then(m => ({ default: m.GalleryViewer })));

type State =
  | { kind: 'loading' }
  | { kind: 'success'; items: GalleryItem[] }
  | { kind: 'error' };

export const Home = memo(function Home({ active = true }: { active?: boolean } = {}) {
  const [state, setState] = useState<State>(() => {
    const cached = readCachedGalleryRecent();
    return cached ? { kind: 'success', items: cached } : { kind: 'loading' };
  });
  const { toggleFavorite, isFavorited } = useGalleryFavorites();
  const colCount = useColumnCount();
  // 大图按身份（路径）记当前项：隐藏一张后列表变了也不会错位。
  const [viewingPath, setViewingPath] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const dirtyWhileHiddenRef = useRef(false);
  // 与项目列表、供应商页同一延迟：本机读取多半在这之前就回来，不闪骨架。
  const [showSkeleton, setShowSkeleton] = useState(false);
  useEffect(() => {
    if (state.kind !== 'loading') { setShowSkeleton(false); return; }
    const timer = window.setTimeout(() => setShowSkeleton(true), SKELETON_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [state.kind]);

  useEffect(() => {
    let cancel = false;
    fetchGalleryRecent()
      .then((items) => {
        if (cancel) return;
        writeCachedGalleryRecent(items);
        setState({ kind: 'success', items });
      })
      .catch(() => {
        if (cancel) return;
        setState(prev => (prev.kind === 'success' ? prev : { kind: 'error' }));
      });
    return () => {
      cancel = true;
    };
  }, [attempt]);

  // 后台保活期间有新图生成或隐藏清单变化：回到首页时静默刷新，不闪骨架。
  useEffect(() => {
    const markDirty = () => {
      invalidateGalleryRecentCache();
      if (activeRef.current) setAttempt(n => n + 1);
      else dirtyWhileHiddenRef.current = true;
    };
    window.addEventListener(HISTORY_JOB_FINISHED, markDirty);
    window.addEventListener(HISTORY_CHANGED, markDirty);
    return () => {
      window.removeEventListener(HISTORY_JOB_FINISHED, markDirty);
      window.removeEventListener(HISTORY_CHANGED, markDirty);
    };
  }, []);

  useEffect(() => {
    if (active && dirtyWhileHiddenRef.current) {
      dirtyWhileHiddenRef.current = false;
      setAttempt(n => n + 1);
    }
  }, [active]);

  const items = useMemo(() => (state.kind === 'success' ? state.items : []), [state]);
  // 一次取回全部，按滚动分批挂到墙上：滚到离底部不远时再接一批，没有总数上限。
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const shown = useMemo(() => items.slice(0, visibleCount), [items, visibleCount]);
  const hasMore = visibleCount < items.length;
  const showMore = useCallback(() => setVisibleCount(count => count + PAGE_SIZE), []);
  // 图片比例（高 / 宽）：优先使用服务端文件头探测结果，载入前就按真实比例分列，零跳动。
  const ratioRef = useRef(new Map<string, number>());
  for (const item of shown) {
    if (item.width && item.height && !ratioRef.current.has(item.path)) {
      ratioRef.current.set(item.path, item.height / item.width);
    }
  }
  // 分到哪一列记一次就不再变：撤下、放回、往下接新卡片都不让已有卡片换列；只有列数变了才整体重排。
  const layoutRef = useRef<{ count: number; columnOf: ReadonlyMap<string, number> }>({ count: 0, columnOf: new Map() });
  const columnOf = useMemo(() => {
    const kept = layoutRef.current.count === colCount ? layoutRef.current.columnOf : new Map<string, number>();
    const next = assignColumns(shown, colCount, kept, path => ratioRef.current.get(path));
    layoutRef.current = { count: colCount, columnOf: next };
    return next;
  }, [shown, colCount]);
  const columns = useMemo(
    () => Array.from({ length: colCount }, (_, ci) => shown.filter(item => columnOf.get(item.path) === ci)),
    [shown, columnOf, colCount],
  );
  const sentinelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !hasMore || typeof IntersectionObserver === 'undefined') return;
    // 页面在内层滚动容器里滚：以它为 root，提前量才算在滚动方向上。
    const observer = new IntersectionObserver(
      entries => { if (entries.some(entry => entry.isIntersecting)) showMore(); },
      { root: scrollParent(sentinel), rootMargin: `0px 0px ${LOAD_AHEAD_PX}px 0px` },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
    // 接上一批后重新观察：内容还没撑过提前量时会接着补。
  }, [hasMore, shown.length, showMore]);
  // 撤下的卡片先在墙上收起，收完才从列表删掉；大图里立刻不再算它。
  const leavingRef = useRef<ReadonlySet<string>>(new Set());
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(leavingRef.current);
  const markLeaving = useCallback((path: string, on: boolean) => {
    const next = new Set(leavingRef.current);
    if (on) next.add(path); else next.delete(path);
    leavingRef.current = next;
    setLeaving(next);
  }, []);
  // 撤销放回的卡片从 0 高度长出来；首屏载入的不播。
  const [returning, setReturning] = useState<ReadonlySet<string>>(() => new Set());
  // appear 只在挂载那一刻读：放回的卡片挂上以后就清掉，之后换列重挂不再重播。
  useEffect(() => { if (returning.size) setReturning(new Set()); }, [returning]);
  // 量过比例的卡片：跨断点换列重挂时直接按比例排，不先闪回方形占位。
  const measuredRef = useRef(new Set<string>());
  const markMeasured = useCallback((path: string, ratio?: number) => {
    measuredRef.current.add(path);
    if (ratio && Number.isFinite(ratio)) ratioRef.current.set(path, ratio);
  }, []);
  const viewerSource = useMemo(() => shown.filter(item => !leaving.has(item.path)), [shown, leaving]);
  const viewingIndex = viewingPath === null ? -1 : viewerSource.findIndex(item => item.path === viewingPath);
  const viewing = viewingIndex >= 0 ? viewerSource[viewingIndex] : null;
  // 大图翻到墙上最后两张时接上下一批，大图里也能一直往后翻。
  useEffect(() => {
    if (viewingIndex >= 0 && hasMore && viewingIndex >= viewerSource.length - 2) showMore();
  }, [viewingIndex, viewerSource.length, hasMore, showMore]);
  const viewerItems = useMemo(() => viewerSource.map(item => ({
    key: item.path, src: galleryFullUrl(item), caption: displaySubjectPrompt(item.prompt?.trim() ?? ''),
  })), [viewerSource]);

  /** 从首页撤下一张：直接写隐藏清单（画布图也收得进），给撤销 toast，撤销放回原位。 */
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const hideItem = useCallback((item: GalleryItem) => {
    const index = itemsRef.current.findIndex(row => row.path === item.path);
    if (index < 0 || leavingRef.current.has(item.path)) return;
    const putBack = () => {
      // 还在收起：原地展开回来。已经删掉：插回原位，从 0 高度长出来。
      if (leavingRef.current.has(item.path)) { markLeaving(item.path, false); return; }
      setReturning(current => new Set(current).add(item.path));
      setState(latest => latest.kind !== 'success' || latest.items.some(row => row.path === item.path)
        ? latest
        : { kind: 'success', items: [...latest.items.slice(0, index), item, ...latest.items.slice(index)] });
    };
    markLeaving(item.path, true);
    window.setTimeout(() => {
      if (!leavingRef.current.has(item.path)) return;
      markLeaving(item.path, false);
      setState(current => current.kind === 'success'
        ? { kind: 'success', items: current.items.filter(row => row.path !== item.path) } : current);
    }, MOTION_DURATION.slow * 1000);
    setGalleryHidden(item.path, true).then(() => {
      notify.undo('已从首页隐藏', () => {
        setGalleryHidden(item.path, false).then(putBack)
          .catch(caught => notify.error(errorText(caught, '恢复失败')));
      });
    }).catch(caught => {
      notify.error(errorText(caught, '隐藏失败'));
      putBack();
    });
  }, [markLeaving]);

  const viewerActions: GalleryViewerAction[] = viewing ? [
    viewing.source === 'canvas'
      ? { key: 'open', label: '在画布打开', icon: <CanvasIcon aria-hidden />, href: galleryItemHref(viewing) }
      : { key: 'open', label: '在创作台打开', icon: <AiIcon aria-hidden />, href: galleryItemHref(viewing) },
    { key: 'hide', label: '从首页隐藏', icon: <HideIcon aria-hidden />, removesCurrent: true, onSelect: () => hideItem(viewing) },
  ] : [];

  return (
    <div className="relative isolate px-8 pb-12" aria-label="作品集首页">
      {/* 波点垫在所有内容下面；看大图或切离首页后台保活时停帧，零 GPU 空转 */}
      <HomeDottedBackground className="-z-10" paused={!active || viewing !== null} />

      {/* ========== Studio 区域 ========== */}
      <section className="relative min-h-[520px] flex items-center justify-center">
        <div className="relative z-10 w-full">
          <Studio compact active={active} />
        </div>
      </section>

      {/* 作品展示标题 */}
      <h2 className="mb-5 text-base font-medium text-foreground">作品展示</h2>

      {/* Loading 状态 */}
      {state.kind === 'loading' && showSkeleton && (
        <div className="content-swap-in flex items-start gap-6">
          {distributeColumns(SKELETON_HEIGHTS, colCount).map((col, ci) => (
            <div key={ci} className="flex min-w-0 flex-1 flex-col gap-6">
              {col.map((height, i) => (
                <div key={i} data-skeleton className="rounded-xl bg-card/40" style={{ height }} />
              ))}
            </div>
          ))}
        </div>
      )}

      {/* Error 状态 */}
      {state.kind === 'error' && (
        <div className="content-swap-in flex flex-col items-center gap-3 py-12 text-sm text-muted-foreground">
          <p>暂时拿不到作品</p>
          <Button variant="outline" size="sm" onClick={() => { setState({ kind: 'loading' }); setAttempt(value => value + 1); }}>重试</Button>
        </div>
      )}

      {/* 空状态 */}
      {state.kind === 'success' && state.items.length === 0 && (
        <div className="content-swap-in text-center py-12">
          <p className="text-sm text-muted-foreground">还没有作品</p>
        </div>
      )}

      {/* 瀑布流作品展示：round-robin 分列保证「行优先」阅读序——首横排从左到右就是排名前列
       *（CSS columns 是列优先，会把高分作品竖着塞进左栏；故改 JS 轮转分列 + flex 竖向堆叠）。 */}
      {state.kind === 'success' && state.items.length > 0 && (
        // 卡片间距放在 Collapse 里面（pb-6），收起时连间距一起收，删掉那一帧不再跳 24px。
        <div className="content-swap-in -mb-6 flex items-start gap-6">
          {columns.map((col, ci) => (
            <div key={ci} className="flex min-w-0 flex-1 flex-col">
              {col.map((item) => (
                <Collapse key={item.path} open={!leaving.has(item.path)} appear={returning.has(item.path)}>
                  <div className="pb-6">
                    <GalleryCard
                      item={item}
                      favorited={isFavorited(item.path)}
                      measured={measuredRef.current.has(item.path)}
                      onMeasured={markMeasured}
                      onToggleFavorite={toggleFavorite}
                      onOpen={setViewingPath}
                      onHide={hideItem}
                    />
                  </div>
                </Collapse>
              ))}
            </div>
          ))}
        </div>
      )}
      {state.kind === 'success' && hasMore && <div ref={sentinelRef} aria-hidden className="h-px" />}

      {/* 点作品先看大图；「在画布打开 / 在创作台打开」再跳到画布节点或出图页。 */}
      {viewing && (
        <Suspense fallback={null}>
          <GalleryViewer
            items={viewerItems}
            index={viewingIndex}
            onIndexChange={index => setViewingPath(viewerSource[index].path)}
            onClose={() => setViewingPath(null)}
            sourceImage={galleryCardImage}
            downloadName={viewing.filename}
            actions={viewerActions}
          />
        </Suspense>
      )}
    </div>
  );
});

/** 作品墙上某张图的 <img>：大图从它的位置放大、关闭时缩回去，并借它已载入的原始尺寸排版。 */
function galleryCardImage(path: string): HTMLImageElement | null {
  return document.querySelector<HTMLImageElement>(`[data-gallery-key="${CSS.escape(path)}"] img`);
}

/** 骨架高度：与作品墙同一套轮转分列、同圆角，载入后各列不换位。 */
const SKELETON_HEIGHTS = Array.from({ length: 6 }, (_, i) => 200 + (i % 3) * 80);

/** 作品卡。必须是模块顶层组件：在 Home 里用 useCallback 造组件，喜欢一变组件身份就变，整面墙卸载重挂。
 *  接口还不给宽高：载入前先按方形占位，拿到原图尺寸后换成真实比例，图片解码完再淡入。 */
const GalleryCard = memo(function GalleryCard({ item, favorited, measured: alreadyMeasured, onMeasured, onToggleFavorite, onOpen, onHide }: {
  item: GalleryItem;
  favorited: boolean;
  /** 之前量过（换列重挂）：直接按真实比例排。 */
  measured: boolean;
  onMeasured: (path: string, ratio?: number) => void;
  onToggleFavorite: (path: string) => void;
  onOpen: (path: string) => void;
  onHide: (item: GalleryItem) => void;
}) {
  const hasServerRatio = Boolean(item.width && item.height);
  const [measured, setMeasured] = useState(alreadyMeasured);
  const markMeasured = (image?: HTMLImageElement) => {
    setMeasured(true);
    onMeasured(item.path, image?.naturalWidth ? image.naturalHeight / image.naturalWidth : undefined);
  };
  return (
    // 卡片容器本身非交互：导航链接与喜欢按钮作两个平级交互元素，
    // 不再用 <a> 套 <button>（非法嵌套交互），喜欢点击也无需 stopPropagation 兜底。
    <div
      data-gallery-key={item.path}
      style={hasServerRatio && !measured ? { aspectRatio: `${item.width} / ${item.height}` } : undefined}
      className={`media-edge group overflow-hidden rounded-xl ${measured ? '' : hasServerRatio ? 'bg-card/40' : 'aspect-square bg-card/40'}`}
    >
      {/* Pinterest 式瀑布流：卡片走 512px WebP 缩略图 + immutable 缓存；点图在 GalleryViewer 看原分辨率大图 */}
      <Button
        variant="ghost"
        type="button"
        onClick={() => onOpen(item.path)}
        aria-label={galleryItemAriaLabel(item)}
        className="block h-auto w-full cursor-zoom-in rounded-none border-0 p-0 duration-150 hover:border-transparent hover:bg-transparent motion-safe:group-hover:scale-[1.02]"
      >
        <RevealImage
          src={galleryThumbUrl(item, 512)}
          alt=""
          width={item.width}
          height={item.height}
          decoding="async"
          className="media-checker h-auto w-full block"
          loading="lazy"
          onLoad={event => markMeasured(event.currentTarget)}
          onError={() => markMeasured()}
        />
      </Button>

      <Hint label="从首页隐藏"><Button variant="ghost" size="icon"
        type="button"
        onClick={() => onHide(item)}
        aria-label="从首页隐藏"
        className="absolute right-3 top-3 z-10 size-9 rounded-full border-0 bg-card text-foreground opacity-0 transition-opacity duration-150 hover:border-transparent hover:bg-secondary group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"
      ><HideIcon aria-hidden /></Button></Hint>

      {/* 喜欢按钮：与导航链接平级（不在 <a> 内），hover 淡入（已喜欢常显）；不透明底，不给每张卡叠毛玻璃 */}
      <Hint label={favorited ? '取消喜欢' : '喜欢'}><Button variant="bare"
        type="button"
        onClick={() => onToggleFavorite(item.path)}
        aria-label={favorited ? '取消喜欢' : '喜欢'}
        className={`absolute left-3 top-3 z-10 grid size-9 place-items-center rounded-full bg-card transition-opacity duration-150 hover:bg-secondary ${favorited ? 'text-primary opacity-100' : 'text-foreground opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100'}`}
      >
        <SwapIcon swapKey={favorited} variant="pop">
          <FavoriteIcon className={favorited ? 'fill-current' : ''} aria-hidden />
        </SwapIcon>
      </Button></Hint>
    </div>
  );
});

/** 每次往墙上多挂的张数；图片本身 loading=lazy，接近视口才请求。 */
const PAGE_SIZE = 30;
/** 离底部还有这么远就接下一批，往下翻时看不到断档。 */
const LOAD_AHEAD_PX = 1600;
/** 卡片间距折成列宽的比例，挑最短列时把间距算进去。 */
const CARD_GAP_RATIO = 0.1;

/** 最短列优先分列（Pinterest 式）：已分过的卡片留在原列，新卡片依次放进当前最矮的一列。
 *  高度按列宽归一（高 / 宽），没载入的按方形估。首批全是方形估算，等价于轮转分列：
 *  首横排从左到右就是排名前列。 */
function assignColumns(
  items: readonly GalleryItem[],
  count: number,
  kept: ReadonlyMap<string, number>,
  ratioOf: (path: string) => number | undefined,
): Map<string, number> {
  const next = new Map(kept);
  const heights = Array.from({ length: count }, () => 0);
  const cardHeight = (path: string) => (ratioOf(path) ?? 1) + CARD_GAP_RATIO;
  for (const item of items) {
    const ci = next.get(item.path);
    if (ci !== undefined) heights[ci] += cardHeight(item.path);
  }
  for (const item of items) {
    if (next.has(item.path)) continue;
    const ci = heights.indexOf(Math.min(...heights));
    next.set(item.path, ci);
    heights[ci] += cardHeight(item.path);
  }
  return next;
}

/** 最近的纵向滚动容器；找不到就用视口。 */
function scrollParent(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === 'auto' || overflowY === 'scroll') return node;
  }
  return null;
}

/** 轮转分列：item i → 第 i%n 列（骨架用）。 */
function distributeColumns<T>(items: T[], n: number): T[][] {
  const cols: T[][] = Array.from({ length: n }, () => []);
  items.forEach((item, i) => cols[i % n].push(item));
  return cols;
}

/** 响应式列数，对齐原 columns-* 断点（sm640=3 / lg1024=4 / 2xl1536=5，base=2）。 */
function columnCountForWidth(w: number): number {
  if (w >= 1536) return 5;
  if (w >= 1024) return 4;
  if (w >= 640) return 3;
  return 2;
}

function useColumnCount(): number {
  const [n, setN] = useState(() =>
    typeof window === 'undefined' ? 4 : columnCountForWidth(window.innerWidth),
  );
  useEffect(() => {
    const onResize = () => setN(columnCountForWidth(window.innerWidth));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return n;
}

/** 资产槽中文名，用于卡片导航链接的无障碍名（屏幕阅读器读出图片通向哪类资产）。 */


function galleryItemAriaLabel(item: GalleryItem): string {
  return `查看大图 ${item.filename}`;
}

/** 画布来源带上节点 id：画布打开后定位到这张图所在的节点（`?node=`，由画布编辑器读取）。 */
function galleryItemHref(item: GalleryItem): string {
  if (item.source === 'canvas') {
    if (!item.canvas_project_id) return '/canvas';
    const node = item.canvas_node_id ? `?node=${encodeURIComponent(item.canvas_node_id)}` : '';
    return `/canvas/${encodeURIComponent(item.canvas_project_id)}${node}`;
  }
  return item.job_id ? `/studio?job=${encodeURIComponent(item.job_id)}` : '/studio';
}
