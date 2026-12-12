/** 详情页模型区的数据：上游列表的内存缓存、启用模型的串行保存。 */
import { useCallback, useRef, useState } from 'react';
import { patchKey, type KeyModel, type ModelInputModality, type ModelModality, type ModelsPreview, type RemoteModel } from '@/api/keys';
import { KEYS_CHANGED_EVENT } from '@/lib/announcements';
import { errorText } from '@/lib/errorText';

export interface CachedPreview { preview: ModelsPreview; includeAll: boolean; at: string }

// 按 alias 缓存在内存里，不落盘（任务书 35）：进详情页没有缓存才拉，之后由「同步模型」刷新。
const previews = new Map<string, CachedPreview>();
export const cachedPreview = (alias: string) => previews.get(alias);
export function rememberPreview(alias: string, preview: ModelsPreview, includeAll = false): CachedPreview {
  const entry = { preview, includeAll, at: new Date().toISOString() };
  previews.set(alias, entry);
  return entry;
}
export const forgetPreview = (alias: string) => { previews.delete(alias); };

/** 上游模型启用时写进 KEY 的样子：protocol 随模型一起存（同 KeyForm）。 */
export function storedFromRemote(remote: RemoteModel, modality: ModelModality): KeyModel {
  return { name: remote.name, id: remote.id, modality, protocol: remote.protocol,
    input_modalities: withTextInput(modality, remote.input_modalities) };
}

export function withTextInput(modality: ModelModality, inputs: ModelInputModality[] | undefined): ModelInputModality[] {
  return modality === 'text' ? Array.from(new Set<ModelInputModality>(['text', ...(inputs ?? [])])) : inputs ?? [];
}

/** key 级 modalities 由模型标注派生；存量契约用 llm 表示文本生成能力（同 KeyForm）。 */
export function derivedModalities(models: readonly KeyModel[]) {
  return Array.from(new Set(models.map(model => (model.modality === 'text' ? 'llm' : model.modality ?? 'image'))));
}

/** 只读标记不写回：服务端算出的 unpriced / price_approximate / agent_unverified 等。 */
function writable(model: KeyModel): KeyModel {
  const { unpriced: _unpriced, price_approximate: _priceApproximate, text_unsupported: _textUnsupported, agent_unverified: _agentUnverified, members: _members, ...rest } = model;
  return rest;
}

/** 开关即时保存（SPEC B3）：乐观更新；请求串行，每次发出时带上最新的整份列表，旧请求的结果不会盖住新的点选。
 *  失败回滚到服务端最后确认的列表，并把错误交给调用方（开关抖动、报错）。 */
export function useModelSaver(alias: string, initial: readonly KeyModel[], onChange: (models: KeyModel[]) => void) {
  const [models, setModels] = useState<KeyModel[]>(() => [...initial]);
  const latest = useRef<KeyModel[]>([...initial]);
  const confirmed = useRef<KeyModel[]>([...initial]);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(0);

  const publish = useCallback((next: KeyModel[]) => {
    latest.current = next;
    setModels(next);
    onChange(next);
  }, [onChange]);

  const commit = useCallback((update: (current: KeyModel[]) => KeyModel[], onFail?: () => void) => {
    publish(update(latest.current));
    setError(null);
    setSaving(count => count + 1);
    chain.current = chain.current.then(async () => {
      const sending = latest.current;
      // 前一个请求已经把这份列表写进去了（连点被合并）：不用再发。
      if (sending === confirmed.current) return;
      try {
        // 接口已删除的行不再写回（同 KeyForm）。
        const rows = sending.filter(model => !model.retired_interface).map(writable);
        await patchKey(alias, { models: rows, modalities: derivedModalities(rows) });
        confirmed.current = sending;
        window.dispatchEvent(new Event(KEYS_CHANGED_EVENT));
      } catch (e) {
        publish(confirmed.current);
        setError(errorText(e));
        onFail?.();
      }
    }).finally(() => setSaving(count => count - 1));
    return chain.current;
  }, [alias, publish]);

  /** 别处改了已存的列表（连接卡片保存、即梦 CLI 拉模型后重读）：没有在途保存时以它为准。 */
  const reset = useCallback((next: KeyModel[]) => {
    // 同一个数组引用 = 就是这里发布出去的那份，不用重置。
    if (next === latest.current || saving > 0) return;
    latest.current = next;
    confirmed.current = next;
    setModels(next);
  }, [saving]);

  return { models, commit, reset, error, saving: saving > 0 };
}
