import { useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import type { KeyBalance } from '@/api/keys';
import { modelModality } from '@/api/keys';
import { ProviderBrandIcon } from '@/components/ProviderBrandIcon';
import { AudioIcon, ChatIcon, CheckIcon, ChevronRightIcon, ImageIcon, VideoIcon } from '@/components/ui/icons';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Switch } from '@/components/ui/switch';
import { SwapLabel } from '@/components/ui/swap-label';
import { keyName, providerLabel } from '@/lib/providerLabels';
import { formatBalance, formatClock, formatLastUsed, statusHasPopover, type ProviderStatus } from '@/lib/providerStatus';
import { PROVIDER_KIND_LABELS, PROVIDER_PRESETS, providerPresetId } from '@/pages/settings/providerPresets';
import type { KeyRow } from './KeyCard';
import { Hint } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  MOTION_DURATION,
  MOTION_EASE,
  MOTION_SPRING,
  motionAvailable,
  prefersReducedMotion,
  shakeOnError,
  useAnimateOnChange,
} from '@/lib/motion';

/** 列表的固定列（SPEC A1）：表头与每一行共用；小于 sm 时只留名称、开关、箭头，其余折到第二行。 */
export const PROVIDER_GRID = 'grid grid-cols-[minmax(0,1fr)_48px_32px] items-center gap-x-3 sm:grid-cols-[minmax(240px,1fr)_120px_112px_112px_104px_48px_32px]';

export function providerHost(row: KeyRow) {
  try { return new URL(row.base_url || row.homepage_url || '').host; }
  catch { return ''; }
}

export function providerChannel(row: KeyRow) {
  const kind = PROVIDER_PRESETS.find(preset => preset.id === providerPresetId(row))?.kind ?? 'custom';
  return PROVIDER_KIND_LABELS[kind];
}

const CAPABILITIES = [
  { modality: 'image', label: '图片', Icon: ImageIcon },
  { modality: 'video', label: '视频', Icon: VideoIcon },
  { modality: 'audio', label: '音频', Icon: AudioIcon },
  { modality: 'text', label: '对话', Icon: ChatIcon },
] as const;

export function capabilityCounts(row: KeyRow) {
  const counts = { image: 0, video: 0, audio: 0, text: 0 };
  for (const model of row.models ?? []) {
    if (model.retired_interface) continue;
    counts[modelModality(model, row as Parameters<typeof modelModality>[1])] += 1;
  }
  return counts;
}

const TONE_CLASS = {
  pending: 'text-[color:var(--status-pending)]',
  failed: 'text-[color:var(--status-failed)]',
  done: 'text-[color:var(--status-done)]',
  none: 'text-muted-foreground',
} as const;

/** 可点开的文字：虚线下划线提示可点；行本身也可点，所以拦住冒泡（含经 Portal 冒上来的弹层点击）。 */
function CellPopover({ label, trigger, children, align = 'start' }: {
  label: string; trigger: ReactNode; children: ReactNode; align?: 'start' | 'end';
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="link" type="button" aria-label={label} onClick={event => event.stopPropagation()}
          className="h-auto min-w-0 gap-1.5 rounded-sm p-0 text-xs font-normal underline decoration-dotted underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
          {trigger}
        </Button>
      </PopoverTrigger>
      <PopoverContent align={align} className="w-64 space-y-3 p-3" onClick={event => event.stopPropagation()}>
        {children}
      </PopoverContent>
    </Popover>
  );
}

/** 状态文字（SPEC A2）：有弹层的状态点开看原文与「重新检测」；列表行与详情页页头共用。 */
export function ProviderStatusCell({ name, status, muted = false, checking = false, onRetest }: {
  name: string;
  status: ProviderStatus;
  /** 已停用：照常显示状态，但一律不用故障色。 */
  muted?: boolean;
  checking?: boolean;
  onRetest: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const tone = muted ? TONE_CLASS.none : TONE_CLASS[status.tone];
  const statusLabel = <>
    <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full bg-current transition-colors duration-150', tone)} />
    <span key={status.value} className={cn('content-swap-in whitespace-nowrap', tone)}>{status.value}</span>
  </>;
  const retestButton = (label: string) => (
    <Button variant="outline" size="sm" type="button" disabled={checking} onClick={onRetest}>
      <SwapLabel active={checking} on="检测中…" off={label} />
    </Button>
  );
  const copyDetail = (detail: string) => {
    void navigator.clipboard?.writeText(detail).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }).catch(() => undefined);
  };
  if (!statusHasPopover(status.value)) return <span className="inline-flex items-center gap-1.5 text-xs">{statusLabel}</span>;
  return (
    <CellPopover label={`${name}：${status.value}`} trigger={statusLabel}>
      {status.value === '待配置' ? (
        <p className="text-xs text-foreground">{status.detail}</p>
      ) : status.value === '未检测' ? (
        retestButton('检测连接')
      ) : (
        <>
          {status.detail && <p className="line-clamp-4 select-text break-words text-xs text-foreground">{status.detail}</p>}
          <div className="flex items-center gap-2">
            {retestButton('重新检测')}
            {status.detail && <Button variant="ghost" size="sm" type="button" onClick={() => copyDetail(status.detail!)}>
              <SwapLabel active={copied} on="已复制" off="复制" />
            </Button>}
          </div>
        </>
      )}
    </CellPopover>
  );
}

/** 额度数值（SPEC A3）：有数值时点开看更新时间与「刷新」。 */
export function ProviderBalanceCell({ name, balance, refreshing = false, onRefresh }: {
  name: string;
  balance?: KeyBalance | null;
  refreshing?: boolean;
  onRefresh: () => void;
}) {
  const text = formatBalance(balance);
  if (balance?.value == null) return <span className="text-xs text-muted-foreground">{text}</span>;
  return (
    <CellPopover label={`${name} 额度`} align="end" trigger={<span className="text-foreground">{text}</span>}>
      {balance.detail && <p className="text-xs text-foreground">{balance.detail}</p>}
      <div className="flex items-center justify-between gap-3">
        <span className="text-xs tabular-nums text-muted-foreground">更新于 {formatClock(balance.at)}</span>
        <Button variant="outline" size="sm" type="button" disabled={refreshing} onClick={onRefresh}>
          <SwapLabel active={refreshing} on="刷新中…" off="刷新" />
        </Button>
      </div>
    </CellPopover>
  );
}

export function ProviderRow({ row, status, balance, checking = false, balanceRefreshing = false, pending, saved = false,
  failedTick = 0, animateHeight = false, onRetest, onRefreshBalance, onEdit, onToggle }: {
  row: KeyRow;
  status: ProviderStatus;
  balance?: KeyBalance | null;
  /** 「重新检测」进行中。 */
  checking?: boolean;
  balanceRefreshing?: boolean;
  pending: boolean;
  saved?: boolean;
  /** 启停保存失败回滚时递增：只在触发失败的开关上局部微抖 250ms。 */
  failedTick?: number;
  /** 新增或删除行时启用高度展开/收起；高频搜索筛选时关掉，保持瞬切。 */
  animateHeight?: boolean;
  onRetest: () => void;
  onRefreshBalance: () => void;
  onEdit: () => void;
  onToggle: (enabled: boolean) => void;
}) {
  const switchWrapRef = useRef<HTMLSpanElement>(null);
  useAnimateOnChange(failedTick, next => {
    if (next > 0) shakeOnError(switchWrapRef.current);
  });

  const enabled = row.enabled !== false;
  const vendor = providerLabel(row.provider, row.alias);
  const title = row.provider === 'chatgpt' ? vendor : keyName(row);
  const host = providerHost(row);
  const counts = capabilityCounts(row);
  const capabilityHint = CAPABILITIES.filter(item => counts[item.modality] > 0)
    .map(item => `${item.label} ${counts[item.modality]}`).join(' · ');
  const lastUsed = row.last_used_at ? new Date(row.last_used_at) : null;

  const canAnimate = animateHeight && motionAvailable();
  const reduced = prefersReducedMotion();

  const statusCell = <ProviderStatusCell name={keyName(row)} status={status} muted={!enabled} checking={checking} onRetest={onRetest} />;
  const balanceCell = <ProviderBalanceCell name={keyName(row)} balance={balance} refreshing={balanceRefreshing} onRefresh={onRefreshBalance} />;

  // 启停是乐观的：外层 li 保留 opacity-50 语义与高度动画，内层承接进退场淡入淡出，不互相覆盖。
  return (
    <motion.li
      aria-busy={pending || undefined}
      initial={canAnimate ? (reduced ? { opacity: 0 } : { height: 0 }) : false}
      animate={canAnimate ? (reduced ? { opacity: 1 } : { height: 'auto' }) : undefined}
      exit={canAnimate ? (reduced ? { opacity: 0, transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } }
        : { height: 0, transition: { duration: MOTION_DURATION.slow, ease: MOTION_EASE.inOut } }) : undefined}
      transition={{ duration: MOTION_DURATION.slow, ease: MOTION_EASE.inOut }}
      className={`group/row overflow-hidden transition-[opacity,background-color] duration-150 hover:bg-secondary/40 ${saved ? 'bg-primary/5' : ''} ${enabled ? '' : 'opacity-50 hover:opacity-80'}`}
    >
      {/* 整行可点进入编辑；键盘与读屏走名称按钮。 */}
      <motion.div
        initial={canAnimate ? (reduced ? { opacity: 0 } : { opacity: 0, y: -4 }) : false}
        animate={canAnimate ? { opacity: 1, y: 0 } : undefined}
        exit={canAnimate ? { opacity: 0, transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } } : undefined}
        transition={{ duration: MOTION_DURATION.base, ease: MOTION_EASE.out }}
        onClick={onEdit}
        className={cn(PROVIDER_GRID, 'cursor-pointer gap-y-2 px-4 py-3 text-xs')}
      >
        <div className="flex min-w-0 items-center gap-3">
          <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-md bg-secondary/50 font-medium transition-colors duration-150 group-hover/row:bg-secondary/80">
            <ProviderBrandIcon size="md" provider={row} />
          </span>
          <Button variant="bare" type="button" aria-label={`编辑 ${keyName(row)}`} onClick={event => { event.stopPropagation(); onEdit(); }}
            className="min-w-0 flex-1 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
            <span className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-foreground">
              <span className="truncate">{title}</span>
              <AnimatePresence>
                {saved && (
                  <motion.span
                    key="saved"
                    initial={motionAvailable() ? (reduced ? { opacity: 0 } : { opacity: 0, scale: 0.5 }) : false}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.75 }}
                    transition={reduced
                      ? { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle }
                      : { ...MOTION_SPRING.pop, opacity: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } }}
                    className="inline-flex shrink-0 items-center"
                  >
                    <CheckIcon size="sm" role="img" aria-label="已保存" className="text-[color:var(--status-done)]" />
                  </motion.span>
                )}
              </AnimatePresence>
            </span>
            <span className="mt-0.5 block truncate text-xs text-muted-foreground">
              {[providerChannel(row), host].filter(Boolean).join(' · ')}
            </span>
          </Button>
        </div>
        <Hint label={capabilityHint}>
          <span aria-label={capabilityHint || undefined} className="hidden items-center gap-2 sm:flex">
            {CAPABILITIES.map(({ modality, Icon }) => (
              <Icon key={modality} size="sm" aria-hidden
                className={cn('size-3.5', counts[modality] > 0 ? 'text-foreground' : 'text-muted-foreground/40')} />
            ))}
          </span>
        </Hint>
        {/* 小于 sm：状态与最近使用折到第二行；sm 起拆成各自的列。 */}
        <div className="order-last col-span-full flex items-center justify-between gap-3 pl-11 sm:contents">
          <div className="min-w-0">{statusCell}</div>
          <div className="hidden justify-end tabular-nums sm:flex">{balanceCell}</div>
          <Hint label={lastUsed?.toLocaleString('zh-CN')}>
            <span className="whitespace-nowrap text-right tabular-nums text-muted-foreground">{formatLastUsed(row.last_used_at)}</span>
          </Hint>
        </div>
        <span ref={switchWrapRef} className="inline-flex justify-center" onClick={event => event.stopPropagation()}>
          <Switch size="sm" checked={enabled} aria-label={`启用 ${keyName(row)}`} onCheckedChange={onToggle} />
        </span>
        <span aria-hidden className="flex justify-end rounded-md p-1 text-muted-foreground transition-colors duration-150 group-hover/row:text-foreground">
          <ChevronRightIcon size="sm" className="transition-transform duration-150 motion-safe:group-hover/row:translate-x-0.5" />
        </span>
      </motion.div>
    </motion.li>
  );
}

/** 表头：开关与箭头两列无表头。 */
export function ProviderTableHeader() {
  return (
    <div aria-hidden className={cn(PROVIDER_GRID, 'hidden border-b border-border px-4 py-2 text-xs text-muted-foreground sm:grid')}>
      <span>供应商</span>
      <span>能力</span>
      <span>状态</span>
      <span className="text-right">额度</span>
      <span className="text-right">最近使用</span>
      <span />
      <span />
    </div>
  );
}
