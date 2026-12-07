import { useCallback, useEffect, useRef, useState } from 'react';

export interface QueuedAgentMessage<T> {
  id: string;
  preview: string;
  payload: T;
  createdAt: number;
}

export interface EditingQueuedMessage<T> {
  item: QueuedAgentMessage<T>;
  index: number;
}

/**
 * 运行期消息队列：Agent 正在回复时允许继续发消息排队，支持取出编辑（取消编辑自动回原位）、删除，
 * 并在上一轮回到 idle 后按序自动消费。切会话/切项目（scopeKey 变化）时重置队列避免串发。
 *
 * 使用 ref 与 state 同步，确保 React 18 批量更新下 pullToEdit / shift 同步返回准确条目。
 */
export function useAgentMessageQueue<T>(scopeKey: string) {
  const [items, setItems] = useState<QueuedAgentMessage<T>[]>([]);
  const [editing, setEditing] = useState<EditingQueuedMessage<T> | null>(null);
  const itemsRef = useRef<QueuedAgentMessage<T>[]>([]);
  const editingRef = useRef<EditingQueuedMessage<T> | null>(null);
  const prevScope = useRef(scopeKey);

  const commitItems = useCallback((next: QueuedAgentMessage<T>[]) => {
    itemsRef.current = next;
    setItems(next);
  }, []);

  const commitEditing = useCallback((next: EditingQueuedMessage<T> | null) => {
    editingRef.current = next;
    setEditing(next);
  }, []);

  useEffect(() => {
    if (prevScope.current !== scopeKey) {
      prevScope.current = scopeKey;
      commitItems([]);
      commitEditing(null);
    }
  }, [scopeKey, commitItems, commitEditing]);

  const enqueue = useCallback((payload: T, preview: string) => {
    const activeEdit = editingRef.current;
    const entry: QueuedAgentMessage<T> = {
      id: activeEdit?.item.id ?? `q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      preview: preview.trim().replace(/\s+/g, ' ').slice(0, 120),
      payload,
      createdAt: activeEdit?.item.createdAt ?? Date.now(),
    };
    const next = [...itemsRef.current];
    if (activeEdit) {
      const clamped = Math.max(0, Math.min(activeEdit.index, next.length));
      next.splice(clamped, 0, entry);
      commitEditing(null);
      commitItems(next);
      return entry;
    }
    next.push(entry);
    commitItems(next);
    return entry;
  }, [commitItems, commitEditing]);

  const pullToEdit = useCallback((id: string): QueuedAgentMessage<T> | null => {
    const current = itemsRef.current;
    const idx = current.findIndex(item => item.id === id);
    if (idx < 0) return null;
    const target = current[idx];
    const next = [...current.slice(0, idx), ...current.slice(idx + 1)];
    const prevEdit = editingRef.current;
    if (prevEdit) {
      const restoreAt = Math.max(0, Math.min(prevEdit.index, next.length));
      next.splice(restoreAt, 0, prevEdit.item);
    }
    commitItems(next);
    commitEditing({ item: target, index: idx });
    return target;
  }, [commitItems, commitEditing]);

  const cancelEdit = useCallback(() => {
    const activeEdit = editingRef.current;
    if (!activeEdit) return;
    commitEditing(null);
    const current = itemsRef.current;
    if (current.some(existing => existing.id === activeEdit.item.id)) return;
    const next = [...current];
    next.splice(Math.max(0, Math.min(activeEdit.index, next.length)), 0, activeEdit.item);
    commitItems(next);
  }, [commitItems, commitEditing]);

  const clearEdit = useCallback(() => {
    commitEditing(null);
  }, [commitEditing]);

  const remove = useCallback((id: string) => {
    commitItems(itemsRef.current.filter(item => item.id !== id));
  }, [commitItems]);

  const shift = useCallback((): QueuedAgentMessage<T> | null => {
    const current = itemsRef.current;
    if (current.length === 0) return null;
    const [first, ...rest] = current;
    commitItems(rest);
    return first;
  }, [commitItems]);

  const restoreFront = useCallback((item: QueuedAgentMessage<T>) => {
    const current = itemsRef.current;
    if (current.some(existing => existing.id === item.id)) return;
    commitItems([item, ...current]);
  }, [commitItems]);

  return {
    items,
    editing,
    enqueue,
    pullToEdit,
    cancelEdit,
    clearEdit,
    remove,
    shift,
    restoreFront,
  };
}
