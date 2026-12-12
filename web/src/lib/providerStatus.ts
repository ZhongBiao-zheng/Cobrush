/** 供应商列表的状态、额度与最近使用（SPEC A2、A3、A5）：纯函数，列表与测试共用。 */
import { isLocalNetworkUrl } from './localNetwork';
import type { KeyBalance, ProviderHealth } from '@/api/keys';

export type ProviderStatusValue = '待配置' | '未登录' | '未启动' | '余额不足' | '调用失败' | '可用' | '未检测';
export type ProviderStatusTone = 'pending' | 'failed' | 'done' | 'none';

export interface ProviderStatus {
  value: ProviderStatusValue;
  tone: ProviderStatusTone;
  /** 点开状态后弹层里的原文；待配置是缺项。 */
  detail: string | null;
}

/** 本机或订阅型的实时探测结果。 */
export type LiveProbe =
  | { state: 'checking' }
  | { state: 'ok' }
  | { state: 'logged_out'; error?: string | null }
  | { state: 'down'; error?: string | null };

export interface ProviderStatusInput {
  provider: string;
  base_url?: string | null;
  /** 服务端没有存密钥（掩码为空）。 */
  keyMissing: boolean;
  live?: LiveProbe;
  /** 团队网关成员报的欠费（insufficient_balance）。 */
  overdue: boolean;
  balance?: KeyBalance | null;
  health?: ProviderHealth | null;
}

/** 不靠密钥连接的供应商：订阅、本机、团队网关。 */
const KEYLESS = new Set(['chatgpt', 'comfyui', 'jimeng_cli', 'pippit_cli', 'agy_cli', 'web_account', 'atelier']);

const tone = (value: ProviderStatusValue): ProviderStatusTone => (
  value === '待配置' ? 'pending' : value === '可用' ? 'done' : value === '未检测' ? 'none' : 'failed');

const status = (value: ProviderStatusValue, detail: string | null = null): ProviderStatus => ({ value, tone: tone(value), detail });

/** 按优先级取第一个命中的状态（SPEC A2）。 */
export function providerStatus(input: ProviderStatusInput): ProviderStatus {
  const localCustom = input.provider === 'custom' && isLocalNetworkUrl(input.base_url);
  if (!localCustom && !KEYLESS.has(input.provider) && input.keyMissing) return status('待配置', '缺少密钥');
  if (input.provider === 'atelier' && !input.base_url?.trim()) return status('待配置', '缺少请求地址');
  const live = input.live;
  if (live?.state === 'logged_out') return status('未登录', live.error ?? null);
  if (live?.state === 'down') return status('未启动', live.error ?? null);
  if (input.overdue || (input.balance?.value != null && input.balance.value <= 0)) return status('余额不足', input.balance?.detail ?? null);
  if (input.health && !input.health.ok) return status('调用失败', input.health.error);
  if (input.health?.ok) return status('可用');
  // 本机、订阅没有健康记录时，实时探测通过就是能用。
  if (live?.state === 'ok') return status('可用');
  return status('未检测');
}

/** 有弹层的状态：失败类给原文与「重新检测」，未检测也给「重新检测」，待配置给缺项。 */
export function statusHasPopover(value: ProviderStatusValue) {
  return value !== '可用';
}

const ATTENTION: ReadonlySet<ProviderStatusValue> = new Set(['调用失败', '余额不足', '未启动', '未登录', '待配置']);

/** 排序（SPEC A5）：需要处理的在前，其余按最近使用倒序，从未使用的按名称。 */
export function compareProviders(
  a: { name: string; lastUsed: string | null; status: ProviderStatusValue },
  b: { name: string; lastUsed: string | null; status: ProviderStatusValue },
) {
  const attention = Number(ATTENTION.has(b.status)) - Number(ATTENTION.has(a.status));
  if (attention) return attention;
  const at = a.lastUsed ? Date.parse(a.lastUsed) : null;
  const bt = b.lastUsed ? Date.parse(b.lastUsed) : null;
  if (at !== null && bt !== null && at !== bt) return bt - at;
  if (at !== null && bt === null) return -1;
  if (at === null && bt !== null) return 1;
  return a.name.localeCompare(b.name, 'zh-CN');
}

const pad = (value: number) => String(value).padStart(2, '0');

/** 最近使用：今天 13:05 / 昨天 / 11-14 / 跨年 2025-11-14 / 从未 —。 */
export function formatLastUsed(iso: string | null | undefined, now = new Date()): string {
  if (!iso) return '—';
  const used = new Date(iso);
  if (Number.isNaN(used.getTime())) return '—';
  const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((day(now) - day(used)) / 86400000);
  if (days <= 0) return `今天 ${pad(used.getHours())}:${pad(used.getMinutes())}`;
  if (days === 1) return '昨天';
  const monthDay = `${pad(used.getMonth() + 1)}-${pad(used.getDate())}`;
  return used.getFullYear() === now.getFullYear() ? monthDay : `${used.getFullYear()}-${monthDay}`;
}

export function formatClock(iso: string) {
  const date = new Date(iso);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** 额度数值：40 积分 / $12.40 / ¥50.00；不支持或查不到为 —。 */
export function formatBalance(balance: KeyBalance | null | undefined): string {
  if (!balance || balance.value == null) return '—';
  if (balance.unit === 'usd') return `$${balance.value.toFixed(2)}`;
  if (balance.unit === 'cny') return `¥${balance.value.toFixed(2)}`;
  const credits = Number.isInteger(balance.value) ? String(balance.value) : String(Number(balance.value.toFixed(2)));
  return `${credits} 积分`;
}
