import { displaySubjectPrompt } from '@/components/assets/SubjectMentions';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { animate, clearOnFinish, MOTION_DURATION, MOTION_EASE, useAnimateOnChange } from '@/lib/motion';
import { getCanvasAgentBatchItems, agentSessionPath } from '@/api/canvas';
import { creationAssetMediaUrl } from '@/api/creationAssets';
import { AgentReplyActions, AgentStatusSwap, AgentWorkingLabel, agentWorkingPhase, elapsedBetween, formatAgentElapsed } from '@/components/agent/AgentTurnStatus';
import { AgentMarkdown, AgentStreamingMarkdown, TOOL_LABELS, agentToolStatusLabel, useAgentToolLabels } from '@/components/agent/AgentMarkdown';
import { AgentSuggestions, parseAgentReply } from '@/components/agent/AgentSuggestions';
import { AgentChoices } from '@/components/agent/AgentTurnOutcome';
import { CanvasAgentApprovalCard } from '@/components/agent/CanvasAgentApprovalCard';
import { Lightbox } from '@/components/Lightbox';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { SwapLabel } from '@/components/ui/swap-label';
import { CheckIcon, ChevronRightIcon, ImageIcon, LoadingIcon, SkillIcon, ToolIcon } from '@/components/ui/icons';
import type { StudioAgentSession, StudioAgentStep, StudioAgentTurn } from '@/schema/canvas';
import type { Job } from '@/schema/jobs';
import type { StudioComposerState } from './StudioComposer';

type Controller = StudioComposerState['agent'];

const TURN_REF_W = 46;
const TURN_REF_H = 58;
const TURN_REF_ROTATIONS = [-6, 5, -4, 7, -5, 4, -3, 6];
const TURN_REF_OVERLAP_REST = 30;
const TURN_REF_OVERLAP_HOVER = 8;
/** 悬停放大与图片卡片统一 1.02：散开已经交代了「可以看」，当前那张只靠微放大和提到最上层区分。 */
const TURN_REF_HOVER_SCALE = 1.02;
/** 确认执行后，过程区先停在「执行中…」这么久再收起，让裁决有个落点。 */
const EXECUTING_HOLD_MS = 600;

function TurnAttachmentStack({ urls, onLightbox }: { urls: { src: string; alt: string }[]; onLightbox: (src: string) => void }) {
  // 散开时每张多让出的距离（px）。0 = 收起。
  const [spread, setSpread] = useState(0);
  const [active, setActive] = useState<number | null>(null);
  if (urls.length === 0) return null;
  const gaps = Math.max(0, urls.length - 1);
  // 收起宽度参与布局；散开以右端为锚向左展开，只靠子项位移，同一行文字不重排。
  // 左边空间不够时少散开一些，最左一张不出视口。
  const expand = (element: HTMLElement) => {
    if (!gaps) return;
    const room = Math.max(0, element.getBoundingClientRect().left - 8);
    setSpread(Math.min(TURN_REF_OVERLAP_REST - TURN_REF_OVERLAP_HOVER, room / gaps));
  };
  const step = TURN_REF_W - TURN_REF_OVERLAP_REST + spread;
  const shift = spread * gaps;
  return (
    <div
      onMouseEnter={event => expand(event.currentTarget)}
      onMouseLeave={() => { setSpread(0); setActive(null); }}
      style={{
        width: TURN_REF_W + gaps * (TURN_REF_W - TURN_REF_OVERLAP_REST),
        height: TURN_REF_H,
      }}
      className="relative z-20 flex shrink-0 items-center"
    >
      {urls.map((item, i) => {
        const angle = TURN_REF_ROTATIONS[i % TURN_REF_ROTATIONS.length];
        const isActive = active === i;
        const scale = isActive ? TURN_REF_HOVER_SCALE : 1;
        return (
          <Button
            key={i}
            variant="secondary"
            size="icon"
            type="button"
            aria-label={item.alt}
            onMouseEnter={() => setActive(i)}
            onClick={() => onLightbox(item.src)}
            style={{
              width: TURN_REF_W,
              height: TURN_REF_H,
              left: 0,
              top: 0,
              zIndex: isActive ? 30 : i,
              transform: `translateX(${i * step - shift}px) rotate(${angle}deg) scale(${scale})`,
              transformOrigin: 'center',
            }}
            className="absolute block cursor-zoom-in overflow-hidden rounded-lg border-[1.5px] border-white bg-card p-0 transition-transform duration-200 ease-in-out"
          >
            <img src={item.src} alt={item.alt} className="h-full w-full object-cover" onError={event => { event.currentTarget.hidden = true; }} />
          </Button>
        );
      })}
    </div>
  );
}

/** 一轮结束时推荐追问出现：整组 200ms 淡入并从下方 4px 落位；加载历史时已在的不动。 */
function SuggestionsFade({ shown, children }: { shown: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useAnimateOnChange(shown, (next, _previous, reduced) => {
    const element = ref.current;
    if (!next || !element) return;
    clearOnFinish(animate(element, reduced ? { opacity: [0, 1] } : { opacity: [0, 1], y: [4, 0] },
      { duration: reduced ? MOTION_DURATION.fast : MOTION_DURATION.base, ease: MOTION_EASE.out }), element);
  }, { keepWhenReduced: true });
  return <div ref={ref}>{children}</div>;
}

/** 一轮刚结束：暂存的流式尾帧盖在最终回复上同位淡出，最终回复淡入（底边对齐——流式文字的末段就是最终回复）。
 *  旧层从第一帧起不进读屏、不接收交互。 */
function SettlingReply({ streamed, children }: { streamed: string; children: ReactNode }) {
  const replyRef = useRef<HTMLDivElement>(null);
  const streamRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!replyRef.current || !streamRef.current) return;
    streamRef.current.inert = true;
    clearOnFinish(animate(replyRef.current, { opacity: [0, 1] }, { duration: MOTION_DURATION.base, ease: MOTION_EASE.out }), replyRef.current);
    animate(streamRef.current, { opacity: [1, 0] }, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle });
  }, []);
  return (
    <div className="grid">
      <div ref={replyRef} className="col-start-1 row-start-1 self-end">{children}</div>
      <div ref={streamRef} aria-hidden="true" className="pointer-events-none col-start-1 row-start-1 self-end">
        <AgentStreamingMarkdown text={parseAgentReply(streamed).body || streamed} />
      </div>
    </div>
  );
}

function StepGroup({ steps, awaiting }: { steps: StudioAgentStep[]; awaiting: boolean }) {
  const first = steps[0];
  const [expanded, setExpanded] = useState(false);
  const isSkill = first.tool === 'load_skill';
  const problem = steps.find(s => s.status === 'failed' || s.status === 'interrupted' || s.status === 'rejected');
  const label = isSkill ? `已加载技能：${first.summary}`
    : steps.length === 1 ? TOOL_LABELS[first.tool] ?? first.tool : `已执行 ${steps.length} 步`;
  const suffix = awaiting && first.status === 'running' ? ' · 待确认' : problem?.status === 'failed' ? ' · 出错了' : problem?.status === 'interrupted' ? ' · 已停止' : problem ? ' · 已取消' : '';
  if (isSkill && !problem && !awaiting) {
    return (
      <div className="flex items-center gap-2 py-0.5 text-xs text-muted-foreground">
        <SkillIcon size="sm" className="shrink-0" />
        <span>{label}</span>
      </div>
    );
  }
  return <div className="space-y-1.5">
    <Button
      variant="ghost"
      size="sm"
      type="button"
      aria-expanded={expanded}
      onClick={() => setExpanded(value => !value)}
      className="-ml-2 flex h-7 w-fit items-center gap-1.5 px-2 text-xs font-normal text-muted-foreground hover:text-foreground"
    >
      <ToolIcon size="sm" className="shrink-0" />
      <span>{label + suffix}</span>
      <ChevronRightIcon size="sm" className={`shrink-0 transition-transform ${expanded ? 'rotate-90' : ''}`} />
    </Button>
    <Collapse open={expanded}>
      <div className="space-y-1 border-l border-border pl-4">
        {steps.map(step => <p key={step.step_id} className="whitespace-pre-wrap text-xs text-muted-foreground">
          {step.summary || TOOL_LABELS[step.tool] || step.tool}
        </p>)}
      </div>
    </Collapse>
  </div>;
}

function groupSteps(steps: StudioAgentStep[]) {
  const groups: StudioAgentStep[][] = [];
  for (const step of steps.filter(item => item.tool !== 'update_plan')) {
    const last = groups.at(-1);
    if (last && step.status === 'completed' && last[0].status === 'completed'
        && step.tool !== 'load_skill' && last[0].tool !== 'load_skill') last.push(step);
    else groups.push([step]);
  }
  return groups;
}

function GenerationPlanCard({ jobs }: { jobs: Job[] }) {
  if (jobs.length === 0) return null;
  const doneCount = jobs.filter(job => job.status === 'done').length;
  const noun = jobs.every(job => job.kind === 'video') ? '视频'
    : jobs.some(job => job.kind === 'video') ? '作品' : '图片';
  const pending = jobs.some(job => job.status === 'pending' || job.status === 'pending_confirm');
  const status = pending ? '生成中' : doneCount === jobs.length ? '生成完成' : '已结束';
  const statusText = `(${doneCount}/${jobs.length}) ${noun}${status}`;
  return (
    <div className="space-y-2 pt-1">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <ImageIcon size="sm" className="shrink-0" />
        <span className="tabular-nums">{statusText}</span>
      </div>
      <div className="max-w-[640px] space-y-2 rounded-xl border border-border bg-card/60 p-3.5">
        <p className="text-xs font-medium text-foreground">将生成以下{noun} ({jobs.length})</p>
        <ul className="space-y-2">
          {jobs.map(job => (
            <li key={job.job_id} className="flex items-center justify-between gap-4 text-xs text-muted-foreground">
              <span className="min-w-0 flex-1 truncate">{displaySubjectPrompt(job.params?.subject_prompt ?? job.prompt ?? '')}</span>
              <span className="shrink-0 tabular-nums text-foreground/80">{job.params?.n ?? 1} {job.kind === 'video' ? '条' : '张'}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

// JS Date 只保留毫秒，而同一次本地工具调用前后的消息与 Job 可能只相差数十微秒。
function compareTime(a: string, b: string) {
  const millis = Date.parse(a) - Date.parse(b);
  if (millis) return millis;
  const fraction = (iso: string) => (iso.match(/\.(\d+)/)?.[1] ?? '').padEnd(6, '0');
  return fraction(a).localeCompare(fraction(b));
}

export function StudioAgentTurnCard({ turn, session, agent, jobs, messages, renderJobs, last, onRetry, onPickSuggestion, onPickChoice }: {
  turn: StudioAgentTurn;
  session: StudioAgentSession;
  agent: Controller;
  jobs: Job[];
  messages: StudioAgentSession['messages'];
  renderJobs: (jobs: Job[]) => ReactNode;
  last: boolean;
  /** 最后一轮出错或被停止时显示「重试」：同一条消息和附件重发。 */
  onRetry?: () => void;
  onPickSuggestion?: (text: string) => void;
  /** 主体选项：直接作为下一条消息发出。 */
  onPickChoice?: (text: string) => Promise<boolean>;
}) {
  const running = turn.status === 'running';
  const awaiting = turn.status === 'awaiting_approval';
  const [override, setOverride] = useState<{ status: string; open: boolean } | null>(null);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const toolLabels = useAgentToolLabels();
  // 确认执行后先把确认卡换成「执行中…」，等这一批离开待确认、再停一下才收起过程区；拒绝时直接收起。
  // 执行态按本次裁决的 call_id 集合记：同一轮紧接着来的下一批是另一组 call_id，立即显示新确认卡，
  // 上一批的「执行中…」照常停够再退场，两者互不等待。
  const batchKey = session.pending_approvals.map(a => a.call_id).join();
  const [executingKey, setExecutingKey] = useState<string | null>(null);
  const executing = executingKey !== null;
  const batchLeft = !awaiting || batchKey !== executingKey;
  useEffect(() => {
    if (executingKey === null || !batchLeft) return;
    const timer = window.setTimeout(() => setExecutingKey(current => current === executingKey ? null : current), EXECUTING_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [executingKey, batchLeft]);
  const decide: Controller['decide'] = (approved, items) => {
    const decided = batchKey;
    setExecutingKey(approved.size > 0 ? decided : null);
    const result = agent.decide(approved, items);
    // 请求失败时这一批还在待确认：把确认卡还回来，可以重新裁决。
    void result.then(updated => { if (!updated) setExecutingKey(current => current === decided ? null : current); });
    return result;
  };
  const showApproval = awaiting && batchKey !== executingKey;
  const open = awaiting || executing || (override?.status === turn.status ? override.open : false);
  const user = messages.find(m => m.role === 'user');
  const sortedJobs = [...jobs].sort((a, b) => compareTime(a.submitted_at, b.submitted_at) || a.job_id.localeCompare(b.job_id));
  const hasJobs = sortedJobs.length > 0;
  const replies = messages.filter(m => m.role === 'assistant' || (!hasJobs && m.role === 'system'));
  const parsedReplies = replies.map(message => ({ message, ...parseAgentReply(message.text) }));
  const visibleReplies = parsedReplies.filter(item => item.body.length > 0);
  // 只有当前会话最新一轮 Agent 且已正常结束，才显示它的推荐追问；从本轮回复倒序取最近一组，避免末尾短句把追问吞掉。
  const suggestions = last && turn.status === 'idle'
    ? [...parsedReplies].reverse().find(item => item.suggestions.length > 0)?.suggestions ?? []
    : [];
  const errors = messages.filter(m => m.role === 'error');
  // 程序核对的生成事实与主体选项都附在本轮最后一条 assistant 上。
  const lastAssistant = [...messages].reverse().find(m => m.role === 'assistant');
  // 正常结束但程序核对到生成失败：标题照实写，不说「已完成」。
  const result = lastAssistant?.turn_result;
  const generationFailed = turn.status === 'idle' && !!result && result.failed > 0;
  const title = awaiting ? '等待确认'
    : generationFailed ? (result.succeeded > 0 ? '部分失败' : '生成失败')
    : turn.status === 'idle' ? '已完成' : turn.status === 'interrupted' ? '已停止' : '出错了';
  // 用时：用户消息发出到本轮最后一条消息；进行中的由 AgentWorkingLabel 每秒走字。
  const startedAt = user?.created_at;
  const elapsed = running || awaiting ? null : elapsedBetween(startedAt, messages.at(-1)?.created_at);
  const replyText = visibleReplies.map(item => item.body).join('\n\n');
  const workingPhase = agentWorkingPhase(Boolean(running && agent.streaming));
  const choices = last && turn.status === 'idle' ? lastAssistant?.choices ?? null : null;
  // 一轮结束：流式尾帧与最终回复同位交叉淡化（见 SettlingReply）。尾帧按本轮与最终回复的 message_id 暂存：
  // 只有流式期间还不存在、结束时新出现的那条助手回复才接这一帧。
  const lastReplyId = visibleReplies.at(-1)?.message.message_id;
  const lastStreamed = useRef<{ text: string; before: string | undefined } | null>(null);
  useEffect(() => {
    if (running && agent.streaming) lastStreamed.current = { text: agent.streaming, before: lastReplyId };
  }, [running, agent.streaming, lastReplyId]);
  const [settling, setSettling] = useState<{ text: string; messageId: string } | null>(null);
  useAnimateOnChange(running, nowRunning => {
    const streamed = lastStreamed.current;
    lastStreamed.current = null;
    const final = visibleReplies.at(-1)?.message;
    if (nowRunning || !streamed || final?.role !== 'assistant' || final.message_id === streamed.before) return;
    setSettling({ text: streamed.text, messageId: final.message_id });
  });
  useEffect(() => {
    if (!settling) return;
    const timer = window.setTimeout(() => setSettling(null), MOTION_DURATION.base * 1000);
    return () => window.clearTimeout(timer);
  }, [settling]);
  const attachmentUrls = [
    ...turn.attachment_ids.map(id => ({
      src: agentSessionPath(null, session.session_id) + '/attachments/' + encodeURIComponent(id),
      alt: '参考图',
    })),
    ...turn.asset_ids.map(id => ({
      src: creationAssetMediaUrl(id),
      alt: '引用资产',
    })),
  ];
  return <section className="space-y-4">
    <div className="ml-auto flex max-w-[60%] flex-col items-end gap-2">
      <TurnAttachmentStack urls={attachmentUrls} onLightbox={setLightboxSrc} />
      {user?.text && <p className="whitespace-pre-wrap break-words rounded-2xl bg-secondary px-4 py-3 text-sm text-foreground">{user.text}</p>}
    </div>
    <div className="space-y-2">
      <Button variant="ghost" size="sm" className={`-ml-2 h-7 text-xs ${generationFailed ? 'text-destructive' : 'text-muted-foreground'}`} aria-expanded={open}
        aria-disabled={awaiting} onClick={() => { if (!awaiting) setOverride({ status: turn.status, open: !open }); }}>
        <AgentStatusSwap swapKey={running ? workingPhase.label : `${turn.status}:${title}`}>
          {running ? <AgentWorkingLabel {...workingPhase} since={startedAt} /> : <>
            {turn.status === 'idle' && !generationFailed && <span data-draw className="inline-flex"><CheckIcon size="sm" /></span>}
            {title}
            {elapsed !== null && <span className="tabular-nums opacity-70">· {formatAgentElapsed(elapsed)}</span>}
          </>}
        </AgentStatusSwap>
        <ChevronRightIcon size="sm" className={`transition-transform ${open ? 'rotate-90' : ''}`} />
      </Button>
      {/* 过程区展开收起走高度动画：确认卡裁决、一轮结束时收起，不整块消失。 */}
      <Collapse open={open}><div className="space-y-2.5 border-l border-border pl-3.5 text-xs text-muted-foreground">
        {user?.title && (
          <div className="flex items-center gap-2 py-0.5">
            <SkillIcon size="sm" className="shrink-0" />
            <span>已加载技能：{user.title}</span>
          </div>
        )}
        {groupSteps(turn.steps).map(group => <StepGroup key={group[0].step_id} steps={group}
          awaiting={awaiting && session.pending_approvals.some(item => item.call_id === group[0].step_id)} />)}
        <GenerationPlanCard jobs={sortedJobs} />
        {errors.map(m => <p key={m.message_id} className="whitespace-pre-wrap text-destructive">{m.text}</p>)}
        {executing && <p className="flex items-center gap-1.5 text-muted-foreground">
          <LoadingIcon size="sm" className="animate-spin" />执行中…
        </p>}
        {showApproval && <CanvasAgentApprovalCard unit="份" key={batchKey} approvals={session.pending_approvals} labels={TOOL_LABELS}
          disabled={agent.pending} onDecide={decide}
          loadBatchItems={id => getCanvasAgentBatchItems(null, session.session_id, id)} />}
      </div></Collapse>
      {!open && errors.map(m => <p key={m.message_id} className="whitespace-pre-wrap text-xs text-destructive">{m.text}</p>)}
    </div>
    {visibleReplies.length > 0 && (
      <div className="space-y-2 text-muted-foreground">
        {visibleReplies.map(item => settling?.messageId === item.message.message_id
          ? <SettlingReply key={item.message.message_id} streamed={settling.text}><AgentMarkdown text={item.body} /></SettlingReply>
          : <div key={item.message.message_id}><AgentMarkdown text={item.body} /></div>)}
      </div>
    )}
    {!running && !awaiting && replyText && <AgentReplyActions text={replyText} />}
    {running && agent.streaming && (
      <div className="text-muted-foreground">
        <AgentStreamingMarkdown text={parseAgentReply(agent.streaming).body || agent.streaming} />
      </div>
    )}
    {/* 运行中的工具单独一行：下一段文字到达时原位换成完成态，不被清空。 */}
    {running && agent.tool && (
      <p className="text-xs text-muted-foreground">
        <SwapLabel active={agent.tool.running}
          on={agentToolStatusLabel(agent.tool.name, toolLabels, true)}
          off={agentToolStatusLabel(agent.tool.name, toolLabels, false)} />
      </p>
    )}
    {hasJobs && <div data-testid="agent-multi-job-batch" className="pt-1">{renderJobs(sortedJobs)}</div>}
    {onPickChoice && choices && <AgentChoices key={lastAssistant?.message_id} choices={choices} onPick={onPickChoice} />}
    {onRetry && last && (turn.status === 'failed' || turn.status === 'interrupted') && (
      <Button variant="secondary" size="sm" className="h-8 text-xs" disabled={agent.pending} onClick={onRetry}>重试</Button>
    )}
    {onPickSuggestion && <SuggestionsFade shown={suggestions.length > 0}>
      <AgentSuggestions suggestions={suggestions} onPick={onPickSuggestion} />
    </SuggestionsFade>}
    {lightboxSrc && <Lightbox src={lightboxSrc} onClose={() => setLightboxSrc(null)} />}
  </section>;
}
