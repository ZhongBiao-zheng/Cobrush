import { describe, expect, it } from 'vitest';
import { compareProviders, formatBalance, formatLastUsed, providerStatus, type ProviderStatusInput } from './providerStatus';

const at = '2026-12-03T05:00:00Z';
const base: ProviderStatusInput = { provider: 'custom', base_url: 'https://api.example.com', keyMissing: false, overdue: false };
const failed = { at, ok: false, source: 'job' as const, error: '上游 401：invalid key' };
const passed = { at, ok: true, source: 'test' as const, error: null };

describe('供应商状态优先级（SPEC A2）', () => {
  it('缺密钥优先于失败记录：待配置，弹层写缺项', () => {
    expect(providerStatus({ ...base, keyMissing: true, health: failed })).toEqual({ value: '待配置', tone: 'pending', detail: '缺少密钥' });
  });
  it('团队网关没有地址是待配置；订阅、本机不判密钥', () => {
    expect(providerStatus({ ...base, provider: 'atelier', base_url: '', keyMissing: true }).detail).toBe('缺少请求地址');
    expect(providerStatus({ ...base, provider: 'chatgpt', keyMissing: true }).value).toBe('未检测');
  });
  it('有失败记录是调用失败，原文进弹层', () => {
    expect(providerStatus({ ...base, health: failed })).toEqual({ value: '调用失败', tone: 'failed', detail: '上游 401：invalid key' });
  });
  it('只有成功记录是可用，没有记录是未检测', () => {
    expect(providerStatus({ ...base, health: passed }).value).toBe('可用');
    expect(providerStatus(base).value).toBe('未检测');
  });
  it('ComfyUI 停止是未启动，即使上次调用成功', () => {
    expect(providerStatus({ ...base, provider: 'comfyui', live: { state: 'down' }, health: passed }).value).toBe('未启动');
  });
  it('订阅登录失效是未登录', () => {
    expect(providerStatus({ ...base, provider: 'chatgpt', live: { state: 'logged_out' } }).value).toBe('未登录');
  });
  it('网关报欠费或额度 ≤ 0 是余额不足，优先于失败记录', () => {
    expect(providerStatus({ ...base, overdue: true, health: failed }).value).toBe('余额不足');
    expect(providerStatus({ ...base, balance: { value: 0, unit: 'credits', detail: null, at } }).value).toBe('余额不足');
  });
  it('额度查不到不算失败', () => {
    expect(providerStatus({ ...base, balance: { value: null, unit: null, detail: '超时', at }, health: passed }).value).toBe('可用');
  });
});

describe('排序（SPEC A5）', () => {
  it('调用失败排在最近使用的可用行前面，其余按最近使用倒序，从未使用的按名称', () => {
    const rows = [
      { name: '乙', lastUsed: null, status: '未检测' as const },
      { name: '最近', lastUsed: '2026-12-03T04:00:00Z', status: '可用' as const },
      { name: '甲', lastUsed: null, status: '未检测' as const },
      { name: '较早', lastUsed: '2026-11-20T04:00:00Z', status: '可用' as const },
      { name: '出错', lastUsed: '2026-10-01T04:00:00Z', status: '调用失败' as const },
    ];
    expect([...rows].sort(compareProviders).map(row => row.name)).toEqual(['出错', '最近', '较早', '甲', '乙']);
  });
});

describe('列格式', () => {
  it('最近使用：今天写时刻，昨天、当年月日、跨年带年份，从未是 —', () => {
    const now = new Date(2026, 11, 3, 18, 0);
    expect(formatLastUsed(new Date(2026, 11, 3, 13, 5).toISOString(), now)).toBe('今天 13:05');
    expect(formatLastUsed(new Date(2026, 11, 2, 23, 0).toISOString(), now)).toBe('昨天');
    expect(formatLastUsed(new Date(2026, 10, 14, 9, 0).toISOString(), now)).toBe('11-14');
    expect(formatLastUsed(new Date(2025, 10, 14, 9, 0).toISOString(), now)).toBe('2025-11-14');
    expect(formatLastUsed(null, now)).toBe('—');
  });
  it('额度：积分、美元、人民币，查不到是 —', () => {
    expect(formatBalance({ value: 40, unit: 'credits', detail: null, at })).toBe('40 积分');
    expect(formatBalance({ value: 1.9, unit: 'credits', detail: null, at })).toBe('1.9 积分');
    expect(formatBalance({ value: 1095.3996, unit: 'credits', detail: null, at })).toBe('1095.4 积分');
    expect(formatBalance({ value: 12.4, unit: 'usd', detail: null, at })).toBe('$12.40');
    expect(formatBalance({ value: 50, unit: 'cny', detail: null, at })).toBe('¥50.00');
    expect(formatBalance(null)).toBe('—');
  });
});
