import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { CollapseIcon, FitScreenIcon } from '@/components/ui/icons';

interface PhotoCraftShortcutGuideDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isFullscreen: boolean;
  onToggleFullscreen: () => void;
}

const BROWSER_RESERVED_ROWS = [
  { keys: '⌘N / Ctrl+N', tool: '新建文档', browser: '新建浏览器窗口' },
  { keys: '⌘W / Ctrl+W', tool: '关闭文档', browser: '关闭当前标签页' },
  { keys: '⌘T / Ctrl+T', tool: '自由变换', browser: '新建标签页' },
  { keys: '⌘⇧N / Ctrl+Shift+N', tool: '新建图层', browser: '新建无痕窗口' },
  { keys: '⌘⇧T / Ctrl+Shift+T', tool: '再次变换', browser: '恢复关闭的标签页' },
  { keys: '⌘L / Ctrl+L', tool: '色阶', browser: '聚焦地址栏' },
] as const;

const EDITOR_PRIORITY_KEYS = [
  '⌘S 保存',
  '⌘O 打开',
  '⌘Z / ⌘⇧Z 撤销重做',
  '⌘D 取消选区',
  '⌘G 编组',
  '⌘J 复制图层',
  '⌘E 合并图层',
  '⌘R 标尺',
  '⌘+ / ⌘- / ⌘0 缩放',
  'Tab 收起面板',
  'V / M / W / B 单键工具',
] as const;

/** 仅在浏览器标签页下展示的 PhotoCraft 快捷键冲突说明与全屏引导弹窗（Electron 桌面端无浏览器拦截，不显示）。 */
export function PhotoCraftShortcutGuideDialog({
  open,
  onOpenChange,
  isFullscreen,
  onToggleFullscreen,
}: PhotoCraftShortcutGuideDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl" data-testid="photocraft-shortcut-guide">
        <DialogHeader>
          <DialogTitle>浏览器快捷键说明</DialogTitle>
          <DialogDescription>
            PhotoCraft 保持原生键位不变。普通标签页下部分快捷键由浏览器优先保留，切换全屏或使用 Cobrush 桌面端可避免冲突。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <section className="space-y-2">
            <h3 className="text-xs font-medium text-muted-foreground">浏览器强保留（普通标签页无法接管）</h3>
            <div className="overflow-hidden rounded-lg border border-border">
              <div className="grid grid-cols-3 border-b border-border bg-secondary px-3 py-1.5 text-xs font-medium text-muted-foreground">
                <span>快捷键</span>
                <span>PhotoCraft</span>
                <span>浏览器默认行为</span>
              </div>
              <div className="divide-y divide-border">
                {BROWSER_RESERVED_ROWS.map(row => (
                  <div key={row.keys} className="grid grid-cols-3 items-center px-3 py-2 text-xs">
                    <kbd className="font-mono text-foreground">{row.keys}</kbd>
                    <span className="text-foreground">{row.tool}</span>
                    <span className="text-muted-foreground">{row.browser}</span>
                  </div>
                ))}
              </div>
            </div>
          </section>

          <section className="space-y-2">
            <h3 className="text-xs font-medium text-muted-foreground">工具已优先接管（浏览器中可直接使用）</h3>
            <div className="flex flex-wrap gap-1.5">
              {EDITOR_PRIORITY_KEYS.map(item => (
                <span
                  key={item}
                  className="inline-flex items-center rounded-md border border-border bg-secondary px-2 py-1 font-mono text-xs text-foreground"
                >
                  {item}
                </span>
              ))}
            </div>
          </section>
        </div>

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            关闭
          </Button>
          <Button
            size="sm"
            onClick={() => {
              onToggleFullscreen();
              onOpenChange(false);
            }}
          >
            {isFullscreen ? <CollapseIcon /> : <FitScreenIcon />}
            {isFullscreen ? '退出全屏' : '进入全屏'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
