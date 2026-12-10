import { useEffect, useRef } from 'react';
import { AnimatePresence, motion, type TargetAndTransition } from 'motion/react';

import { Button } from '@/components/ui/button';
import { DotFlow, revealFromDotFlow } from '@/components/ui/dot-flow';
import { animate, clearOnFinish, MOTION_DURATION, MOTION_EASE, motionAvailable, prefersReducedMotion, shakeOnError, useAnimateOnChange } from '@/lib/motion';

import { presentJobError, type JobErrorAction } from '@/lib/errorPresentation';
import { cn } from '@/lib/utils';
import type { CanvasNode } from '@/schema/canvas';
import type { Job } from '@/schema/jobs';
import { Hint } from '@/components/ui/tooltip';

export type CanvasNodeRunStatus = 'idle' | 'loading' | 'success' | 'error';

export interface CanvasNodeRunState {
  status: CanvasNodeRunStatus;
  label: string;
  detail: string | null;
  job: Job | undefined;
  reversePrompt: boolean;
  /** 失败时按 error_code 给的那一个修复动作（规格 2.3）；「重新查询」画布还没有接口，不给。 */
  failureAction?: JobErrorAction;
}

export function canvasNodeRunDisplayError(
  detail: string | null | undefined,
  fallback = '生成失败，请检查模型配置后重试',
): string {
  const friendly = detail?.split(/（原始报错[：:]/, 1)[0].replace(/\s+/g, ' ').trim();
  if (!friendly) return fallback;
  return friendly.length > 140 ? `${friendly.slice(0, 139)}…` : friendly;
}

export function canvasNodeRunState(
  node: CanvasNode,
  jobsByRunId: ReadonlyMap<string, Job>,
  jobsByResultNodeId?: ReadonlyMap<string, Job[]>,
): CanvasNodeRunState {
  // active_run_id 只在生成进行中非空（服务端 finalize / 失败 / 停止都会清）；
  // 「生成完成 / 失败原因」的角标改从 jobsByResultNodeId 反查该节点最近一次 job。
  const runId = activeRunId(node);
  const mappedJob = runId ? jobsByRunId.get(runId) : undefined;
  const belongsToNode = (candidate: Job) => node.type === 'image_edit'
    ? candidate.canvas_run?.snapshot.surface_node_id === node.id
    : candidate.canvas_run?.result_node_id === node.id;
  const activeJob = mappedJob && belongsToNode(mappedJob) ? mappedJob : undefined;
  const history = (node.type === 'image_edit' ? [...jobsByRunId.values()] : jobsByResultNodeId?.get(node.id) ?? [])
    .filter(belongsToNode).sort((a, b) => (a.submitted_at ?? '').localeCompare(b.submitted_at ?? ''));
  const job = activeJob ?? history[history.length - 1];
  if (!job) {
    return { status: 'idle', label: '待编辑', detail: null, job: undefined, reversePrompt: false };
  }
  return canvasNodeRunStateForJob(job);
}

/** job → 状态与文案的**唯一**一张表。
 *
 *  生成面板的状态行原来自己抄了一份，两份已经漂开了：`partial` 一个说「部分完成」一个说
 *  「部分结果完成」；失败时面板那份丢掉了反推与出图的区分，连给的建议都不一样
 *  （「请检查模型配置后重试」对「请检查设置后重新生成」）。所以拆出这个只吃 job 的入口，
 *  节点角标和面板状态行都从这里派生，面板专属的措辞在 runStatus 里叠加。 */
export function canvasNodeRunStateForJob(job: Job): CanvasNodeRunState {
  const reversePrompt = isReversePromptJob(job);
  if (job.status === 'pending' || job.status === 'pending_confirm') {
    return {
      status: 'loading',
      label: job.cancel_requested_at ? '停止中…' : reversePrompt ? '分析提示词中…' : job.progress_phase === 'waiting_gateway' ? '等待网关中…' : job.progress_phase?.startsWith('queued:') ? `排队第 ${job.progress_phase.slice(7)} 位` : '生成中…',
      detail: job.cancel_requested_at ? '已请求停止，上游可能仍在执行' : null,
      job,
      reversePrompt,
    };
  }
  if (job.status === 'done') {
    return {
      status: 'success',
      label: reversePrompt ? '分析完成' : '生成完成',
      detail: null,
      job,
      reversePrompt,
    };
  }
  if (job.status === 'partial') {
    return {
      status: 'success',
      label: '部分完成',
      detail: job.error ? canvasNodeRunDisplayError(job.error, '部分结果生成失败') : null,
      job,
      reversePrompt,
    };
  }
  if (job.status === 'failed') {
    // 原因与动作按后端落盘的 error_code 选（与创作台同一张表）；没有分类码的旧任务仍显示原文摘要。
    const presentation = presentJobError(job);
    const classified = Boolean(job.error_code && job.error_code !== 'unknown');
    return {
      status: 'error',
      label: reversePrompt ? '分析失败' : '生成失败',
      detail: classified ? presentation.message : canvasNodeRunDisplayError(
        job.error,
        reversePrompt ? '反推提示词失败，请检查设置后重新生成' : '生成失败，请检查设置后重新生成',
      ),
      job,
      reversePrompt,
      failureAction: presentation.action?.kind === 'requery' ? undefined : presentation.action,
    };
  }
  return {
    status: 'idle',
    label: '已停止',
    detail: job.error ? canvasNodeRunDisplayError(job.error, '已停止') : null,
    job,
    reversePrompt,
  };
}

export function CanvasNodeRunBadge({ state }: { state: CanvasNodeRunState }) {
  const labelRef = useRef<HTMLSpanElement>(null);
  // 状态换了（生成中 → 生成完成 / 失败）时新文案 150ms 淡入，颜色随 transition-colors 过渡。
  useAnimateOnChange(state.job ? state.label : null, label => {
    const element = labelRef.current;
    if (!label || !element) return;
    clearOnFinish(animate(element, { opacity: [0, 1] }, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle }), element, ['opacity']);
  }, { keepWhenReduced: true });
  if (!state.job) return null;
  return (
    <span
      ref={labelRef}
      data-canvas-node-status-label={state.status}
      className={cn(
        'ml-2 flex shrink-0 items-center gap-1 text-xs font-medium transition-colors',
        state.status === 'loading' && 'text-[color:var(--status-running)]',
        state.status === 'success' && 'text-[color:var(--status-done)]',
        state.status === 'error' && 'text-[color:var(--status-failed)]',
        state.status === 'idle' && 'text-[color:var(--status-pending)]',
      )}
    >
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {state.label}
    </span>
  );
}

export function CanvasNodeRunLiveRegion({ state }: { state: CanvasNodeRunState }) {
  if (!state.job) return null;
  return (
    <>
      <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {state.status !== 'error' ? state.detail || state.label : ''}
      </span>
      {state.status === 'error' && (
        <span role="alert" aria-live="assertive" aria-atomic="true" className="sr-only">
          {state.detail || state.label}
        </span>
      )}
    </>
  );
}

/** 画布失败节点的固定操作组（不出现「让 Agent 排查」）：
 *  - 服务无响应只给「重新连接」；
 *  - 其余错误有外链/设置动作（去充值、更新密钥、修改地址）时放首位；
 *  - 可编辑节点一律提供「修改」（或具体的「修改提示词」「更换模型」），退回原可编辑状态；
 *  - 允许重试的节点一律提供「重试」。 */
export function canvasNodeFailureActions(
  state: CanvasNodeRunState,
  options: { canEdit?: boolean; canRetry?: boolean } = {},
): { actions: JobErrorAction[]; primaryIndex: number } {
  const { canEdit = true, canRetry = true } = options;
  if (state.status !== 'error' || !state.job) return { actions: [], primaryIndex: -1 };
  const primary = state.failureAction;
  if (primary?.kind === 'reconnect') {
    return { actions: [primary], primaryIndex: 0 };
  }
  const actions: JobErrorAction[] = [];
  const hasSettingsAction = primary?.kind === 'topup' || primary?.kind === 'open_provider' || primary?.kind === 'edit_endpoint';
  if (hasSettingsAction && primary) {
    actions.push(primary);
  }
  if (canEdit) {
    if (primary?.kind === 'edit_prompt' || primary?.kind === 'change_model') {
      actions.push(primary);
    } else {
      actions.push({ label: '修改', kind: 'edit_prompt' });
    }
  }
  if (canRetry) {
    actions.push({ label: '重试', kind: 'retry' });
  }
  if (!actions.length) return { actions, primaryIndex: -1 };
  const primaryIndex = hasSettingsAction || primary?.kind === 'edit_prompt' || primary?.kind === 'change_model'
    ? 0
    : Math.max(0, actions.findIndex(item => item.kind === 'retry'));
  return { actions, primaryIndex };
}

/** 生成中 / 失败的遮罩。holdUntilReady：结果已经回来、新图还在解码——遮罩按最后一次生成中的样子
 *  继续盖着，新图盖上来以后再淡出（150ms）；整张卡片式的遮罩等新图淡入播完再撤，中途不露出画布。
 *  生成中 → 失败：两层按状态换 key 交叉淡化（150ms），失败说明挂上后原地微抖一次。 */
export function CanvasNodeRunOverlay({
  state,
  hasContent,
  holdUntilReady = false,
  canEdit = true,
  canRetry = true,
  onFailureAction,
}: {
  state: CanvasNodeRunState;
  hasContent: boolean;
  holdUntilReady?: boolean;
  /** 是否允许「修改」退回可编辑状态（例如只读画布为 false）。 */
  canEdit?: boolean;
  /** 是否允许直接「重试」（例如整组运行由分组条重跑、或只读画布为 false）。 */
  canRetry?: boolean;
  /** 失败态的修复动作（更新密钥、更换模型、修改、重试…）；不传就只显示原因。 */
  onFailureAction?: (job: Job, action: JobErrorAction) => void;
}) {
  const active = state.status === 'loading' || state.status === 'error';
  const lastLoading = useRef<OverlayFrame | null>(null);
  // 挂载那一刻已经在生成（打开画布、平移回视口）就直接显示；之后才开始的（点了生成）150ms 淡入。
  const entered = useRef(false);
  useEffect(() => { entered.current = true; }, []);
  const current: OverlayFrame = { state, compact: hasContent };
  const shown = active ? current : holdUntilReady ? lastLoading.current : null;
  useEffect(() => {
    if (state.status === 'loading') lastLoading.current = { state, compact: hasContent };
    else if (!holdUntilReady) lastLoading.current = null;
  });
  const labelRef = useRef<HTMLSpanElement>(null);
  // 只抖「刚刚」失败的那一下：打开画布时已经失败的节点不抖。减弱动态效果时 shakeOnError 自己不抖。
  useAnimateOnChange(shown?.state.status ?? null, (status, previous) => {
    if (status === 'error' && previous === 'loading') shakeOnError(labelRef.current);
  });
  const phase = shown?.state.status === 'error' ? 'error' : 'loading';
  const failureButtons = shown && onFailureAction
    ? canvasNodeFailureActions(shown.state, { canEdit, canRetry })
    : { actions: [] as JobErrorAction[], primaryIndex: -1 };
  return (
    // custom：交给正在退场的那层——换成失败层时生成中层立即淡出；结果回来（整层撤掉）时才等新图淡入。
    <AnimatePresence custom={shown ? phase : 'done'}>
      {shown && (
        <motion.div
          data-run-overlay=""
          key={`run-overlay-${phase}`}
          custom={shown ? phase : 'done'}
          variants={{
            exit: (next: string): TargetAndTransition => {
              // 生成完、结果回来：铺满节点的波点层等新图淡入（base）后，从波点亮斑的位置开洞、柔边扩到全透（slow），
              // 新图像是从亮斑处被揭开（同创作台的交接，revealFromDotFlow 'out'）。减弱动态效果、小胶囊、换成失败层照旧淡出。
              // 不在 AnimatePresence 的直接子元素上挂 ref（motion 会在 React 18 下告警），从里面的说明文字往上找这一层。
              const element = labelRef.current?.closest<HTMLElement>('[data-run-overlay]') ?? null;
              if (next === 'done' && !shown.compact && shown.state.status === 'loading' && element && !prefersReducedMotion()) {
                // 变体可能被解析不止一次：已经在揭就不再起第二段
                if (!element.classList.contains('dot-reveal-out')) {
                  revealFromDotFlow(element, shown.state.job?.job_id, 'out', undefined, MOTION_DURATION.base);
                }
                // 这一层由上面的补间开洞；这里只负责留够时长（等 base + 揭 slow），洞开满时透明度归零再卸掉。
                return { opacity: [1, 1, 0], transition: { duration: MOTION_DURATION.base + MOTION_DURATION.slow, times: [0, 0.95, 1] } };
              }
              return {
                opacity: 0,
                transition: {
                  duration: MOTION_DURATION.fast,
                  ease: MOTION_EASE.subtle,
                  delay: next === 'done' && !shown.compact ? MOTION_DURATION.base : 0,
                },
              };
            },
          }}
          initial={entered.current && motionAvailable() ? { opacity: 0 } : false}
          animate={{ opacity: 1, transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } }}
          exit={motionAvailable() ? 'exit' : undefined}
          className={cn(
            // 画布视口里的浮层不用背景模糊（tokens.css 在视口内也会抹掉），靠 bg-card/95 平底。
            'nodrag nowheel pointer-events-none absolute z-20 flex min-w-0 overflow-hidden text-xs',
            shown.compact
              ? 'bottom-2 left-2 max-w-[calc(100%-1rem)] items-center gap-1.5 rounded-md border bg-card/95 px-2 py-1.5'
              : shown.state.status === 'loading'
                ? 'inset-0 items-end justify-start rounded-lg bg-background p-2'
                : 'inset-0 flex-col items-center justify-center gap-3 rounded-lg bg-card/95 px-5 text-center',
            shown.state.status === 'loading'
              ? 'border-[color:var(--status-running)]/30 text-[color:var(--status-running)]'
              : 'border-[color:var(--status-failed)]/30 text-[color:var(--status-failed)]',
          )}
        >
          {shown.state.status === 'loading' && !shown.compact && <DotFlow seedKey={shown.state.job?.job_id} />}
          {shown.state.status === 'loading' && shown.compact && (
            <span data-canvas-generation-indicator="true" className="relative size-5 shrink-0 overflow-hidden rounded-full" aria-hidden="true">
              <DotFlow step={4} seedKey={shown.state.job?.job_id} />
            </span>
          )}
          <Hint label={shown.state.detail || shown.state.label}><span
            ref={labelRef}
            className={cn(
              'min-w-0 max-w-full',
              shown.compact
                ? 'truncate'
                : shown.state.status === 'loading'
                  ? 'relative truncate rounded-full bg-card/90 px-2.5 py-1'
                  : 'line-clamp-3 break-words leading-relaxed',
            )}
          >
            {shown.state.detail || shown.state.label}
          </span></Hint>
          {shown.state.status === 'error' && shown.state.job && failureButtons.actions.length > 0 && (
            <div className={cn(
              'pointer-events-auto flex items-center',
              shown.compact ? 'shrink-0 gap-1' : 'flex-wrap justify-center gap-1.5',
            )}>
              {failureButtons.actions.map((action, index) => (
                <Button
                  key={`${action.kind}-${action.label}`}
                  variant={index === failureButtons.primaryIndex ? 'secondary' : 'outline'}
                  size="sm"
                  className={cn(
                    'shrink-0 text-xs text-foreground',
                    shown.compact ? 'h-6 px-2' : 'h-7 px-2.5',
                  )}
                  onClick={event => {
                    event.stopPropagation();
                    if (shown.state.job) onFailureAction?.(shown.state.job, action);
                  }}
                >
                  {action.label}
                </Button>
              ))}
            </div>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

interface OverlayFrame {
  state: CanvasNodeRunState;
  compact: boolean;
}

export function isReversePromptJob(job: Job): boolean {
  return job.canvas_run?.snapshot.normalized_params.preset_id === 'canvas.reverse_prompt'
    && job.canvas_run.snapshot.normalized_params.preset_version === 1;
}

function activeRunId(node: CanvasNode): string | null {
  if (
    node.type === 'text'
    || node.type === 'image'
    || node.type === 'video'
    || node.type === 'audio'
    || node.type === 'layer_stack'
    || node.type === 'image_edit'
  ) {
    return node.data.active_run_id;
  }
  return null;
}
