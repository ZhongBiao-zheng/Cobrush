import { useJimengApproval } from '@/components/useJimengApproval';
import { Handle, NodeResizer, Position } from '@xyflow/react';
import { useEffect, useRef, useState } from 'react';
import { planGroupRun, startGroupRun, updateGroupRun, type GroupPlan } from '@/api/canvasGroupRuns';
import { CanvasGroupRunDialog } from './CanvasGroupRunDialog';
import { CanvasNodeFlash } from './canvasNodeAttention';
import { CanvasNodeLockButton } from './CanvasNodeLockButton';
import type { CanvasNodeLockView } from '@/pages/canvas/canvasLock';
import { AddIcon, CheckIcon, LoadingIcon, ParamsIcon, PlayIcon, SaveAssetIcon } from '@/components/ui/icons';
import { Button } from '@/components/ui/button';
import { SwapIcon } from '@/components/ui/swap-icon';
import { SwapLabel } from '@/components/ui/swap-label';
import { useFadePresence } from './useFadePresence';
import { useRetained } from '@/components/ui/retained';
import type { CanvasGroupNode } from '@/schema/canvas';
import type { CanvasNodeContextValue } from './CanvasEditorViews';
import { EditableText } from '@/components/ui/editable-text';
import { Hint } from '@/components/ui/tooltip';

// 执行计划和积分确认都通过 portal 显示。事件沿 React 树冒泡到 xyflow，会移动或重新选中分组。
function stopGroupDialogEvent(event: React.SyntheticEvent<HTMLDivElement>) {
  if (!event.currentTarget.contains(event.target as Node)) event.stopPropagation();
}

export function CanvasGroupFrame({ node, context, selected, lock }: {
  node: CanvasGroupNode; context: CanvasNodeContextValue; selected: boolean; lock?: CanvasNodeLockView;
}) {
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const { approve, dialog } = useJimengApproval();
  const [plan, setPlan] = useState<GroupPlan | null>(null);
  const [pending, setPending] = useState<'plan' | 'start' | 'resume' | 'cancel' | null>(null);
  const busy = pending !== null;
  const toolbar = useFadePresence(selected && !context.multiSelectionActive);
  const shownPlan = useRetained(plan);
  const run = context.groupRuns?.get(node.id);
  const hasDraft = node.data.member_node_ids.some(id => {
    const member = context.findNode?.(id);
    return member && 'generation_draft' in member.data && member.data.generation_draft;
  });
  async function command(action: 'plan' | 'start' | 'resume' | 'cancel') {
    setPending(action);
    try {
      await context.savePendingEdits?.();
      if (action === 'plan') {
        setPlan(await planGroupRun(context.projectId, node.id));
        return;
      }
      if (action === 'start' && plan) {
        const steps = plan.steps.filter(s => s.jimeng_cli);
        if (steps.length) {
          const result = await approve(steps.map(s => ({
            project_id: context.projectId, surface_node_id: s.node_id,
            expected_revision: plan.revision, requested_count: s.count,
          })), ids => startGroupRun(context.projectId, node.id, plan, {
            jimeng_quotes: Object.fromEntries(steps.map((s, i) => [s.node_id, ids[i]])),
          }));
          if (mounted.current && !result && steps.length < plan.steps.length) {
            await startGroupRun(context.projectId, node.id, plan, { skip_jimeng: true });
          }
        } else await startGroupRun(context.projectId, node.id, plan);
        setPlan(null);
      } else if (run && (action === 'resume' || action === 'cancel')) {
        await updateGroupRun(context.projectId, run.run_id, action);
      }
      await context.refreshGroupRuns?.();
    } catch (error) {
      setPlan(null);
      context.reportError?.((error as Error).message);
    } finally { setPending(null); }
  }
  const failed = run?.steps.findIndex(step => step.status === 'failed') ?? -1;
  const resumable = run?.status === 'failed' || run?.status === 'interrupted';
  const [completedRun, setCompletedRun] = useState<string | null>(null);
  useEffect(() => {
    if (run?.status === 'running') setCompletedRun(run.run_id);
  }, [run?.status, run?.run_id]);
  const progress = failed >= 0 && resumable ? `第 ${failed + 1} 个失败`
    : run?.status === 'interrupted' ? '已中断'
    : run?.status === 'running' || (run?.status === 'done' && completedRun === run.run_id)
      ? `${run.steps.filter(step => step.status === 'done').length}/${run.steps.length}` : '';
  // 跑完时进度原位换成勾，停约 1 秒再淡出（group-run-finished）。
  const finished = run?.status === 'done';
  return <div className={`canvas-group-shell pointer-events-none h-full w-full border bg-secondary/40 ${selected ? 'border-transparent' : 'rounded-xl border-border'}`}
    onClick={stopGroupDialogEvent} onKeyDown={stopGroupDialogEvent}
    data-selected={selected ? 'true' : 'false'}>
    {/* 分组的框由画师决定，不再跟着成员长。改框只改框：框外的成员会被摘掉，但把框拉大盖住
        的节点不会被吞进来（要吞得去碰那个节点），见 normalizeCanvasGroups。 */}
    {dialog}
    <CanvasNodeFlash nodeId={node.id} fast />
    <NodeResizer
      isVisible={selected && !lock?.frozen && !context.multiSelectionActive}
      minWidth={160} minHeight={120}
      color="var(--primary)"
      handleClassName="canvas-node-resize-handle pointer-events-auto"
      lineClassName="canvas-node-resize-line pointer-events-auto"
      onResizeStart={() => context.recordHistory()}
      onResize={(_, params) => context.previewNodeResize?.(node.id, {
        position: { x: params.x, y: params.y },
        size: { width: params.width, height: params.height },
      })}
      onResizeEnd={(_, params) => context.completeNodeResize?.(node.id, {
        position: { x: params.x, y: params.y },
        size: { width: params.width, height: params.height },
      })}
    />
    {/* 分组作为素材包整包供参考：这是它唯一的连线端点（只出不进）。外层 flow 节点是
        pointer-events:none（好让下面的连线露出来），所以这个把手要自己开回可点。 */}
    <Handle type="source" position={Position.Right} data-magnetic-side="right"
      className="canvas-node-handle canvas-group-add-handle pointer-events-auto" aria-label="把这个分组作为素材包连出去">
      <span className="canvas-magnetic-anchor" aria-hidden="true"><span className="canvas-group-add"><AddIcon /></span></span>
    </Handle>
    {/* 名字就是分组本身的把手：按住拖动整组，单击改名。它在框的左上角外侧，不占成员的位置。 */}
    <div className="pointer-events-auto absolute bottom-full left-0 flex max-w-full items-center gap-2 pb-2 text-sm"
      onClick={() => context.selectNode(node.id)}>
      <EditableText value={node.title} maxLength={120} triggerLabel={`重命名分组 ${node.title}`}
        className="text-muted-foreground hover:text-foreground"
        onSave={title => context.renameNode(node.id, title)} />
      {lock?.badge && <CanvasNodeLockButton badge={lock.badge} title={node.title}
        onUnlock={context.unlockNode && (() => context.unlockNode?.(node.id))} onLocate={context.locateNode} />}
      {toolbar.mounted && <div role="toolbar" aria-label={`${node.title} 节点工具`} data-canvas-node-toolbar={node.id}
        data-phase={toolbar.phase} className="canvas-toolbar-presence nodrag nopan flex shrink-0 items-center">
        {!resumable && <Hint label={hasDraft ? '整体执行' : '组里没有可生成的节点'}>
          <span>
          <Button size="sm" variant="ghost" className="h-7" disabled={busy || !hasDraft || run?.status === 'running'}
            onClick={() => void command('plan')}>
            <SwapIcon swapKey={pending === 'plan'}>{pending === 'plan' ? <LoadingIcon className="animate-spin" /> : <PlayIcon />}</SwapIcon>
            整体执行
          </Button>
          </span>
        </Hint>}
        {context.saveGroupTemplate && <Button size="sm" variant="ghost" className="h-7"
          onClick={() => context.saveGroupTemplate?.({ id: node.id, title: node.title })}><SaveAssetIcon />存为模板</Button>}
        {context.captureGroupRecipe && <Button size="sm" variant="ghost" className="h-7"
          onClick={() => context.captureGroupRecipe?.({ id: node.id, title: node.title })}><ParamsIcon />捕获配方</Button>}
        {!lock?.badge && <Hint label="解散分组，保留成员节点"><Button size="sm" variant="ghost" className="h-7" aria-label={`解散分组 ${node.title}`} onClick={() => context.deleteNode(node.id)}>解散</Button></Hint>}
      </div>}
      {progress && <Hint key={resumable ? run?.status : 'active'} label={run?.steps[failed]?.error}>
        <span role="status" tabIndex={failed >= 0 && resumable ? 0 : undefined}
          onAnimationEnd={event => { if (finished && event.animationName === 'group-run-finished') setCompletedRun(null); }}
          className={`${finished ? 'group-run-finished text-status-done' : `content-swap-in ${failed >= 0 && resumable ? 'text-destructive' : 'text-muted-foreground'}`} whitespace-nowrap text-xs tabular-nums`}>
          <SwapIcon swapKey={finished} variant="pop">
            {finished ? <CheckIcon size="sm" role="img" aria-label="整体执行已完成" /> : progress}
          </SwapIcon>
        </span>
      </Hint>}
      {resumable &&
        <Button variant="ghost" size="sm" className="nodrag h-7" disabled={busy} onClick={() => void command('resume')}>继续</Button>}
      {(resumable || run?.status === 'running') &&
        <Button variant="ghost" size="sm" className="nodrag h-7" disabled={busy} onClick={() => void command('cancel')}>
          <SwapLabel active={pending === 'cancel'} on="停止中…" off="停止" />
        </Button>}
    </div>
    {shownPlan && <CanvasGroupRunDialog open={Boolean(plan)} plan={shownPlan} busy={busy} onClose={() => setPlan(null)} onStart={() => void command('start')}
      onLocate={id => { setPlan(null); context.locateNode?.(id); }} />}
  </div>;
}
