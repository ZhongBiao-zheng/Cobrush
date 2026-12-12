import { routeChannel } from '@/lib/modelRoutes';
import { audioCapsOf, normalizeMusicParams } from '@/lib/audioCaps';
import type { Quality } from '@/lib/imageControlCaps';
import type { KeyView } from '@/api/keys';
import type { JobParams } from '@/schema/jobs';
import {
  AGNES_TRIAL_USD,
  AGNES_VIDEO_25_USD_PER_SECOND,
  ARK_SEED_AUDIO_YUAN_PER_MINUTE,
  ARK_SEEDANCE_YUAN_PER_MILLION_TOKENS,
  ARK_SEEDREAM_YUAN_PER_IMAGE,
  EVOLINK_MIDJOURNEY_USD_PER_REQUEST,
  GENERATION_USD_TO_CNY,
  XAI_IMAGE_USD,
  XAI_VIDEO_USD_PER_SECOND,
  GEMINI_IMAGE_USD,
  GEMINI_OMNI_1_2_USD_PER_SECOND,
  HAPPYHORSE_1_0_YUAN_PER_SECOND,
  HAPPYHORSE_1_1_YUAN_PER_SECOND,
  JIMENG_SMART_UPSCALE_YUAN_PER_IMAGE,
} from '@/lib/generationPrices';
import { isSmartUpscaleModel } from '@/lib/smartUpscaleModel';
import { parsePixelSize } from '@/lib/studioSize';

export interface GenerationCostRequest {
  provider?: {
    provider?: string | null;
    baseUrl?: string | null;
    billingGroup?: string | null;
  };
  model?: { id?: string | null; protocol?: string | null };
  kind: 'image' | 'video' | 'audio';
  count?: number;
  size?: string;
  quality?: Quality | '1k' | '2k' | '4k';
  sizeMode?: JobParams['size_mode'];
  duration?: number;
  resolution?: string;
  ratio?: string;
  generateAudio?: boolean;
  hasReferenceVideo?: boolean;
  imageEdit?: boolean;
  referenceImageCount?: number;
  /** 语音按朗读文本字数计价。 */
  textLength?: number;
}

const HAPPYHORSE_1_1_MODELS = new Set([
  'happyhorse-1-1-t2v',
  'happyhorse-1-1-i2v',
  'happyhorse-1-1-r2v',
]);
const HAPPYHORSE_1_0_MODELS = new Set([
  'happyhorse-1-0-t2v',
  'happyhorse-1-0-i2v',
  'happyhorse-1-0-r2v',
]);

const MODERN_SEEDANCE_DIMENSIONS: Record<string, Record<string, readonly [number, number]>> = {
  '480p': {
    '16:9': [864, 496], '4:3': [752, 560], '1:1': [640, 640],
    '3:4': [560, 752], '9:16': [496, 864], '21:9': [992, 432],
  },
  '720p': {
    '16:9': [1280, 720], '4:3': [1112, 834], '1:1': [960, 960],
    '3:4': [834, 1112], '9:16': [720, 1280], '21:9': [1470, 630],
  },
  '1080p': {
    '16:9': [1920, 1080], '4:3': [1664, 1248], '1:1': [1440, 1440],
    '3:4': [1248, 1664], '9:16': [1080, 1920], '21:9': [2206, 946],
  },
};

const LEGACY_SEEDANCE_DIMENSIONS: Record<string, Record<string, readonly [number, number]>> = {
  '480p': {
    '16:9': [864, 480], '4:3': [736, 544], '1:1': [640, 640],
    '3:4': [544, 736], '9:16': [480, 864], '21:9': [960, 416],
  },
  '720p': {
    '16:9': [1248, 704], '4:3': [1120, 832], '1:1': [960, 960],
    '3:4': [832, 1120], '9:16': [704, 1248], '21:9': [1504, 640],
  },
  '1080p': {
    '16:9': [1920, 1088], '4:3': [1664, 1248], '1:1': [1440, 1440],
    '3:4': [1248, 1664], '9:16': [1088, 1920], '21:9': [2176, 928],
  },
};

function normalize(value?: string | null): string {
  return (value ?? '').trim().toLowerCase().replace(/[._]/g, '-');
}

function safeCount(count?: number): number {
  return Number.isFinite(count) ? Math.max(1, Math.floor(count ?? 1)) : 1;
}

function hostname(baseUrl?: string | null): string {
  if (!baseUrl?.trim()) return '';
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function isOpenAiHk(baseUrl?: string | null): boolean {
  return isDomain(hostname(baseUrl), 'openai-hk.com');
}

function isTuzi(baseUrl?: string | null): boolean {
  return isDomain(hostname(baseUrl), 'tu-zi.com');
}

function isArkDirect(provider?: GenerationCostRequest['provider']): boolean {
  const name = normalize(provider?.provider);
  const configuredBaseUrl = provider?.baseUrl?.trim();
  if (configuredBaseUrl) {
    return hostname(configuredBaseUrl) === 'ark.cn-beijing.volces.com';
  }
  return ['seedream', 'seedance', 'volces', 'volcengine-video'].includes(name);
}

function isDashScopeDirect(provider?: GenerationCostRequest['provider']): boolean {
  return hostname(provider?.baseUrl) === 'dashscope.aliyuncs.com';
}

function priced(amount: number): number {
  return Math.round(amount * 1_000_000) / 1_000_000;
}

function protocolMatches(protocol: string | null | undefined, expected: string): boolean {
  const actual = normalize(protocol);
  return !actual || actual === expected;
}

/** TokenDance 价格快照（服务启动时从其公开接口同步，`GET /api/pricing/tokendance`）。
 *  与服务端 generation_pricing._tokendance 同一套解析；没有快照的模型不估价。 */
export interface TokenDancePricing {
  items?: {
    id?: string;
    plans?: { unit?: string; rate?: string | number; range?: { lower?: number; upper?: number } }[];
    skus?: { specs?: Record<string, string>; rate?: string | number; unit?: string }[];
  }[];
}

let tokenDancePricing: Record<string, TokenDancePricing> = {};

export function setTokenDancePrices(models: Record<string, TokenDancePricing>): void {
  tokenDancePricing = models;
}

function pricingRate(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const rate = Number(value);
  return Number.isFinite(rate) && rate >= 0 ? rate : null;
}

function estimateTokenDanceImage(request: GenerationCostRequest): number | null {
  const items = tokenDancePricing[request.model?.id ?? '']?.items ?? [];
  const item = items.find(entry => /(generated_images|:images)$/.test(entry.id ?? ''));
  const plans = (item?.plans ?? []).filter(plan => plan.unit === 'images');
  const size = request.size ? parsePixelSize(request.size) : null;
  const kpixels = size ? size.w * size.h / 1000 : null;
  // 不知道输出尺寸时，只有各档同价才能估。
  const rates = new Set(plans.filter(plan => !plan.range || kpixels == null
    || ((plan.range.lower ?? 0) <= kpixels && (plan.range.upper == null || kpixels < plan.range.upper)))
    .map(plan => pricingRate(plan.rate)));
  if (rates.size !== 1) return null;
  const [rate] = [...rates];
  return rate == null ? null : priced(rate * safeCount(request.count));
}

/** 只取同步朗读或成曲的价目，排除语音流式、音色复刻和单独写词的项目。 */
function estimateTokenDanceAudio(request: GenerationCostRequest): number | null {
  const id = request.model?.id ?? '';
  const caps = audioCapsOf(id, request.provider?.provider, request.model?.protocol);
  if (caps?.priceUnit === 'minute') return null;
  const music = caps?.family === 'music';
  const units = music ? normalizeMusicParams(caps, id, { n: request.count }).n : request.textLength;
  if (units == null || !Number.isFinite(units) || units < 0) return null;
  const items = tokenDancePricing[id]?.items ?? [];
  const rates = new Set(items
    .filter(item => music ? item.id?.endsWith(':song:songs')
      : item.id?.endsWith(':characters') && !item.id.includes('_ws:') && !item.id.includes('voice_clone'))
    .flatMap(item => (item.plans ?? []).filter(plan => plan.unit === (music ? 'songs' : 'kCharacters')))
    .map(plan => pricingRate(plan.rate)));
  if (rates.size !== 1) return null;
  const [rate] = [...rates];
  return rate == null ? null : priced(rate * units / (music ? 1 : 1000));
}

function estimateTokenDanceVideo(request: GenerationCostRequest): number | null {
  const duration = request.duration;
  if (!Number.isFinite(duration) || (duration ?? 0) <= 0) return null;
  const resolution = (request.resolution ?? '').trim().toLowerCase();
  const video = request.hasReferenceVideo ? 'true' : 'false';
  const items = tokenDancePricing[request.model?.id ?? '']?.items ?? [];
  // 可灵 / HappyWan 按「输入视频秒 + 输出秒」两段计费：带参考视频时拿不到输入时长，不估。
  const isInputVideoItem = (id: string) => id.endsWith(':video_input_seconds') || id.endsWith(':input_video_seconds');
  if (request.hasReferenceVideo && items.some(item => isInputVideoItem(item.id ?? ''))) {
    return null;
  }
  const feature = request.hasReferenceVideo ? 'video_reference' : request.generateAudio ? 'sound' : 'silent';
  const skus = items
    // 输入视频计费与动作控制是另外的计费项，不是这次生成的单价。
    .filter(item => !isInputVideoItem(item.id ?? '') && !(item.id ?? '').includes('motion-control'))
    .flatMap(item => item.skus ?? [])
    .filter(sku => {
      const skuResolution = (sku.specs?.resolution ?? '*').toLowerCase();
      return (skuResolution === '*' || skuResolution === resolution)
        && (sku.specs?.has_video ?? video) === video
        && (sku.specs?.feature ?? feature) === feature;
    });
  // 指定分辨率 / 特性的价格优先于通配（与服务端 generation_pricing._tokendance 同一排序）。
  const specificity = (entry: (typeof skus)[number]) =>
    Number((entry.specs?.resolution ?? '*') !== '*') + Number(entry.specs?.feature != null);
  const sku = skus.reduce<(typeof skus)[number] | undefined>(
    (best, entry) => (best == null || specificity(entry) > specificity(best) ? entry : best), undefined);
  const rate = pricingRate(sku?.rate);
  if (!sku || rate == null) return null;
  const count = safeCount(request.count);
  if (sku.unit === 'seconds') return priced(rate * duration! * count);
  if (sku.unit !== 'millionTokens') return null;
  const dimensions = MODERN_SEEDANCE_DIMENSIONS[resolution]?.[request.ratio?.trim() ?? ''];
  if (!dimensions) return null;
  return priced(duration! * dimensions[0] * dimensions[1] * 24 / 1024 * rate * count / 1_000_000);
}

function estimateArkImage(request: GenerationCostRequest): number | null {
  const model = normalize(request.model?.id);
  const entry = ARK_SEEDREAM_YUAN_PER_IMAGE[model];
  if (entry == null) return null;
  let unitPrice: number | null = typeof entry === 'number' ? entry : null;
  if (Array.isArray(entry)) {
    const match = /^(\d+)x(\d+)$/.exec(request.size?.trim() ?? '');
    if (!match) return null;
    const total = Number(match[1]) * Number(match[2]);
    unitPrice = entry.find(([upper]) => total <= upper)?.[1] ?? null;
  }
  if (unitPrice == null) return null;
  return priced(unitPrice * safeCount(request.count));
}

function arkSeedanceRate(model: string, resolution: string, generateAudio: boolean): number | null {
  const rates = ARK_SEEDANCE_YUAN_PER_MILLION_TOKENS;
  if (model === 'doubao-seedance-2-0-fast-260128') return rates[model];
  if (model === 'doubao-seedance-2-0-260128') {
    return rates[model][resolution === '1080p' ? '1080p' : 'standard'];
  }
  if (model === 'doubao-seedance-1-5-pro-260428') {
    return rates[model][generateAudio ? 'audio' : 'silent'];
  }
  if (model === 'doubao-seedance-1-0-pro-250528') return rates[model];
  return null;
}

function seedanceOutputPixels(model: string, resolution: string, ratio: string): number | null {
  const table = model === 'doubao-seedance-1-0-pro-250528'
    ? LEGACY_SEEDANCE_DIMENSIONS
    : MODERN_SEEDANCE_DIMENSIONS;
  const dimensions = table[resolution]?.[ratio];
  return dimensions ? dimensions[0] * dimensions[1] : null;
}

function estimateArkVideo(request: GenerationCostRequest): number | null {
  if (request.hasReferenceVideo) return null;
  const resolution = normalize(request.resolution);
  const ratio = request.ratio?.trim();
  const model = normalize(request.model?.id);
  const pixels = ratio ? seedanceOutputPixels(model, resolution, ratio) : null;
  const duration = request.duration;
  if (!pixels || !Number.isFinite(duration) || (duration ?? 0) <= 0) {
    return null;
  }
  const rate = arkSeedanceRate(model, resolution, Boolean(request.generateAudio));
  if (rate == null) return null;

  const outputTokens = (duration! * pixels * 24) / 1024;
  const amount = outputTokens * rate * safeCount(request.count) / 1_000_000;
  return priced(amount);
}

function happyHorseRate(model: string, resolution: string): number | null {
  if (HAPPYHORSE_1_1_MODELS.has(model)) {
    return HAPPYHORSE_1_1_YUAN_PER_SECOND[resolution] ?? null;
  }
  if (HAPPYHORSE_1_0_MODELS.has(model)) {
    return HAPPYHORSE_1_0_YUAN_PER_SECOND[resolution] ?? null;
  }
  return null;
}

function estimateDashScopeVideo(request: GenerationCostRequest): number | null {
  const model = normalize(request.model?.id);
  const duration = request.duration;
  const rate = happyHorseRate(model, normalize(request.resolution));
  if (rate == null || !Number.isFinite(duration) || (duration ?? 0) <= 0) {
    return null;
  }
  return priced(rate * duration! * safeCount(request.count));
}

/**
 * 单次生成的价格估算。规则必须同时命中真实渠道与模型；不能把直连官方价
 * 套到 TokenDance、OpenRouter 等聚合渠道。无法可靠计算时返回 null，调用方不展示费用。
 */
export function estimateGenerationCost(request: GenerationCostRequest): number | null {
  if (!request.model?.id || !request.provider || request.provider.provider === 'jimeng_cli') return null;

  if (hostname(request.provider.baseUrl) === 'api.x.ai') {
    const { id, protocol } = request.model;
    if (request.kind === 'image' && protocol === 'xai-image') {
      const rate = XAI_IMAGE_USD[id];
      const units = request.imageEdit || (request.referenceImageCount ?? 0) > 0 ? 2 : 1;
      return rate == null ? null : priced(rate * units * safeCount(request.count) * GENERATION_USD_TO_CNY);
    }
    if (request.kind === 'video' && protocol === 'xai-video') {
      const rate = XAI_VIDEO_USD_PER_SECOND[id];
      const seconds = request.duration ?? 8;
      return rate == null || seconds < 1 || seconds > 15 ? null
        : priced(rate * seconds * safeCount(request.count) * GENERATION_USD_TO_CNY);
    }
  }
  if (hostname(request.provider.baseUrl) === 'apihub.agnes-ai.com' && request.model.protocol === `agnes-${request.kind}`
      && request.model.id.startsWith(`agnes-${request.kind}-`)) {
    if (request.model.id in AGNES_TRIAL_USD) return AGNES_TRIAL_USD[request.model.id];
    if (request.kind === 'video' && request.model.id === 'agnes-video-2.5') {
      const rate = AGNES_VIDEO_25_USD_PER_SECOND[(request.resolution ?? '720P').toUpperCase()];
      const seconds = request.duration ?? 5;
      return rate == null || seconds < 4 || seconds > 12 ? null : priced(rate * seconds * safeCount(request.count) * GENERATION_USD_TO_CNY);
    }
  }
  if (request.model.protocol === 'modelscope-image' || request.model.protocol === 'modelscope-video') return null;
  if (hostname(request.provider.baseUrl) === 'generativelanguage.googleapis.com') {
    const { id, protocol } = request.model;
    const bare = id.replace(/^models\//, '');
    if (request.kind === 'image' && (protocol === 'gemini-interactions' || (!protocol && bare in GEMINI_IMAGE_USD))) {
      const rate = GEMINI_IMAGE_USD[bare]?.[request.resolution ?? '1K'];
      return rate == null ? null : priced(rate * GENERATION_USD_TO_CNY * safeCount(request.count));
    }
    if (request.kind === 'video' && (protocol === 'gemini-omni' || !protocol) && bare === 'gemini-omni-1.2-flash') {
      const rate = GEMINI_OMNI_1_2_USD_PER_SECOND[(request.resolution ?? '720p').toLowerCase()];
      const seconds = request.duration ?? 10;
      return rate == null || seconds <= 0 ? null : priced(rate * seconds * GENERATION_USD_TO_CNY * safeCount(request.count));
    }
  }
  if (request.kind === 'audio') {
    return normalize(request.provider.provider) === 'tokendance' ? estimateTokenDanceAudio(request) : null;
  }
  if (request.kind === 'image' && request.provider.provider === 'comfyui') return 0;
  if (request.kind === 'image' && request.provider.provider === 'chatgpt' && request.model.id === 'gpt-image-2') return 0;
  if (request.kind === 'image' && isSmartUpscaleModel(request.model.id)) {
    // 即梦智能超清：按次计费、4K / 8K 同价，只认官方 API Key 入口。
    if (hostname(request.provider.baseUrl) !== 'visual.volcengineapi.com') return null;
    return priced(JIMENG_SMART_UPSCALE_YUAN_PER_IMAGE * Math.max(1, Math.floor(request.count ?? 1)));
  }

  if (request.kind === 'image' && request.provider.provider === 'evolink') {
    const host = hostname(request.provider.baseUrl);
    if ((host && host !== 'api.evolink.ai') || request.model.id !== 'mj-v8.2'
      || !protocolMatches(request.model.protocol, 'evolink')) return null;
    const route = request.imageEdit ? 'imageEdit' : 'generation';
    return priced(EVOLINK_MIDJOURNEY_USD_PER_REQUEST[route] * GENERATION_USD_TO_CNY);
  }
  if (request.kind === 'image' && isTuzi(request.provider.baseUrl)) {
    return null; // Tuzi prices are evaluated by the server from its current snapshot.
  }
  if (
    request.kind === 'image'
    && isOpenAiHk(request.provider.baseUrl)
  ) {
    return null; // OpenAI-HK prices are evaluated from the server snapshot.
  }
  if (request.kind === 'image' && normalize(request.provider.provider) === 'tokendance') {
    return estimateTokenDanceImage(request);
  }
  if (
    request.kind === 'image'
    && isArkDirect(request.provider)
    && protocolMatches(request.model.protocol, 'ark')
  ) {
    return estimateArkImage(request);
  }
  if (request.kind === 'video' && normalize(request.provider.provider) === 'tokendance') {
    return estimateTokenDanceVideo(request);
  }
  if (
    request.kind === 'video'
    && isArkDirect(request.provider)
    && protocolMatches(request.model.protocol, 'seedance')
  ) {
    return estimateArkVideo(request);
  }
  if (
    request.kind === 'video'
    && isDashScopeDirect(request.provider)
    && protocolMatches(request.model.protocol, 'dashscope')
  ) {
    return estimateDashScopeVideo(request);
  }
  return null;
}

/**
 * 把创作台 Job 参数还原成统一计价请求。完整创作台与首页紧凑入口必须共用这里，
 * 否则同一模型会因提交入口不同而有的历史记录带费用、有的没有。
 */
export function estimateGenerationCostForSubmission(
  selectedKey: KeyView | undefined,
  modelId: string,
  kind: 'image' | 'video',
  params: JobParams,
): number | null {
  if (!selectedKey) return null;
  const selectedModel = selectedKey.models.find((item) => item.id === modelId);
  const channel = selectedModel ? routeChannel(selectedKey, selectedModel) : null;
  const key = channel?.key ?? selectedKey;
  const model = channel?.model ?? selectedModel;
  const quality = (params.quality === 'low' || params.quality === 'medium'
    || params.quality === 'high' || params.quality === 'xhigh' || params.quality === 'max' || params.quality === 'auto'
    || params.quality === '1k' || params.quality === '2k' || params.quality === '4k')
    ? params.quality
    : undefined;
  return estimateGenerationCost({
    provider: {
      provider: key.provider,
      baseUrl: key.base_url,
      billingGroup: key.billing_group,
    },
    model: { id: model?.id ?? modelId, protocol: model?.protocol },
    kind,
    count: typeof params.n === 'number' ? params.n : undefined,
    size: typeof params.size === 'string' ? params.size : undefined,
    sizeMode: params.size_mode,
    quality,
    duration: typeof params.duration === 'number' ? params.duration : undefined,
    resolution: typeof params.resolution === 'string' ? params.resolution : undefined,
    ratio: typeof params.ratio === 'string' ? params.ratio : undefined,
    generateAudio: params.generate_audio === true,
    hasReferenceVideo: Array.isArray(params.reference_videos)
      && params.reference_videos.length > 0,
    imageEdit: params.image_edit != null,
    referenceImageCount: params.reference_images?.length,
  });
}

export function formatGenerationCost(amount: number): string {
  const rounded = Math.round((amount + Number.EPSILON) * 100) / 100;
  // 语音按字计价，一条常只有几厘钱：取整成 0 会被读成免费；真正的 0（订阅、本机）仍是 0¥。
  if (amount > 0 && rounded === 0) return '<0.01¥';
  return `${Number(rounded.toFixed(2))}¥`;
}

/** 视频模型列表按秒换算时使用的基准时长（默认 5 秒，覆盖全部按秒/有最小时长约束的模型）。 */
export const DEFAULT_VIDEO_ESTIMATE_DURATION = 5;

export function videoEstimateDuration(params?: { duration?: number | null }): number {
  const raw = Number(params?.duration);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_VIDEO_ESTIMATE_DURATION;
}

export interface AudioEstimateRequest {
  provider?: GenerationCostRequest['provider'];
  model?: GenerationCostRequest['model'];
  audioTask?: string | null;
  hasReferenceVideo?: boolean;
  prompt?: string;
  count?: number;
}

/** 语音按朗读字数、音乐按首数估价。输出时长未知时仅显示分钟单价。 */
export function audioEstimateLabel(request: AudioEstimateRequest): string | null {
  if (!request.model?.id || !request.provider || request.provider.provider === 'jimeng_cli') return null;
  if (request.provider.provider === 'tokendance') {
    // 与服务端 len(prompt.strip()) 一致，非 BMP 字符（如 emoji）只算一次。
    const textLength = Array.from(request.prompt?.trim() ?? '').length;
    const amount = estimateGenerationCost({ ...request, kind: 'audio', textLength: textLength || undefined });
    if (amount == null) return null;
    const label = formatGenerationCost(amount);
    return label.startsWith('<') ? label : `约 ${label}`;
  }
  if (!isArkDirect(request.provider) || !protocolMatches(request.model.protocol, 'ark-audio')) return null;
  // 方舟模型 ID 带 6 位日期后缀（-261128），价格表按去掉后缀的型号记，与后端 generation_pricing 同一规则。
  const table = ARK_SEED_AUDIO_YUAN_PER_MINUTE[normalize(request.model.id).replace(/-\d{6}$/, '')];
  if (!table) return null;
  const rateKey = request.audioTask === 'dub'
    ? 'dub'
    : request.audioTask === 'separate'
      ? 'separate'
      : request.hasReferenceVideo
        ? 'generate_video'
        : 'generate';
  const rate = table[rateKey];
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return null;
  return `${formatGenerationCost(rate)}/分钟`;
}
