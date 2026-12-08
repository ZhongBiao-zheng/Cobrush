/** 订阅与即梦 CLI 的实时探测、「重新检测」：供应商列表与详情页共用。 */
import { getChatGPTSubscription, testChatGPTSubscription, reportKeyHealth, type ProviderHealth } from '@/api/keys';
import { cliStatus, type CliStatus, type Edition } from '@/api/jimengCli';
import { probeStoredKey } from '@/api/onboarding';
import { errorText } from '@/lib/errorText';
import { testProviderConnection } from '@/lib/providerConnectionTest';
import type { LiveProbe } from '@/lib/providerStatus';
import { PROVIDER_PRESETS, providerPresetId } from '@/pages/settings/providerPresets';

export function jimengProbe(status: CliStatus): LiveProbe {
  if (!status.installed) return { state: 'down', error: status.error ?? '未安装' };
  if (status.error) return { state: 'down', error: status.error };
  return status.logged_in ? { state: 'ok' } : { state: 'logged_out' };
}

export function probeChatgpt(): Promise<LiveProbe> {
  return getChatGPTSubscription()
    .then(sub => sub.available ? { state: 'ok' as const } : { state: 'logged_out' as const })
    .catch(e => ({ state: 'down' as const, error: errorText(e) }));
}

export function probeJimeng(refresh = false, edition: Edition = 'cn'): Promise<LiveProbe> {
  return cliStatus(refresh, edition).then(jimengProbe).catch(e => ({ state: 'down' as const, error: errorText(e) }));
}

export interface RetestTarget {
  cli_edition?: Edition | null;
  alias: string;
  provider: string;
  base_url?: string | null;
  homepage_url?: string | null;
  text_protocol?: string | null;
}

/** 未支持生成的预置（executable: false）只用免费探针验密钥，不拉模型列表：
 *  invalid → 调用失败，ok → 可用，unknown → null（不写健康记录）。其余返回 undefined。 */
export async function probeUnsupported(key: { alias: string; provider: string; base_url?: string | null; homepage_url?: string | null }):
  Promise<ProviderHealth | null | undefined> {
  const preset = PROVIDER_PRESETS.find(item => item.id === providerPresetId(key));
  if (preset?.executable !== false) return undefined;
  const result = await probeStoredKey(preset.id, key.alias);
  if (result === 'unknown') return null;
  const ok = result === 'ok';
  const error = ok ? null : '密钥无效';
  void reportKeyHealth(key.alias, { ok, error }).catch(() => undefined);
  return { at: new Date().toISOString(), ok, source: 'test', error };
}

/** 「重新检测」：订阅、即梦 CLI 重新探测，未支持生成的预置走免费探针，其余做一次测试连接；
 *  结果记进健康记录并返回给调用方。返回 null = 没法判断，没写健康记录，调用方保持原状态。
 *  onLive 带回订阅与即梦 CLI 的探测结果，供状态里的实时探测一起更新。 */
export async function retestProvider(key: RetestTarget, onLive?: (probe: LiveProbe) => void): Promise<ProviderHealth | null> {
  let ok: boolean;
  let error: string | null;
  if (key.provider === 'chatgpt') {
    const result = await testChatGPTSubscription();
    onLive?.(result.available ? { state: 'ok' } : { state: 'logged_out', error: result.error });
    ok = result.ok;
    error = result.ok ? null : [result.error, result.detail].filter(Boolean).join(' · ') || '连接失败';
  } else if (key.provider === 'jimeng_cli') {
    const probe = await probeJimeng(true, key.cli_edition ?? undefined);
    onLive?.(probe);
    ok = probe.state === 'ok';
    error = probe.state === 'logged_out' || probe.state === 'down' ? probe.error ?? null : null;
  } else {
    const unsupported = await probeUnsupported(key);
    if (unsupported !== undefined) return unsupported;
    const preset = PROVIDER_PRESETS.find(item => item.id === providerPresetId(key));
    const result = await testProviderConnection({ alias: key.alias, provider: key.provider,
      baseUrl: key.base_url?.trim() || preset?.defaultBaseUrl || '', textProtocol: key.text_protocol ?? null });
    ok = result.ok;
    error = result.ok ? null : result.message;
  }
  void reportKeyHealth(key.alias, { ok, error }).catch(() => undefined);
  return { at: new Date().toISOString(), ok, source: 'test', error };
}
