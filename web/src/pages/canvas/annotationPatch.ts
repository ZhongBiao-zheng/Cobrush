import type { AnnotationElement } from '@/schema/canvas';

/** 访客对一张图标注的增删改：房主在锁内按元素 ID 应用，期间别人加的笔画不会被覆盖。 */
export interface AnnotationPatch { added: AnnotationElement[]; updated: AnnotationElement[]; removed: string[] }

/** 与房主同样的规则：删掉的不留，改过的就地替换（已被别人删掉就不再出现），新加的接在后面（已有同 ID 不重复）。 */
export function applyAnnotationPatch(elements: AnnotationElement[], patch: AnnotationPatch): AnnotationElement[] {
  const removed = new Set(patch.removed);
  const updated = new Map(patch.updated.map(element => [element.id, element]));
  const kept = elements.filter(element => !removed.has(element.id)).map(element => updated.get(element.id) ?? element);
  const present = new Set(kept.map(element => element.id));
  return [...kept, ...patch.added.filter(element => !present.has(element.id) && !removed.has(element.id))];
}

/** 一次编辑前后的差异。 */
export function diffAnnotation(before: AnnotationElement[], next: AnnotationElement[]): AnnotationPatch {
  const previous = new Map(before.map(element => [element.id, JSON.stringify(element)]));
  const ids = new Set(next.map(element => element.id));
  return {
    added: next.filter(element => !previous.has(element.id)),
    updated: next.filter(element => previous.has(element.id) && previous.get(element.id) !== JSON.stringify(element)),
    removed: before.filter(element => !ids.has(element.id)).map(element => element.id),
  };
}

/** 把新一次编辑并进尚未确认的那份：新加后又改的仍算新加，新加后又删的两边都去掉并补一条删除（可能已落盘）。 */
export function composeAnnotationPatch(pending: AnnotationPatch, next: AnnotationPatch): AnnotationPatch {
  const added = new Map(pending.added.map(element => [element.id, element]));
  const updated = new Map(pending.updated.map(element => [element.id, element]));
  const removed = new Set(pending.removed);
  next.added.forEach(element => { removed.delete(element.id); added.set(element.id, element); });
  next.updated.forEach(element => { if (added.has(element.id)) added.set(element.id, element); else updated.set(element.id, element); });
  next.removed.forEach(id => { added.delete(id); updated.delete(id); removed.add(id); });
  return {added: [...added.values()], updated: [...updated.values()], removed: [...removed]};
}

export function isEmptyAnnotationPatch(patch: AnnotationPatch) {
  return !patch.added.length && !patch.updated.length && !patch.removed.length;
}
