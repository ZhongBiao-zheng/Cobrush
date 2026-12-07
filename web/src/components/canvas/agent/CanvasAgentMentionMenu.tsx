import { useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { AttachIcon, CheckIcon, ImageFileIcon, TextFileIcon, VideoFileIcon } from '@/components/ui/icons';
import { cn } from '@/lib/utils';

export type CanvasMentionItem =
  | { kind: 'node'; id: string; title: string; nodeType: string; selected?: boolean }
  | { kind: 'canvas'; id: string; title: string; selected?: boolean }
  | { kind: 'tray'; id: string; title: string };

/** 检测光标前的 `@query`（前面必须是行首或空白，query 内无空白）。 */
export function activeMentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const match = /(?:^|\s)@([^\s@]*)$/.exec(before);
  if (!match) return null;
  const query = match[1];
  const start = caret - query.length - 1;
  return { start, query };
}

/**
 * 画布 Agent 输入框 `@` 精准引用菜单：
 * 支持当前画布节点、其他已保存画布（只读参考）与素材托盘已上传文件三类对象。
 */
export function CanvasAgentMentionMenu({
  open,
  query,
  nodes,
  otherCanvases,
  trayFiles,
  activeIndex,
  onHover,
  onSelect,
}: {
  open: boolean;
  query: string;
  nodes: readonly Extract<CanvasMentionItem, { kind: 'node' }>[];
  otherCanvases: readonly Extract<CanvasMentionItem, { kind: 'canvas' }>[];
  trayFiles: readonly Extract<CanvasMentionItem, { kind: 'tray' }>[];
  activeIndex: number;
  onHover: (index: number) => void;
  onSelect: (item: CanvasMentionItem) => void;
}) {
  const needle = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    const match = (title: string, id: string) =>
      !needle || title.toLowerCase().includes(needle) || id.toLowerCase().includes(needle);
    return {
      nodes: nodes.filter(item => match(item.title, item.id)).slice(0, 12),
      otherCanvases: otherCanvases.filter(item => match(item.title, item.id)).slice(0, 8),
      trayFiles: trayFiles.filter(item => match(item.title, item.id)).slice(0, 8),
    };
  }, [nodes, otherCanvases, trayFiles, needle]);

  const flat = useMemo<CanvasMentionItem[]>(
    () => [...filtered.nodes, ...filtered.otherCanvases, ...filtered.trayFiles],
    [filtered],
  );

  if (!open) return null;

  let cursor = 0;
  const renderSection = (label: string, items: readonly CanvasMentionItem[]) => {
    if (items.length === 0) return null;
    const rows = items.map(item => {
      const idx = cursor++;
      const active = idx === activeIndex;
      return (
        <Button
          key={`${item.kind}:${item.id}`}
          type="button"
          variant="ghost"
          size="sm"
          role="option"
          aria-selected={active}
          onMouseEnter={() => onHover(idx)}
          onMouseDown={event => {
            event.preventDefault();
            onSelect(item);
          }}
          className={cn(
            'h-7 w-full justify-start gap-2 rounded-md px-2 text-xs font-normal text-foreground',
            active && 'bg-secondary',
          )}
        >
          {item.kind === 'node' ? (
            item.nodeType === 'image' ? <ImageFileIcon size="sm" className="shrink-0 text-muted-foreground" />
              : item.nodeType === 'video' ? <VideoFileIcon size="sm" className="shrink-0 text-muted-foreground" />
                : <TextFileIcon size="sm" className="shrink-0 text-muted-foreground" />
          ) : item.kind === 'tray' ? (
            <AttachIcon size="sm" className="shrink-0 text-muted-foreground" />
          ) : (
            <TextFileIcon size="sm" className="shrink-0 text-primary" />
          )}
          <span className="min-w-0 flex-1 truncate text-left">{item.title}</span>
          {item.kind === 'canvas' && (
            <span className="shrink-0 text-xs text-muted-foreground">只读</span>
          )}
          {'selected' in item && item.selected && (
            <CheckIcon size="sm" className="shrink-0 text-primary" />
          )}
        </Button>
      );
    });
    return (
      <div className="flex flex-col gap-0.5">
        <p className="px-2 pt-1 text-xs text-muted-foreground">{label}</p>
        {rows}
      </div>
    );
  };

  return (
    <div
      role="listbox"
      aria-label="@ 引用菜单"
      className="mx-2 mb-1.5 max-h-56 overflow-y-auto overscroll-contain rounded-xl border border-border bg-card p-1.5"
    >
      {flat.length === 0 ? (
        <p className="px-2 py-2 text-xs text-muted-foreground">没有可引用的节点、画布或文件</p>
      ) : (
        <div className="flex flex-col gap-1">
          {renderSection('当前画布节点', filtered.nodes)}
          {renderSection('其他画布（只读参考）', filtered.otherCanvases)}
          {renderSection('托盘文件', filtered.trayFiles)}
        </div>
      )}
    </div>
  );
}

/** 同步计算过滤后的扁平候选列表，便于键盘上下键与回车直接选中。 */
export function useMentionItems(
  query: string,
  nodes: readonly Extract<CanvasMentionItem, { kind: 'node' }>[],
  otherCanvases: readonly Extract<CanvasMentionItem, { kind: 'canvas' }>[],
  trayFiles: readonly Extract<CanvasMentionItem, { kind: 'tray' }>[],
) {
  const [activeIndex, setActiveIndex] = useState(0);
  const flat = useMemo<CanvasMentionItem[]>(() => {
    const needle = query.trim().toLowerCase();
    const match = (title: string, id: string) =>
      !needle || title.toLowerCase().includes(needle) || id.toLowerCase().includes(needle);
    return [
      ...nodes.filter(item => match(item.title, item.id)).slice(0, 12),
      ...otherCanvases.filter(item => match(item.title, item.id)).slice(0, 8),
      ...trayFiles.filter(item => match(item.title, item.id)).slice(0, 8),
    ];
  }, [query, nodes, otherCanvases, trayFiles]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, flat.length]);

  return { flat, activeIndex, setActiveIndex };
}
