import { useEffect, useMemo, useRef, useState } from 'react';
import { useStore, type ReactFlowState } from '@xyflow/react';
import { AnimatePresence, motion } from 'motion/react';
import type { CanvasDocument, CanvasPoint } from '@/schema/canvas';
import { canvasNodeRenderedSize } from '../canvasEditorModel';
import { Button } from '@/components/ui/button';
import { AiIcon } from '@/components/ui/icons';
import { Hint } from '@/components/ui/tooltip';
import { MOTION_DURATION, MOTION_EASE, MOTION_SPRING, prefersReducedMotion } from '@/lib/motion';
import type { RoomActivity, RoomActivityKind, RoomMember } from './useCollabRoom';

/** 6 组互斥的高区分度语义色 token，暗浅色主题下与 --primary-foreground 均保持可读对比。 */
const MEMBER_COLORS = [
  'var(--brand-2)',
  'var(--brand-4)',
  'var(--brand-3)',
  'var(--chart-2)',
  'var(--status-done)',
  'var(--primary)',
] as const;

const ACTIVITY_LABELS: Record<RoomActivityKind, string> = {
  dragging: '移动中',
  resizing: '调整尺寸',
  connecting: '连线中',
  editing_text: '编辑文本',
  editing_draft: '编辑提示词',
  annotating: '标注中',
  inpainting: '局部修改',
  outpainting: '扩图中',
  generating: '生成中',
};

/** 远程指针无移动且无进行中动作超过该时长后轻柔淡出。 */
const CURSOR_IDLE_MS = 6000;
/** 指数阻尼插值的时间常数（ms）：50ms 网络帧率下平滑跟手且不拖尾。 */
const CURSOR_SMOOTH_TAU_MS = 45;
/** 瞬移阈值（世界坐标）：远距离跳转直接落位，不做跨屏飞行。 */
const CURSOR_SNAP_DISTANCE = 1500;
/** 指针离选中节点屏幕边界在该距离内时，只显示指针上的名字胶囊，避免节点上重复叠第二枚。 */
const CURSOR_NEAR_NODE_PX = 84;

/** 头像进出淡变，其余头像与顶栏按钮用 snappy 让位，顶栏宽度不跳。 */
const AVATAR_MOTION = {
  layout: true, initial: { opacity: 0 }, animate: { opacity: 1 },
  exit: { opacity: 0, transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } },
  transition: { layout: MOTION_SPRING.snappy, opacity: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } },
} as const;

const selectTransform = (state: ReactFlowState) => state.transform;

export interface RoomAiActivity {
  key: string;
  nodeId: string;
  label: string;
  initiator?: string;
}

export function memberColor(member: Pick<RoomMember, 'color_index'>): string {
  return MEMBER_COLORS[Math.abs(member.color_index) % MEMBER_COLORS.length] || MEMBER_COLORS[0];
}

export function formatMemberActivity(activity: RoomActivity | null | undefined): string | null {
  if (!activity) return null;
  const custom = activity.label?.trim();
  if (custom) return custom;
  return ACTIVITY_LABELS[activity.kind] ?? null;
}

/** 顶栏点击在线成员头像时的视口落点：优先他当前的指针坐标，其次第一个选中/正在操作节点的中心。 */
export function focusPointForMember(member: RoomMember, document: CanvasDocument): CanvasPoint | null {
  if (member.cursor) return member.cursor;
  const targetId = member.activity?.node_id ?? member.selected_node_ids[0];
  if (!targetId) return null;
  const node = document.nodes.find(item => item.id === targetId);
  if (!node) return null;
  const origin = member.positions[targetId] ?? node.position;
  const size = canvasNodeRenderedSize(node, document.content_versions);
  return { x: origin.x + size.width / 2, y: origin.y + size.height / 2 };
}

function memberDisplayName(member: Pick<RoomMember, 'display_name' | 'role'>): string {
  return member.display_name.trim() || (member.role === 'owner' ? '房主' : '访客');
}

function memberHintLine(member: RoomMember): string {
  const role = member.role === 'owner' ? '房主' : '协作者';
  const activity = formatMemberActivity(member.activity);
  return `${memberDisplayName(member)}（${activity ? `${role} · ${activity}` : role}）`;
}

export function RoomPresence({
  members,
  selfClientId,
  onFocusMember,
}: {
  members: RoomMember[];
  selfClientId?: string;
  onFocusMember?: (member: RoomMember) => void;
}) {
  return <AnimatePresence initial={false}>{members.length > 0 && <motion.span key="presence" {...AVATAR_MOTION} className="inline-flex">
    <span
      aria-label={'在线成员：' + members.map(memberDisplayName).join('、')}
      className="inline-flex items-center gap-1 px-1 text-xs"
    >
      <AnimatePresence initial={false} mode="popLayout">
        {members.slice(0, 4).map(member => {
          const isSelf = Boolean(selfClientId && member.client_id === selfClientId);
          const clickable = Boolean(onFocusMember && !isSelf);
          const name = memberDisplayName(member);
          const label = isSelf ? `${name}（你）` : memberHintLine(member);
          const avatarStyle = { borderColor: memberColor(member) };
          const initial = Array.from(name)[0];
          return (
            <motion.span key={member.client_id} {...AVATAR_MOTION} className="inline-flex">
              <Hint label={clickable ? `${label} · 点击定位` : label}>
                {clickable ? (
                  <Button
                    variant="ghost"
                    size="icon"
                    type="button"
                    aria-label={`定位到 ${name}`}
                    onClick={() => onFocusMember?.(member)}
                    className="grid size-6 place-items-center rounded-full border bg-card p-0 text-xs text-foreground"
                    style={avatarStyle}
                  >
                    {initial}
                  </Button>
                ) : (
                  <span
                    tabIndex={0}
                    className="grid size-6 place-items-center rounded-full border bg-card"
                    style={avatarStyle}
                  >
                    {initial}
                  </span>
                )}
              </Hint>
            </motion.span>
          );
        })}
        {members.length > 4 && (
          <motion.span key="more" {...AVATAR_MOTION} className="inline-flex">
            <Hint label={members.slice(4).map(memberHintLine).join('、')}>
              <span tabIndex={0} className="tabular-nums">+{members.length - 4}</span>
            </Hint>
          </motion.span>
        )}
      </AnimatePresence>
    </span>
  </motion.span>}</AnimatePresence>;
}

interface CursorTrack {
  target: CanvasPoint;
  current: CanvasPoint;
  lastMovedAt: number;
  signature: string;
}

/** 平滑跟踪远程成员的世界坐标指针，同时按本地时钟记录活跃时间（不受局域网时钟偏移影响）。 */
function useInterpolatedCursors(members: RoomMember[]) {
  const tracks = useRef(new Map<string, CursorTrack>());
  const [, setFrameTick] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  // 同步最新目标点与活跃时刻
  const activeIds = new Set<string>();
  const stamp = Date.now();
  const reduced = prefersReducedMotion();
  let needsAnimation = false;

  for (const member of members) {
    if (!member.cursor) continue;
    activeIds.add(member.client_id);
    const sig = `${member.cursor.x},${member.cursor.y}|${member.activity?.kind ?? ''}:${member.activity?.node_id ?? ''}:${member.activity?.label ?? ''}`;
    const existing = tracks.current.get(member.client_id);
    if (!existing) {
      tracks.current.set(member.client_id, {
        target: member.cursor,
        current: member.cursor,
        lastMovedAt: stamp,
        signature: sig,
      });
    } else {
      if (existing.signature !== sig) {
        existing.signature = sig;
        existing.lastMovedAt = stamp;
      }
      const dist = Math.hypot(member.cursor.x - existing.current.x, member.cursor.y - existing.current.y);
      existing.target = member.cursor;
      if (reduced || dist > CURSOR_SNAP_DISTANCE) {
        existing.current = member.cursor;
      } else if (dist > 0.25) {
        needsAnimation = true;
      }
    }
  }
  for (const id of tracks.current.keys()) {
    if (!activeIds.has(id)) tracks.current.delete(id);
  }

  useEffect(() => {
    if (!needsAnimation || typeof requestAnimationFrame === 'undefined') return;
    let raf = 0;
    let prev = performance.now();
    const step = (time: number) => {
      const dt = Math.min(64, Math.max(1, time - prev));
      prev = time;
      const alpha = 1 - Math.exp(-dt / CURSOR_SMOOTH_TAU_MS);
      let moving = false;
      for (const track of tracks.current.values()) {
        const dx = track.target.x - track.current.x;
        const dy = track.target.y - track.current.y;
        if (Math.hypot(dx, dy) <= 0.25) {
          track.current = track.target;
        } else {
          track.current = {
            x: track.current.x + dx * alpha,
            y: track.current.y + dy * alpha,
          };
          moving = true;
        }
      }
      setFrameTick(v => (v + 1) & 0x3fffffff);
      if (moving) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [needsAnimation, members]);

  const hasIdleCandidate = members.some(member => member.cursor && !member.activity);
  useEffect(() => {
    if (!hasIdleCandidate) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasIdleCandidate]);

  return { tracks: tracks.current, now };
}

function cursorNearRect(
  cursor: CanvasPoint,
  rect: { left: number; top: number; width: number; height: number },
): boolean {
  return cursor.x >= rect.left - CURSOR_NEAR_NODE_PX
    && cursor.x <= rect.left + rect.width + CURSOR_NEAR_NODE_PX
    && cursor.y >= rect.top - CURSOR_NEAR_NODE_PX
    && cursor.y <= rect.top + rect.height + CURSOR_NEAR_NODE_PX;
}

/** 指针箭头（固定屏幕尺寸 16x16，尖端落在 (0,0) 锚点）。 */
function PointerArrow({ color }: { color: string }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className="block shrink-0"
    >
      <path
        d="M2.2 1.6L13.6 7.4L8.4 9.1L6.6 14.2L2.2 1.6Z"
        fill={color}
        stroke="var(--background)"
        strokeLinejoin="round"
        style={{ strokeWidth: 1.4 }}
      />
    </svg>
  );
}

/** 屏幕空间协同感知叠加层：
 *  1) 远程成员的选中/操作聚焦框（固定 2px 边框 + 活动时四角控制点）；
 *  2) AI 协作者胶囊（高对比中性色 + AI 图标，统一标注正在运行生成的节点）；
 *  3) 平滑插值的语义远程指针（指针箭头 + 彩色名字胶囊 + 实时操作内容），缩放 0.08x–5x 均保持清晰恒定尺寸。 */
export function RoomPresenceOverlay({
  members,
  document,
  aiActivities,
}: {
  members: RoomMember[];
  document: CanvasDocument;
  aiActivities?: RoomAiActivity[];
}) {
  const [vx, vy, zoom] = useStore(selectTransform);
  const { tracks, now } = useInterpolatedCursors(members);

  const mergedAi = useMemo<RoomAiActivity[]>(() => {
    const byNode = new Map<string, RoomAiActivity>();
    for (const node of document.nodes) {
      if (node.collab_run?.status === 'pending') {
        byNode.set(node.id, {
          key: `collab-run:${node.collab_run.run_id}`,
          nodeId: node.id,
          label: 'AI · 生成中',
          initiator: node.collab_run.initiated_by,
        });
      }
    }
    for (const item of aiActivities ?? []) {
      byNode.set(item.nodeId, item);
    }
    return [...byNode.values()];
  }, [document.nodes, aiActivities]);

  if (!members.length && !mergedAi.length) return null;

  const nodeById = new Map(document.nodes.map(item => [item.id, item]));

  return (
    <div
      data-testid="room-presence-overlay"
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-40 overflow-hidden"
    >
      {/* 1. 远程选中 / 正在操作的节点聚焦框 */}
      {members.flatMap(member => {
        const targetIds = new Set(member.selected_node_ids);
        if (member.activity?.node_id) targetIds.add(member.activity.node_id);
        if (!targetIds.size) return [];
        const color = memberColor(member);
        const activityText = formatMemberActivity(member.activity);
        const track = tracks.get(member.client_id);
        const cursorVisible = Boolean(
          member.cursor
          && track
          && (member.activity || now - track.lastMovedAt <= CURSOR_IDLE_MS),
        );
        const cursorScreen = cursorVisible && track
          ? { x: track.current.x * zoom + vx, y: track.current.y * zoom + vy }
          : null;

        return [...targetIds].flatMap(id => {
          const node = nodeById.get(id);
          if (!node) return [];
          const point = member.positions[id] ?? node.position;
          const size = canvasNodeRenderedSize(node, document.content_versions);
          const rect = {
            left: point.x * zoom + vx,
            top: point.y * zoom + vy,
            width: size.width * zoom,
            height: size.height * zoom,
          };
          const activeHere = member.activity?.node_id === id;
          const displayName = memberDisplayName(member);
          const badgeText = activeHere && activityText
            ? `${displayName} · ${activityText}`
            : displayName;
          const hideBadgeBecauseCursorNear = Boolean(cursorScreen && cursorNearRect(cursorScreen, rect));

          return [(
            <div
              key={`sel:${member.client_id}:${id}`}
              data-testid={`remote-selection-${member.client_id}-${id}`}
              className="absolute rounded-lg border-2"
              style={{
                left: rect.left,
                top: rect.top,
                width: rect.width,
                height: rect.height,
                borderColor: color,
              }}
            >
              {activeHere && (
                <>
                  <span className="absolute -left-1 -top-1 size-2 rounded-full border border-background" style={{ backgroundColor: color }} />
                  <span className="absolute -right-1 -top-1 size-2 rounded-full border border-background" style={{ backgroundColor: color }} />
                  <span className="absolute -bottom-1 -left-1 size-2 rounded-full border border-background" style={{ backgroundColor: color }} />
                  <span className="absolute -bottom-1 -right-1 size-2 rounded-full border border-background" style={{ backgroundColor: color }} />
                </>
              )}
              {!hideBadgeBecauseCursorNear && (
                <span
                  data-testid={`remote-selection-badge-${member.client_id}-${id}`}
                  className="absolute bottom-full right-0 mb-1 inline-flex items-center whitespace-nowrap rounded-md border border-background/20 px-2 py-0.5 text-xs font-medium"
                  style={{ backgroundColor: color, color: 'var(--primary-foreground)' }}
                >
                  {badgeText}
                </span>
              )}
            </div>
          )];
        });
      })}

      {/* 2. AI 协作者运行状态胶囊（与人类指针同属一套工作区感知语言） */}
      {mergedAi.flatMap(item => {
        const node = nodeById.get(item.nodeId);
        if (!node) return [];
        const size = canvasNodeRenderedSize(node, document.content_versions);
        const left = node.position.x * zoom + vx;
        const top = node.position.y * zoom + vy;
        const width = size.width * zoom;
        const height = size.height * zoom;
        return [(
          <div
            key={item.key}
            data-testid={`room-ai-presence-${item.nodeId}`}
            className="absolute rounded-lg border-2 border-foreground/60"
            style={{ left, top, width, height }}
          >
            <span className="absolute right-0 top-full mt-1.5 inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-border bg-foreground px-2 py-0.5 text-xs font-medium text-background">
              <AiIcon size="sm" aria-hidden="true" />
              <span>{item.label}</span>
              {item.initiator && <span className="opacity-70">· {item.initiator}</span>}
            </span>
          </div>
        )];
      })}

      {/* 3. 平滑插值的语义远程指针（指针 + 姓名 + 当前操作内容） */}
      {members.flatMap(member => {
        if (!member.cursor) return [];
        const track = tracks.get(member.client_id);
        if (!track) return [];
        const sx = track.current.x * zoom + vx;
        const sy = track.current.y * zoom + vy;
        const color = memberColor(member);
        const activityText = formatMemberActivity(member.activity);
        const idle = !member.activity && now - track.lastMovedAt > CURSOR_IDLE_MS;

        return [(
          <div
            key={`cursor:${member.client_id}`}
            data-testid={`remote-cursor-${member.client_id}`}
            data-idle={idle ? 'true' : 'false'}
            className={`absolute left-0 top-0 transition-opacity duration-300 ${idle ? 'opacity-0' : 'opacity-100'}`}
            style={{ transform: `translate3d(${sx}px, ${sy}px, 0)` }}
          >
            <PointerArrow color={color} />
            <span
              className="ml-2.5 -mt-1 inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-background/20 px-2 py-0.5 text-xs font-medium"
              style={{ backgroundColor: color, color: 'var(--primary-foreground)' }}
            >
              <span>{memberDisplayName(member)}</span>
              {activityText && <> <span className="opacity-80">· {activityText}</span></>}
            </span>
          </div>
        )];
      })}
    </div>
  );
}
