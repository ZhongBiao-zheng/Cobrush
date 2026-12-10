import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { FileInput } from '@/components/ui/file-input';
import {
  AddIcon,
  CloseIcon,
  CopyIcon,
  FolderOpenIcon,
  LibraryIcon,
} from '@/components/ui/icons';
import { Input } from '@/components/ui/input';
import { Segmented, SegmentedItem } from '@/components/ui/segmented';
import { Hint } from '@/components/ui/tooltip';
import {
  BLANK_CANVAS_MAX_PX,
  BLANK_CANVAS_MIN_PX,
  clampCanvasDimension,
  type BlankCanvasFill,
} from './blankCanvas';

const CANVAS_PRESETS: readonly { label: string; width: number; height: number }[] = [
  { label: '1024×1024', width: 1024, height: 1024 },
  { label: '1920×1080', width: 1920, height: 1080 },
  { label: '1080×1920', width: 1080, height: 1920 },
  { label: '2048×2048', width: 2048, height: 2048 },
];

export interface PhotoCraftQuickStartProps {
  dismissed: boolean;
  busy?: boolean;
  canOpenAssetLibrary: boolean;
  onDismiss: () => void;
  onRestore: () => void;
  onCreateBlank: (width: number, height: number, fill: BlankCanvasFill) => void;
  onOpenLocalFile: (file: File) => void;
  onOpenAssetLibrary: () => void;
  onPasteClipboard: () => void;
}

/**
 * PhotoCraft 无文档时的画布中央快捷启动层：
 * - 外层 pointer-events-none，确保 PhotoCraft 顶栏菜单、左侧工具栏与右侧面板随时可点击；
 * - 用户点击 PhotoCraft 原生菜单或关闭卡片后收起为底部紧凑浮条，不遮挡原生新建/设置弹窗。
 */
export function PhotoCraftQuickStart({
  dismissed,
  busy = false,
  canOpenAssetLibrary,
  onDismiss,
  onRestore,
  onCreateBlank,
  onOpenLocalFile,
  onOpenAssetLibrary,
  onPasteClipboard,
}: PhotoCraftQuickStartProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [fill, setFill] = useState<BlankCanvasFill>('white');
  const [customOpen, setCustomOpen] = useState(false);
  const [customWidth, setCustomWidth] = useState('1024');
  const [customHeight, setCustomHeight] = useState('1024');

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) onOpenLocalFile(file);
  };

  const handleCreateCustom = (event: React.FormEvent) => {
    event.preventDefault();
    const w = clampCanvasDimension(Number(customWidth));
    const h = clampCanvasDimension(Number(customHeight));
    setCustomWidth(String(w));
    setCustomHeight(String(h));
    onCreateBlank(w, h, fill);
  };

  const fileInput = (
    <FileInput
      ref={fileInputRef}
      accept="image/*,.psd,.psb"
      aria-label="选择本地图片或 PSD 文件"
      className="sr-only"
      onChange={handleFileChange}
    />
  );

  if (dismissed) {
    return (
      <div
        data-testid="photocraft-quick-pill"
        className="pointer-events-none absolute inset-x-0 bottom-5 z-10 flex justify-center px-4 lg:pl-14 lg:pr-64"
      >
        {fileInput}
        <div className="pointer-events-auto flex items-center gap-1.5 rounded-full border border-border bg-card/90 px-2 py-1.5 backdrop-blur-glass">
          <Button
            size="sm"
            type="button"
            disabled={busy}
            onClick={() => onCreateBlank(1024, 1024, fill)}
            className="h-7 rounded-full px-3 text-xs"
          >
            <AddIcon size="sm" aria-hidden />
            新建画布
          </Button>
          <Button
            size="sm"
            variant="ghost"
            type="button"
            disabled={busy}
            onClick={() => fileInputRef.current?.click()}
            className="h-7 rounded-full px-2.5 text-xs"
          >
            <FolderOpenIcon size="sm" aria-hidden />
            打开文件
          </Button>
          <Button
            size="sm"
            variant="ghost"
            type="button"
            onClick={onRestore}
            className="h-7 rounded-full px-2.5 text-xs text-muted-foreground hover:text-foreground"
          >
            更多预设
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="photocraft-quick-start"
      className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-4 lg:pl-14 lg:pr-64 lg:pt-16"
    >
      {fileInput}
      <div className="pointer-events-auto w-full max-w-[468px] rounded-xl border border-border bg-card/90 p-5 backdrop-blur-glass">
        <div className="mb-4 flex items-center justify-between gap-2">
          <h2 className="text-sm font-medium text-foreground">开始编辑</h2>
          <Hint label="收起">
            <Button
              variant="ghost"
              size="icon"
              type="button"
              aria-label="收起快捷面板"
              onClick={onDismiss}
              className="size-7 text-muted-foreground hover:text-foreground"
            >
              <CloseIcon size="sm" aria-hidden />
            </Button>
          </Hint>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <Button
            type="button"
            disabled={busy}
            onClick={() => onCreateBlank(1024, 1024, fill)}
            className="justify-center"
          >
            <AddIcon aria-hidden />
            新建画布
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => fileInputRef.current?.click()}
            className="justify-center"
          >
            <FolderOpenIcon aria-hidden />
            打开本地文件
          </Button>
          {canOpenAssetLibrary && (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={onOpenAssetLibrary}
              className="justify-center"
            >
              <LibraryIcon aria-hidden />
              从资产库打开
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={onPasteClipboard}
            className={canOpenAssetLibrary ? 'justify-center' : 'col-span-2 justify-center'}
          >
            <CopyIcon aria-hidden />
            粘贴剪贴板
          </Button>
        </div>

        <div className="mt-4 border-t border-border pt-3.5">
          <div className="mb-2.5 flex items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">快捷尺寸</span>
            <Segmented aria-label="画布底色" className="w-fit grid-cols-2 text-xs">
              <SegmentedItem
                value="white"
                selected={fill === 'white'}
                onSelect={() => setFill('white')}
                className="h-6 px-2.5 text-xs"
              >
                白底
              </SegmentedItem>
              <SegmentedItem
                value="transparent"
                selected={fill === 'transparent'}
                onSelect={() => setFill('transparent')}
                className="h-6 px-2.5 text-xs"
              >
                透明
              </SegmentedItem>
            </Segmented>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {CANVAS_PRESETS.map(preset => (
              <Button
                key={preset.label}
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => onCreateBlank(preset.width, preset.height, fill)}
                className="h-7 rounded-md px-2 text-xs tabular-nums"
              >
                {preset.label}
              </Button>
            ))}
            <Button
              type="button"
              variant={customOpen ? 'secondary' : 'ghost'}
              size="sm"
              onClick={() => setCustomOpen(prev => !prev)}
              className="h-7 rounded-md px-2 text-xs"
            >
              自定义
            </Button>
          </div>

          {customOpen && (
            <form onSubmit={handleCreateCustom} autoComplete="off" className="mt-3 flex items-center gap-2">
              <Input
                type="number"
                min={BLANK_CANVAS_MIN_PX}
                max={BLANK_CANVAS_MAX_PX}
                aria-label="画布宽度"
                value={customWidth}
                onChange={e => setCustomWidth(e.target.value)}
                className="h-8 tabular-nums"
              />
              <span className="text-xs text-muted-foreground" aria-hidden>×</span>
              <Input
                type="number"
                min={BLANK_CANVAS_MIN_PX}
                max={BLANK_CANVAS_MAX_PX}
                aria-label="画布高度"
                value={customHeight}
                onChange={e => setCustomHeight(e.target.value)}
                className="h-8 tabular-nums"
              />
              <Button type="submit" size="sm" disabled={busy} className="h-8 shrink-0 px-3">
                创建
              </Button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
