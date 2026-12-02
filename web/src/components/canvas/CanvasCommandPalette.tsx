import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import {
  AudioFileIcon, BrushIcon, CompareIcon, ImageFileIcon, LayersIcon, OutpaintIcon, PluginIcon, SearchIcon,
  TextFileIcon, VideoFileIcon, type AppIcon,
} from '@/components/ui/icons';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group';
import { cn } from '@/lib/utils';
import { isImeKeyEvent, useImeGuard } from '@/lib/ime';
import {
  canvasSearchEntries, filterCanvasCommands, searchCanvasNodes,
  type CanvasCommand, type CanvasMatchRange, type CanvasSearchEntry,
} from '@/pages/canvas/canvasCommandSearch';
import type { CanvasContentVersion, CanvasNode } from '@/schema/canvas';

const KIND_ICONS: Record<CanvasSearchEntry['kind'], AppIcon> = {
  text: TextFileIcon,
  image: ImageFileIcon,
  video: VideoFileIcon,
  audio: AudioFileIcon,
  group: LayersIcon,
  layer_stack: LayersIcon,
  plugin: PluginIcon,
  image_edit: BrushIcon,
  outpaint: OutpaintIcon,
  compare: CompareIcon,
};

const PALETTE_ATTRIBUTE = 'data-canvas-command-palette';

/** ⌘K / Ctrl+K 全局唤起：任何可编辑区里都能打开（capture 阶段监听，不受子组件阻止冒泡影响），输入法组合期不触发；
 *  再按一次关闭；关闭后焦点回到打开前的位置。 */
export function useCanvasCommandPalette(enabled: boolean, fallbackFocus: () => HTMLElement | null) {
  const [open, setOpen] = useState(false);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const openRef = useRef(open);
  openRef.current = open;
  const returnFocus = useRef<HTMLElement | null>(null);
  const executed = useRef(false);
  const fallbackRef = useRef(fallbackFocus);
  fallbackRef.current = fallbackFocus;

  const show = useCallback((from?: HTMLElement | null) => {
    const active = window.document.activeElement;
    returnFocus.current = from ?? (active instanceof HTMLElement ? active : null);
    executed.current = false;
    setOpen(true);
  }, []);

  useEffect(() => {
    function handleKey(event: globalThis.KeyboardEvent) {
      if (!enabledRef.current) return;
      if (isImeKeyEvent(event) || event.altKey || event.shiftKey || (!event.metaKey && !event.ctrlKey)) return;
      if (event.key.toLowerCase() !== 'k' && event.code !== 'KeyK') return;
      const target = event.target instanceof Element ? event.target : null;
      const inPalette = Boolean(target?.closest(`[${PALETTE_ATTRIBUTE}]`));
      // 别的弹窗开着时不叠一层。
      if (!inPalette && target?.closest('[role="dialog"], [role="alertdialog"]')) return;
      event.preventDefault();
      if (openRef.current) setOpen(false);
      else show();
    }
    window.addEventListener('keydown', handleKey, true);
    return () => window.removeEventListener('keydown', handleKey, true);
  }, [show]);

  const onCloseAutoFocus = useCallback((event: Event) => {
    event.preventDefault();
    const active = window.document.activeElement;
    // 执行了命令：焦点交给命令自己安排（新节点、快捷键弹窗等），没人接手时回到画布。
    if (executed.current) {
      if (!active || active === window.document.body) fallbackRef.current()?.focus({ preventScroll: true });
      return;
    }
    const target = returnFocus.current;
    if (target?.isConnected && !target.closest('[role="menu"]')) target.focus({ preventScroll: true });
    else fallbackRef.current()?.focus({ preventScroll: true });
  }, []);

  const markExecuted = useCallback(() => {
    executed.current = true;
    setOpen(false);
  }, []);

  return { open, setOpen, show, onCloseAutoFocus, markExecuted };
}

export type CanvasCommandPaletteState = ReturnType<typeof useCanvasCommandPalette>;

type PaletteItem =
  | { key: string; kind: 'node'; id: string; icon: AppIcon; label: ReactNode; detail: ReactNode; shortcut?: undefined; run: () => void }
  | { key: string; kind: 'command'; id: string; icon: AppIcon; label: ReactNode; detail?: undefined; shortcut?: string; run: () => void };

function Highlighted({ text, ranges }: { text: string; ranges: readonly CanvasMatchRange[] }) {
  const [range] = ranges;
  if (!range) return <>{text}</>;
  return (
    <>
      {text.slice(0, range[0])}
      <mark className="rounded-sm bg-primary/25 text-foreground">{text.slice(range[0], range[1])}</mark>
      {text.slice(range[1])}
    </>
  );
}

export function CanvasCommandPalette({
  palette, nodes, contentVersions, commands, onJumpToNode,
}: {
  palette: CanvasCommandPaletteState;
  nodes: readonly CanvasNode[];
  contentVersions: Readonly<Record<string, CanvasContentVersion>>;
  commands: readonly CanvasCommand[];
  onJumpToNode: (nodeId: string) => void;
}) {
  const { open, setOpen, onCloseAutoFocus, markExecuted } = palette;
  // 输入框显示 input；搜索只用上屏后的 query，拼音组合期间候选不跟着字母跳。
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const ime = useImeGuard();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  // 命令列表在打开时定下（顺序与可用性），执行时再按 id 取最新的 available / run；
  // 节点条目开着时跟随文档更新。关闭动画期间两者都保持原样。
  const latest = useRef({ commands });
  latest.current = { commands };
  const [entries, setEntries] = useState<CanvasSearchEntry[]>([]);
  const [availableCommands, setAvailableCommands] = useState<readonly CanvasCommand[]>([]);
  useLayoutEffect(() => {
    if (!open) return;
    setAvailableCommands(filterCanvasCommands(latest.current.commands, ''));
    setInput('');
    setQuery('');
    setActive(0);
  }, [open]);

  useLayoutEffect(() => {
    if (open) setEntries(canvasSearchEntries(nodes, contentVersions));
  }, [contentVersions, nodes, open]);

  const nodeResults = useMemo(() => searchCanvasNodes(entries, query), [entries, query]);
  const commandResults = useMemo(() => filterCanvasCommands(availableCommands, query), [availableCommands, query]);

  const items = useMemo<PaletteItem[]>(() => [
    ...nodeResults.map(result => ({
      key: `node-${result.entry.id}`,
      kind: 'node' as const,
      id: result.entry.id,
      icon: KIND_ICONS[result.entry.kind],
      label: <Highlighted text={result.label} ranges={result.labelRanges} />,
      detail: <Highlighted text={result.detail} ranges={result.detailRanges} />,
      run: () => onJumpToNode(result.entry.id),
    })),
    ...commandResults.map(command => ({
      key: `command-${command.id}`,
      kind: 'command' as const,
      id: command.id,
      icon: command.icon,
      // 顺序与可用性在打开时定下；标签（例如「选中所有图片节点（N）」的数量）跟随最新文档。
      label: commands.find(candidate => candidate.id === command.id)?.label ?? command.label,
      shortcut: command.shortcut,
      run: () => {
        const current = latest.current.commands.find(candidate => candidate.id === command.id);
        if (current && (current.available?.() ?? true)) current.run();
      },
    })),
  ], [commandResults, commands, nodeResults, onJumpToNode]);

  const activeIndex = items.length ? Math.min(active, items.length - 1) : -1;
  const optionId = (index: number) => `${listId}-option-${index}`;

  useEffect(() => {
    if (activeIndex < 0) return;
    listRef.current?.querySelector('[role="option"][aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, items]);

  const execute = (item: PaletteItem | undefined) => {
    if (!item) return;
    markExecuted();
    // 先让搜索框失焦：面板退场动画期间焦点若还留在框里，紧接着按的画布快捷键（] [ 、方向键等）会被当成打字拦下。
    if (window.document.activeElement instanceof HTMLElement) window.document.activeElement.blur();
    item.run();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (ime.isComposing(event)) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!items.length) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive((activeIndex + step + items.length) % items.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      execute(items[activeIndex]);
    }
  };

  const renderGroup = (kind: PaletteItem['kind'], heading: string) => {
    const offset = kind === 'node' ? 0 : nodeResults.length;
    const groupItems = items.filter(item => item.kind === kind);
    if (!groupItems.length) return null;
    const headingId = `${listId}-${kind}`;
    return (
      <div role="group" aria-labelledby={headingId} className="flex flex-col pb-1">
        <div id={headingId} className="px-2.5 pb-1 pt-2 text-xs text-muted-foreground">{heading}</div>
        {groupItems.map((item, groupIndex) => {
          const index = offset + groupIndex;
          const Icon = item.icon;
          return (
            <div
              key={item.key}
              id={optionId(index)}
              role="option"
              aria-selected={index === activeIndex}
              className="flex cursor-pointer select-none items-center gap-2.5 rounded-md px-2.5 py-2 text-sm text-foreground aria-selected:bg-secondary"
              onMouseDown={event => event.preventDefault()}
              onMouseMove={() => { if (index !== activeIndex) setActive(index); }}
              onClick={() => execute(item)}
            >
              <Icon aria-hidden="true" className="shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {item.detail && <span className="min-w-0 max-w-[50%] shrink truncate text-xs text-muted-foreground">{item.detail}</span>}
              {item.shortcut && <span aria-hidden="true" className="shrink-0 pl-4 font-mono text-xs text-muted-foreground">{item.shortcut}</span>}
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        data-canvas-command-palette=""
        hideClose
        aria-describedby={undefined}
        className="top-[12vh] flex max-h-[70vh] max-w-xl translate-y-0 flex-col gap-0 overflow-hidden p-0"
        onOpenAutoFocus={event => {
          event.preventDefault();
          inputRef.current?.focus();
        }}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogTitle className="sr-only">搜索与命令</DialogTitle>
        <div className="border-b border-border p-2">
          <InputGroup className="h-10">
            <InputGroupAddon><SearchIcon aria-hidden="true" /></InputGroupAddon>
            <InputGroupInput
              ref={inputRef}
              value={input}
              placeholder="搜索节点或命令"
              role="combobox"
              aria-label="搜索节点或命令"
              aria-expanded="true"
              aria-autocomplete="list"
              aria-controls={listId}
              aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
              onChange={event => {
                setInput(event.target.value);
                if (ime.composing()) return;
                setQuery(event.target.value);
                setActive(0);
              }}
              onCompositionStart={ime.compositionProps.onCompositionStart}
              onCompositionEnd={event => {
                ime.compositionProps.onCompositionEnd();
                setQuery(event.currentTarget.value);
                setActive(0);
              }}
              onKeyDown={handleKeyDown}
            />
          </InputGroup>
        </div>
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label="搜索结果"
          className={cn('min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5', !items.length && 'hidden')}
        >
          {renderGroup('node', '节点')}
          {renderGroup('command', '命令')}
        </div>
        {!items.length && <p className="px-4 py-6 text-center text-sm text-muted-foreground">没有匹配的结果</p>}
        <div aria-hidden="true" className="flex items-center gap-3 border-t border-border px-3 py-2 text-xs text-muted-foreground">
          <span><kbd className="font-mono">↑↓</kbd> 选择</span>
          <span><kbd className="font-mono">↵</kbd> 打开</span>
          <span><kbd className="font-mono">esc</kbd> 关闭</span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
