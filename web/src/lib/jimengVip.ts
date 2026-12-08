import { useEffect, useSyncExternalStore } from 'react';

import { cliStatus } from '@/api/jimengCli';
import { jimengCaps } from '@/lib/jimengModelCaps';

/** 需要即梦会员的选项（分辨率）在非会员时置灰的提示。会员状态未知时不置灰，提交前由服务端兜底拦截。 */
export const VIP_ONLY_HINT = '需要即梦会员';

// 会员状态：null = 未知（没登录、还没查到或查询失败）。服务端状态接口本身缓存 5 分钟。
type Edition = 'cn' | 'intl';
function accountState() {
  return { vip: null as boolean | null, loading: false, checkedAt: 0, listeners: new Set<() => void>() };
}
const accounts = { cn: accountState(), intl: accountState() };
const RECHECK_MS = 5 * 60_000;

function set(edition: Edition, next: boolean | null) {
  const state = accounts[edition];
  if (next === state.vip) return;
  state.vip = next;
  state.listeners.forEach(listener => listener());
}

function check(edition: Edition) {
  const state = accounts[edition];
  if (state.loading || Date.now() - state.checkedAt < RECHECK_MS) return;
  state.loading = true;
  state.checkedAt = Date.now();
  cliStatus(false, edition)
    .then(status => set(edition, status.logged_in ? status.account?.is_vip ?? null : null))
    .catch(() => set(edition, null))
    .finally(() => { state.loading = false; });
}

export function rememberJimengVip(next: boolean | null | undefined, edition: Edition = 'cn') {
  accounts[edition].checkedAt = Date.now();
  set(edition, next ?? null);
}

export function useJimengVip(relevant: boolean, edition: Edition = 'cn'): boolean | null {
  const state = accounts[edition];
  const current = useSyncExternalStore(
    listener => { state.listeners.add(listener); return () => { state.listeners.delete(listener); }; },
    () => state.vip,
  );
  useEffect(() => { if (relevant) check(edition); }, [relevant, edition]);
  return relevant ? current : null;
}

/** 非会员（明确为 false）且该值在会员清单里才锁定。 */
export function vipLocked(isVip: boolean | null, vipValues: readonly string[] | undefined, value: string) {
  return isVip === false && Boolean(vipValues?.includes(value));
}

/** 模型本身对非会员不可用：目录里它的每一档分辨率都需要会员（model ls 的 vipResolutions）。 */
export function jimengModelVipOnly(isVip: boolean | null, kind: string, modelId: string, edition?: Edition | null) {
  if (isVip !== false || (kind !== 'image' && kind !== 'video')) return false;
  const spec = jimengCaps(kind, modelId, edition);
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
  current: string | null | undefined, apply: (value: string) => void, edition?: Edition) {
  const isVip = useJimengVip(Boolean(vipValues?.length), edition);
  const next = current && vipLocked(isVip, vipValues, current) ? firstUnlocked(isVip, values, vipValues) : undefined;
  useEffect(() => { if (next) apply(next); }, [next, apply]);
}

/** 测试用：重置模块状态。 */
export function resetJimengVipForTest() {
  accounts.cn = accountState();
  accounts.intl = accountState();
}
