import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'wouter';
import { AnimatePresence, motion } from 'motion/react';
import { CloseIcon, LoadingIcon, RetryIcon } from '@/components/ui/icons';
import { applyUpdate, cancelUpdate, checkUpdate, fetchUpdateNotes, fetchUpdateResult, fetchUpdateState, probeUpdateInstance, readPendingUpdate, savePendingUpdate, updateRecoveryExpired, updateNavigation, type PendingUpdate, type UpdateNoteEntry, type UpdateNotes, type UpdateState } from '@/api/update';
import { ApiError } from '@/api/http';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Hint } from '@/components/ui/tooltip';
import { useRetained } from '@/components/ui/retained';
import { useScrollFade } from '@/components/ui/scroll-fade';
import { SwapLabel } from '@/components/ui/swap-label';
import { CHANGE_KIND_LABEL, CURRENT_VERSION, type ChangeKind } from '@/lib/changelog';
import { ChangelogRow, GitHubRow } from '@/components/Changelog';
import { MOTION_DURATION, MOTION_EASE, motionAvailable } from '@/lib/motion';

const reason = (error: unknown) => error instanceof ApiError ? error.reason ?? error.message : error instanceof Error ? error.message : '更新失败，请重试';
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const STALE_RATE_SECONDS = 3.5;

/** 仅补丁号递增（x.y.Z）：点「立即重启」直接切版，不弹多余确认框；跨功能版先展示更新内容。 */
export function isPatchUpdate(current?: string | null, target?: string | null): boolean {
  if (!current || !target) return false;
  const from = SEMVER_RE.exec(current);
  const to = SEMVER_RE.exec(target);
  if (!from || !to) return false;
  return from[1] === to[1] && from[2] === to[2] && Number(to[3]) > Number(from[3]);
}

export function formatDownloadRate(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '0 KB/s';
  if (bytesPerSecond >= 1024 * 1024) return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
  return `${Math.max(1, Math.round(bytesPerSecond / 1024))} KB/s`;
}

export type UpdateActivity =
  | { stage: 'preparing'; version: string }
  | { stage: 'downloading'; version: string; percent: number | null; rateLabel: string | null; remaining: string | null }
  | { stage: 'verifying'; version: string };

/** 后台预下载阶段：准备下载 → 下载中（滑动窗口速度）→ 校验中… */
export function updateActivity(state: UpdateState | null, nowSeconds = Date.now() / 1000): UpdateActivity | null {
  if (!state?.to || state.to === state.ready) return null;
  if (state.status === 'preparing') return { stage: 'preparing', version: state.to };
  if (state.status === 'verifying') return { stage: 'verifying', version: state.to };
  if (state.status !== 'downloading') return null;
  const { bytes = 0, total = 0, rate = 0, checked_at: checkedAt } = state;
  const percent = total > 0 ? Math.min(99, Math.floor((bytes / total) * 100)) : null;
  const stalled = typeof checkedAt === 'number' && nowSeconds - checkedAt > STALE_RATE_SECONDS;
  const effectiveRate = stalled ? 0 : rate;
  const rateLabel = effectiveRate > 0 ? formatDownloadRate(effectiveRate) : stalled && bytes > 0 ? '0 KB/s' : null;
  let remaining: string | null = null;
  if (total > bytes && effectiveRate > 0) {
    const minutes = Math.ceil((total - bytes) / effectiveRate / 60);
    remaining = minutes <= 1 ? '剩不到 1 分钟' : minutes < 60 ? `剩约 ${minutes} 分钟` : `剩约 ${Math.round(minutes / 6) / 10} 小时`;
  }
  return { stage: 'downloading', version: state.to, percent, rateLabel, remaining };
}

/** 下载中的进度：百分比与按最近速率估的剩余时间（兼容既有调用）。 */
export function downloadProgress(state: UpdateState | null): { version: string; percent: number | null; rateLabel: string | null; remaining: string | null } | null {
  const activity = updateActivity(state);
  return activity?.stage === 'downloading'
    ? { version: activity.version, percent: activity.percent, rateLabel: activity.rateLabel, remaining: activity.remaining }
    : null;
}
const releaseUrl = (version: string) => `https://github.com/ZhongBiao-zheng/Cobrush-releases/releases/tag/v${encodeURIComponent(version)}`;
const KIND_ORDER: ChangeKind[] = ['feat', 'fix'];

/** 把多版本更新日志按「新增 / 修复」聚合，保留每条对应的版本号（新版在前）。 */
export function aggregateUpdateNotes(entries: readonly UpdateNoteEntry[]): [ChangeKind, { text: string; version: string }[]][] {
  return KIND_ORDER.map(kind => [
    kind,
    entries.flatMap(entry => entry.changes
      .filter(change => change.kind === kind)
      .map(change => ({ text: change.text, version: entry.version }))),
  ] as [ChangeKind, { text: string; version: string }[]]).filter(([, list]) => list.length > 0);
}
interface UpdateContextValue {
  state: UpdateState | null;
  mode: UpdateState['runtime_mode'];
  latest: string | null;
  requestApply: () => void;
  submitting: boolean;
  check: () => Promise<void>;
  checking: boolean;
}
const UpdateContext = createContext<UpdateContextValue | null>(null);

export function UpdateProvider({ children, runtimeMode, latestRelease }: {
  children: ReactNode; runtimeMode: 'source' | 'bundle'; latestRelease: string | null;
}) {
  const [state, setState] = useState<UpdateState | null>(null);
  const [pending, setPending] = useState<PendingUpdate | null>(readPendingUpdate);
  const pendingRef = useRef(pending);
  const activeDownloadRef = useRef(false);
  activeDownloadRef.current = state?.status === 'preparing' || state?.status === 'downloading' || state?.status === 'verifying';
  const [confirm, setConfirm] = useState(false);
  const [notes, setNotes] = useState<UpdateNotes | null>(null);
  const [notesLoading, setNotesLoading] = useState(false);
  const notesFadeRef = useScrollFade<HTMLDivElement>();
  const [submitting, setSubmitting] = useState(false);
  const [checking, setChecking] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const savePending = useCallback((value: PendingUpdate | null) => {
    pendingRef.current = value;
    setPending(value);
    savePendingUpdate(value);
  }, []);
  const finish = useCallback((message?: string) => {
    savePending(null);
    if (message) setMessage(message);
  }, [savePending]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const operation = pendingRef.current;
      let reachable = false;
      if (operation && updateRecoveryExpired(operation)) {
        finish('Cobrush 没有自动恢复，请重新打开 Cobrush');
      } else {
        try {
          if (operation) {
            const instance = await probeUpdateInstance();
            reachable = true;
            if (!active) return;
            if (instance !== operation.instance) {
              savePending({ ...operation, instance, restartAt: operation.restartAt ?? Date.now() });
              updateNavigation.reload();
              return;
            }
            const result = await fetchUpdateResult(operation.id);
            if (!active) return;
            if (result?.update_id === operation.id && ['succeeded', 'failed', 'cancelled'].includes(result.status)) {
              finish(result.status === 'failed' ? result.reason || '更新失败，已恢复旧版本' : undefined);
            }
          }
          const next = await fetchUpdateState();
          if (!active) return;
          if (next && ['source', 'bundle', 'legacy_bundle'].includes(next.runtime_mode) && typeof next.current === 'string') {
            setState(next);
            const current = pendingRef.current;
            if (current && next.update_id === current.id && next.phase === 'restarting' && !current.restartAt) {
              savePending({ ...current, restartAt: next.restart_started_at ? next.restart_started_at * 1000 : Date.now() });
            } else if (current && next.update_id === current.id && next.phase === 'waiting' && current.restartAt !== null) {
              // A failed identity probe can be transient while the coordinator still drains jobs.
              savePending({ ...current, restartAt: null });
            }
          }
        } catch {
          // A brief restart may happen between two status polls. Start the recovery budget
          // on the first unreachable probe, not when the user begins waiting for jobs.
          const current = pendingRef.current;
          if (active && current && !reachable && !current.restartAt) savePending({ ...current, restartAt: Date.now() });
        }
      }
      if (active) timer = setTimeout(() => void poll(), pendingRef.current ? 2000 : activeDownloadRef.current ? 1000 : 10_000);
    };
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [finish, savePending, pending?.id]);

  useEffect(() => {
    const ready = state?.ready;
    if (!confirm || !ready) return;
    let active = true;
    setNotesLoading(true);
    void fetchUpdateNotes(ready)
      .then(result => { if (active) setNotes(result); })
      .catch(() => { if (active) setNotes(null); })
      .finally(() => { if (active) setNotesLoading(false); });
    return () => { active = false; };
  }, [confirm, state?.ready]);

  async function apply() {
    if (submitting || !state?.ready) return;
    setSubmitting(true);
    try {
      const instance = await probeUpdateInstance();
      const result = await applyUpdate(state.ready);
      savePending({ id: result.update_id, instance, to: result.to ?? state.ready, restartAt: null, service: state.service_mode });
      setState({ ...state, phase: 'waiting', update_id: result.update_id, maintenance: true });
      setConfirm(false);
    } catch (error) { setConfirm(false); setMessage(reason(error)); }
    finally { setSubmitting(false); }
  }
  function requestApply() {
    if (submitting || !state?.ready) return;
    // 补丁版（仅修复/小优化）由用户主动点「立即重启」时直接切版，不再多弹一层确认框；
    // 功能版 / 跨功能版先展示更新日志，确认后再切版。
    if (isPatchUpdate(state.current, state.ready)) {
      void apply();
      return;
    }
    setConfirm(true);
  }
  async function cancel() {
    try { await cancelUpdate(); finish(); setState(current => current ? { ...current, phase: 'idle', maintenance: false } : current); }
    catch (error) { setMessage(reason(error)); }
  }
  async function check() {
    setChecking(true);
    try { setState(await checkUpdate()); }
    catch (error) { setMessage(reason(error)); }
    finally { setChecking(false); }
  }
  const mode = state?.runtime_mode ?? (runtimeMode === 'bundle' ? 'legacy_bundle' : 'source');
  // 结果到达后弹窗还在退场动画里：沿用最后一次的事务，否则会闪出「等待 0 个任务 / 更新到 … 中」。
  const shownPending = useRef(pending);
  if (pending) shownPending.current = pending;
  const shown = pending ?? shownPending.current;
  const restarting = Boolean(shown?.restartAt);
  const shownMessage = useRetained(message);
  const shownReady = useRetained(state?.ready ?? null);
  const shownCurrent = useRetained(state?.current ?? null);
  const shownNotes = useRetained(confirm ? notes : null);
  const noteGroups = shownNotes?.available ? aggregateUpdateNotes(shownNotes.entries) : [];
  const multiVersion = (shownNotes?.total_versions ?? 0) > 1;
  const newestShown = shownNotes?.entries[0]?.version;
  const oldestShown = shownNotes?.entries[shownNotes.entries.length - 1]?.version;
  return <UpdateContext.Provider value={{ state, mode, latest: latestRelease, requestApply, submitting, check, checking }}>
    {children}
    <Dialog open={confirm} onOpenChange={value => { if (!submitting) setConfirm(value); }}>
      <DialogContent hideClose className="flex max-h-[82dvh] max-w-xl flex-col gap-0 overflow-hidden p-0">
        <header className="flex shrink-0 flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-border px-6 py-4">
          <DialogTitle className="tabular-nums">更新到 v{shownReady}</DialogTitle>
          {shownCurrent ? (
            <DialogDescription className="text-xs tabular-nums text-muted-foreground">
              自 v{shownCurrent} 以来的更新内容
            </DialogDescription>
          ) : (
            <DialogDescription className="sr-only">确认更新并重启服务</DialogDescription>
          )}
        </header>
        <div ref={notesFadeRef} className="scroll-fade-y stable-scroll flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-6 py-4">
          {shownNotes?.available && noteGroups.length > 0 ? (
            <>
              {multiVersion && newestShown && oldestShown && (
                <p className="text-xs tabular-nums text-muted-foreground">
                  {shownNotes.total_versions > shownNotes.shown_versions
                    ? `${shownNotes.total_versions} 个版本 · 显示最新 ${shownNotes.shown_versions} 个，v${oldestShown} – v${newestShown}`
                    : `${shownNotes.total_versions} 个版本 · v${oldestShown} – v${newestShown}`}
                </p>
              )}
              {noteGroups.map(([kind, list]) => (
                <section key={kind} className="space-y-2.5">
                  <div className="flex items-baseline gap-2">
                    <h3 className={kind === 'feat' ? 'text-xs font-medium text-primary' : 'text-xs font-medium text-foreground'}>
                      {CHANGE_KIND_LABEL[kind]}
                    </h3>
                    <span className="text-xs tabular-nums text-muted-foreground">{list.length}</span>
                  </div>
                  <ul className="flex flex-col gap-2">
                    {list.map((item, idx) => (
                      <li key={`${item.version}-${idx}`} className="flex gap-2.5">
                        <span aria-hidden className="mt-2 size-1 shrink-0 rounded-full bg-muted-foreground/40" />
                        <span className="text-sm text-foreground">
                          {item.text}
                          {multiVersion && <span className="ml-1.5 text-xs tabular-nums text-muted-foreground">v{item.version}</span>}
                        </span>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </>
          ) : notesLoading ? (
            <p role="status" className="py-4 text-xs text-muted-foreground">加载中…</p>
          ) : (
            <div className="space-y-2 py-1">
              <p className="text-sm text-muted-foreground">更新完成后服务会自动重启。</p>
              {shownReady && (
                <a className="inline-block text-sm text-primary hover:underline" href={releaseUrl(shownReady)} target="_blank" rel="noopener noreferrer">
                  在 GitHub 查看更新内容 ↗
                </a>
              )}
            </div>
          )}
        </div>
        <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-6 py-3.5">
          <Button variant="ghost" size="sm" type="button" disabled={submitting} onClick={() => setConfirm(false)}>稍后</Button>
          <Button size="sm" type="button" disabled={submitting} onClick={() => void apply()}>
            <SwapLabel active={submitting} on="更新中…" off="重启以更新" />
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
    {/* 只有真正重启的那几秒挡住界面；等任务完成期间是顶部胶囊，界面照常可看、可整理。 */}
    <Dialog open={Boolean(pending) && restarting}>
      <DialogContent hideClose data-connection-controls onEscapeKeyDown={event => event.preventDefault()} onPointerDownOutside={event => event.preventDefault()}>
        <DialogTitle>重启中…</DialogTitle>
        <DialogDescription>更新到 {shown?.to} 中…</DialogDescription>
      </DialogContent>
    </Dialog>
    {/* 等待胶囊与更新提示条共用一个底部堆叠：两者同时出现（例如取消更新失败）时上下排开，不叠在一起。
        提示条要在连接闸门禁用业务界面时也能关，所以不走 Toaster（它在闸门的 fieldset 里），自己挂到 body 并补进出场。
        进退场与断线胶囊同一套：150ms 带 4px 淡入，150ms 淡出。 */}
    {createPortal(<div className="pointer-events-none fixed inset-x-3 bottom-6 z-50 flex flex-col items-center gap-2 [&>*]:pointer-events-auto">
      <AnimatePresence>
      {pending && !restarting && <motion.div key="update-waiting" data-connection-controls role="status"
        initial={{ opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0, transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } }}
        // 进入重启时直接收起：重启弹窗紧接着出现，两者不同时在屏；用户自己取消时淡出。
        exit={motionAvailable() ? { opacity: 0, transition: { duration: shown?.restartAt ? 0 : MOTION_DURATION.fast, ease: MOTION_EASE.subtle } } : undefined}
        className="flex min-h-9 w-fit max-w-full flex-wrap items-center gap-2.5 rounded-full border border-border bg-popover py-1 pl-3.5 pr-1 text-sm">
        <span aria-hidden className="size-1.5 rounded-full bg-status-running" />
        <span className="tabular-nums">更新到 {shown?.to} · 等待 {state?.waiting ?? 0} 个任务</span>
        {Boolean(state?.waiting_counts?.approvals) && <span className="content-swap-in tabular-nums text-muted-foreground">{state?.waiting_counts?.approvals} 个 Agent 操作待确认</span>}
        <Button variant="ghost" size="sm" type="button" data-connection-dismiss className="h-7 rounded-full" onClick={() => void cancel()}>取消更新</Button>
      </motion.div>}
      {message && <motion.div key="update-message" data-connection-controls role="alert"
        initial={{ opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0, transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } }}
        exit={motionAvailable() ? { opacity: 0, transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } } : undefined}
        className="flex w-fit max-w-lg items-center gap-3 rounded-lg border border-border bg-popover px-4 py-3 text-sm">
        <span>{shownMessage}</span><Button variant="bare" type="button" data-connection-dismiss aria-label="关闭更新提示" className="rounded-sm p-1 text-muted-foreground hover:text-foreground" onClick={() => setMessage(null)}><CloseIcon aria-hidden /></Button>
      </motion.div>}
      </AnimatePresence>
    </div>, document.body)}
  </UpdateContext.Provider>;
}

export function UpdateButton({ mobile = false, variant = 'header', expanded = false }: {
  mobile?: boolean;
  variant?: 'header' | 'rail';
  expanded?: boolean;
}) {
  const update = useContext(UpdateContext);
  if (!update) return null;
  const { state, mode, latest, submitting } = update;
  if (variant === 'rail') {
    const labelClass = expanded
      ? 'min-w-0 truncate text-left opacity-100 transition-opacity duration-150'
      : 'pointer-events-none w-0 overflow-hidden opacity-0 transition-opacity duration-150';
    if (mode === 'bundle') {
      if (state?.ready) {
        const patch = isPatchUpdate(state.current, state.ready);
        const hint = patch ? `立即重启更新到 ${state.ready}` : `查看 ${state.ready} 更新内容并重启`;
        return (
          <Hint label={expanded ? '' : hint} side="right">
            <Button
              variant="ghost"
              type="button"
              disabled={submitting}
              aria-label="立即重启"
              onClick={update.requestApply}
              className="content-swap-in relative flex h-10 w-full items-center justify-start gap-0 rounded-md border-0 p-0 text-xs font-medium text-primary hover:border-transparent hover:bg-primary/15 hover:text-primary hover:backdrop-blur-none disabled:opacity-50"
            >
              <span className="relative flex size-10 shrink-0 items-center justify-center">
                <RetryIcon size="md" aria-hidden />
                <span aria-hidden className="absolute right-2 top-2 size-1.5 rounded-full bg-primary" />
              </span>
              <span className={labelClass}>立即重启</span>
            </Button>
          </Hint>
        );
      }
      const activity = updateActivity(state);
      if (!activity) return null;
      if (activity.stage === 'preparing' || activity.stage === 'verifying') {
        const isPrep = activity.stage === 'preparing';
        const hint = isPrep ? `准备下载 ${activity.version}` : `校验 ${activity.version}`;
        const text = isPrep ? '准备下载' : '校验中…';
        return (
          <Hint label={expanded ? '' : hint} side="right">
            <Link
              href="/settings/preferences#updates"
              role="status"
              aria-label={text}
              className="content-swap-in relative flex h-10 w-full items-center rounded-md text-xs tabular-nums text-muted-foreground hover:bg-secondary/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              <span className="flex size-10 shrink-0 items-center justify-center">
                <LoadingIcon size="md" className="animate-spin" aria-hidden />
              </span>
              <span className={labelClass}>{text}</span>
            </Link>
          </Hint>
        );
      }
      const hint = [`下载 ${activity.version}`, activity.percent !== null && `${activity.percent}%`, activity.remaining].filter(Boolean).join(' · ');
      return (
        <Hint label={expanded ? '' : hint} side="right">
          <Link
            href="/settings/preferences#updates"
            role="status"
            aria-label={hint}
            className="content-swap-in relative flex h-10 w-full items-center overflow-hidden rounded-md text-xs tabular-nums text-muted-foreground hover:bg-secondary/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            {activity.percent !== null && (
              <span aria-hidden className="pointer-events-none absolute inset-y-0 left-0 bg-primary/10 transition-[width] duration-300" style={{ width: `${activity.percent}%` }} />
            )}
            <span className="relative flex size-10 shrink-0 items-center justify-center">
              <LoadingIcon size="md" className="animate-spin" aria-hidden />
              <span aria-hidden className="absolute right-2 top-2 size-1.5 rounded-full bg-status-running" />
            </span>
            <span className={labelClass}>
              下载中{activity.rateLabel ? ` · ${activity.rateLabel}` : ''}
            </span>
          </Link>
        </Hint>
      );
    }
    if (!latest) return null;
    const text = mode === 'source' ? `新版本 ${latest}` : `有新版本 ${latest}`;
    const hint = mode === 'source' ? '源码版已停止更新，请下载安装包' : text;
    return (
      <Hint label={expanded ? '' : hint} side="right">
        <a
          href={releaseUrl(latest)}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={text}
          className="relative flex h-10 w-full items-center rounded-md text-xs text-primary hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          <span className="relative flex size-10 shrink-0 items-center justify-center">
            <RetryIcon size="md" aria-hidden />
            <span aria-hidden className="absolute right-2 top-2 size-1.5 rounded-full bg-primary" />
          </span>
          <span className={labelClass}>{text}</span>
        </a>
      </Hint>
    );
  }
  if (mode === 'bundle') {
    if (mobile) return null;
    if (state?.ready) {
      const patch = isPatchUpdate(state.current, state.ready);
      const hint = patch ? `立即重启更新到 ${state.ready}` : `查看 ${state.ready} 更新内容并重启`;
      return <Hint label={hint}><Button variant="bare" type="button" disabled={submitting} onClick={update.requestApply}
        className="content-swap-in inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-primary/45 bg-primary/15 px-3 text-xs font-medium text-primary hover:bg-primary/25 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
        <RetryIcon size="sm" aria-hidden />立即重启</Button></Hint>;
    }
    const activity = updateActivity(state);
    if (!activity) return null;
    if (activity.stage === 'preparing') {
      return <Hint label={`准备下载 ${activity.version}`}>
        <Link href="/settings/preferences#updates" role="status"
          className="content-swap-in inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-border bg-glass px-3 text-xs tabular-nums text-muted-foreground backdrop-blur-glass hover:bg-secondary/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
          <LoadingIcon size="sm" className="animate-spin" aria-hidden />准备下载</Link></Hint>;
    }
    if (activity.stage === 'verifying') {
      return <Hint label={`校验 ${activity.version}`}>
        <Link href="/settings/preferences#updates" role="status"
          className="content-swap-in inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-border bg-glass px-3 text-xs tabular-nums text-muted-foreground backdrop-blur-glass hover:bg-secondary/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
          <LoadingIcon size="sm" className="animate-spin" aria-hidden />校验中…</Link></Hint>;
    }
    const hint = [`下载 ${activity.version}`, activity.percent !== null && `${activity.percent}%`, activity.remaining].filter(Boolean).join(' · ');
    return <Hint label={hint}>
      <Link href="/settings/preferences#updates" role="status"
        className="content-swap-in relative inline-flex h-9 shrink-0 items-center overflow-hidden rounded-full border border-border bg-glass px-3 text-xs tabular-nums text-muted-foreground backdrop-blur-glass hover:bg-secondary/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
        {activity.percent !== null && <span aria-hidden className="pointer-events-none absolute inset-y-0 left-0 bg-primary/10 transition-[width] duration-300" style={{ width: `${activity.percent}%` }} />}
        <span className="relative inline-flex items-center gap-1.5">
          <span aria-hidden className="size-1.5 rounded-full bg-status-running" />
          <span>下载中</span>
          {activity.rateLabel && <span className="min-w-14 text-right text-foreground">{activity.rateLabel}</span>}
        </span>
      </Link></Hint>;
  }
  if (!latest) return null;
  const wrapper = mobile ? 'flex justify-end px-3 pb-2 sm:hidden' : 'hidden sm:contents';
  // 源码版：源码安装已退役（ADR-0053），链到新版本的发布页，从那里下载安装包。
  if (mode === 'source') return <span className={wrapper}><Hint label="源码版已停止更新，请下载安装包"><a href={releaseUrl(latest)} target="_blank" rel="noopener noreferrer"
    className="shrink-0 rounded-full px-3 py-2 text-xs text-primary hover:bg-secondary/60">新版本 {latest}</a></Hint></span>;
  return <span className={wrapper}><a href={releaseUrl(latest)} target="_blank" rel="noopener noreferrer" className="shrink-0 rounded-full px-3 py-2 text-xs text-primary hover:bg-secondary/60">有新版本 {latest}</a></span>;
}

/** 设置 → 通用 → 关于：版本与更新、更新日志、项目仓库。非安装包运行时只显示版本号，不给更新按钮。 */
export function AboutSection() {
  const update = useContext(UpdateContext);
  // 顶栏下载胶囊链到 #updates：这一节挂上时滚到它（站内导航不会自己跳锚点）。
  const reveal = useCallback((node: HTMLElement | null) => {
    if (node && window.location.hash === '#updates') node.scrollIntoView({ block: 'start' });
  }, []);
  const bundle = update?.mode === 'bundle' ? update : null;
  const state = bundle?.state;
  const checking = bundle?.checking ?? false;
  const status = state?.status;
  const activity = updateActivity(state ?? null);
  const busy = status === 'checking' || status === 'preparing' || status === 'downloading' || status === 'verifying';
  const activityLabel = activity?.stage === 'preparing' ? `准备下载 ${activity.version}`
    : activity?.stage === 'verifying' ? `校验 ${activity.version} 中…`
      : activity?.stage === 'downloading' ? [`下载中 ${activity.version}`, activity.rateLabel, activity.percent !== null && `${activity.percent}%`, activity.remaining].filter(Boolean).join(' · ')
        : null;
  // 只追最新版：已就绪的就是最新版，有它时不会同时在下载别的版本。
  const ready = state?.ready;
  const label = ready ? `${ready} 已就绪`
    : activityLabel || (status === 'checking' || checking ? '检查中…' : state?.reason || '已是最新版本');
  return <section ref={reveal} id="updates" aria-labelledby="about-title" className="scroll-mt-6 space-y-2">
    <h2 id="about-title" className="px-1 text-xs font-normal text-muted-foreground">关于</h2>
    <div className="divide-y divide-border rounded-xl border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-3 px-4.5 py-3.5">
        <div className="space-y-1">
          <p className="text-sm">版本</p>
          {bundle && <p className={`text-xs tabular-nums ${!ready && !activity && (status === 'blocked' || status === 'error') ? 'text-destructive' : 'text-muted-foreground'}`}>{label}</p>}
        </div>
        <div className="flex items-center gap-3">
          <span className="font-mono text-sm tabular-nums text-muted-foreground">{state?.current ?? CURRENT_VERSION}</span>
          {bundle && (ready
            ? <Button size="sm" disabled={state?.maintenance || bundle.submitting} onClick={bundle.requestApply}>立即重启</Button>
            : <Button variant="outline" size="sm" disabled={checking || busy || state?.maintenance} onClick={() => void bundle.check()}>检查</Button>)}
        </div>
      </div>
      <ChangelogRow />
      <GitHubRow />
    </div>
  </section>;
}
