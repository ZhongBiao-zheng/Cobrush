/** 供应商测试连接：编辑表单的「测试连接」和列表的「重新检测」共用同一套判定（SPEC A2）。 */
import { checkComfyUI } from '@/api/comfyui';
import { ApiError } from '@/api/http';
import { previewModels, reportKeyHealth, type ModelsPreview } from '@/api/keys';
import { errorText } from '@/lib/errorText';

export interface ConnectionTarget {
  ollama?: boolean;
  /** 已保存的供应商：服务端按它取存储的密钥。 */
  alias?: string | null;
  provider: string;
  baseUrl: string;
  /** 这次新填的密钥；不填则用已保存的。 */
  accessKey?: string | null;
  textProtocol?: string | null;
}

export type ConnectionResult =
  | { ok: true; message: string; preview: ModelsPreview | null }
  | { ok: false; message: string; raw: string | null };

export function isHttpUrl(value: string) {
  try { return ['http:', 'https:'].includes(new URL(value).protocol); } catch { return false; }
}

export async function testProviderConnection(target: ConnectionTarget): Promise<ConnectionResult> {
  const started = performance.now();
  try {
    if (target.provider !== 'workbuddy' && !isHttpUrl(target.baseUrl)) throw new Error('请求地址要以 http:// 或 https:// 开头');
    if (target.provider === 'comfyui') {
      const result = await checkComfyUI(target.baseUrl);
      const devices = result.devices.map(device => `${device.name} · ${(device.vram_total / 1024 ** 3).toFixed(1)} GB`).join('、');
      return { ok: true, message: devices || '已连接', preview: null };
    }
    const preview = await previewModels({ alias: target.alias ?? null, provider: target.provider,
      base_url: target.baseUrl, access_key: target.accessKey ?? null,
      ...(target.ollama ? { ollama: true } : {}), include_all: false, text_protocol: target.textProtocol ?? null });
    if (target.provider === 'workbuddy') return { ok: true, message: `已找到 ${preview.total} 个模型`, preview };
    return { ok: true, message: `可用 · ${Math.round(performance.now() - started)} ms`, preview };
  } catch (error) {
    return { ok: false, message: errorText(error), raw: error instanceof ApiError ? error.raw : null };
  }
}

/** 把已保存供应商的检测结果记进健康记录；记录失败不影响检测本身。 */
export function reportConnectionResult(alias: string, result: ConnectionResult) {
  void reportKeyHealth(alias, { ok: result.ok, error: result.ok ? null : result.message }).catch(() => undefined);
}
