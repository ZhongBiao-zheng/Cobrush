/** 按模型族描述出图控件能力：决定尺寸面板里显示哪些 section、size 用什么语义传给后端。
 *
 * 判据一律走 `imageFamily(modelId)`（唯一真值表 tests/fixtures/capability-matrix.json）：
 * OpenAI-HK 这类聚合商 provider=custom，一个 key 下同时挂 gpt-image / nano-banana / seedream
 * 多个族，按 provider 判会把能力判错。
 *
 * 各族规格来自厂商文档：
 * - nano-banana：size 是比例枚举(不可自定义像素)；无后缀型号有质量档，固定 2K/4K
 *   型号的分辨率由模型名决定，不再叠加 quality。
 * - gpt-image：size 自由像素(最大边≤3840/双边16倍数/宽高比≤3:1)，有质量(含 auto)。
 * - seedream / standard：比例 + 2K/4K 分辨率 + 自定义像素，无质量。
 *
 * provider 决定传输与尺寸子集：OpenRouter 从共享目录读取精确型号的比例/分辨率；
 * 分辨率默认不指定，不因为新增控件而静默改变计费档位。
 */
import { maxReferenceImages } from './referenceLimits';
import { jimengCaps } from './jimengModelCaps';
import {
  imageFamily,
  isGeminiNativeImage,
  normalizedModelId,
  supportsImageQuality,
  type ImageFamily,
} from '@/lib/modelFamily';
import { availableResolutions, type Resolution } from '@/lib/studioSize';
import { dashscopeImageSpec, evolinkImageSpec, imageSizeOptions, isNanoImageSizeModel } from './imageSizeCatalog';

export type Quality = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'auto';
export type Complexity = 'low' | 'medium' | 'high';
export const COMPLEXITIES: Complexity[] = ['low', 'medium', 'high'];
export type ThinkingLevel = 'minimal' | 'medium' | 'high';
export const THINKING_LEVELS: ThinkingLevel[] = ['minimal', 'medium', 'high'];

const TUZI_GPT_IMAGE_RESOLUTIONS: Resolution[] = ['1K', '2K'];
// Tuzi 上的 GPT Image 2.5 / 2.6 系：五档质量、比例自选、不给 K 分辨率档（与 image_size_catalog.py 同判据）。
const TUZI_GPT_TIERED = /^gpt-image-2\.[56](?:-|$)/;

/** GPT Image 2.6 的规划强度按型号判断，GIF 还需要渠道支持。 */
export function supportsGptImage26(modelId?: string | null): boolean {
  // 后端 normalized_model_id 还会把 `.` 归一成 `-`，前端的 normalizedModelId 不做这步，这里补上。
  return normalizedModelId(modelId).replace(/\./g, '-').startsWith('gpt-image-2-6');
}

function hostOf(baseUrl?: string | null): string {
  try { return new URL(baseUrl ?? '').hostname.toLowerCase(); } catch { return ''; }
}

function isTuziNb3(modelId?: string | null, provider?: string | null, baseUrl?: string | null): boolean {
  if (provider === 'openrouter') return false;
  const host = hostOf(baseUrl);
  const relay = host === 'tu-zi.com' || host.endsWith('.tu-zi.com')
    || host === 'openai-hk.com' || host.endsWith('.openai-hk.com');
  if (!relay) return false;
  const nid = normalizedModelId(modelId).replace(/\./g, '-');
  return nid === 'gemini-nano-banana-3' || nid === 'nano-banana-3';
}

/** 能强制透明背景的模型（Seedream 5.5、Google 直连 / EvoLink / Tuzi / OpenAI-HK / OpenRouter 的 Nano Banana 3）；与后端同判据。 */
export function supportsTransparentBackground(
  modelId?: string | null,
  provider?: string | null,
  baseUrl?: string | null,
): boolean {
  const nid = normalizedModelId(modelId).replace(/\./g, '-');
  if (provider === 'openrouter') return nid === 'gemini-nano-banana-3';
  if (isTuziNb3(modelId, provider, baseUrl)) return true;
  if (nid.includes('seedream-5-5')) return true;
  if (nid === 'gemini-nano-banana-3') {
    return provider === 'evolink' || hostOf(baseUrl) === 'generativelanguage.googleapis.com';
  }
  return false;
}

/** 支持三档思考等级（minimal / medium / high）的通道与型号；OpenRouter 协议不收该字段。 */
export function supportsThinkingLevel(
  modelId?: string | null,
  provider?: string | null,
  baseUrl?: string | null,
): boolean {
  if (provider === 'openrouter') return false;
  if (isTuziNb3(modelId, provider, baseUrl)) return true;
  const nid = normalizedModelId(modelId).replace(/\./g, '-');
  if (hostOf(baseUrl) === 'generativelanguage.googleapis.com') {
    return nid === 'gemini-nano-banana-3' || nid === 'gemini-nano-banana-2-1';
  }
  return provider === 'evolink' && nid === 'gemini-nano-banana-3';
}

export interface ImageControlCaps {
  family: ImageFamily;
  /** 即梦 CLI：需要会员的分辨率；非会员时选择器置灰。 */
  cliEdition?: 'cn' | 'intl';
  vipResolutions?: readonly string[];
  minCount?: number;
  known?: boolean;
  maxCount?: number;
  maxRefImages?: number;
  editPromptNotice?: string;
  /** 比例枚举（standard 族由 PromptInput 用 1:1 + 侧比例的特殊布局，此处仍给全集）。 */
  ratios: string[];
  /** 是否显示 2K/4K 分辨率切换。 */
  showResolution: boolean;
  /** 该模型真正可选的分辨率档位（按模型上限裁）；showResolution=false 时为空数组。
   *  seedream-5.0-pro 只回 ['2K'] —— 4K 档任意一挡都超它 4624220 的上限，给了就是给一个必错的选项。 */
  resolutions: Resolution[];
  /** 是否显示手动 W/H 自定义尺寸。 */
  showCustomSize: boolean;
  showAutoSize: boolean;
  /** AUTO 模式下分辨率档位依然独立生效（如 EvoLink `size: "auto"` + `quality: "2K"|"4K"|"8K"`）。 */
  resolutionInAuto?: boolean;
  /** 质量选项；null 表示该族不暴露质量控件（也不该写进 job params）。 */
  qualities: Quality[] | null;
  /** 规划强度选项（GPT Image 2.6）；null 表示不暴露，也不该写进 job params。 */
  complexities: Complexity[] | null;
  /** 能否出 GIF 动图（GPT Image 2.6，仅文生图）。 */
  gifOutput: boolean;
  /** 动图走聊天接口时只认提示词、帧数、间隔。 */
  gifViaPrompt?: boolean;
  /** 能否强制透明背景（Seedream 5.5、Nano Banana 3 直连/EvoLink；OpenRouter 协议不收 background）。 */
  transparentBackground: boolean;
  /** 思考等级选项（Nano Banana 3 / 2.1 直连与 EvoLink）；null 表示不暴露。 */
  thinkingLevels: ThinkingLevel[] | null;
  /** size 传给后端的语义：'ratio' = 传比例字符串(如 16:9)；'pixels' = 传 WxH；
   *  'none' = 该族不接受任何尺寸参数，控件与 params 都不该出现尺寸（MJ：比例由渠道锁定）。 */
  sizeKind: 'ratio' | 'pixels' | 'none';
}

// resolutions 不在这张表里：它按【模型】的像素上限裁，不是族属性（同族的 pro 与 lite 就不一样）。
const FAMILY_CAPS: Record<ImageFamily, Omit<ImageControlCaps, 'family' | 'ratios' | 'resolutions' | 'showAutoSize' | 'complexities' | 'gifOutput' | 'transparentBackground' | 'thinkingLevels'>> = {
  'nano-banana': {
    showResolution: false,
    showCustomSize: false,
    qualities: ['low', 'medium', 'high'],
    sizeKind: 'ratio',
  },
  'gpt-image': {
    showResolution: false,
    showCustomSize: true,
    qualities: ['low', 'medium', 'high', 'auto'],
    sizeKind: 'pixels',
  },
  seedream: {
    showResolution: true,
    showCustomSize: true,
    qualities: null,
    sizeKind: 'pixels',
  },
  // MJ 任务代理协议：body 里没有 size / quality 字段，一切控制都在 prompt 尾部的 flag 里。
  // 比例照常可选（params.ratio 由后端拼成 --ar），但**没有像素尺寸**这回事 —— 输出边长由
  // MJ 自己定（实测 1024²），所以 sizeKind='none'：不发 size、不给分辨率档、不给自定义像素。
  // 质量也不是 quality 参数而是 --stylize / --q 一类 flag，走 MJ 专属控件而不是通用质量档。
  midjourney: {
    showResolution: false,
    showCustomSize: false,
    qualities: null,
    sizeKind: 'none',
  },
  standard: {
    showResolution: true,
    showCustomSize: true,
    qualities: null,
    sizeKind: 'pixels',
  },
};

export function imageControlCaps(
  modelId?: string | null,
  provider?: string | null,
  baseUrl?: string | null,
  _billingGroup?: string | null,
  cliEdition?: 'cn' | 'intl' | null,
): ImageControlCaps {
  const family = imageFamily(modelId);
  const gpt26 = supportsGptImage26(modelId);
  const complexities = gpt26 ? COMPLEXITIES : null;
  if (provider === 'web_account') return {
    family, maxCount: 1, maxRefImages: 0, ratios: [], resolutions: [], showResolution: false,
    showCustomSize: false, showAutoSize: false, qualities: null, sizeKind: 'none',
    complexities: null, gifOutput: false, transparentBackground: false, thinkingLevels: null,
  };
  if (provider === 'pippit_cli' || provider === 'comfyui' || modelId?.startsWith('comfyui-')) return {
    family, maxCount: 4, ratios: [], resolutions: [], showResolution: false,
    showCustomSize: false, showAutoSize: false, qualities: null, sizeKind: 'none',
    complexities: null, gifOutput: false, transparentBackground: false, thinkingLevels: null,
  };
  if (provider === 'jimeng_cli') {
    const spec = jimengCaps('image', modelId, cliEdition);
    return { family: 'standard', minCount: spec?.min_count ?? 1, maxCount: spec?.max_count ?? 4, known: !!spec,
      ratios: spec ? (spec.ratios ?? ['1:1', '3:4', '16:9', '4:3', '9:16', '2:3', '3:2', '21:9']) : ['1:1'],
      resolutions: (spec?.resolutions ?? ['2K']) as Resolution[], showResolution: true,
      showCustomSize: false, showAutoSize: false, qualities: null, sizeKind: 'ratio',
      complexities: null, gifOutput: false, transparentBackground: false, thinkingLevels: null, cliEdition: cliEdition ?? undefined, vipResolutions: spec?.vip_resolutions };
  }
  if (provider === 'chatgpt' || (provider === 'custom' && /^grok-imagine-image(?:-2\.0)?$/.test(modelId ?? ''))) return {
    family, maxCount: 1, maxRefImages: 1, ratios: [], resolutions: [], showResolution: false,
    showCustomSize: false, showAutoSize: false, qualities: null, sizeKind: 'none',
    complexities: null, gifOutput: false, transparentBackground: false, thinkingLevels: null,
  };
  const base = FAMILY_CAPS[family];
  const sizeOptions = imageSizeOptions(modelId, provider, baseUrl);
  const normalized = normalizedModelId(modelId);
  const host = hostOf(baseUrl);
  if (provider === 'evolink') {
    const evoSpec = evolinkImageSpec(modelId);
    if (evoSpec) {
      return {
        ...base,
        family,
        known: true,
        maxCount: evoSpec.count,
        maxRefImages: evoSpec.refs,
        ratios: evoSpec.ratios.filter(ratio => ratio !== 'auto'),
        resolutions: evoSpec.resolutions,
        showResolution: evoSpec.resolutions.length > 0,
        showCustomSize: false,
        showAutoSize: evoSpec.ratios.includes('auto'),
        ...(evoSpec.resolutions.length > 0 && evoSpec.ratios.includes('auto') ? { resolutionInAuto: true } : {}),
        sizeKind: 'ratio',
        qualities: null,
        complexities: null,
        gifOutput: false,
        transparentBackground: supportsTransparentBackground(modelId, provider, baseUrl),
        thinkingLevels: supportsThinkingLevel(modelId, provider, baseUrl) ? THINKING_LEVELS : null,
      };
    }
  }
  if (provider === 'custom' && /^minimax-h3-image(?:-highspeed)?$/i.test(modelId ?? '')) return {
    ...base, family, known: true, maxRefImages: 16, maxCount: 4, ratios: sizeOptions.ratios,
    resolutions: ['1K', '2K', '4K'], showResolution: true, showAutoSize: false, showCustomSize: false,
    sizeKind: 'ratio', qualities: null, complexities: null, gifOutput: false, transparentBackground: false, thinkingLevels: null,
    editPromptNotice: 'MiniMax 会增强编辑提示词',
  };
  const dashscope = dashscopeImageSpec(modelId);
  if (dashscope && ['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com'].includes(host)) return {
    ...base, family, ratios: sizeOptions.ratios, resolutions: sizeOptions.resolutions, showResolution: false,
    maxCount: dashscope.count, maxRefImages: dashscope.refs, showAutoSize: false,
    qualities: null, complexities: null, gifOutput: false, transparentBackground: false, thinkingLevels: null,
  };
  if (host === 'apihub.agnes-ai.com' && /^agnes-image-2\.(0|1|5)-flash$/.test(modelId ?? '')) return {
    ...base, family, ...sizeOptions, showResolution: true, maxCount: 1, sizeKind: 'ratio', showCustomSize: false,
    showAutoSize: false, complexities: null, gifOutput: false, transparentBackground: false, thinkingLevels: null,
  };
  if (host === 'api-inference.modelscope.cn' || host === 'api-inference.modelscope.ai') return {
    ...base, family, ratios: sizeOptions.ratios, resolutions: ['1K'], showResolution: true, showAutoSize: false,
    showCustomSize: true, sizeKind: 'pixels', maxRefImages: /edit|klein|kontext/i.test(modelId ?? '') ? maxReferenceImages(modelId) : 0,
    qualities: null, complexities: null, gifOutput: false, transparentBackground: false, thinkingLevels: null,
  };
  if (host === 'generativelanguage.googleapis.com' && isGeminiNativeImage(modelId)) return {
    ...base, family, ratios: sizeOptions.ratios, resolutions: sizeOptions.resolutions,
    showResolution: true, showAutoSize: false, sizeKind: 'ratio', maxRefImages: maxReferenceImages(modelId),
    qualities: null, complexities: null, gifOutput: false,
    transparentBackground: supportsTransparentBackground(modelId, provider, baseUrl),
    thinkingLevels: supportsThinkingLevel(modelId, provider, baseUrl) ? THINKING_LEVELS : null,
  };
  if (isTuziNb3(modelId, provider, baseUrl)) return {
    ...base, family, ratios: sizeOptions.ratios, resolutions: sizeOptions.resolutions,
    showResolution: true, showAutoSize: false, sizeKind: 'ratio', maxRefImages: maxReferenceImages(modelId),
    qualities: null, complexities: null, gifOutput: false,
    transparentBackground: true,
    thinkingLevels: THINKING_LEVELS,
  };
  const isHk = host === 'openai-hk.com' || host.endsWith('.openai-hk.com');
  const isTuzi = host === 'tu-zi.com' || host.endsWith('.tu-zi.com');
  // Tuzi 的 GIF 走 Chat Completions，Flare 和 Sunburst 在此端点拒绝请求。
  const gifOutput = gpt26 && !(isTuzi && /^gpt-image-2[.-]6-(flare|sunburst)$/.test(normalized));
  // 2026-09-17 实测：Tuzi / OpenAI-HK 的 gpt-image-2.5 系也接受 size=auto 并正常出图，
  // 与 gpt-image-2 一样进白名单。名单只收实打实发过 auto 请求验证过的型号。
  // 2.6 两款 2026-11-05 登记时两家网关都还没配价，按 2.5 同系推定放行；上架后用真请求复验（同 image_size.py）。
  const tuziAutoModels = ['gpt-image-1', 'gpt-image-1.5', 'gpt-image-2',
    'gpt-image-2.5', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst',
    'gpt-image-2.6', 'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst', 'gpt-image-2.6-1k'];
  const hkAutoModels = ['gpt-image-1', 'gpt-image-1.5', 'gpt-image-2',
    'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst',
    'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst'];
  const openaiAutoModels = ['gpt-image-1', 'gpt-image-1-mini', 'gpt-image-1.5', 'gpt-image-2', 'gpt-image-2-2026-04-21',
    'gpt-image-2.5-sunburst', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst-2026-09-08', 'gpt-image-2.5-flare-2026-09-08',
    'gpt-image-2.6-sunburst', 'gpt-image-2.6-flare'];
  const showAutoSize = ((provider === 'openai' || provider === 'custom')
      && (host === 'api.openai.com' || (!host && provider === 'openai')) && openaiAutoModels.includes(modelId ?? ''))
    || ((provider === 'openai' || provider === 'custom') && isHk && hkAutoModels.includes(modelId ?? ''))
    || ((provider === 'openai' || provider === 'custom') && isTuzi && tuziAutoModels.includes(modelId ?? ''))
    || (provider === 'openrouter' && host === 'openrouter.ai' && sizeOptions.ratios.includes('auto'));
  // Tuzi 的 nano-banana 只有 Pro 与 2 的基础型号接收独立 quality；HD/NT/VIP 与固定 2K/4K
  // 的档位都编码在 model id。其余 GPT 路由保留已验证的 1K/2K 尺寸与质量控件。
  const tuziGptImageTiers = isTuzi && family === 'gpt-image';
  const tuziGpt25 = isTuzi && TUZI_GPT_TIERED.test(modelId ?? '');
  const tuziNanoWithoutQuality = isTuzi && family === 'nano-banana'
    && !['nano-banana-pro', 'nano-banana-2', 'gemini-nano-banana-2.1', 'nano-banana-2.1'].includes(normalized);
  const qualities: Quality[] | null = tuziGpt25 ? ['low', 'medium', 'high', 'xhigh', 'max']
    : supportsImageQuality(modelId) && !tuziNanoWithoutQuality
    ? base.qualities
    : null;
  // OpenRouter 的尺寸以精确型号能力目录为准，不把模型交集当全集。
  if (provider === 'openrouter') {
    return {
      family,
      ratios: sizeOptions.ratios.filter(ratio => ratio !== 'auto'),
      showResolution: sizeOptions.resolutions.length > 0,
      resolutions: sizeOptions.resolutions,
      showCustomSize: false,
      showAutoSize,
      qualities,
      // OpenRouter 的图片协议不收 complexity / GIF（/images/models 描述符里没有这两项）。
      complexities: null,
      gifOutput: false,
      transparentBackground: supportsTransparentBackground(modelId, provider, baseUrl),
      thinkingLevels: null,
      sizeKind: sizeOptions.ratios.length ? 'ratio' : 'none',
    };
  }
  return {
    family,
    ...base,
    complexities,
    gifOutput,
    ...(gifOutput && isTuzi ? { gifViaPrompt: true } : {}),
    transparentBackground: supportsTransparentBackground(modelId, provider, baseUrl),
    thinkingLevels: supportsThinkingLevel(modelId, provider, baseUrl) ? THINKING_LEVELS : null,
    ...(isNanoImageSizeModel(modelId) ? { showResolution: false, showCustomSize: false, sizeKind: 'ratio' as const } : {}),
    ...(tuziGptImageTiers ? { showResolution: !tuziGpt25, showCustomSize: false } : {}),
    ratios: sizeOptions.ratios,
    showAutoSize,
    qualities,
    resolutions: tuziGpt25 ? [] : tuziGptImageTiers ? TUZI_GPT_IMAGE_RESOLUTIONS
      : base.showResolution && !isNanoImageSizeModel(modelId) ? availableResolutions(modelId) : [],
  };
}

/** MJ 一次 imagine 回的方案数：上游把 2048² 四宫格切成 4 张 1024² 单图，一并落盘。
 *  张数不由画师定 —— 传小于 4 的 n 会让 job_runner 按 n 裁掉已经计费的图。 */
export const MJ_IMAGES_PER_TASK = 4;

export const QUALITY_LABELS: Record<Quality, string> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最高',
  auto: '自动',
};

export const COMPLEXITY_LABELS: Record<Complexity, string> = { low: '低', medium: '中', high: '高' };
export const THINKING_LEVEL_LABELS: Record<ThinkingLevel, string> = { minimal: '低', medium: '中', high: '高' };

/** GIF 参数边界与默认值，与后端 openai_image 的常量一致。 */
export const GIF_FRAME_COUNT = { min: 2, max: 64, default: 9 } as const;
export const GIF_FRAME_DURATION_MS = { min: 20, max: 2000, default: 200 } as const;
