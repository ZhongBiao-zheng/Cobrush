import { useCallback, useMemo, useRef, useState } from 'react';

import type { Job } from '@/schema/jobs';

import type { CanvasSubmission } from './canvasTaskTray';

/** 一次计费提交从点击起的凭据：覆盖排队、保存、发送、回执四个阶段。
 *  stopped 是用户的停止意图：发送前看到就不发，回执到了看到就立刻停掉刚建的 run。 */
export interface CanvasSubmissionTicket {
  readonly id: number;
  readonly nodeId: string;
  stopped: boolean;
}

interface Entry {
  ticket: CanvasSubmissionTicket;
  phase: CanvasSubmission['phase'];
}

/** 画布上还没拿到 run 的提交：托盘据此显示「排队中 / 提交中」并能逐项停止。每项独立，不共用一个在途标记。 */
export function useCanvasSubmissionTickets(cancelRun: (runId: string) => Promise<void>) {
  const entries = useRef(new Map<number, Entry>());
  const serial = useRef(0);
  const stops = useRef(0);
  const [submissions, setSubmissions] = useState<readonly CanvasSubmission[]>([]);
  // 停了的排队项不会再发，直接从清单里拿掉；停了的在途项留着显示「停止中…」，等回执交接或作罢。
  const publish = useCallback(() => setSubmissions([...entries.current.values()]
    .filter(entry => !(entry.phase === 'queued' && entry.ticket.stopped))
    .map(({ ticket, phase }) => ({ id: ticket.id, nodeId: ticket.nodeId, phase, stopped: ticket.stopped }))), []);
  const latestCancel = useRef(cancelRun);
  latestCancel.current = cancelRun;

  const open = useCallback((nodeId: string, phase: CanvasSubmission['phase']) => {
    const ticket: CanvasSubmissionTicket = { id: ++serial.current, nodeId, stopped: false };
    entries.current.set(ticket.id, { ticket, phase });
    publish();
    return ticket;
  }, [publish]);

  const send = useCallback((ticket: CanvasSubmissionTicket) => {
    const entry = entries.current.get(ticket.id);
    if (!entry || entry.phase === 'sending') return;
    entry.phase = 'sending';
    publish();
  }, [publish]);

  const close = useCallback((ticket: CanvasSubmissionTicket) => {
    if (entries.current.delete(ticket.id)) publish();
  }, [publish]);

  const stop = useCallback((id: number) => {
    const entry = entries.current.get(id);
    if (!entry || entry.ticket.stopped) return;
    entry.ticket.stopped = true;
    publish();
  }, [publish]);

  const stopAll = useCallback(() => {
    stops.current += 1;
    for (const { ticket } of entries.current.values()) ticket.stopped = true;
    publish();
  }, [publish]);

  /** 回执到了：这一项在等回执时被停止过，就停掉刚建的 run。返回是否停了。 */
  const settle = useCallback((ticket: CanvasSubmissionTicket, job: Job) => {
    const runId = job.canvas_run?.run_id;
    if (!ticket.stopped || !runId || (job.status !== 'pending' && job.status !== 'pending_confirm')) return false;
    void latestCancel.current(runId);
    return true;
  }, []);

  /** 「全部停止」点过几次：批量提交的插件在每次提交前比对，点过就整批作罢。 */
  const stopCount = useCallback(() => stops.current, []);

  return useMemo(() => ({ submissions, open, send, close, stop, stopAll, settle, stopCount }),
    [submissions, open, send, close, stop, stopAll, settle, stopCount]);
}
