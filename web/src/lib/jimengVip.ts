import { useEffect, useSyncExternalStore } from 'react';

import { cliStatus } from '@/api/jimengCli';
import { jimengCaps } from '@/lib/jimengModelCaps';

/** 需要即梦会员的选项（分辨率）在非会员时置灰的提示。会员状态未知时不置灰，提交前由服务端兜底拦截。 */
export const VIP_ONLY_HINT = '需要即梦会员';

// 会员状态：null = 未知（没登录、还没查到或查询失败）。服务端状态接口本身缓存 5 分钟。
let vip: boolean | null = null;
let loading = false;
let checkedAt = 0;
const RECHECK_MS = 5 * 60_000;
const listeners = new Set<() => void>();

function set(next: boolean | null) {
  if (next === vip) return;
  vip = next;
  listeners.forEach(listener => listener());
}

function check() {
  if (loading || Date.now() - checkedAt < RECHECK_MS) return;
  loading = true;
  checkedAt = Date.now();
  cliStatus()
    .then(status => set(status.logged_in && typeof status.account?.is_vip === 'boolean' ? status.account.is_vip : null))
    .catch(() => set(null))
    .finally(() => { loading = false; });
}

/** 设置页刷新状态后同步一份，选择器不用再查一次。 */
export function rememberJimengVip(next: boolean | null | undefined) {
  checkedAt = Date.now();
  set(typeof next === 'boolean' ? next : null);
}

/** 选项里有会员限制时才去查会员状态（非即梦模型不发请求）。 */
export function useJimengVip(relevant: boolean): boolean | null {
  const current = useSyncExternalStore(
    listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => vip,
  );
  useEffect(() => { if (relevant) check(); }, [relevant]);
  return relevant ? current : null;
}

/** 非会员（明确为 false）且该值在会员清单里才锁定。 */
export function vipLocked(isVip: boolean | null, vipValues: readonly string[] | undefined, value: string) {
  return isVip === false && Boolean(vipValues?.includes(value));
}

/** 模型本身对非会员不可用：目录里它的每一档分辨率都需要会员（model ls 的 vipResolutions）。 */
export function jimengModelVipOnly(isVip: boolean | null, kind: string, modelId: string) {
  if (isVip !== false || (kind !== 'image' && kind !== 'video')) return false;
  const spec = jimengCaps(kind, modelId);
  return Boolean(spec?.vip_resolutions?.length) && spec!.resolutions.every(value => spec!.vip_resolutions!.includes(value));
}

/** 锁定值的替代：第一个不需要会员的值。 */
export function firstUnlocked(isVip: boolean | null, values: readonly string[], vipValues: readonly string[] | undefined) {
  return values.find(value => !vipLocked(isVip, vipValues, value));
}

/**
 * 工具栏层面的兜底：选了即梦模型就查会员状态；非会员停在会员档（含默认 2K）时换到第一个可用档，
 * 底栏摘要、面板选中项与提交值保持一致。apply 每次渲染可换引用，换档后 current 变化，effect 不会再触发。
 */
export function useVipResolutionFallback(vipValues: readonly string[] | undefined, values: readonly string[],
  current: string | null | undefined, apply: (value: string) => void) {
  const isVip = useJimengVip(Boolean(vipValues?.length));
  const next = current && vipLocked(isVip, vipValues, current) ? firstUnlocked(isVip, values, vipValues) : undefined;
  useEffect(() => { if (next) apply(next); }, [next, apply]);
}

/** 测试用：重置模块状态。 */
export function resetJimengVipForTest() {
  vip = null;
  loading = false;
  checkedAt = 0;
  listeners.clear();
}
