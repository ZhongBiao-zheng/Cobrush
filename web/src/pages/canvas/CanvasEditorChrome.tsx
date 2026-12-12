import { useLayoutEffect, type ReactNode } from 'react';
import {
  BackgroundVariant,
  getViewportForBounds,
  useStore,
  useStoreApi,
  type Node,
  type ReactFlowState,
  type Rect,
  type Viewport,
} from '@xyflow/react';
import { motion } from 'motion/react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  AddIcon,
  AudioFileIcon,
  CompareIcon,
  ExpandIcon,
  ImageFileIcon,
  MinusIcon,
  MusicFileIcon,
  TextIcon,
  UploadIcon,
  VideoFileIcon,
} from '@/components/ui/icons';
import { AddMenuButton, canvasFreeAreaBounds } from '@/components/canvas/CanvasEditorViews';
import { Hint } from '@/components/ui/tooltip';
import { ZOOM_DOCK_BUTTON_CLASS, ZOOM_DOCK_PERCENT_CLASS } from '@/components/zoomDock';
import { WHEEL_ZOOMS_BY_DEFAULT } from '@/lib/canvasTrackpad';
import { MOTION_DURATION, MOTION_EASE, motionAvailable, prefersReducedMotion } from '@/lib/motion';
import type { CanvasDocument } from '@/schema/canvas';

/** 鼠标中键（button 1）拖动平移；左键留给框选，右键留给上下文菜单。 */
export const CANVAS_MOUSE_PAN_BUTTONS: number[] = [1];
export const CANVAS_WHEEL_ZOOMS = WHEEL_ZOOMS_BY_DEFAULT;
export const CANVAS_DELETE_KEYS: readonly string[] = /Mac/i.test(navigator.userAgent)
  ? ['Delete', 'Backspace']
  : ['Delete'];
export const CANVAS_NODE_CLIPBOARD_TYPE = 'application/x-game-atelier-canvas-nodes';
export const CANVAS_MIN_ZOOM = 0.08;
export const CANVAS_MAX_ZOOM = 5;
// MiniMap 用 style 的像素值生成 SVG 视口，单改外框会裁掉右下角。
export const CANVAS_MINIMAP_SIZE = { width: 192, height: 120 };
/** 适应视图的留白，屏幕像素：上方让出项目栏，左侧让出工具栏，下方让出缩放栏。 */
export const CANVAS_FIT_PADDING = { top: '80px', right: '32px', bottom: '80px', left: '88px' } as const;
/** 节点与分组的标题条画在框外上方、不计入尺寸，画布坐标；适应视图时补进包围盒。 */
export const CANVAS_NODE_HEADER_HEIGHT = 36;
export const CANVAS_MULTI_SELECT_KEYS = ['Shift', 'Meta', 'Control'];
export const CANVAS_CHROME_BUTTON_CLASS = 'grid size-10 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary';
export const CANVAS_PRO_OPTIONS = { hideAttribution: true };
export const CANVAS_MOD_KEY = /Mac/i.test(navigator.userAgent) ? '⌘' : 'Ctrl';
export const CANVAS_UNDO_KEYS = `${CANVAS_MOD_KEY} Z`;
export const CANVAS_REDO_KEYS = `${CANVAS_MOD_KEY} ⇧ Z`;
export const CANVAS_LOCK_KEYS = `${CANVAS_MOD_KEY} ⇧ L`;
export const CANVAS_COPY_IMAGE_KEYS = `${CANVAS_MOD_KEY} ⇧ C`;

/** 菜单项右侧的快捷键提示。 */
export function MenuShortcut({ keys }: { keys: string }) {
  return <span aria-hidden="true" className="ml-auto pl-4 font-mono text-xs text-muted-foreground">{keys}</span>;
}

/** 把 bounds 连同上方标题条放进 width × height 的画布区，四周按 CANVAS_FIT_PADDING 让开浮层。 */
export function canvasFitViewport(
  bounds: Rect,
  area: { width: number; height: number; domNode?: HTMLElement | null },
  nodes: readonly Pick<Node, 'position' | 'width' | 'height'>[] = [],
): Viewport {
  const withHeaders = { ...bounds, y: bounds.y - CANVAS_NODE_HEADER_HEIGHT, height: bounds.height + CANVAS_NODE_HEADER_HEIGHT };
  const fit = (width: number, height: number, padding: '16px' | typeof CANVAS_FIT_PADDING) => {
    const view = getViewportForBounds(withHeaders, width, height, CANVAS_MIN_ZOOM, CANVAS_MAX_ZOOM, padding);
    if (view.zoom > CANVAS_MIN_ZOOM || !nodes.length) return view;
    // 达到缩放下限后，包围盒中心可能恰好落在两个结果组间的空白处。让最近的可见卡片居中。
    const pad = (side: keyof typeof CANVAS_FIT_PADDING) => parseFloat(typeof padding === 'string' ? padding : padding[side]);
    let nearest = { x: 0, y: 0, distance: Infinity };
    for (const node of nodes) {
      const x = view.x + (node.position.x + (node.width ?? 0) / 2) * view.zoom;
      const y = view.y + (node.position.y + (node.height ?? 0) / 2) * view.zoom;
      if (x >= pad('left') && x <= width - pad('right') && y >= pad('top') && y <= height - pad('bottom')) return view;
      const distance = Math.hypot(x - width / 2, y - height / 2);
      if (distance < nearest.distance) nearest = { x, y, distance };
    }
    return { ...view, x: view.x + width / 2 - nearest.x, y: view.y + height / 2 - nearest.y };
  };
  const surface = area.domNode?.closest<HTMLElement>('.canvas-editor-region');
  if (surface?.querySelector('.canvas-library-panel, .canvas-minimap')) {
    const frame = surface.getBoundingClientRect();
    const free = canvasFreeAreaBounds(surface);
    // 手机全屏面板几乎没有剩余空间，收起后仍应能看到完整画布。
    if (free.width > 96 && free.height > 96 && (free.width < frame.width || free.height < frame.height)) {
      const viewport = fit(free.width, free.height, '16px');
      return { ...viewport, x: viewport.x + free.left - frame.left, y: viewport.y + free.top - frame.top };
    }
  }
  return fit(area.width, area.height, CANVAS_FIT_PADDING);
}

export function backgroundVariant(background: CanvasDocument['settings']['background']) {
  if (background === 'dots') return BackgroundVariant.Dots;
  if (background === 'lines') return BackgroundVariant.Lines;
  return null;
}

const canvasFlowZoom = (state: ReactFlowState) => state.transform[2];

/** 连接把手随缩放反比放大，靠 CSS 变量直接写在 .react-flow__nodes 上，只在 zoom 变时触发、不经 React 重渲染。 */
export function CanvasZoomCssVars() {
  const store = useStoreApi();
  useLayoutEffect(() => {
    let lastZoom = Number.NaN;
    let target: HTMLElement | null = null;
    const write = (state: { transform?: [number, number, number]; domNode?: HTMLDivElement | null }) => {
      const zoom = state.transform?.[2];
      if (zoom === undefined) return;
      if (!target?.isConnected) {
        target = state.domNode?.querySelector<HTMLElement>('.react-flow__nodes') ?? null;
        lastZoom = Number.NaN;
      }
      if (!target || zoom === lastZoom) return;
      lastZoom = zoom;
      target.style.setProperty('--canvas-zoom', String(zoom));
      target.style.setProperty('--canvas-handle-size', `${48 / zoom}px`);
      target.style.setProperty('--canvas-handle-dot-size', `${12 / zoom}px`);
      target.style.setProperty('--canvas-handle-border-size', `${2 / zoom}px`);
    };
    write(store.getState());
    return store.subscribe(write);
  }, [store]);
  return null;
}

const zoomDockButtonClass = ZOOM_DOCK_BUTTON_CLASS;

export function CanvasZoomDock({
  assetControl,
  minimapToggle,
  taskTray = null,
  onZoomOut,
  onZoomIn,
  onResetZoom,
  onFitView,
}: {
  assetControl: ReactNode;
  minimapToggle: ReactNode;
  /** 任务托盘：缩放栏左侧的「N 个生成中」胶囊。 */
  taskTray?: ReactNode;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onResetZoom: () => void;
  onFitView: () => void;
}) {
  const zoom = useStore(canvasFlowZoom);
  const percent = Math.round(zoom * 100);
  return (
    <>
    {assetControl && (
      <div className="canvas-config-dock absolute bottom-3 left-3 z-20 hidden items-center rounded-full border border-border bg-glass p-1.5 backdrop-blur-glass shell-glow md:flex">
        {assetControl}
      </div>
    )}
    <div className="canvas-zoom-dock pointer-events-none absolute bottom-3 right-3 z-20 hidden items-center gap-2 md:flex">
    {taskTray}
    <div className="pointer-events-auto flex items-center gap-1 rounded-full border border-border bg-glass p-1.5 backdrop-blur-glass shell-glow">
      {minimapToggle}
      {minimapToggle && <div className="mx-1 h-5 w-px bg-border" />}
      <Button variant="bare"
        type="button"
        aria-label="缩小画布"
        disabled={zoom <= CANVAS_MIN_ZOOM + 0.0005}
        className={zoomDockButtonClass}
        onClick={onZoomOut}
      ><MinusIcon aria-hidden="true" /></Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="bare"
            type="button"
            aria-label={`画布缩放 ${percent}%`}
            className={`${ZOOM_DOCK_PERCENT_CLASS} transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary data-[state=open]:bg-secondary`}
          >{percent}%</Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="center" className="min-w-36 rounded-xl">
          <DropdownMenuItem onSelect={onFitView}>适应全部<MenuShortcut keys="⇧ 1" /></DropdownMenuItem>
          <DropdownMenuItem onSelect={onResetZoom}>100%<MenuShortcut keys="⇧ 0" /></DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Button variant="bare"
        type="button"
        aria-label="放大画布"
        disabled={zoom >= CANVAS_MAX_ZOOM - 0.0005}
        className={zoomDockButtonClass}
        onClick={onZoomIn}
      ><AddIcon aria-hidden="true" /></Button>
      <div className="mx-1 h-5 w-px bg-border" />
      <Hint label="适应全部节点"><Button variant="bare"
        type="button"
        aria-label="适应全部节点"
        className={zoomDockButtonClass}
        onClick={onFitView}
      ><ExpandIcon aria-hidden="true" /></Button></Hint>
    </div>
    </div>
    </>
  );
}

/** 画布上的浮条（报错条、提示、多选工具条、生成中胶囊、小地图）：150ms 淡入退场。 */
export function CanvasChromeFade({ children, className, offset = 0 }: { children: ReactNode; className?: string; offset?: number }) {
  const animated = motionAvailable();
  const y = prefersReducedMotion() ? 0 : offset;
  return (
    <motion.div
      className={className}
      initial={animated ? { opacity: 0, y } : false}
      animate={{ opacity: 1, y: 0, transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } }}
      exit={animated ? { opacity: 0, transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } } : undefined}
    >
      {children}
    </motion.div>
  );
}

export function CanvasCreateMenuItems({
  allowedTypes,
  allowEmptyNodes,
  allowUpload,
  rejectedModes,
  onAddText,
  onAddImage,
  onAddVideo,
  onAddAudio,
  onAddMusic,
  onUpload,
  onAddCompare,
}: {
  allowedTypes?: ReadonlySet<string>;
  onAddCompare?: () => void;
  rejectedModes?: ReadonlySet<string>;
  allowEmptyNodes: boolean;
  allowUpload: boolean;
  onAddText: () => void;
  onAddImage: () => void;
  onAddVideo: () => void;
  onAddAudio: () => void;
  onAddMusic: () => void;
  onUpload: () => void;
}) {
  return <>
    {allowEmptyNodes && (!allowedTypes || allowedTypes.has('text')) && <AddMenuButton icon={<TextIcon />} title="文本" description="脚本、提示词与备注" onClick={onAddText} />}
    {allowEmptyNodes && (!allowedTypes || allowedTypes.has('image')) && <AddMenuButton icon={<ImageFileIcon />} title="图片" description="空节点可填写生成设置" onClick={onAddImage} disabledReason={rejectedModes?.has('image') ? '图片生成只能参考文本和图片' : undefined} />}
    {allowEmptyNodes && (!allowedTypes || allowedTypes.has('video')) && <AddMenuButton icon={<VideoFileIcon />} title="视频" description="空节点可填写生成设置" onClick={onAddVideo} />}
    {allowEmptyNodes && (!allowedTypes || allowedTypes.has('audio')) && <AddMenuButton icon={<AudioFileIcon />} title="语音" description="旁白与配音" onClick={onAddAudio} />}
    {allowEmptyNodes && (!allowedTypes || allowedTypes.has('audio')) && <AddMenuButton icon={<MusicFileIcon />} title="音乐" description="配乐与歌曲" onClick={onAddMusic} />}
    {onAddCompare && <AddMenuButton icon={<CompareIcon />} title="对比" description="左右拖动对照两张图" onClick={onAddCompare} />}
    {allowUpload && <AddMenuButton icon={<UploadIcon />} title="上传素材" description="图片、视频或音频" onClick={onUpload} />}
  </>;
}

const CANVAS_SHORTCUTS = [
  { keys: ['鼠标中键', '拖动'], label: '平移画布' },
  { keys: ['Space / Ctrl', '拖动'], label: '临时平移画布' },
  { keys: ['鼠标滚轮'], label: '缩放画布' },
  { keys: ['触控板双指'], label: '滑动平移 / 捏合缩放' },
  { keys: ['空白拖动'], label: '框选多个节点' },
  { keys: ['Shift / ⌘', '点击'], label: '追加选择节点' },
  { keys: ['⌘ / Ctrl', 'K'], label: '搜索与命令' },
  { keys: ['⌘ / Ctrl', 'A'], label: '全选节点' },
  { keys: ['⌘ / Ctrl', 'G / Shift L'], label: '打组 / 锁定或解锁' },
  { keys: ['⌘ / Ctrl', 'C / V / D'], label: '复制 / 粘贴 / 创建副本' },
  { keys: ['⌘ / Ctrl', 'Shift C'], label: '复制为图片' },
  { keys: ['⌥ / Alt', 'A / H / D'], label: '左对齐 / 水平居中 / 右对齐' },
  { keys: ['⌥ / Alt', 'W / V / S'], label: '顶对齐 / 垂直居中 / 底对齐' },
  { keys: ['⌥ / Alt', 'Shift', 'H / V'], label: '水平 / 垂直分布' },
  { keys: ['⌃ / Ctrl', '⌥ / Alt', 'T'], label: '整理为网格' },
  { keys: ['方向键'], label: '微移 1px / Shift 10px' },
  { keys: ['拖动时按住 Shift / ⌥'], label: '锁定方向 / 暂停吸附' },
  { keys: ['Shift', '0 / 1 / 2'], label: '缩放到 100% / 适应全部 / 适应选中' },
  { keys: ['⌘ / Ctrl', '+ / -'], label: '放大 / 缩小' },
  { keys: ['⌘ / Ctrl', 'Z'], label: '撤销' },
  { keys: ['⌘ / Ctrl', 'Shift Z / Y'], label: '重做' },
  { keys: ['⌘ / Ctrl', '↵'], label: '生成（在提示词框里）' },
  { keys: [CANVAS_DELETE_KEYS.join(' / ')], label: '删除选中节点或连接' },
  { keys: ['F'], label: '全屏查看选中图片 / 视频' },
  { keys: ['[ / ]'], label: '上游 / 下游节点' },
  { keys: ['Esc'], label: '关闭浮层或清空选择' },
  { keys: ['粘贴文本 / 图片'], label: '从系统剪贴板创建节点' },
  { keys: ['拖入图片 / 视频 / 音频'], label: '上传到画布' },
] as const;

export function CanvasShortcutList() {
  return (
    <div role="list" aria-label="画布快捷键列表" className="divide-y divide-border rounded-lg border border-border bg-background px-3">
      {CANVAS_SHORTCUTS.map(item => (
        <div key={`${item.keys.join('-')}-${item.label}`} role="listitem" className="grid gap-2 py-3 sm:grid-cols-[minmax(0,1fr)_minmax(9rem,0.7fr)] sm:items-center">
          <div className="flex flex-wrap items-center gap-1.5">
            {item.keys.map((key, index) => (
              <span key={`${key}-${index}`} className="contents">
                {index > 0 && <span aria-hidden="true" className="text-xs text-muted-foreground">+</span>}
                <kbd className="rounded-md border border-border bg-secondary px-2 py-1 font-mono text-xs text-foreground">{key}</kbd>
              </span>
            ))}
          </div>
          <p className="text-sm text-muted-foreground sm:text-right">{item.label}</p>
        </div>
      ))}
    </div>
  );
}
