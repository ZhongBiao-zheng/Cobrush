import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { AgentMarkdown, AgentStreamingMarkdown } from '@/components/agent/AgentMarkdown';
import { animate, clearOnFinish, MOTION_DURATION, MOTION_EASE, motionAvailable, prefersReducedMotion } from '@/lib/motion';

/** 一条回复正文此刻怎么画：
 *  - streaming：流式进行中；
 *  - settling：一轮刚结束，最终正文接着由同一个流式实例画（相同部分不动、多出来的部分显影、圆点淡出）；
 *  - crossfade：最终正文与流式尾帧对不上（不是在它后面追加），两层同位交叉淡化；
 *  - static：静态正文。 */
export type AgentReplyPhase = 'streaming' | 'settling' | 'crossfade' | 'static';

/** 回复正文。streaming 与 settling 渲染同一种元素：放在同一个 key 的槽位里时，结束那一帧流式实例原样保留。 */
export function AgentReplyBody({ text, phase = 'static', streamed = '' }: {
  text: string;
  phase?: AgentReplyPhase;
  /** crossfade 时盖在上面淡出的流式尾帧。 */
  streamed?: string;
}) {
  if (phase === 'streaming' || phase === 'settling') return <AgentStreamingMarkdown text={text} done={phase === 'settling'} />;
  if (phase === 'crossfade') return <AgentCrossfade streamed={streamed}><AgentMarkdown text={text} /></AgentCrossfade>;
  return <AgentMarkdown text={text} />;
}

/** 流式尾帧（静态，不重播显影）盖在最终正文上同位淡出，最终正文淡入；只动透明度，fast + subtle。底边对齐：流式文字的末段就是最终回复。
 *  旧层绝对定位、不参与行高：行高只由最终正文决定。两者高度不同时，容器从旧层高度随淡化收放到新高度（fast + in-out，顶部裁掉），
 *  下面的内容跟着平滑移动，不在旧层卸载那一帧跳。旧层从第一帧起不进读屏、不接收交互。 */
function AgentCrossfade({ streamed, children }: { streamed: string; children: ReactNode }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const replyRef = useRef<HTMLDivElement>(null);
  const streamRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = boxRef.current;
    const reply = replyRef.current;
    const stream = streamRef.current;
    if (!box || !reply || !stream) return;
    stream.inert = true;
    const fade = { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle };
    clearOnFinish(animate(reply, { opacity: [0, 1] }, fade), reply, ['opacity']);
    animate(stream, { opacity: [1, 0] }, fade);
    const from = stream.offsetHeight;
    const to = reply.offsetHeight;
    if (from !== to) {
      clearOnFinish(animate(box, { height: [`${from}px`, `${to}px`] }, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.inOut }), box, ['height']);
    }
  }, []);
  return (
    <div ref={boxRef} className="relative flex flex-col justify-end overflow-hidden">
      <div ref={replyRef}>{children}</div>
      <div ref={streamRef} aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0">
        <AgentMarkdown text={streamed} />
      </div>
    </div>
  );
}

interface HandoffState {
  scope: string;
  live: boolean;
  /** 第几段「进行中」：每段一个流式槽位。只增不减，换会话也不归零（草稿发出后才有会话号，槽位不该因此换掉）。 */
  round: number;
  /** 接手了流式槽位的回复 → 那一段的序号：之后一直用那个槽位的 key，元素不换。 */
  slots: ReadonlyMap<string, number>;
  settling: { id: string; phase: 'settling' | 'crossfade'; streamed: string } | null;
}

const slotKey = (round: number) => `agent-stream:${round}`;

/** 流式块与落盘后的最终回复之间的交接（创作台时间线与画布面板共用）。
 *  进行中时流式块放在 streamKey 槽位；结束那一帧新出现的最后一条回复接手这个槽位（keyOf），
 *  正文是在流式文字后面追加的就继续由同一个流式实例画（settling），对不上才交叉淡化（crossfade）。
 *  footerKeyOf / footerKey 同理：进行中的状态行与结束后的复制行占同一个槽位，原位换内容。
 *  减弱动态效果、或没有动画能力（jsdom）时只换槽位、不播交接，直接是静态正文。 */
export function useAgentStreamHandoff({ scope, live, streamed, lastReply }: {
  /** 会话或回合：换了就不接（切会话时旧流式不会交给新会话的回复）。 */
  scope: string;
  /** 本轮进行中（含刚发出、服务端还没收下）。 */
  live: boolean;
  /** 当前流式正文（已剥掉推荐追问）。 */
  streamed: string;
  /** 当前最后一条有正文的回复。 */
  lastReply: { id: string; body: string } | undefined;
}) {
  const [state, setState] = useState<HandoffState>(() => ({ scope, live, round: 0, slots: new Map(), settling: null }));
  // 进行中最后一次渲染看到的流式正文与最后一条回复：结束那一帧据此判断最终回复是不是新出现的、能不能接着流式实例画。
  const seen = useRef<{ scope: string; round: number; streamed: string; lastReplyId: string | undefined } | null>(null);
  let current = state;
  if (scope !== current.scope) current = { ...current, scope, slots: new Map(), settling: null };
  if (live !== current.live) {
    const previous = seen.current;
    current = { ...current, live, round: live ? current.round + 1 : current.round };
    if (!live && lastReply && previous && previous.scope === scope && previous.round === current.round
        && lastReply.id !== previous.lastReplyId) {
      const animated = Boolean(previous.streamed) && motionAvailable() && !prefersReducedMotion();
      current = {
        ...current,
        slots: new Map(current.slots).set(lastReply.id, current.round),
        settling: animated ? {
          id: lastReply.id,
          phase: lastReply.body.startsWith(previous.streamed) ? 'settling' : 'crossfade',
          streamed: previous.streamed,
        } : null,
      };
    }
  }
  if (current !== state) setState(current);
  if (live) {
    const kept = seen.current?.scope === scope && seen.current.round === current.round ? seen.current.streamed : '';
    seen.current = { scope, round: current.round, streamed: streamed || kept, lastReplyId: lastReply?.id };
  }

  // 交接播完就回到静态正文（同一槽位里换内容，外层元素不换）：settling 等最后一批词显影完（积压 fast + 显影 slow），crossfade 等淡化完。
  const settling = current.settling;
  useEffect(() => {
    if (!settling) return;
    const seconds = settling.phase === 'settling' ? MOTION_DURATION.fast + MOTION_DURATION.slow : MOTION_DURATION.fast;
    const timer = window.setTimeout(() => {
      setState(value => value.settling === settling ? { ...value, settling: null } : value);
    }, seconds * 1000);
    return () => window.clearTimeout(timer);
  }, [settling]);

  const keyOf = (messageId: string) => {
    const round = current.slots.get(messageId);
    return round === undefined ? messageId : slotKey(round);
  };
  return {
    streamKey: slotKey(current.round),
    footerKey: `${slotKey(current.round)}:footer`,
    keyOf,
    footerKeyOf: (messageId: string) => `${keyOf(messageId)}:footer`,
    /** 这条回复接手过流式槽位（刚结束的那一轮）。 */
    handedOff: (messageId: string) => current.slots.has(messageId),
    phaseOf: (messageId: string): AgentReplyPhase => settling?.id === messageId ? settling.phase : 'static',
    streamedOf: (messageId: string) => settling?.id === messageId ? settling.streamed : '',
  };
}
