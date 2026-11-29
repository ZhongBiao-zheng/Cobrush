import { useCallback, useEffect, useRef, useState } from 'react';
import { getCanvasLocks, updateCanvasLocks, type CanvasLockState } from '@/api/canvas';
import { errorText } from '@/lib/errorText';
import { notify } from '@/lib/notify';
import type { CanvasNode } from '@/schema/canvas';
import { canvasEffectiveLockedIds } from './canvasLock';
import { canEditCanvasDocument } from './useCanvasArrangeShortcuts';

const NO_LOCKS: ReadonlySet<string> = new Set();

/** 本机画布的直接锁定（locks.json）：打开画布时与文档并行读取（由调用方发起），SSE 通知或重连后重读。
 *  锁定 / 解锁直接写服务端，不进文档撤销栈。 */
export function useCanvasLocks(projectId: string, persist: () => Promise<boolean>) {
  const [directIds, setDirectIds] = useState<ReadonlySet<string>>(NO_LOCKS);
  // 同步可读的一份：commit / 撤销 / 守卫在回调里按它算有效锁，不等下一次渲染。
  const directRef = useRef<ReadonlySet<string>>(NO_LOCKS);
  const epoch = useRef(0);
  /** 最新一次读写：被它取代的旧请求不自报成功，而是等它实际采用的结果。 */
  const latest = useRef<{ id: number; done: Promise<boolean> } | null>(null);
  const persistRef = useRef(persist);
  persistRef.current = persist;

  const accept = useCallback((state: CanvasLockState | undefined) => {
    const next = new Set(state?.node_ids ?? []);
    const current = directRef.current;
    if (next.size === current.size && [...next].every(id => current.has(id))) return;
    directRef.current = next;
    setDirectIds(next);
  }, []);

  /** 登记一次读写；它的结果只在仍是最新一次时算数，被取代时改等最新那次。 */
  const track = useCallback((request: () => Promise<CanvasLockState>): Promise<boolean> => {
    const id = ++epoch.current;
    const settle = (adopted: boolean): Promise<boolean> | boolean => {
      if (epoch.current === id) return adopted;
      return latest.current && latest.current.id !== id ? latest.current.done : false;
    };
    const done = Promise.resolve()
      .then(request)
      .then(state => {
        if (epoch.current === id) accept(state);
        return settle(true);
      }, () => settle(false));
    latest.current = { id, done };
    return done;
  }, [accept]);

  /** 重读锁定：实际采用了一份最新的锁返回 true，读取失败返回 false，调用方据此决定能否继续。 */
  const refresh = useCallback(
    (): Promise<boolean> => track(() => getCanvasLocks(projectId)),
    [projectId, track],
  );

  // 换画布先清空；首读由打开画布的加载流程发起（与文档并行），好让首载归一化按锁来。
  useEffect(() => {
    directRef.current = NO_LOCKS;
    setDirectIds(NO_LOCKS);
    latest.current = null;
  }, [projectId]);

  /** 写入锁定；锁定前先把本页没落盘的编辑存掉（服务端按已保存的位置锁）。 */
  const write = useCallback(async function writeLocks(
    action: 'lock' | 'unlock',
    ids: readonly string[],
    announce = true,
  ): Promise<boolean> {
    if (!ids.length || !canEditCanvasDocument()) return false;
    if (action === 'lock' && !await persistRef.current()) return false;
    let failure: unknown = null;
    const written = await track(() => updateCanvasLocks(projectId, action, ids).catch(error => {
      failure = error;
      throw error;
    }));
    if (failure) {
      notify.error(errorText(failure));
      return false;
    }
    if (!written) return false;
    if (announce && action === 'lock') {
      notify.undo(`已锁定 ${ids.length} 个节点`, () => void writeLocks('unlock', ids, false));
    } else if (announce) {
      notify.info(`已解锁 ${ids.length} 个节点`);
    }
    return true;
  }, [projectId, track]);

  const effectiveIn = useCallback(
    (nodes: readonly CanvasNode[]) => canvasEffectiveLockedIds(nodes, directRef.current),
    [],
  );

  return { directIds, directRef, refresh, write, effectiveIn };
}
