/** Studio 尺寸计算 —— 比例 + 2K/4K 档位 → 像素，以及按模型族的像素归一。
 *
 * 判据是**模型族**不是 provider（唯一真值表 tests/fixtures/capability-matrix.json）：
 * 旧代码按 `provider === 'seedream'` 选尺寸表，同一个 doubao-seedream 挂在 Tuzi / 词元跳动
 * （provider=custom/tokendance）下就掉进通用算法，界面显示 2048×1152、后端按像素下限改写成
 * 2560×1440 —— 静默改写。改成按族之后界面显示的就是真正会出的尺寸。
 */
import catalog from '../../../src/character_workflow/image_size_catalog.json';
import { imageFamily, normalizedModelId } from '@/lib/modelFamily';

export type Resolution = '512' | '1K' | '1.5K' | '2K' | '3K' | '4K' | '8K';

// seedream 族像素下限（低于此值上游会拒或自动放大）。默认 3686400；
// 分档 key 按归一 id（尾段 + lower + `_`/`.` 归一为 `-`）做子串匹配 ——
// 同一个模型在不同网关下有 `seedream-5.0-pro` / `doubao-seedream-5-0-pro-xxx` 两种写法。
const SEEDREAM_MIN_PIXELS_DEFAULT = 3686400;
const SEEDREAM_MIN_PIXELS_BY_MODEL: Array<[string, number]> = [
  // 实测下限只要 921600，套默认值会让用户白付 4 倍像素。
  ['seedream-5-0-pro', 921600],
  // Seedream 5.5：Ark 官方教程给的像素范围与 5.0 pro 相同。
  ['seedream-5-5', 921600],
];

// seedream 族像素上限（高于此值上游直接 400 `image area must be at most N pixels`）。
// 默认 16777216 = 4096²，4K 档全部够得着；分档 key 与下限表同样按归一 id 子串匹配。
const SEEDREAM_MAX_PIXELS_DEFAULT = 16777216;
const SEEDREAM_MAX_PIXELS_BY_MODEL: Array<[string, number]> = [
  // 实测上限只有 4624220，不到别人三分之一 —— 4K 档最小的一挡 4096x2304 就是它的两倍。
  ['seedream-5-0-pro', 4624220],
  // Seedream 5.5：Ark 官方教程给的像素范围与 5.0 pro 相同。
  ['seedream-5-5', 4624220],
];

/** 该模型的最小像素下限；null = 该族不做最小像素归一。
 *
 * gpt-image 返回 null：它不是「单一下限」而是一整套约束（最大边 / 双边 16 倍数 / 上下限像素），
 * 走 `normalizeGptImagePixelSize`。 */
export function familyMinPixels(modelId?: string | null): number | null {
  if (imageFamily(modelId) !== 'seedream') return null;
  const id = normalizedModelId(modelId).replace(/\./g, '-');
  for (const [key, px] of SEEDREAM_MIN_PIXELS_BY_MODEL) {
    if (id.includes(key)) return px;
  }
  return SEEDREAM_MIN_PIXELS_DEFAULT;
}

/** 该模型的最大像素上限；null = 该族不做最大像素归一（gpt-image 同样走自己那套）。 */
export function familyMaxPixels(modelId?: string | null): number | null {
  if (imageFamily(modelId) !== 'seedream') return null;
  const id = normalizedModelId(modelId).replace(/\./g, '-');
  for (const [key, px] of SEEDREAM_MAX_PIXELS_BY_MODEL) {
    if (id.includes(key)) return px;
  }
  return SEEDREAM_MAX_PIXELS_DEFAULT;
}

// seedream 族的 1K/2K/4K 标准档（火山官方尺寸表）。1K 档取自 Ark「图片生成 API」Seedream 5.5 / 5.0 pro
// 的 1K 映射表（4:5 / 5:4 官方未列，按同像素量取 16 倍数），只对像素下限够低的型号开放。
const SIZE_TABLE: Record<'1K' | '2K' | '4K', Record<string, { w: number; h: number }>> = {
  '1K': {
    '1:1': { w: 1024, h: 1024 },
    '4:3': { w: 1152, h: 864 },
    '3:4': { w: 864, h: 1152 },
    '16:9': { w: 1424, h: 800 },
    '9:16': { w: 800, h: 1424 },
    '3:2': { w: 1248, h: 832 },
    '2:3': { w: 832, h: 1248 },
    '21:9': { w: 1568, h: 672 },
    '4:5': { w: 896, h: 1120 },
    '5:4': { w: 1120, h: 896 },
  },
  '2K': {
    '1:1': { w: 2048, h: 2048 },
    '4:3': { w: 2304, h: 1728 },
    '3:4': { w: 1728, h: 2304 },
    '16:9': { w: 2560, h: 1440 },
    '9:16': { w: 1440, h: 2560 },
    '3:2': { w: 2496, h: 1664 },
    '2:3': { w: 1664, h: 2496 },
    '21:9': { w: 3024, h: 1296 },
    '4:5': { w: 1792, h: 2240 },
    '5:4': { w: 2240, h: 1792 },
  },
  '4K': {
    '1:1': { w: 4096, h: 4096 },
    '4:3': { w: 4096, h: 3072 },
    '3:4': { w: 3072, h: 4096 },
    '16:9': { w: 4096, h: 2304 },
    '9:16': { w: 2304, h: 4096 },
    '3:2': { w: 4096, h: 2731 },
    '2:3': { w: 2731, h: 4096 },
    '21:9': { w: 4096, h: 1755 },
    '4:5': { w: 3277, h: 4096 },
    '5:4': { w: 4096, h: 3277 },
  },
};

/** 等比缩放到恰好不超过 target 像素（向下取整：多一个像素就越界）。 */
function fitToPixels(size: { w: number; h: number }, target: number): { w: number; h: number } {
  const scale = Math.sqrt(target / Math.max(1, size.w * size.h));
  return { w: Math.max(1, Math.floor(size.w * scale)), h: Math.max(1, Math.floor(size.h * scale)) };
}

/** 该模型可选的分辨率档位。
 *
 * 4K 表里**每一挡**都超过模型上限时只留 2K —— seedream-5.0-pro 的上限是 4624220，而 4K 档
 * 最小的一挡 4096x2304 就有 9437184 像素，选了必被上游拒。与其让画师选一个必然报错的档位，
 * 不如不给这个选项（2026-08-14 画师侧现象）。判据取自 familyMaxPixels，加新模型不用改这里。 */
export function availableResolutions(modelId?: string | null): Resolution[] {
  const max = familyMaxPixels(modelId);
  if (max === null) return ['2K', '4K'];
  // 1K 档只给下限够低的型号（5.0 pro / 5.5 下限 921600）：默认下限 3686400 的型号 1K 每一挡都会被拒。
  const min = familyMinPixels(modelId) ?? 0;
  const oneK: Resolution[] = Object.values(SIZE_TABLE['1K']).every((s) => s.w * s.h >= min) ? ['1K'] : [];
  const anyReachable = Object.values(SIZE_TABLE['4K']).some((s) => s.w * s.h <= max);
  return [...oneK, '2K', ...(anyReachable ? ['4K' as const] : [])];
}

/** 档位表的默认档：有 2K 就用 2K，不拿数组第一项。
 *
 * Tuzi 的 gpt-image 档位是 ['1K', '2K']（按从小到大排给画师看），拿第一项当默认会把所有
 * 没显式选过档位的草稿静默降到 1K。默认档是「画师没选时该给什么」，与展示顺序无关。 */
export function defaultResolution(resolutions: Resolution[]): Resolution {
  return resolutions.includes('2K') ? '2K' : resolutions[0] ?? '2K';
}

export function computeStudioPixelSize(
  ratio: string,
  resolution: Resolution,
  modelId?: string | null,
): { w: number; h: number } {
  if (modelId === 'wan2.6-t2i') {
    const sizes: Record<string, string> = catalog.wan26_sizes;
    const [w, h] = (sizes[ratio] ?? sizes['1:1']).split('x').map(Number);
    return { w, h };
  }
  if (imageFamily(modelId) === 'seedream') {
    // 4K 够不着的模型（5.0 pro / 5.5）：2K 档撑满模型上限。标准 2K 表只用掉 pro 4194304/4624220 的额度，
    // 照搬等于白丢约 10% 像素 —— 既然 4K 够不着，最高档就该给到模型的天花板。
    // （状态里可能还留着切模型前选的 4K，此时也按 2K 处理。）
    const resolutions = availableResolutions(modelId);
    if (resolution === '1K' && resolutions.includes('1K')) {
      return SIZE_TABLE['1K'][ratio] ?? SIZE_TABLE['1K']['1:1'];
    }
    if (!resolutions.includes('4K')) {
      return fitToPixels(SIZE_TABLE['2K'][ratio] ?? SIZE_TABLE['2K']['1:1'], familyMaxPixels(modelId)!);
    }
    const tier = resolution === '4K' ? '4K' : '2K';
    return SIZE_TABLE[tier][ratio] ?? SIZE_TABLE[tier]['1:1'];
  }
  const base = { '512': 512, '1K': 1024, '1.5K': 1536, '3K': 3072, '2K': 2048, '4K': 4096, '8K': 8192 }[resolution];
  if (ratio === '1:1') return { w: base, h: base };
  const [a, b] = ratio.split(':').map(Number);
  if (!a || !b) return { w: base, h: base };
  if (a >= b) return { w: base, h: Math.round((b / a) * base) };
  return { w: Math.round((a / b) * base), h: base };
}

export function studioSizeFor(ratio: string, resolution: Resolution, modelId?: string | null) {
  const { w, h } = computeStudioPixelSize(ratio, resolution, modelId);
  return `${w}x${h}`;
}

// gpt-image 尺寸约束（OpenAI-HK 文档）：最大边 ≤3840、双边 16 倍数、总像素 65.5万~829万。
const GPT_MAX_EDGE = 3840;
const GPT_MIN_PIXELS = 655360;
const GPT_MAX_PIXELS = 8294400;
const round16 = (v: number) => Math.max(16, Math.round(v / 16) * 16);

export function normalizeGptImagePixelSize(size: { w: number; h: number }): { w: number; h: number } {
  let { w, h } = size;
  const maxEdge = Math.max(w, h);
  if (maxEdge > GPT_MAX_EDGE) {
    const s = GPT_MAX_EDGE / maxEdge;
    w *= s;
    h *= s;
  }
  const px = w * h;
  if (px > GPT_MAX_PIXELS) {
    const s = Math.sqrt(GPT_MAX_PIXELS / px);
    w *= s;
    h *= s;
  } else if (px < GPT_MIN_PIXELS) {
    const s = Math.sqrt(GPT_MIN_PIXELS / px);
    w *= s;
    h *= s;
  }
  if (round16(w) * round16(h) > GPT_MAX_PIXELS) {
    return { w: Math.max(16, Math.floor(w / 16) * 16), h: Math.max(16, Math.floor(h / 16) * 16) };
  }
  return { w: round16(w), h: round16(h) };
}

/** 按模型族归一化像素尺寸：gpt-image 走自由像素约束，seedream 钳进 [下限, 上限]，其余原样。
 *
 * seedream 的约束是双向的 —— 界面上选 4K 而模型上限只有 4624220 时，不钳制就会带着一个必被
 * 上游拒绝的尺寸提交（画师侧现象：选 4K 出图报 400）。这里钳完，输入框显示的就是真正会出的尺寸。 */
export function normalizeStudioPixelSizeForModel(
  size: { w: number; h: number },
  modelId?: string | null,
): { w: number; h: number } {
  if (imageFamily(modelId) === 'gpt-image') return normalizeGptImagePixelSize(size);
  const pixels = Math.max(1, size.w * size.h);
  const minPixels = familyMinPixels(modelId);
  if (minPixels !== null && pixels < minPixels) {
    // 向上取整：放大后仍差一个像素会被继续判为不足。
    const scale = Math.sqrt(minPixels / pixels);
    return { w: Math.ceil(size.w * scale), h: Math.ceil(size.h * scale) };
  }
  const maxPixels = familyMaxPixels(modelId);
  if (maxPixels !== null && pixels > maxPixels) {
    // 向下取整：缩小后多一个像素就仍然越界。
    const scale = Math.sqrt(maxPixels / pixels);
    return { w: Math.max(1, Math.floor(size.w * scale)), h: Math.max(1, Math.floor(size.h * scale)) };
  }
  return size;
}

export function parsePixelSize(size: string): { w: number; h: number } | null {
  const match = /^(\d+)x(\d+)$/.exec(size.trim());
  if (!match) return null;
  return { w: Number(match[1]), h: Number(match[2]) };
}

export function normalizeStudioSizeForModel(size: string, modelId?: string | null): string {
  const parsed = parsePixelSize(size);
  if (!parsed) return size;
  const normalized = normalizeStudioPixelSizeForModel(
    parsed,
    modelId,
  );
  return `${normalized.w}x${normalized.h}`;
}

// Keep this channel-specific table aligned with openai_image._HK_GPT_IMAGE_SIZES.
const HK_IMAGE_SIZES = [
  [1024, 1024], [2048, 2048], [2880, 2880],
  [1280, 720], [2048, 1152], [3840, 2160],
  [720, 1280], [1152, 2048], [2160, 3840],
  [1040, 832], [2080, 1664], [3200, 2560],
  [832, 1040], [1664, 2080], [2560, 3200],
  [1024, 768], [2048, 1536], [3264, 2448],
  [768, 1024], [1536, 2048], [2448, 3264],
  [1008, 672], [2064, 1376], [3504, 2336],
  [672, 1008], [1376, 2064], [2336, 3504],
  [1344, 576], [2016, 864], [3808, 1632],
];

export function normalizeImagePixelSize(size: string, modelId: string, baseUrl?: string | null): string {
  const parsed = parsePixelSize(size);
  if (!parsed || parsed.w <= 0 || parsed.h <= 0) return size;
  let host = '';
  try { host = new URL(baseUrl ?? '').hostname.toLowerCase(); } catch { /* No configured channel. */ }
  if (imageFamily(modelId) !== 'gpt-image' || !(host === 'openai-hk.com' || host.endsWith('.openai-hk.com'))) {
    return normalizeStudioSizeForModel(size, modelId);
  }
  const ratio = Math.log(parsed.w / parsed.h);
  const pixels = Math.log(parsed.w * parsed.h);
  const score = ([w, h]: number[]) => [Number(Math.abs(Math.log(w / h) - ratio).toFixed(6)), Math.abs(Math.log(w * h) - pixels)];
  const sorted = [...HK_IMAGE_SIZES].sort((a, b) => {
    const left = score(a), right = score(b);
    return left[0] - right[0] || left[1] - right[1];
  });
  return sorted[0].join('x');
}
