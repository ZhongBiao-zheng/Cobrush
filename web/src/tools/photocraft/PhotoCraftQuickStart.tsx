import { useRef } from 'react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { FileInput } from '@/components/ui/file-input';
import {
  AddIcon,
  ArrowToolIcon,
  CopyIcon,
  FolderOpenIcon,
  LibraryIcon,
} from '@/components/ui/icons';

export interface PhotoCraftQuickStartProps {
  busy?: boolean;
  canOpenAssetLibrary: boolean;
  onNewDocument: () => void;
  onOpenLocalFile: (file: File) => void;
  onOpenAssetLibrary: () => void;
  onPasteClipboard: () => void;
}

/**
 * PhotoCraft 空画布中央双按钮入口（方案 A：无外框卡片、无预设行）：
 * - 外层 pointer-events-none，不阻挡四周工具栏与面板；
 * - 仅在 docCount === 0 && !modalOpen 时由宿主展示，点击「+ 新建文档…」调起 PhotoCraft 原生弹窗时自动隐藏。
 */
export function PhotoCraftQuickStart({
  busy = false,
  canOpenAssetLibrary,
  onNewDocument,
  onOpenLocalFile,
  onOpenAssetLibrary,
  onPasteClipboard,
}: PhotoCraftQuickStartProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) onOpenLocalFile(file);
  };

  return (
    <div
      data-testid="photocraft-quick-start"
      className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-4 lg:pl-14 lg:pr-64"
    >
      <FileInput
        ref={fileInputRef}
        accept="image/*,.psd,.psb"
        aria-label="选择本地图片或 PSD 文件"
        className="sr-only"
        onChange={handleFileChange}
      />
      <div className="pointer-events-auto flex items-center gap-3">
        <Button
          type="button"
          disabled={busy}
          onClick={onNewDocument}
          className="h-10 gap-2 rounded-lg px-5 text-sm font-medium"
        >
          <AddIcon size="sm" aria-hidden />
          <span>新建文档…</span>
        </Button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              className="h-10 gap-2 rounded-lg border-input bg-card/90 px-5 text-sm font-medium backdrop-blur-glass hover:bg-secondary"
            >
              <ArrowToolIcon size="sm" aria-hidden />
              <span>打开文件 / 资产…</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="center" sideOffset={8} className="min-w-48">
            <DropdownMenuItem onSelect={() => fileInputRef.current?.click()} className="text-xs">
              <FolderOpenIcon size="sm" />
              <span>打开本地图片 / PSD…</span>
            </DropdownMenuItem>
            {canOpenAssetLibrary && (
              <DropdownMenuItem onSelect={onOpenAssetLibrary} className="text-xs">
                <LibraryIcon size="sm" />
                <span>从资产库打开</span>
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={onPasteClipboard} className="text-xs">
              <CopyIcon size="sm" />
              <span>从剪贴板新建</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}
