import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from 'react';
import { RevealImage } from '@/components/ui/reveal-image';
import { AgentMessageQueueBar } from '@/components/agent/AgentMessageQueueBar';
import { AgentPermissionApprovalBar } from '@/components/agent/AgentPermissionApprovalBar';
import { AgentProcessToggle } from '@/components/agent/AgentProcessToggle';
import { AgentReplyActions, AgentStatusSwap, AgentWorkingLabel, agentWorkingPhase, elapsedBetween } from '@/components/agent/AgentTurnStatus';
import { agentToolStatusLabel, useAgentToolLabels } from '@/components/agent/AgentMarkdown';
import { AgentReplyBody, useAgentStreamHandoff, type AgentReplyPhase } from '@/components/agent/AgentStreamHandoff';
import { AgentSuggestions, parseAgentReply } from '@/components/agent/AgentSuggestions';
import { AgentChoices } from '@/components/agent/AgentTurnOutcome';
import { ArrowUpIcon, AttachIcon, CheckIcon, ChevronDownIcon, CloseIcon, ErrorIcon, ImageFileIcon, NewChatIcon, SkillIcon, StopIcon, TextFileIcon, ThinkingIcon, ToolIcon, VideoFileIcon } from '@/components/ui/icons';
import { canvasAgentAttachmentUrl, canvasMediaUrl, getCanvasAgentBatchItems } from '@/api/canvas';
import { restoreTrash } from '@/api/trash';
import { Button } from '@/components/ui/button';
import { Toggle } from '@/components/ui/toggle';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import { useImeGuard } from '@/lib/ime';
import { errorText } from '@/lib/errorText';
import { notify } from '@/lib/notify';
import type { CanvasAgentApproval, CanvasAgentMessage } from '@/schema/canvas';
import { CanvasAgentApprovalCard, type ApprovalCanvasLinks } from '@/components/agent/CanvasAgentApprovalCard';
import { AgentSessionList, type AgentSessionListItem } from '@/components/agent/AgentSessionList';
import { CanvasAgentPlanList } from '@/components/agent/CanvasAgentPlanList';
import { CanvasAgentPermissionMenu } from '@/components/agent/CanvasAgentPermissionMenu';
import { agentTurnCostBadge, agentUsageLabel } from '@/components/agent/canvasAgentUsage';
import { CanvasAgentModelPicker } from '@/components/agent/CanvasAgentModelPicker';
import { CanvasAgentPreferencePicker } from '@/components/agent/CanvasAgentPreferencePicker';
import { CanvasAgentReferenceThumb } from './CanvasAgentReferenceThumb';
import {
  activeMentionQuery,
  CanvasAgentMentionMenu,
  useMentionItems,
  type CanvasMentionItem,
} from './CanvasAgentMentionMenu';
import { buildCanvasAgentTimeline, isOutgoingMessage } from '@/components/agent/canvasAgentTimeline';
import { canvasAgentSetupNotice } from '@/components/agent/canvasAgentSetupNotice';
import { AGENT_PANEL_MAX_WIDTH, AGENT_PANEL_MIN_WIDTH, agentPanelWidthStyle, useAgentPanelWidth } from './useAgentPanelWidth';
import { CanvasAgentSkillPicker } from '@/components/agent/CanvasAgentSkillPicker';
import { useAgentMessageQueue } from '@/components/agent/useAgentMessageQueue';
import { useCanvasAgent } from '@/components/agent/useWorkspaceAgent';
import { Collapse } from '@/components/ui/collapse';
import { SwapIcon } from '@/components/ui/swap-icon';
import { SwapLabel } from '@/components/ui/swap-label';
import { Textarea } from '@/components/ui/textarea';
import { Hint } from '@/components/ui/tooltip';
import {
  animate, clearOnFinish, MOTION_DURATION, MOTION_EASE, prefersReducedMotion, useAnimateOnChange,
  motionAvailable, shakeOnError,
} from '@/lib/motion';

export interface CanvasAgentNodeRef {
  id: string;
  title: string;
  type: string;
  /** 图片节点的当前版本：有就显示缩略图。 */
  versionId?: string | null;
}

const ICON_BUTTON = 'grid size-7 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-40';

function NodeIcon({ type }: { type: string }) {
  if (type === 'image') return <ImageFileIcon size="sm" className="shrink-0" />;
  if (type === 'video') return <VideoFileIcon size="sm" className="shrink-0" />;
  return <TextFileIcon size="sm" className="shrink-0" />;
}

/** 空对话里的示例需求：点一下填进输入框（不直接发送，生成要花钱）。 */
const PRESETS = ['生成一只像素风格的小狗', '设计一个赛博朋克风格的女性角色立绘', '把选中的图片做成 5 秒的动态视频'];

/** 等确认时输入框与发送键说明为什么发不出去（Q10）。 */
const AWAITING_HINT = '先处理上方确认';

/** 显示宽度 = 缩略图格子宽（w-20 = 80px）的 2 倍，留给高分屏。 */
const THUMB_DISPLAY_WIDTH = 160;

/** 列表距底不到这么多时算「在底部」：流式输出与新消息只在这时自动贴底，往上翻过就不再拽回来。 */
const STICK_TO_BOTTOM_PX = 24;

/** 回复下面一行的槽位：进行中是状态行，结束后原位换成复制行；同一高度，交接时列表不跳。 */
const FOOTER_SLOT = '-mt-1.5 flex min-h-7 items-center';


/** 新到达的一项（不是打开面板、切会话时已有的历史）挂载时轻轻淡入并上移 4px；减弱动态效果时只淡入。 */
function useArrival<T extends HTMLElement>(arriving: boolean) {
  const ref = useRef<T>(null);
  const arrivingOnMount = useRef(arriving);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!arrivingOnMount.current || !element || !motionAvailable()) return;
    const keyframes = prefersReducedMotion() ? { opacity: [0, 1] } : { opacity: [0, 1], y: [4, 0] };
    clearOnFinish(animate(element, keyframes, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle }), element);
  }, []);
  return ref;
}

function ProcessImages({ projectId, images }: { projectId: string; images: CanvasAgentMessage['references'] }) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {images.map(ref => (
        // 底色占位：图解码完成前是一块浅底，不是空白，解码后淡入。
        <span key={ref.reference_id} className="size-20 overflow-hidden rounded-md border border-border bg-secondary/55">
          <RevealImage
            src={canvasMediaUrl(projectId, ref.version_id!, THUMB_DISPLAY_WIDTH)}
            alt={ref.title}
            loading="lazy"
            className="size-full object-cover"
          />
        </span>
      ))}
    </div>
  );
}

/** 已结束一轮的中间过程：默认收起成一行，可展开；生成出的图收起时也露在外面。
 *  一轮刚结束时（arriving）这一行从 0 高度展开出来，不整块冒出。 */
const ProcessGroup = memo(function ProcessGroup({ projectId, messages, steps, arriving }: {
  projectId: string;
  messages: CanvasAgentMessage[];
  steps: number;
  arriving: boolean;
}) {
  const [open, setOpen] = useState(false);
  const images = messages.flatMap(message => message.role === 'tool'
    ? message.references.filter(ref => ref.kind === 'content' && ref.version_id) : []);
  return (
    <Collapse open appear={arriving}>
      <div className="flex flex-col gap-2">
        <AgentProcessToggle label={`已执行 ${steps} 步`} open={open} onToggle={() => setOpen(value => !value)} />
        <Collapse open={open}>
          <div className="flex flex-col gap-3 border-l border-border pl-3">
            {messages.map(message => <Message key={message.message_id} projectId={projectId} message={message} arriving={false} />)}
          </div>
        </Collapse>
        {images.length > 0 && (
          <Collapse open={!open}>
            <ProcessImages projectId={projectId} images={images} />
          </Collapse>
        )}
      </div>
    </Collapse>
  );
});

/** memo：流式输出每来一块面板都会重渲染，历史消息的引用不变就跳过，不重新解析 Markdown。 */
/** 结论行里带的节点（如停止后仍在运行的生成）：点一下定位到画布上的节点。 */
function NodeChips({ message, onLocateNode }: { message: CanvasAgentMessage; onLocateNode?: (nodeId: string) => void }) {
  const nodes = message.references.filter(ref => ref.kind === 'node' && ref.node_id);
  if (!onLocateNode || nodes.length === 0) return null;
  return <span className="mt-1 flex flex-wrap gap-1">
    {nodes.map(ref => <Button key={ref.reference_id} variant="outline" size="sm"
      className="h-6 max-w-[12rem] rounded-full px-2 text-xs font-normal"
      onClick={() => onLocateNode(ref.node_id!)}><span className="truncate">{ref.title}</span></Button>)}
  </span>;
}

const Message = memo(function Message({ projectId, message, arriving, onLocateNode, phase = 'static', streamed }: {
  projectId: string;
  message: CanvasAgentMessage;
  arriving: boolean;
  onLocateNode?: (nodeId: string) => void;
  /** 回复正文怎么画（流式中、结束交接、静态），见 AgentReplyBody。 */
  phase?: AgentReplyPhase;
  streamed?: string;
}) {
  const labels = useAgentToolLabels();
  const ref = useArrival<HTMLDivElement>(arriving);
  if (message.role === 'user') {
    // 刚发出、服务端还没收下：先半透明显示，收下后换成正式的那条。
    const sending = isOutgoingMessage(message);
    return (
      <div ref={ref} aria-busy={sending || undefined} className={cn('flex flex-col items-end gap-1 transition-opacity', sending && 'opacity-60')}>
        <p className="max-w-[85%] whitespace-pre-wrap break-words rounded-xl bg-secondary px-3 py-2 text-sm">{message.text}</p>
        {message.title && (
          <span className="flex items-center gap-1 text-xs text-muted-foreground"><SkillIcon size="sm" />{message.title}</span>
        )}
        {message.references.length > 0 && (
          <div className="flex max-w-[85%] flex-wrap items-center justify-end gap-1.5">
            {message.references.map(ref => ref.version_id ? (
              <CanvasAgentReferenceThumb
                key={ref.reference_id}
                projectId={projectId}
                nodeId={ref.node_id ?? ref.reference_id}
                versionId={ref.version_id}
                title={ref.title}
              />
            ) : (
              <span key={ref.reference_id} className="truncate rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground">{ref.title}</span>
            ))}
          </div>
        )}
      </div>
    );
  }
  if (message.role === 'tool') {
    // 过程里的工具都已跑完：显示完成态「已读取画布」；只读工具的正文就是裸标签，相同时不重复。
    const bare = labels[message.title ?? ''] ?? message.title;
    const label = message.title ? agentToolStatusLabel(message.title, labels, false) : bare;
    const images = message.references.filter(ref => ref.kind === 'content' && ref.version_id);
    return (
      <div ref={ref} className="flex gap-2 text-xs text-muted-foreground">
        <ToolIcon size="sm" className="mt-0.5 shrink-0" />
        <div className="min-w-0 flex-1">
          <p className="whitespace-pre-line break-words">
            <span className="text-foreground/80">{label}</span>
            {message.text && message.text !== bare && <span className="ml-1.5">{message.text}</span>}
          </p>
          {images.length > 0 && (
            <div className="mt-1.5">
              <ProcessImages projectId={projectId} images={images} />
            </div>
          )}
        </div>
      </div>
    );
  }
  if (message.role === 'error') {
    return <div ref={ref} role="alert" className="text-xs text-destructive">
      <p className="tabular-nums">{message.text}</p>
      <NodeChips message={message} onLocateNode={onLocateNode} />
    </div>;
  }
  if (message.role === 'system') {
    return <p ref={ref} className="text-xs text-muted-foreground">{message.text}</p>;
  }
  return (
    <div ref={ref} className="flex flex-col gap-1">
      {message.reasoning_summary && <Reasoning text={message.reasoning_summary} />}
      {message.text && <AgentReplyBody text={phase === 'streaming' ? message.text : parseAgentReply(message.text).body} phase={phase} streamed={streamed} />}
    </div>
  );
});

/** 思考过程：与处理过程同一套开关与展开收起。 */
function Reasoning({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col text-xs text-muted-foreground">
      <AgentProcessToggle label="思考过程" icon={<ThinkingIcon size="sm" />} open={open} onToggle={() => setOpen(value => !value)} />
      <Collapse open={open}>
        <p className="mt-1 whitespace-pre-wrap break-words border-l border-border pl-2">{text}</p>
      </Collapse>
    </div>
  );
}

/** 确认卡收起后留下的一行结论（与按钮成对：执行 → 已执行…，取消 → 已取消），从卡片原位置展开。 */
function DecisionLine({ text }: { text: string }) {
  return (
    <Collapse open appear>
      <p role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {text === '已取消' ? <CloseIcon size="sm" className="shrink-0" /> : <CheckIcon size="sm" className="shrink-0" />}
        {text}
      </p>
    </Collapse>
  );
}

/** 底部提示条（报错、缺模型）：出现时从 0 高度展开，关掉时收回，收回途中仍显示最后一份内容。 */
function BottomNotice({ show, children }: { show: boolean; children: ReactNode }) {
  const last = useRef<ReactNode>(null);
  if (show) last.current = children;
  return <Collapse open={show}><div className="px-3 pb-2">{show ? children : last.current}</div></Collapse>;
}

/** 每一轮最后一条回复的 message_id → 本轮回复全文、用时与用户轮次 ID。inProgress 时最后一轮还没结束，不算。 */
function buildTurnFooters(messages: CanvasAgentMessage[], inProgress: boolean) {
  const footers = new Map<string, { text: string; elapsed: number | null; userId: string | null }>();
  const turns: CanvasAgentMessage[][] = [];
  for (const message of messages) {
    if (message.role === 'user' || turns.length === 0) turns.push([]);
    turns[turns.length - 1].push(message);
  }
  (inProgress ? turns.slice(0, -1) : turns).forEach(turn => {
    const replies = turn.filter(message => message.role === 'assistant' && message.text)
      .map(message => ({ id: message.message_id, body: parseAgentReply(message.text).body }))
      .filter(reply => reply.body);
    const last = replies.at(-1);
    if (!last) return;
    const userMessage = turn[0].role === 'user' ? turn[0] : null;
    footers.set(last.id, {
      text: replies.map(reply => reply.body).join('\n\n'),
      elapsed: elapsedBetween(userMessage?.created_at, turn.at(-1)?.created_at),
      userId: userMessage?.message_id ?? null,
    });
  });
  return footers;
}

interface TrayImageItem {
  id: string;
  sessionId: string;
  title: string;
  url: string;
}

interface TrayRecipeItem {
  id: string;
  sourceAttachmentId: string;
  title: string;
  summary: string;
  rawText: string;
}

interface ReferencedCanvasItem {
  project_id: string;
  title: string;
}

interface QueuedCanvasTurn {
  text: string;
  nodeIds: string[];
  pinnedNodes: CanvasAgentNodeRef[];
  referencedCanvases: ReferencedCanvasItem[];
  trayImages: TrayImageItem[];
  trayRecipes: TrayRecipeItem[];
  skill: string | null;
}

export interface CanvasAgentHandoffRequest {
  id: string;
  text: string;
  nodeIds?: string[];
}

export function CanvasAgentPanel({
  projectId,
  selectedNodes,
  allNodes,
  otherCanvases = [],
  handoffRequest = null,
  onClose,
  onUpload,
  onOpenKeySettings,
  onLocateNode,
  className,
}: {
  projectId: string;
  /** 确认卡、停止结论行里的节点：定位（fitView）到画布上的节点。画布编辑器提供；不给就只显示文字。 */
  onLocateNode?: (nodeId: string) => void;
  /** 画布当前选中的节点：自动带进下一条消息，可逐个移除。 */
  selectedNodes: CanvasAgentNodeRef[];
  /** 当前画布的全部节点：供 `@` 精准引用菜单检索。 */
  allNodes?: CanvasAgentNodeRef[];
  /** 其他已保存画布项目：供 `@` 菜单只读引用对照，不切换当前画布。 */
  otherCanvases?: readonly ReferencedCanvasItem[];
  /** 「让 Agent 排查」触发的结构化错误上下文。 */
  handoffRequest?: CanvasAgentHandoffRequest | null;
  onClose: () => void;
  onUpload: () => void;
  /** 缺模型时「去设置」：跳到设置页的 Key 区块。 */
  onOpenKeySettings: () => void;
  className?: string;
}) {
  const labels = useAgentToolLabels();
  const agent = useCanvasAgent(projectId, true);
  const { session, streaming, tool, pending, loading, outgoing, waitingForSession } = agent;
  const [text, setText] = useState('');
  const [caret, setCaret] = useState(0);
  const ime = useImeGuard();
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  const [pinnedNodes, setPinnedNodes] = useState<CanvasAgentNodeRef[]>([]);
  const [referencedCanvases, setReferencedCanvases] = useState<ReferencedCanvasItem[]>([]);
  const [trayImages, setTrayImages] = useState<TrayImageItem[]>([]);
  const [trayRecipes, setTrayRecipes] = useState<TrayRecipeItem[]>([]);
  const [uploadingTray, setUploadingTray] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [skill, setSkill] = useState<string | null>(null);
  const { width: panelWidth, startResize, resizeByKey, panelRef } = useAgentPanelWidth();
  const listRef = useRef<HTMLDivElement>(null);
  const sendRef = useRef<HTMLButtonElement>(null);
  const lastHandoffId = useRef<string | null>(null);
  // 确认卡的结论行：挂在按下时的最后一条消息之后；只在本次打开期间、同一会话里显示。
  const [decision, setDecision] = useState<{ sessionId: string; after: string | null; text: string } | null>(null);
  const status = session?.status ?? 'idle';
  const running = status === 'running';
  // 这一轮只在等出图：可以接着发下一条，上一轮转后台；没输入时按钮仍是停止。
  const detachable = running && session?.detachable === true;
  const awaiting = status === 'awaiting_approval';
  const attached = useMemo(() => {
    const map = new Map<string, CanvasAgentNodeRef>();
    for (const node of selectedNodes) {
      if (!dismissed.has(node.id)) map.set(node.id, node);
    }
    for (const node of pinnedNodes) {
      map.set(node.id, node);
    }
    return [...map.values()];
  }, [selectedNodes, dismissed, pinnedNodes]);
  const nodeCatalog = allNodes ?? selectedNodes;
  const messages = session?.messages ?? [];
  // 没有会话时显示本地草稿设置（发第一条消息时写进新会话）。
  const settings = session ?? agent.draft;
  const modelAlias = settings.model_alias ?? null;
  const modelId = settings.model ?? null;
  const selectedModel = agent.models?.models.find(item => item.alias === modelAlias && item.model === modelId);
  const thinkingOn = Boolean(settings.effort && settings.effort !== 'off');
  // 草稿里没设过权限时跟服务端默认一致：Auto。
  const autoMode = (settings.permission_mode ?? 'auto') === 'auto';
  // 画布 Agent 没有创作模式（D14）：类别由 Agent 推断，模型偏好按图像、视频分别可选「自动」。
  const setupNotice = canvasAgentSetupNotice({
    chatModels: agent.models?.models ?? null,
    generationModels: agent.generationModels,
    mode: 'all',
    auto: settings.auto_models ?? true,
    preferred: settings.preferred_models ?? [],
  });
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // 正在读会话时既不是空对话也不是新内容：旧内容留着（降透明度），读完才决定显示什么。
  const empty = !loading && messages.length === 0 && !running && !awaiting && !outgoing;
  // 刚发出、服务端还没收下（消息显示为「发送中」）：底部先转起来。
  const sending = Boolean(outgoing) || messages.some(isOutgoingMessage);
  // 只有会话正常停下、最后一条是 Agent 回复时，才显示它末尾的推荐追问。
  const lastMessage = status === 'idle' ? messages.at(-1) : undefined;
  const suggestions = lastMessage?.role === 'assistant' ? parseAgentReply(lastMessage.text).suggestions : [];
  const choices = lastMessage?.role === 'assistant' ? lastMessage.choices ?? null : null;
  // 一次提问的身份：会话 + 消息。同一个问题被再问一次是新的一组，可以重新作答。
  const askingId = choices && session && lastMessage ? `${session.session_id}:${lastMessage.message_id}` : null;
  const usageLabel = session ? agentUsageLabel(agent.usage) : null;
  // 确认卡收回期间（已不在等确认）仍显示最后一批，收完才卸载。
  const lastApprovals = useRef<{ key: string; sessionId: string; approvals: CanvasAgentApproval[] } | null>(null);
  if (awaiting && session && session.pending_approvals.length > 0) {
    lastApprovals.current = {
      key: session.pending_approvals.map(item => item.call_id).join(','),
      sessionId: session.session_id,
      approvals: session.pending_approvals,
    };
  }
  const approvalCard = lastApprovals.current?.sessionId === session?.session_id ? lastApprovals.current : null;

  async function decide(approved: ReadonlySet<string>, items: ReadonlyMap<string, readonly number[]>, text: string) {
    const target = session;
    if (!target) return undefined;
    const after = target.messages.at(-1)?.message_id ?? null;
    const result = await agent.decide(approved, items);
    if (result) setDecision({ sessionId: target.session_id, after, text });
    return result;
  }
  const decisionLine = decision && decision.sessionId === session?.session_id
    ? <DecisionLine key={`decision:${decision.after}`} text={decision.text} /> : null;
  const approvalLinks: ApprovalCanvasLinks | undefined = onLocateNode
    ? { onLocateNode, thumbUrl: versionId => canvasMediaUrl(projectId, versionId, THUMB_DISPLAY_WIDTH) } : undefined;

  const [sessionsOpen, setSessionsOpen] = useState(false);
  /** 一点就删（进回收站），toast 里撤销 = 从回收站还原，再回到这个对话。 */
  async function removeSession(item: AgentSessionListItem) {
    const trashId = await agent.removeSession(item.session_id, item.revision);
    if (!trashId) return;
    notify.undo('已删除对话', () => {
      restoreTrash(trashId)
        .then(() => agent.refreshSessions())
        .then(() => agent.selectSession(item.session_id))
        .catch(caught => notify.error(errorText(caught, '还原对话失败')));
    });
  }

  // 选中的节点变了：之前移除过的不再记着，免得重新选中却带不进来。
  const selectionKey = selectedNodes.map(node => node.id).join(',');
  useEffect(() => { setDismissed(new Set()); }, [selectionKey]);

  // 贴底：只有本来就在底部（距底 < 24px）时，新消息、流式文字、底部报错条或附件挤矮列表，才把列表拉回底部；
  // 往上翻看过的不拽回来。
  const stickToBottom = useRef(true);
  const followBottom = useCallback(() => {
    const list = listRef.current;
    if (list && stickToBottom.current) list.scrollTop = list.scrollHeight;
  }, []);
  useLayoutEffect(followBottom);
  // 列表变矮（底部报错条、附件出现）或内容变高（过程组展开、图片加载）都要跟住底部。
  const contentRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = listRef.current;
    const content = contentRef.current;
    if (!list || !content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(followBottom);
    observer.observe(list);
    observer.observe(content);
    return () => observer.disconnect();
  }, [followBottom]);

  // 读完会话（打开面板恢复上次的、或切到另一个会话）：列表整体淡入新内容，回到底部。
  useAnimateOnChange(loading, stillLoading => {
    const list = listRef.current;
    if (stillLoading || !list) return;
    stickToBottom.current = true;
    followBottom();
    clearOnFinish(animate(list, { opacity: [0, 1] }, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle }), list, ['opacity']);
  }, { keepWhenReduced: true });

  // 哪些消息是新到达的：打开面板、切会话时已有的历史不算，只给之后到达的播入场。
  // 服务端收下的用户消息不算新到达——它刚以「发送中」出现过。
  const sessionKey = session?.session_id ?? 'draft';
  const seen = useRef<{ sessionKey: string; ids: Set<string> } | null>(null);
  const arriving = (message: CanvasAgentMessage) => seen.current?.sessionKey === sessionKey
    && !seen.current.ids.has(message.message_id)
    && (message.role !== 'user' || isOutgoingMessage(message));
  useLayoutEffect(() => {
    if (loading) return;
    const ids = new Set(messages.map(message => message.message_id));
    if (outgoing) ids.add(outgoing.id);
    seen.current = { sessionKey, ids };
  });

  // 已结束的每一轮（一条用户消息到下一条之前）：最后一条回复下面挂复制与用时。进行中的那一轮不挂。
  const turnFooters = buildTurnFooters(messages, running || awaiting || sending);
  const streamBody = running && streaming ? parseAgentReply(streaming).body || streaming : '';
  const generating = detachable || Boolean(tool?.running && (tool.name === 'run_generation' || tool.name === 'run_generations' || tool.name === 'run_group'));
  const workingPhase = agentWorkingPhase(Boolean(streamBody), generating);

  // 一轮结束：流式块的槽位交给最终回复，状态行的槽位交给它下面的复制行（见 useAgentStreamHandoff）——
  // 正文接着由同一个流式实例画、已显影的词不重播；底部状态行原位换成「已完成 · 用时」那一行，列表不跳。
  const lastReplyMessage = [...messages].reverse().find(message => message.role === 'assistant' && parseAgentReply(message.text).body);
  const handoff = useAgentStreamHandoff({
    scope: sessionKey,
    live: running || sending,
    streamed: streamBody,
    lastReply: lastReplyMessage && { id: lastReplyMessage.message_id, body: parseAgentReply(lastReplyMessage.text).body },
  });

  // 列表读到之后，只有列表里的模型能发（Key 里停用的文本模型不再可用）。
  const modelReady = !agent.models || Boolean(selectedModel);
  const queue = useAgentMessageQueue<QueuedCanvasTurn>(`${projectId}:${sessionKey}`);
  const queueMode = running && !detachable;
  const canSubmitOrQueue = text.trim().length > 0 && !awaiting && !pending && !waitingForSession && modelReady;
  const canSend = canSubmitOrQueue && (!running || detachable);
  // 发送与停止共用一颗按钮：运行中且没输入时是停止；运行中输入了文字则允许排队发送（旁侧仍保留停止按钮）。
  const stopMode = running && text.trim().length === 0;

  // 「让 Agent 排查」回填：填入结构化错误上下文并附带对应节点。
  useEffect(() => {
    if (!handoffRequest || handoffRequest.id === lastHandoffId.current) return;
    lastHandoffId.current = handoffRequest.id;
    setText(handoffRequest.text);
    setCaret(handoffRequest.text.length);
    if (handoffRequest.nodeIds?.length) {
      const byId = new Map(nodeCatalog.map(node => [node.id, node]));
      const resolved = handoffRequest.nodeIds
        .map(id => byId.get(id))
        .filter((node): node is CanvasAgentNodeRef => Boolean(node));
      if (resolved.length) {
        setPinnedNodes(current => {
          const next = new Map(current.map(item => [item.id, item]));
          for (const node of resolved) next.set(node.id, node);
          return [...next.values()];
        });
      }
    }
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  }, [handoffRequest, nodeCatalog]);

  const mention = useMemo(() => activeMentionQuery(text, caret), [text, caret]);
  const mentionNodes = useMemo(
    () => nodeCatalog.map(node => ({
      kind: 'node' as const,
      id: node.id,
      title: node.title,
      nodeType: node.type,
      selected: attached.some(item => item.id === node.id),
    })),
    [nodeCatalog, attached],
  );
  const mentionCanvases = useMemo(
    () => otherCanvases
      .filter(item => item.project_id !== projectId)
      .map(item => ({
        kind: 'canvas' as const,
        id: item.project_id,
        title: item.title,
        selected: referencedCanvases.some(ref => ref.project_id === item.project_id),
      })),
    [otherCanvases, projectId, referencedCanvases],
  );
  const mentionTrayFiles = useMemo(
    () => trayImages.map(item => ({ kind: 'tray' as const, id: item.id, title: item.title })),
    [trayImages],
  );
  const { flat: mentionFlat, activeIndex: mentionIndex, setActiveIndex: setMentionIndex } = useMentionItems(
    mention?.query ?? '',
    mentionNodes,
    mentionCanvases,
    mentionTrayFiles,
  );

  function selectMention(item: CanvasMentionItem) {
    if (!mention) return;
    let token = '';
    if (item.kind === 'node') {
      const found = nodeCatalog.find(node => node.id === item.id);
      if (found) {
        setDismissed(current => {
          const next = new Set(current);
          next.delete(found.id);
          return next;
        });
        setPinnedNodes(current => current.some(n => n.id === found.id) ? current : [...current, found]);
      }
      token = `@${item.title} `;
    } else if (item.kind === 'canvas') {
      setReferencedCanvases(current => current.some(c => c.project_id === item.id) || current.length >= 4
        ? current
        : [...current, { project_id: item.id, title: item.title }]);
      token = `@画布「${item.title}」 `;
    } else {
      token = `@${item.title} `;
    }
    const nextText = `${text.slice(0, mention.start)}${token}${text.slice(caret)}`;
    const nextCaret = mention.start + token.length;
    setText(nextText);
    setCaret(nextCaret);
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      }
    });
  }

  async function ingestComposerFiles(files: readonly File[]) {
    const images = files.filter(file => file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(file.name));
    if (images.length === 0) return;
    setUploadingTray(true);
    try {
      for (const file of images.slice(0, Math.max(0, 16 - trayImages.length))) {
        const { sessionId: sid, upload } = await agent.uploadAttachment(file);
        const imageItem: TrayImageItem = {
          id: upload.attachment_id,
          sessionId: sid,
          title: upload.title,
          url: canvasAgentAttachmentUrl(projectId, sid, upload.attachment_id),
        };
        setTrayImages(current => [...current, imageItem]);
        if (upload.metadata?.raw_text) {
          const meta = upload.metadata;
          setTrayRecipes(current => [
            ...current,
            {
              id: `recipe:${upload.attachment_id}`,
              sourceAttachmentId: upload.attachment_id,
              title: meta.title || '生成配方',
              summary: meta.summary,
              rawText: meta.raw_text,
            },
          ]);
        }
      }
    } catch (err) {
      notify.error(errorText(err, '上传参考图失败'));
    } finally {
      setUploadingTray(false);
    }
  }

  function handleComposerDrop(event: DragEvent<HTMLDivElement>) {
    if (!event.dataTransfer?.files?.length) return;
    event.preventDefault();
    setDragActive(false);
    void ingestComposerFiles(Array.from(event.dataTransfer.files));
  }

  function handleComposerPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (files.some(file => file.type.startsWith('image/'))) {
      event.preventDefault();
      void ingestComposerFiles(files);
    }
  }

  const dispatchTurn = useCallback(async (turn: QueuedCanvasTurn) => {
    stickToBottom.current = true;
    return agent.send(turn.text, turn.nodeIds, turn.skill, {
      referencedProjectIds: turn.referencedCanvases.map(item => item.project_id),
      attachmentIds: turn.trayImages.map(item => item.id),
      recipeContexts: turn.trayRecipes.map(item => item.rawText),
    });
  }, [agent]);

  // 上一轮回到 idle 后自动按序消费排队消息（存在正在编辑中的条目时不抢发）。
  const consumingQueue = useRef(false);
  useEffect(() => {
    if (status !== 'idle' || pending || waitingForSession || !modelReady) return;
    if (queue.editing || queue.items.length === 0 || consumingQueue.current) return;
    const next = queue.shift();
    if (!next) return;
    consumingQueue.current = true;
    void dispatchTurn(next.payload)
      .then(sent => {
        if (!sent) queue.restoreFront(next);
      })
      .finally(() => {
        consumingQueue.current = false;
      });
  }, [status, pending, waitingForSession, modelReady, queue, dispatchTurn]);

  /** 发出去立刻清空输入、回到底部，消息先以「发送中」出现；运行中则排入可折叠队列。 */
  async function submit() {
    if (!canSubmitOrQueue) return;
    const payload: QueuedCanvasTurn = {
      text: text.trim(),
      nodeIds: attached.map(node => node.id),
      pinnedNodes: [...pinnedNodes],
      referencedCanvases: [...referencedCanvases],
      trayImages: [...trayImages],
      trayRecipes: [...trayRecipes],
      skill,
    };
    const sentDismissed = dismissed;
    setText('');
    setCaret(0);
    setSkill(null);
    setPinnedNodes([]);
    setReferencedCanvases([]);
    setTrayImages([]);
    setTrayRecipes([]);
    // 发出去的节点不再自动带进下一条；重新选中才会再带。
    setDismissed(new Set(selectedNodes.map(node => node.id)));

    if (queueMode) {
      queue.enqueue(payload, payload.text);
      return;
    }
    queue.clearEdit();
    const sent = await dispatchTurn(payload);
    if (sent) return;
    shakeOnError(sendRef.current);
    setText(current => current || payload.text);
    setSkill(current => current ?? payload.skill);
    setPinnedNodes(current => current.length ? current : payload.pinnedNodes);
    setReferencedCanvases(current => current.length ? current : payload.referencedCanvases);
    setTrayImages(current => current.length ? current : payload.trayImages);
    setTrayRecipes(current => current.length ? current : payload.trayRecipes);
    setDismissed(sentDismissed);
  }

  function handlePullQueuedToEdit(id: string) {
    const pulled = queue.pullToEdit(id);
    if (!pulled) return;
    setText(pulled.payload.text);
    setCaret(pulled.payload.text.length);
    setSkill(pulled.payload.skill);
    setPinnedNodes(pulled.payload.pinnedNodes);
    setReferencedCanvases(pulled.payload.referencedCanvases);
    setTrayImages(pulled.payload.trayImages);
    setTrayRecipes(pulled.payload.trayRecipes);
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  }

  function handleCancelQueueEdit() {
    queue.cancelEdit();
    setText('');
    setCaret(0);
    setSkill(null);
    setPinnedNodes([]);
    setReferencedCanvases([]);
    setTrayImages([]);
    setTrayRecipes([]);
  }

  /** 主体选项：直接作为下一条消息发出，不动输入框里正在写的草稿。 */
  async function pickChoice(label: string): Promise<boolean> {
    if (running || awaiting || pending || waitingForSession || !modelReady) return false;
    stickToBottom.current = true;
    const sent = await agent.send(label, [], null);
    if (!sent) shakeOnError(sendRef.current);
    return Boolean(sent);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (ime.isComposing(event)) return;
    if (mention) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setMentionIndex(i => (mentionFlat.length ? (i + 1) % mentionFlat.length : 0));
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setMentionIndex(i => (mentionFlat.length ? (i - 1 + mentionFlat.length) % mentionFlat.length : 0));
        return;
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && mentionFlat.length > 0) {
        event.preventDefault();
        selectMention(mentionFlat[mentionIndex] ?? mentionFlat[0]);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setCaret(0);
        return;
      }
    }
    if (event.key === 'Escape' && queue.editing) {
      event.preventDefault();
      handleCancelQueueEdit();
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    void submit();
  }

  return (
    <aside
      ref={panelRef}
      id="canvas-agent-panel"
      aria-label="画布 Agent"
      className={cn('fixed bottom-56 right-4 top-24 z-40 flex flex-col overflow-hidden rounded-xl border border-border bg-popover shell-glow', className)}
      style={{ width: agentPanelWidthStyle(panelWidth) }}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整 Agent 面板宽度"
        aria-valuenow={panelWidth}
        aria-valuemin={AGENT_PANEL_MIN_WIDTH}
        aria-valuemax={AGENT_PANEL_MAX_WIDTH}
        tabIndex={0}
        onPointerDown={startResize}
        onKeyDown={resizeByKey}
        className="group absolute inset-y-0 left-0 z-10 w-2 cursor-ew-resize touch-none focus-visible:outline-none"
      >
        <span className="absolute inset-y-3 left-0.5 w-0.5 rounded-full bg-primary/0 transition-colors group-hover:bg-primary/60 group-focus-visible:bg-primary/60 group-active:bg-primary" />
      </div>
      <header className="flex items-center gap-1 border-b border-border px-2 py-1.5">
        <Popover open={sessionsOpen} onOpenChange={setSessionsOpen}>
          <PopoverTrigger asChild>
            <Button variant="bare" type="button" aria-label="切换对话" className="flex min-w-0 flex-1 items-center gap-1 rounded-md px-2 py-1.5 text-left text-sm font-medium transition-colors hover:bg-secondary">
              <span className="truncate">{session?.title ?? (loading ? '\u00a0' : '新对话')}</span>
              {agent.sessions.some(item => item.status === 'running' && item.session_id !== session?.session_id)
                && <span aria-label="有对话在运行" className="size-1.5 shrink-0 rounded-full bg-status-running" />}
              <ChevronDownIcon size="sm" className="shrink-0 text-muted-foreground" />
            </Button>
          </PopoverTrigger>
          {/* 面板 z-40：弹层必须 z-50，否则画在面板下面、整页被模态挡住。 */}
          <PopoverContent align="start" className="z-50 max-h-80 w-72 overflow-y-auto p-1">
            <AgentSessionList
              sessions={agent.sessions}
              currentId={session?.session_id ?? null}
              disabled={agent.pending}
              onSelect={id => { setSessionsOpen(false); void agent.selectSession(id); }}
              onDelete={item => void removeSession(item)}
            />
          </PopoverContent>
        </Popover>
        {/* 用量常驻占位：第一次请求后数字出现时标题不被挤得一跳。 */}
        {usageLabel ? (
          <Hint label={<span className="whitespace-pre-line">{usageLabel.detail}</span>}>
            <span aria-label={`本轮用量：${usageLabel.text}`} className="min-w-24 shrink-0 px-1 text-right text-xs tabular-nums text-muted-foreground">{usageLabel.text}</span>
          </Hint>
        ) : session && <span aria-hidden="true" className="min-w-24 shrink-0" />}
        {/* 运行中也能开新对话：旧对话留在后台继续跑，列表里有运行中圆点。 */}
        <Hint label="新对话"><Button variant="bare" type="button" aria-label="新对话" disabled={pending} onClick={() => void agent.newSession()} className={ICON_BUTTON}><NewChatIcon /></Button></Hint>
        <Hint label="关闭"><Button variant="bare" type="button" aria-label="关闭 Agent" onClick={onClose} className={ICON_BUTTON}><CloseIcon /></Button></Hint>
      </header>

      <CanvasAgentPlanList plan={agent.plan} running={running} />

      <div
        ref={listRef}
        aria-busy={loading || undefined}
        onScroll={event => {
          const list = event.currentTarget;
          stickToBottom.current = list.scrollHeight - list.scrollTop - list.clientHeight < STICK_TO_BOTTOM_PX;
        }}
        className={cn('min-h-0 flex-1 overflow-y-auto px-3 py-3 transition-opacity', loading && session && 'opacity-50')}
      >
      <div ref={contentRef} className="flex min-h-full flex-col gap-3">
        {empty && (
          <div className="my-auto flex flex-col gap-3 px-1">
            <p className="font-display text-display leading-tight">想在画布上创作什么？</p>
            <div className="flex flex-col items-start gap-1.5">
              {PRESETS.map(preset => (
                <Button variant="bare"
                  key={preset}
                  type="button"
                  onClick={() => { setText(preset); textareaRef.current?.focus(); }}
                  className="rounded-full border border-border px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
                >{preset}</Button>
              ))}
            </div>
          </div>
        )}
        {decision?.after === null && decisionLine}
        {buildCanvasAgentTimeline(messages, running || awaiting).flatMap(block => {
          const holdsDecision = decisionLine !== null && (block.kind === 'process'
            ? block.messages.some(item => item.message_id === decision?.after)
            : block.message.message_id === decision?.after);
          let node: ReactNode;
          if (block.kind === 'process') {
            node = <ProcessGroup key={block.id} projectId={projectId} messages={block.messages} steps={block.steps}
              arriving={block.messages.some(arriving)} />;
          } else {
            const id = block.message.message_id;
            node = <Message key={handoff.keyOf(id)} projectId={projectId} message={block.message}
              onLocateNode={onLocateNode} arriving={arriving(block.message)}
              phase={handoff.phaseOf(id)} streamed={handoff.streamedOf(id)} />;
          }
          const footerMessage = block.kind === 'message' ? block.message : null;
          const footer = footerMessage ? turnFooters.get(footerMessage.message_id) : undefined;
          const turnCost = footer?.userId ? agentTurnCostBadge(agent.usage?.turns?.[footer.userId]) : null;
          const withFooter = footer && footerMessage
            ? [node, <div key={handoff.footerKeyOf(footerMessage.message_id)} className={FOOTER_SLOT}>
              <AgentReplyActions text={footer.text} elapsed={footer.elapsed} cost={turnCost}
                appear={handoff.handedOff(footerMessage.message_id) || arriving(footerMessage)} />
            </div>]
            : [node];
          return holdsDecision ? [...withFooter, decisionLine] : withFooter;
        }).concat(
          outgoing ? [<Message key={outgoing.id} projectId={projectId} arriving message={{
            role: 'user', title: outgoing.title, text: outgoing.text, reasoning_summary: null, references: [],
            turn_id: null, message_id: outgoing.id, sequence: 0, created_at: '',
          }} />] : [],
          streamBody ? [<Message key={handoff.streamKey} projectId={projectId} arriving={false} phase="streaming" message={{
            role: 'assistant', title: null, text: streamBody, reasoning_summary: null, references: [],
            turn_id: null, message_id: handoff.streamKey, sequence: 0, created_at: '',
          }} />] : [],
          // 状态行贴在底部：思考中… / 输出中…（原位换字）+ 工具状态（文字到达时原位换成完成态）。
          // 一轮结束时这个槽位原位换成最终回复下面的复制行（同一个 key）。
          running || sending ? [<div key={handoff.footerKey} className={cn(FOOTER_SLOT, 'gap-2 text-xs text-muted-foreground')}>
            <AgentStatusSwap swapKey={workingPhase.label}>
              <AgentWorkingLabel {...workingPhase} since={sending ? undefined : [...messages].reverse().find(message => message.role === 'user')?.created_at} />
            </AgentStatusSwap>
            {tool && <SwapLabel active={tool.running}
              on={agentToolStatusLabel(tool.name, labels, true)}
              off={agentToolStatusLabel(tool.name, labels, false)} />}
          </div>] : [],
        )}
        {/* 选项与追问：一轮结束时从 0 高度展开，发出下一条消息时收起。外层常驻并抵掉列表的 gap，收起后不留空隙。 */}
        <div className="-mt-3">
          <AgentChoices choices={choices} askingId={askingId} onPick={pickChoice} className="pt-5" />
          <AgentSuggestions suggestions={suggestions} className="pt-5" onPick={value => { setText(value); textareaRef.current?.focus(); }} />
        </div>
        {/* 确认卡出现时从 0 高度展开；执行或取消后收回，原位置留下结论行。 */}
        <Collapse open={awaiting && Boolean(session)}>
          {approvalCard && (
            <CanvasAgentApprovalCard
              key={approvalCard.key}
              approvals={approvalCard.approvals}
              labels={labels}
              disabled={pending || waitingForSession || !awaiting}
              onDecide={decide}
              loadBatchItems={callId => getCanvasAgentBatchItems(projectId, approvalCard.sessionId, callId)}
              loadGenerationPreview={callId => getCanvasAgentBatchItems(projectId, approvalCard.sessionId, callId)}
              links={approvalLinks}
            />
          )}
        </Collapse>
      </div>
      </div>

      <BottomNotice show={Boolean(agent.error)}>
        <p role="alert" className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
          <span className="min-w-0 flex-1 break-words">{agent.error}</span>
          <Button variant="bare" type="button" aria-label="关闭提示" onClick={agent.clearError} className="transition-colors hover:text-foreground"><CloseIcon size="sm" /></Button>
        </p>
      </BottomNotice>

      <BottomNotice show={Boolean(setupNotice)}>
        {setupNotice && <p role="status" className="flex items-center gap-2 rounded-md border border-primary/30 bg-primary/5 px-2.5 py-1.5 text-xs text-muted-foreground">
          <ErrorIcon size="sm" className="shrink-0 text-primary" />
          <span className="min-w-0 flex-1 break-words">{setupNotice.text}</span>
          <Button variant="bare"
            type="button"
            onClick={() => setupNotice.action === 'settings'
              ? onOpenKeySettings()
              : void agent.updateSettings({ auto_models: true })}
            className="shrink-0 text-primary underline-offset-2 hover:underline"
          >{setupNotice.action === 'settings' ? '去设置' : '改为自动'}</Button>
        </p>}
      </BottomNotice>

      <AgentPermissionApprovalBar
        active={running}
        refreshTrigger={`${session?.session_id ?? ''}:${messages.length}:${status}`}
      />

      <AgentMessageQueueBar
        items={queue.items}
        editing={queue.editing}
        pausedNotice={status === 'failed' || status === 'interrupted' ? '上一轮已中断，排队暂停' : null}
        onPullToEdit={handlePullQueuedToEdit}
        onCancelEdit={handleCancelQueueEdit}
        onRemove={queue.remove}
        onResumeNext={() => {
          const next = queue.shift();
          if (next) void dispatchTurn(next.payload).then(sent => { if (!sent) queue.restoreFront(next); });
        }}
      />

      <CanvasAgentMentionMenu
        open={Boolean(mention)}
        query={mention?.query ?? ''}
        nodes={mentionNodes}
        otherCanvases={mentionCanvases}
        trayFiles={mentionTrayFiles}
        activeIndex={mentionIndex}
        onHover={setMentionIndex}
        onSelect={selectMention}
      />

      <div
        onDragOver={event => {
          if (event.dataTransfer?.types?.includes('Files')) {
            event.preventDefault();
            setDragActive(true);
          }
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={handleComposerDrop}
        className={cn(
          'm-2 mt-0 rounded-xl border border-border bg-background/60 focus-within:border-primary/60',
          dragActive && 'border-primary bg-primary/5',
        )}
      >
        {(attached.length > 0 || referencedCanvases.length > 0 || trayImages.length > 0 || trayRecipes.length > 0 || skill || uploadingTray) && (
          <div className="flex flex-wrap gap-1 px-2 pt-2">
            {skill && (
              <span className="flex max-w-[12rem] items-center gap-1 rounded-full border border-primary/50 py-0.5 pl-2 pr-1 text-xs text-primary">
                <SkillIcon size="sm" className="shrink-0" />
                <span className="truncate">{skill}</span>
                <Button variant="bare" type="button" aria-label={`不用 Skill ${skill}`} onClick={() => setSkill(null)} className="rounded-full p-0.5 transition-colors hover:bg-secondary"><CloseIcon size="sm" /></Button>
              </span>
            )}
            {attached.map(node => node.type === 'image' && node.versionId ? (
              <CanvasAgentReferenceThumb
                key={node.id}
                projectId={projectId}
                nodeId={node.id}
                versionId={node.versionId}
                title={node.title}
                onRemove={() => {
                  setDismissed(current => new Set(current).add(node.id));
                  setPinnedNodes(current => current.filter(item => item.id !== node.id));
                }}
              />
            ) : (
              <span key={node.id} className="flex max-w-[10rem] items-center gap-1 rounded-full border border-border py-0.5 pl-2 pr-1 text-xs text-muted-foreground">
                <NodeIcon type={node.type} />
                <span className="truncate">{node.title}</span>
                <Button variant="bare" type="button" aria-label={`不带入 ${node.title}`} onClick={() => {
                  setDismissed(current => new Set(current).add(node.id));
                  setPinnedNodes(current => current.filter(item => item.id !== node.id));
                }} className="rounded-full p-0.5 transition-colors hover:bg-secondary hover:text-foreground"><CloseIcon size="sm" /></Button>
              </span>
            ))}
            {referencedCanvases.map(item => (
              <span
                key={item.project_id}
                data-testid="agent-ref-canvas-chip"
                className="flex max-w-[12rem] items-center gap-1 rounded-full border border-primary/40 bg-popover py-0.5 pl-2 pr-1 text-xs text-foreground"
              >
                <TextFileIcon size="sm" className="shrink-0 text-primary" />
                <span className="truncate">{item.title}</span>
                <span className="shrink-0 text-xs text-muted-foreground">只读</span>
                <Button
                  variant="ghost"
                  size="icon"
                  type="button"
                  aria-label={`移除参考画布 ${item.title}`}
                  onClick={() => setReferencedCanvases(current => current.filter(ref => ref.project_id !== item.project_id))}
                  className="size-4 rounded-full p-0 text-muted-foreground hover:text-foreground"
                >
                  <CloseIcon size="sm" />
                </Button>
              </span>
            ))}
            {trayImages.map(item => (
              <span
                key={item.id}
                data-testid="agent-tray-image-chip"
                className="flex max-w-[11rem] items-center gap-1.5 rounded-full border border-border bg-popover py-0.5 pl-1 pr-1 text-xs text-foreground"
              >
                <img src={item.url} alt={item.title} className="size-5 shrink-0 rounded-full object-cover" />
                <span className="truncate">{item.title}</span>
                <Button
                  variant="ghost"
                  size="icon"
                  type="button"
                  aria-label={`移除托盘图片 ${item.title}`}
                  onClick={() => setTrayImages(current => current.filter(entry => entry.id !== item.id))}
                  className="size-4 rounded-full p-0 text-muted-foreground hover:text-foreground"
                >
                  <CloseIcon size="sm" />
                </Button>
              </span>
            ))}
            {trayRecipes.map(item => (
              <Hint key={item.id} label={item.summary || item.rawText.slice(0, 160)}>
                <span
                  data-testid="agent-tray-recipe-chip"
                  className="flex max-w-[12rem] items-center gap-1 rounded-full border border-primary/40 bg-popover py-0.5 pl-2 pr-1 text-xs text-primary"
                >
                  <ToolIcon size="sm" className="shrink-0" />
                  <span className="truncate">{item.title}</span>
                  <Button
                    variant="ghost"
                    size="icon"
                    type="button"
                    aria-label={`移除配方 ${item.title}`}
                    onClick={() => setTrayRecipes(current => current.filter(entry => entry.id !== item.id))}
                    className="size-4 rounded-full p-0 text-primary hover:text-foreground"
                  >
                    <CloseIcon size="sm" />
                  </Button>
                </span>
              </Hint>
            ))}
            {uploadingTray && (
              <span className="rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground">
                解析图片中…
              </span>
            )}
          </div>
        )}
        <Textarea variant="bare"
          ref={textareaRef}
          value={text}
          onChange={event => {
            setText(event.target.value);
            setCaret(event.target.selectionStart ?? event.target.value.length);
          }}
          onSelect={event => setCaret(event.currentTarget.selectionStart ?? text.length)}
          onKeyDown={onKeyDown}
          onPaste={handleComposerPaste}
          {...ime.compositionProps}
          rows={3}
          placeholder={awaiting ? AWAITING_HINT : queueMode ? '继续输入以加入排队，输入 @ 引用上下文' : '描述你想在画布上做什么（输入 @ 引用节点/画布，拖图自动拆配方）'}
          aria-label="给 Agent 的消息"
          className="block max-h-48 min-h-[4.5rem] w-full resize-none bg-transparent px-3 py-2 text-sm outline-none placeholder:text-muted-foreground"
        />
        <div className="flex items-center gap-0.5 px-1.5 pb-1.5">
          <Hint label="上传素材"><Button variant="bare" type="button" aria-label="上传素材" onClick={onUpload} className={ICON_BUTTON}><AttachIcon /></Button></Hint>
          <CanvasAgentSkillPicker
            skills={agent.skills}
            selected={skill}
            disabled={running || pending}
            onSelect={setSkill}
            onChanged={agent.reloadSkills}
          />
          <CanvasAgentPreferencePicker
            models={agent.generationModels}
            mode="all"
            auto={settings.auto_models ?? true}
            preferred={settings.preferred_models ?? []}
            disabled={running || pending}
            onChange={update => void agent.updateSettings(update)}
          />
          <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-border" />
          <CanvasAgentModelPicker
            models={agent.models}
            alias={modelAlias}
            model={modelId}
            disabled={running || pending}
            onSelect={choice => void agent.updateSettings({ model: choice.model, model_alias: choice.alias })}
          />
          <Hint label={selectedModel?.reasoning === false ? '该模型不支持思考' : thinkingOn ? '思考：开' : '思考：关'}><Toggle
            aria-label="思考模式"
            pressed={thinkingOn}
            disabled={running || pending || selectedModel?.reasoning === false}
            onPressedChange={on => void agent.updateSettings({ effort: on ? 'high' : 'off' })}
            className={cn(ICON_BUTTON, 'min-w-7 px-0 data-[state=on]:bg-transparent data-[state=on]:text-primary')}
          ><ThinkingIcon /></Toggle></Hint>
          <CanvasAgentPermissionMenu
            auto={autoMode}
            confirmAbove={agent.confirmAbove}
            disabled={running || pending}
            onModeChange={mode => void agent.updateSettings({ permission_mode: mode })}
            onConfirmAboveChange={value => void agent.updateConfirmAbove(value)}
          />
          <span className="min-w-1 flex-1" />
          {running && !stopMode && (
            <Hint label="停止当前回复">
              <Button
                variant="ghost"
                size="icon"
                type="button"
                aria-label="停止当前回复"
                onClick={() => void agent.stop()}
                className="size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
              >
                <StopIcon size="sm" className="fill-current" />
              </Button>
            </Hint>
          )}
          {/* 发送与停止是同一个按钮壳，图标与底色换态，不整颗换掉。 */}
          <Hint label={stopMode ? '停止' : queueMode ? (queue.editing ? '保存排队修改' : '加入排队') : awaiting ? AWAITING_HINT : '发送'}><Button variant="bare"
            ref={sendRef}
            type="button"
            aria-label={stopMode ? '停止' : queueMode ? '加入排队' : '发送'}
            disabled={!stopMode && !(queueMode ? canSubmitOrQueue : canSend)}
            onClick={() => void (stopMode ? agent.stop() : submit())}
            className={cn(
              'grid size-8 shrink-0 place-items-center rounded-full transition-[background-color,color,opacity] disabled:opacity-40',
              stopMode ? 'bg-secondary text-foreground hover:bg-secondary/80' : 'bg-primary text-primary-foreground',
            )}
          >
            <SwapIcon swapKey={stopMode}>{stopMode ? <StopIcon size="sm" className="fill-current" /> : <ArrowUpIcon />}</SwapIcon>
          </Button></Hint>
        </div>
      </div>
    </aside>
  );
}
