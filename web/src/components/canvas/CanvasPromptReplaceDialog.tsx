import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { canvasPromptMatches } from '@/pages/canvas/canvasPromptReplace';
import type { CanvasNode } from '@/schema/canvas';

/** 查找替换提示词：边输入边数匹配，「全部替换」一次写入、一步撤销。
 *  scope 为空时作用于整张画布，否则只在选中的节点里。 */
export function CanvasPromptReplaceDialog({ open, nodes, scope, onClose, onReplace, onCloseAutoFocus }: {
  open: boolean;
  /** 关闭后焦点回到哪里（从 ⌘K 打开时没有触发按钮可回）。 */
  onCloseAutoFocus?: (event: Event) => void;
  nodes: readonly CanvasNode[];
  scope: ReadonlySet<string> | null;
  onClose: () => void;
  onReplace: (find: string, replacement: string) => void;
}) {
  const [find, setFind] = useState('');
  const [replacement, setReplacement] = useState('');
  // 关着时不扫：查找词会保留到下次打开，但画布每次重渲染都扫一遍全部提示词没有必要。
  const { matches, nodeIds } = open ? canvasPromptMatches(nodes, scope, find) : { matches: 0, nodeIds: [] };
  const canReplace = matches > 0 && find !== replacement;
  const status = !find ? (scope ? `在选中的 ${scope.size} 个节点里查找` : '在整张画布的提示词里查找')
    : matches ? `${matches} 处，${nodeIds.length} 个节点` : '没有匹配';

  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!canReplace) return;
    onReplace(find, replacement);
  }

  return <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
    <DialogContent aria-describedby={undefined} className="max-w-md" onCloseAutoFocus={onCloseAutoFocus}>
      <DialogHeader><DialogTitle>查找替换提示词</DialogTitle></DialogHeader>
      <form autoComplete="off" onSubmit={submit} className="grid gap-4">
        <div className="grid gap-2">
          <Label htmlFor="canvas-prompt-find">查找</Label>
          <Input id="canvas-prompt-find" autoFocus value={find} maxLength={200} onChange={event => setFind(event.target.value)} />
        </div>
        <div className="grid gap-2">
          <Label htmlFor="canvas-prompt-replacement">替换为</Label>
          <Input id="canvas-prompt-replacement" value={replacement} maxLength={200} onChange={event => setReplacement(event.target.value)} />
        </div>
        <p aria-live="polite" className="text-sm tabular-nums text-muted-foreground">{status}</p>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose}>取消</Button>
          <Button type="submit" disabled={!canReplace}>全部替换</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
