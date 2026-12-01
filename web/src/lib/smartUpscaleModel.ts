/** 即梦智能超清的模型判据 ↔ 服务端 `lib/smart_upscale.py`。不依赖其他模块：api/keys 与估价都从这里取，避免循环导入。 */
export const SMART_UPSCALE_MODEL_ID = 'jimeng_i2i_seed3_tilesr_cvtob';

export function isSmartUpscaleModel(modelId: string | null | undefined): boolean {
  return (modelId ?? '').trim().toLowerCase() === SMART_UPSCALE_MODEL_ID;
}
