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
  const persistRef = useRef(persist);
  persistRef.current = persist;

  const accept = useCallback((state: CanvasLockState | undefined) => {
    const next = new Set(state?.node_ids ?? []);
    const current = directRef.current;
    if (next.size === current.size && [...next].every(id => current.has(id))) return;
    directRef.current = next;
    setDirectIds(next);
  }, []);

  /** 重读锁定；读到了（或已被更新的一次写入取代）返回 true，读取失败返回 false，调用方据此决定能否继续。 */
  const refresh = useCallback((): Promise<boolean> => {
    const requested = ++epoch.current;
    return Promise.resolve()
      .then(() => getCanvasLocks(projectId))
      .then(state => {
        if (epoch.current === requested) accept(state);
        return true;
      }, () => false);
  }, [accept, projectId]);

  // 换画布先清空；首读由打开画布的加载流程发起（与文档并行），好让首载归一化按锁来。
  useEffect(() => {
    directRef.current = NO_LOCKS;
    setDirectIds(NO_LOCKS);
  }, [projectId]);

  /** 写入锁定；锁定前先把本页没落盘的编辑存掉（服务端按已保存的位置锁）。 */
  const write = useCallback(async function writeLocks(
    action: 'lock' | 'unlock',
    ids: readonly string[],
    announce = true,
  ): Promise<boolean> {
    if (!ids.length || !canEditCanvasDocument()) return false;
    if (action === 'lock' && !await persistRef.current()) return false;
    const requested = ++epoch.current;
    try {
      const state = await updateCanvasLocks(projectId, action, ids);
      if (epoch.current === requested) accept(state);
    } catch (lockError) {
      notify.error(errorText(lockError));
      return false;
    }
    if (announce && action === 'lock') {
      notify.undo(`已锁定 ${ids.length} 个节点`, () => void writeLocks('unlock', ids, false));
    } else if (announce) {
      notify.info(`已解锁 ${ids.length} 个节点`);
    }
    return true;
  }, [accept, projectId]);

  const effectiveIn = useCallback(
    (nodes: readonly CanvasNode[]) => canvasEffectiveLockedIds(nodes, directRef.current),
    [],
  );

  return { directIds, directRef, refresh, write, effectiveIn };
}
