/**
 * 生成费用价目表——共享价表的 TypeScript 导出，币种随各表声明。
 *
 * 调价只改 src/character_workflow/data/generation_prices.json；渠道匹配与计费公式在 generationCost.ts。
 * 型号 key 使用小写，`.` / `_` 统一为 `-`。未知型号或分组不要填推测价格。
 * 来源、单位、更新步骤见 docs/references/generation-pricing.md。
 */
import prices from '@pricing';

export const XAI_IMAGE_USD: Record<string, number> = prices.XAI_IMAGE_USD;
export const XAI_VIDEO_USD_PER_SECOND: Record<string, number> = prices.XAI_VIDEO_USD_PER_SECOND;
export const AGNES_VIDEO_25_USD_PER_SECOND: Record<string, number> = prices.AGNES_VIDEO_25_USD_PER_SECOND;
export const AGNES_TRIAL_USD: Record<string, number> = prices.AGNES_TRIAL_USD;
export const GEMINI_IMAGE_USD: Record<string, Record<string, number>> = prices.GEMINI_IMAGE_USD;
export const GEMINI_OMNI_1_2_USD_PER_SECOND: Record<string, number> = prices.GEMINI_OMNI_1_2_USD_PER_SECOND;

// EvoLink MJ V8.2：美元 / 请求，2026-10-15 官方模型页核实；每次最多四张，不按 n 倍乘。
// 人民币展示使用共享价表的估算汇率。
export const EVOLINK_MIDJOURNEY_USD_PER_REQUEST = prices.EVOLINK_MIDJOURNEY_USD_PER_REQUEST;
export const GENERATION_USD_TO_CNY = prices.GENERATION_USD_TO_CNY;

// 火山 Ark 直连 Seed Audio：元 / 分钟，按任务与是否含参考视频分档。
export const ARK_SEED_AUDIO_YUAN_PER_MINUTE: Record<string, Record<string, number>> = prices.ARK_SEED_AUDIO_YUAN_PER_MINUTE;

// 火山 Ark 直连：元 / 张。数字为单一价；`[[像素上限, 单价], ...]` 按输出总像素分档（上限含）。
export const ARK_SEEDREAM_YUAN_PER_IMAGE: Record<string, number | number[][]> = prices.ARK_SEEDREAM_YUAN_PER_IMAGE;

// 火山 Ark 直连 Seedance：元 / 百万输出 token。
export const ARK_SEEDANCE_YUAN_PER_MILLION_TOKENS = prices.ARK_SEEDANCE_YUAN_PER_MILLION_TOKENS;

// 阿里 DashScope 直连 HappyHorse：元 / 秒；t2v / i2v / r2v 同价。
export const HAPPYHORSE_1_1_YUAN_PER_SECOND: Record<string, number> = prices.HAPPYHORSE_1_1_YUAN_PER_SECOND;
export const HAPPYHORSE_1_0_YUAN_PER_SECOND: Record<string, number> = prices.HAPPYHORSE_1_0_YUAN_PER_SECOND;

// 即梦智能超清：元 / 张，4K / 8K 同价，只在成功出图时计费（官方计费说明，2026-12-01 核实）。
export const JIMENG_SMART_UPSCALE_YUAN_PER_IMAGE: number = prices.JIMENG_SMART_UPSCALE_YUAN_PER_IMAGE;
