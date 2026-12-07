import { useId } from 'react';
import { cn } from '@/lib/utils';

/**
 * 双层金属质感文件夹图形（对照参考图 2 与图 5）：
 * 静态时夹层卡收在文件夹内；hover 父卡片（`.group`）时，夹层卡平滑向上探出并轻倾 3°，
 * 前盖略微下压营造 Apple Finder 纵深层次。使用显式 style 尺寸避免被按钮 `[&_svg]:size-4` 压扁。
 */
export function FolderCardGraphic({
  coverUrl,
  hasItems = false,
  className,
}: {
  coverUrl?: string | null;
  hasItems?: boolean;
  className?: string;
}) {
  const gradId = useId();
  return (
    <span
      aria-hidden="true"
      className={cn('relative inline-flex h-14 w-16 select-none items-end justify-center', className)}
    >
      {/* 背板（带左上角耳标） */}
      <svg
        viewBox="0 0 64 52"
        fill="none"
        style={{ width: 64, height: 52 }}
        className="absolute inset-0 text-muted-foreground/45 transition-colors duration-200 group-hover:text-muted-foreground/60"
      >
        <path
          d="M3 10C3 6.134 6.134 3 10 3H23.2C25 3 26.7 3.8 27.9 5.2L30.2 7.8C31 8.7 32.1 9.2 33.3 9.2H54C57.866 9.2 61 12.334 61 16.2V42C61 45.866 57.866 49 54 49H10C6.134 49 3 45.866 3 42V10Z"
          fill="currentColor"
        />
      </svg>

      {/* 夹层预览片：静态收在文件夹内，hover 时向上探出并微倾（复刻图 5） */}
      <span
        className={cn(
          'absolute bottom-3.5 left-1/2 h-9 w-12 -translate-x-1/2 overflow-hidden rounded-sm border border-border/60 transition-[transform,opacity] duration-200 ease-out',
          hasItems
            ? 'translate-y-0 opacity-90 group-hover:-translate-y-3 group-hover:-rotate-3 group-hover:scale-105 group-hover:opacity-100 group-focus-within:-translate-y-3 group-focus-within:-rotate-3 group-focus-within:opacity-100'
            : 'translate-y-2 scale-95 opacity-0 group-hover:-translate-y-2.5 group-hover:-rotate-3 group-hover:scale-100 group-hover:opacity-100 group-focus-within:-translate-y-2.5 group-focus-within:-rotate-3 group-focus-within:opacity-100',
          coverUrl ? 'bg-card' : 'bg-primary',
        )}
      >
        {coverUrl ? (
          <img src={coverUrl} alt="" loading="lazy" className="size-full object-cover" />
        ) : (
          <span className="block size-full bg-primary/90" />
        )}
      </span>

      {/* 前盖：细腻双层高光，hover 时微降高度 */}
      <svg
        viewBox="0 0 64 38"
        fill="none"
        style={{ width: 64, height: 38 }}
        className="relative z-10 origin-bottom text-muted-foreground/85 transition-transform duration-200 ease-out group-hover:scale-y-95 group-focus-within:scale-y-95"
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity="1" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0.72" />
          </linearGradient>
        </defs>
        <path
          d="M3 8.5C3 4.91 5.91 2 9.5 2H54.5C58.09 2 61 4.91 61 8.5V29.5C61 33.09 58.09 36 54.5 36H9.5C5.91 36 3 33.09 3 29.5V8.5Z"
          fill={`url(#${gradId})`}
        />
        <path
          d="M9.5 2.75H54.5C57.676 2.75 60.25 5.324 60.25 8.5"
          className="stroke-foreground/30"
          strokeWidth="1"
          strokeLinecap="round"
        />
      </svg>
    </span>
  );
}
