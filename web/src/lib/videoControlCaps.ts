/** 按模型族描述视频控件能力：决定 VideoControls 显示哪些选项、VideoReferenceAssets 开放哪些上传槽。
 *
 * 与 imageControlCaps.ts 同构。参数档位以官方契约为准（docs/references/provider-config.md）：
 * - Seedance（火山 Ark / TokenDance 转发）按代际分叉：2.0 系全矩阵，1.5pro/1.0pro 只有首尾帧。
 * - HappyHorse（阿里百炼 / TokenDance 转发）四模式 = 四个模型 id（t2v/i2v/r2v/video-edit）。
 * 未知模型走保守默认（只文生 + 单图自动，不开放视频/音频参考）。
 */

/** 视频生成方式（UI 概念，决定开放哪些上传槽）。
 * 文生视频不再是显式选项：首尾帧模式下不传任何帧 = 文生视频。
 */
import type { KeyModel } from '@/api/keys';
import { jimengCaps } from './jimengModelCaps';

export type VideoMode = 'firstlast' | 'omni';

/** 视频任务模式（HappyWan 支持生成 / 编辑视频 / 延长视频）；省略视为 'generate'。 */
export type VideoTask = 'generate' | 'edit' | 'extend';

export const VIDEO_TASK_LABELS: Record<VideoTask, string> = {
  generate: '生成',
  edit: '编辑视频',
  extend: '延长视频',
};

/** 帧模式（wire 值）—— 必须与 jobs.ts::JobParams.frame_mode 和 volcengine_video._frame_role 对齐。
 * 不再是用户选项：提交时按首尾槽推导（双帧→firstlast、仅首→first、仅尾→last、全空→省略=文生视频）。
 */
export type VideoFrameMode = 'auto' | 'first' | 'last' | 'firstlast';

/** 可灵生成档位（wire 值 = kling API 的 mode 参数，写进 params.mode）。 */
export type VideoQuality = 'std' | 'pro';

export interface VideoControlCaps {
  known?: boolean;
  /** 即梦 CLI：需要会员的清晰度；非会员时选择器置灰。 */
  cliEdition?: 'cn' | 'intl';
  vipResolutions?: readonly string[];
  maxCount?: number;
  family: 'seedance' | 'happyhorse' | 'happywan' | 'kling' | 'klingai' | 'vidu' | 'magi' | 'openrouter' | 'standard';
  /** 可用生成方式；只有一种时 VideoControls 隐藏该分区。 */
  modes: VideoMode[];
  /** 可用视频任务（如 HappyWan 的生成 / 编辑 / 延长）；undefined 或仅 1 项时隐藏任务切换。 */
  videoTasks?: readonly VideoTask[];
  /** 是否禁止只传尾帧（缺省按族判：seedance / klingai / vidu / magi 禁，HappyWan 原生支持单尾帧）。 */
  blockLastFrameOnly?: boolean;
  /** 可选时长（秒）；空数组 = 该模式无时长参数（如 happyhorse video-edit 随输入），隐藏分区。 */
  durations: number[];
  /** 可选分辨率（传给后端 params.resolution 的字符串）；空数组 = 该族无分辨率参数，隐藏分区。 */
  resolutions: string[];
  /** 可选画幅比例（传给后端 params.ratio）；空数组 = 无比例参数（如 i2v 随首帧），隐藏分区。 */
  ratios: string[];
  /** 可选生成档位（kling 的 mode std/pro，传给后端 params.mode）；undefined = 隐藏分区。 */
  qualities?: VideoQuality[];
  /** 是否支持「生成音频」开关（params.generate_audio）。 */
  supportsAudio: boolean;
  /** 是否支持显式控制成片水印。 */
  supportsWatermark: boolean;
  /** 是否支持固定种子（不设时按 family 兼容判断）。 */
  supportsSeed?: boolean;
  /** 是否支持参考视频（params.reference_videos）。 */
  supportsReferenceVideo: boolean;
  /** 是否支持参考音频（params.reference_audios）。 */
  supportsReferenceAudio: boolean;
  /** 首尾帧模式开放的帧槽数：2=首+尾，1=仅首帧（happyhorse i2v），0=纯文生（t2v）。 */
  maxFrames: 0 | 1 | 2;
  /** 同一厂商按输入拆分的型号，不能把「最多可传」当成「允许不传」。 */
  requiredInput?: 'first' | 'image' | 'media' | 'video-url';
  /** 参考素材上限覆盖（缺省用 9/3/3 全局常量；happyhorse video-edit = 5 图 + 1 视频）。 */
  maxRefImages?: number;
  maxRefVideos?: number;
  maxRefAudios?: number;
  maxMixedReferences?: number;
}

// Seedance 官方档位（provider-config.md「视频契约 — Seedance」）：
// duration 任意整数秒 2.5=[4,30] / 2.0 系=[4,15] / 1.5pro=[4,12] / 1.0pro=[2,12]；
// resolution 2.0=480p/720p/1080p/4k、2.0-fast 与 2.0-mini 与 2.5 只到 720p；
// ratio 七档含 adaptive（adaptive 全场景仅 2.0/1.5pro）；
// 全能参考 2.0 系=图≤9+视频≤3+音频≤3、2.5=图≤30+视频≤10+音频≤10；音画同生仅 2.x/1.5pro。
const SEEDANCE_RATIOS = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9', 'adaptive'];

export function videoFrameDurationError(protocol: string | null | undefined, bothFrames: boolean, duration: number) {
  return protocol === 'gemini-omni' && bothFrames && duration > 10
    ? 'Omni 首尾帧视频时长应为 3 至 10 秒' : null;
}

export function agnesInputError(protocol: string | null | undefined, frameMode: boolean,
  images: number, audios: number, videos: number, expectedFrames?: number) {
  if (protocol !== 'agnes-video') return null;
  if (frameMode && (audios || (expectedFrames != null && images !== expectedFrames))) return '首尾帧不能与其他参考素材混用';
  return videos || images > 5 || audios > 3 ? '最多可用 5 张参考图和 3 段参考音频' : null;
}

function durationRange(min: number, max: number): number[] {
  return Array.from({ length: max - min + 1 }, (_, i) => min + i);
}

function seedanceCaps(id: string): VideoControlCaps {
  const is15 = id.includes('1-5') || id.includes('1.5');
  const is10 = id.includes('1-0') || id.includes('1.0');
  if (is15 || is10) {
    return {
      family: 'seedance',
      modes: ['firstlast'],
      durations: is15 ? durationRange(4, 12) : durationRange(2, 12),
      resolutions: ['480p', '720p', '1080p'],
      ratios: is15 ? SEEDANCE_RATIOS : SEEDANCE_RATIOS.filter((r) => r !== 'adaptive'),
      supportsAudio: is15,
      supportsWatermark: true,
      supportsReferenceVideo: false,
      supportsReferenceAudio: false,
      maxFrames: 2,
    };
  }
  // 2.x 系。档位**按变体分**，旧版只看 id.includes('fast') 一个开关，结果 2.5 与 mini 都被
  // 当成满配 2.0：界面给出 1080p，而官方两者都只到 720p，选了就是上游 400。
  const is25 = id.includes('2-5') || id.includes('2.5');
  const isMini = id.includes('mini');
  const isFast = id.includes('fast');
  const is20 = id.includes('2-0') || id.includes('2.0');
  // `:save` 是词元跳动网关自建的后缀，官方无此概念、能力未知 —— 按未知变体保守处理。
  const isSave = id.includes(':save');
  const resolutions =
    is25 || isMini || isFast
      ? ['480p', '720p'] // 官方：2.5「暂不支持 1080p 和 4k」；fast / mini 同样只到 720p
      : is20 && !isSave
        ? ['480p', '720p', '1080p', '4k'] // 4k 全系仅 2.0 支持（10bit）
        : ['480p', '720p', '1080p']; // 未知变体：不给 4k
  return {
    family: 'seedance',
    modes: ['firstlast', 'omni'],
    durations: is25 ? durationRange(4, 30) : durationRange(4, 15), // 2.5 是唯一到 30s 的
    resolutions,
    ratios: SEEDANCE_RATIOS,
    supportsAudio: true,
    supportsWatermark: true,
    supportsReferenceVideo: true,
    supportsReferenceAudio: true,
    maxFrames: 2,
    // 2.5 的全能参考矩阵比 2.0 系宽得多（官方 图30 / 视频10 / 音频10）。
    ...(is25
      ? { maxRefImages: 30, maxRefVideos: 10, maxRefAudios: 10 }
      : {
          maxRefImages: 9,
          maxRefVideos: 3,
          maxRefAudios: 3,
          ...(is20 ? { maxMixedReferences: 12 } : {}),
        }),
  };
}

// HappyHorse 官方档位（provider-config.md「视频契约 — HappyHorse」）：四模式 = 四个模型 id。
// resolution 大写 P；ratio 九档；duration [3,15]；i2v 仅首帧（ratio 随首帧）；
// r2v 参考图 1-9；video-edit 视频×1 + 参考图 0-5、无 duration/ratio。
const HAPPYHORSE_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '4:5', '5:4', '9:21', '21:9'];
const HAPPYHORSE_BASE = {
  family: 'happyhorse' as const,
  resolutions: ['720P', '1080P'],
  durations: durationRange(3, 15),
  supportsAudio: false,
  supportsWatermark: true,
  supportsReferenceVideo: false,
  supportsReferenceAudio: false,
};

function happyhorseCaps(id: string): VideoControlCaps {
  if (id.includes('video-edit')) {
    return {
      ...HAPPYHORSE_BASE,
      modes: ['omni'],
      durations: [],
      ratios: [],
      supportsReferenceVideo: true,
      requiredInput: 'video-url',
      maxFrames: 0,
      maxRefImages: 5,
      maxRefVideos: 1,
    };
  }
  if (id.includes('r2v')) {
    return { ...HAPPYHORSE_BASE, modes: ['omni'], ratios: HAPPYHORSE_RATIOS, maxFrames: 0, requiredInput: 'image' };
  }
  if (id.includes('i2v')) {
    return { ...HAPPYHORSE_BASE, modes: ['firstlast'], ratios: [], maxFrames: 1, requiredInput: 'first' };
  }
  // t2v（及未知 happyhorse 变体按纯文生兜底）
  return { ...HAPPYHORSE_BASE, modes: ['firstlast'], ratios: HAPPYHORSE_RATIOS, maxFrames: 0 };
}

// OpenRouter 视频 API 是统一异步 job，参数档位随底层厂商差异极大（kling 只 720p、
// veo 到 4K、时长枚举各不同）。duration/resolution 隐藏走厂商默认档，避免把某一家的
// 枚举错发给另一家（400）；比例只留全厂商交集三档。
const OPENROUTER_VIDEO_CAPS: VideoControlCaps = {
  family: 'openrouter',
  modes: ['firstlast', 'omni'],
  durations: [],
  resolutions: [],
  ratios: ['16:9', '9:16', '1:1'],
  supportsAudio: true,
  supportsWatermark: false,
  supportsReferenceVideo: false,
  supportsReferenceAudio: false,
  maxFrames: 2,
};

const STANDARD_CAPS: VideoControlCaps = {
  family: 'standard',
  modes: ['firstlast', 'omni'],
  durations: [5],
  resolutions: ['720p'],
  ratios: ['16:9', '9:16', '1:1'],
  supportsAudio: false,
  supportsWatermark: false,
  supportsReferenceVideo: false,
  supportsReferenceAudio: false,
  maxFrames: 2,
};

// openai-hk kling 文档（docs/lab/kling.html）：t2v/i2v 比例七档、时长 "5"/"10"、
// mode std/pro（v2-master 不支持、v2-6 固定 pro）、sound 仅 v2-6、o1 走 omni-video 端点。
const KLING_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3'];

function klingCaps(id: string): VideoControlCaps {
  const isO1 = id.includes('o1');
  const isV26 = id.includes('v2-6');
  const isMaster = id.includes('master');
  return {
    family: 'kling',
    // 可灵无 seedance 那种全能参考矩阵：首尾帧模式覆盖 t2v（全空）/ i2v（image+image_tail）。
    modes: ['firstlast'],
    durations: [5, 10],
    resolutions: [],
    ratios: isO1 ? ['16:9', '9:16', '1:1'] : KLING_RATIOS,
    qualities: isV26 || isMaster ? undefined : ['std', 'pro'],
    supportsAudio: isV26,
    supportsWatermark: false,
    supportsReferenceVideo: false,
    supportsReferenceAudio: false,
    maxFrames: 2,
  };
}

// 可灵 3.0 / 4.0 新版接口（词元跳动 / 兔子转发 contents + settings，EvoLink 按任务拆 id）。
// 与服务端 video_caps.kling_spec 同一张表；契约见 provider-config.md「视频契约 — 可灵新版接口」。
const KLING_4_RATIOS = ['21:9', '16:9', '9:16', '1:1'];
const KLING_3_RATIOS = ['16:9', '9:16', '1:1'];

/** 可灵 3.0 / 4.0 系型号；不是则返回 null。兼容 kling-4.0-flash 与 kling-v4-flash-text-to-video 两种 id。 */
export function klingGeneration(id: string): 'v4' | 'v4-flash' | 'v3' | 'v3-turbo' | 'v3-omni' | null {
  const m = id.toLowerCase().replace(/_/g, '-');
  if (/^kling-v?4(?:[.-]0)?(?:-|$)/.test(m)) return m.includes('flash') ? 'v4-flash' : 'v4';
  if (/^kling-(?:v?3(?:[.-]0)?|o3)(?:-|$)/.test(m)) {
    if (m.includes('omni') || m.startsWith('kling-o3')) return 'v3-omni';
    return m.includes('turbo') ? 'v3-turbo' : 'v3';
  }
  return null;
}

function klingaiCaps(id: string, protocol: string): VideoControlCaps | null {
  const generation = klingGeneration(id);
  if (!generation) return null;
  // EvoLink：v3 / Turbo 没有参考任务；参考视频只收公网直链，本地上传走不通 → 不开视频槽。
  const evolink = protocol === 'evolink';
  const base = {
    family: 'klingai' as const,
    supportsWatermark: false,
    supportsReferenceAudio: false,
  };
  if (generation === 'v4' || generation === 'v4-flash') {
    const flash = generation === 'v4-flash';
    return {
      ...base,
      modes: ['firstlast', 'omni'],
      durations: durationRange(3, flash ? 20 : 30),
      resolutions: flash ? ['720p'] : ['720p', '1080p'],
      ratios: KLING_4_RATIOS,
      supportsAudio: false, // 4.x 恒音画同出，无关闭参数
      supportsReferenceVideo: !evolink,
      maxFrames: flash ? 1 : 2,
      maxRefImages: 10,
      maxRefVideos: evolink ? 0 : 5,
      maxMixedReferences: 15,
    };
  }
  if (generation === 'v3-omni') {
    return {
      ...base,
      modes: ['firstlast', 'omni'],
      durations: durationRange(3, 15),
      resolutions: evolink ? ['720p', '1080p'] : ['720p', '1080p', '4k'],
      ratios: KLING_3_RATIOS,
      supportsAudio: true,
      supportsReferenceVideo: !evolink,
      maxFrames: 2,
      maxRefImages: 7,
      maxRefVideos: evolink ? 0 : 1,
    };
  }
  const turbo = generation === 'v3-turbo';
  return {
    ...base,
    modes: ['firstlast'],
    durations: durationRange(3, 15),
    resolutions: turbo ? ['720p', '1080p'] : ['720p', '1080p', '4k'],
    ratios: KLING_3_RATIOS,
    supportsAudio: !turbo,
    supportsReferenceVideo: false,
    maxFrames: turbo ? 1 : 2,
  };
}

// Vidu Q4 / Q3 系列（兔子 /v1/videos 统一入口，2026-11-17 契约 + 2026-11-27 实测）。
// 与服务端 video_caps.vidu_spec 同表；adaptive 在参考模式下发 auto。
const VIDU_RATIOS_5 = ['16:9', '9:16', '1:1', '4:3', '3:4'];
const VIDU_RATIOS_5_AUTO = [...VIDU_RATIOS_5, 'adaptive'];
const VIDU_RATIOS_DRAMA = ['16:9', '9:16', 'adaptive'];

const VIDU_CAPS_MAP: Record<string, VideoControlCaps> = {
  'viduq4-preview': {
    family: 'vidu',
    modes: ['firstlast', 'omni'],
    durations: durationRange(3, 16),
    resolutions: ['540p', '720p', '1080p', '2K', '4K'],
    ratios: VIDU_RATIOS_5,
    supportsAudio: true,
    supportsWatermark: true,
    supportsReferenceVideo: false,
    supportsReferenceAudio: true,
    maxFrames: 1,
    maxRefImages: 15,
    maxRefVideos: 0,
    maxRefAudios: 3,
  },
  'viduq3-pro': {
    family: 'vidu',
    modes: ['firstlast'],
    durations: durationRange(1, 16),
    resolutions: ['540p', '720p', '1080p'],
    ratios: VIDU_RATIOS_5,
    supportsAudio: true,
    supportsWatermark: true,
    supportsReferenceVideo: false,
    supportsReferenceAudio: false,
    maxFrames: 2,
    maxRefImages: 0,
    maxRefVideos: 0,
    maxRefAudios: 0,
  },
  'viduq3-pro-fast': {
    family: 'vidu',
    modes: ['firstlast'],
    durations: durationRange(1, 16),
    resolutions: ['720p', '1080p'],
    ratios: [],
    supportsAudio: true,
    supportsWatermark: true,
    supportsReferenceVideo: false,
    supportsReferenceAudio: false,
    maxFrames: 2,
    maxRefImages: 0,
    maxRefVideos: 0,
    maxRefAudios: 0,
  },
  'viduq3-turbo': {
    family: 'vidu',
    modes: ['firstlast', 'omni'],
    durations: durationRange(1, 16),
    resolutions: ['540p', '720p', '1080p'],
    ratios: VIDU_RATIOS_5_AUTO,
    supportsAudio: true,
    supportsWatermark: true,
    supportsReferenceVideo: false,
    supportsReferenceAudio: false,
    maxFrames: 2,
    maxRefImages: 7,
    maxRefVideos: 0,
    maxRefAudios: 0,
  },
  viduq3: {
    family: 'vidu',
    modes: ['omni'],
    durations: durationRange(3, 16),
    resolutions: ['540p', '720p', '1080p'],
    ratios: VIDU_RATIOS_5_AUTO,
    supportsAudio: true,
    supportsWatermark: true,
    supportsReferenceVideo: false,
    supportsReferenceAudio: false,
    maxFrames: 0,
    maxRefImages: 7,
    maxRefVideos: 0,
    maxRefAudios: 0,
  },
  'viduq3-drama': {
    family: 'vidu',
    modes: ['omni'],
    durations: durationRange(2, 16),
    resolutions: ['720p', '1080p'],
    ratios: VIDU_RATIOS_DRAMA,
    supportsAudio: true,
    supportsWatermark: true,
    supportsReferenceVideo: false,
    supportsReferenceAudio: true,
    maxFrames: 0,
    maxRefImages: 7,
    maxRefVideos: 0,
    maxRefAudios: 3,
  },
  'viduq3-ad': {
    family: 'vidu',
    modes: ['omni'],
    durations: durationRange(3, 15),
    resolutions: ['720p', '1080p'],
    ratios: VIDU_RATIOS_5_AUTO,
    supportsAudio: false,
    supportsWatermark: true,
    supportsReferenceVideo: false,
    supportsReferenceAudio: false,
    maxFrames: 0,
    maxRefImages: 7,
    maxRefVideos: 0,
    maxRefAudios: 0,
  },
  'viduq3-mix': {
    family: 'vidu',
    modes: ['omni'],
    durations: durationRange(3, 15),
    resolutions: ['720p', '1080p'],
    ratios: VIDU_RATIOS_5_AUTO,
    supportsAudio: false,
    supportsWatermark: true,
    supportsReferenceVideo: false,
    supportsReferenceAudio: false,
    maxFrames: 0,
    maxRefImages: 7,
    maxRefVideos: 0,
    maxRefAudios: 0,
  },
};

export function isViduVideoModel(id: string): boolean {
  return id.trim().toLowerCase() in VIDU_CAPS_MAP;
}

const MAGI_2_RE = /^magi-2(?:-global|-(?:text-to-video|image-to-video|reference-to-video))?$/;
const MAGI_2_RATIOS = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'];

export function isMagiVideoModel(id: string): boolean {
  const bare = id.trim().toLowerCase().split('/').pop()!.replace(/_/g, '-');
  return MAGI_2_RE.test(bare);
}

const HAPPYWAN_UNIFIED_RE = /^happywan(?:-prime)?$/;
const HAPPYWAN_EVOLINK_RE = /^happywan-1\.0(?:-prime)?-(?:text-to-video|image-to-video|reference-video|video-edit|video-extend)$/;
const HAPPYWAN_ZZ_RE = /^happywan-(?:global-)?(standard|prime)-(t2v|i2v|r2v)$/;
const HAPPYWAN_RATIOS = ['adaptive', '16:9', '9:16', '1:1', '4:3', '3:4', '21:9'];
const HAPPYWAN_FIXED_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'];

export function isHappyWanVideoModel(id: string): boolean {
  const bare = id.trim().toLowerCase().split('/').pop()!.replace(/_/g, '-');
  return HAPPYWAN_UNIFIED_RE.test(bare) || HAPPYWAN_EVOLINK_RE.test(bare) || HAPPYWAN_ZZ_RE.test(bare);
}

function happywanCaps(id: string, protocol: string): VideoControlCaps | null {
  const bare = id.trim().toLowerCase().split('/').pop()!.replace(/_/g, '-');
  const openrouter = protocol === 'openrouter';
  const evolink = protocol === 'evolink';
  const zzMatch = HAPPYWAN_ZZ_RE.exec(bare);
  if (zzMatch) {
    const prime = zzMatch[1] === 'prime';
    const skuMode = zzMatch[2];
    const base = {
      known: true,
      family: 'happywan' as const,
      durations: durationRange(2, 45),
      resolutions: ['480p', '720p', '1080p'],
      ratios: HAPPYWAN_RATIOS,
      supportsAudio: true,
      supportsWatermark: false,
      supportsSeed: false,
    };
    if (skuMode === 't2v') {
      return {
        ...base,
        modes: ['firstlast'],
        supportsReferenceVideo: false,
        supportsReferenceAudio: false,
        maxFrames: 0,
      };
    }
    if (skuMode === 'i2v') {
      return {
        ...base,
        modes: ['firstlast'],
        supportsReferenceVideo: false,
        supportsReferenceAudio: false,
        maxFrames: 2,
        blockLastFrameOnly: true,
        requiredInput: 'first',
      };
    }
    return {
      ...base,
      modes: ['omni'],
      videoTasks: prime ? ['generate', 'edit', 'extend'] : ['generate', 'edit'],
      requiredInput: 'media',
      supportsReferenceVideo: true,
      supportsReferenceAudio: true,
      maxFrames: 0,
      maxRefImages: 50,
      maxRefVideos: 10,
      maxRefAudios: 10,
    };
  }
  if (!HAPPYWAN_UNIFIED_RE.test(bare) && !HAPPYWAN_EVOLINK_RE.test(bare)) return null;
  return {
    known: true,
    family: 'happywan',
    modes: ['firstlast', 'omni'],
    videoTasks: ['generate', 'edit', 'extend'],
    blockLastFrameOnly: false,
    durations: durationRange(2, 45),
    resolutions: openrouter || evolink ? ['480p', '720p', '1080p'] : ['480P', '720P', '1080P'],
    ratios: openrouter ? HAPPYWAN_FIXED_RATIOS : HAPPYWAN_RATIOS,
    supportsAudio: true,
    supportsWatermark: !openrouter && !evolink,
    supportsSeed: openrouter,
    supportsReferenceVideo: true,
    supportsReferenceAudio: true,
    maxFrames: 2,
    maxRefImages: 50,
    maxRefVideos: 10,
    maxRefAudios: 10,
  };
}

function magiCaps(id: string, protocol: string): VideoControlCaps | null {
  if (!isMagiVideoModel(id)) return null;
  const evolink = protocol === 'evolink';
  return {
    known: true,
    family: 'magi',
    modes: ['firstlast', 'omni'],
    durations: durationRange(4, 30),
    resolutions: ['1080p'],
    ratios: MAGI_2_RATIOS,
    supportsAudio: true,
    supportsWatermark: false,
    supportsSeed: !evolink,
    supportsReferenceVideo: !evolink,
    supportsReferenceAudio: !evolink,
    maxFrames: 2,
    maxRefImages: 10,
    maxRefVideos: evolink ? 0 : 5,
    maxRefAudios: evolink ? 0 : 5,
  };
}

function viduCaps(id: string): VideoControlCaps | null {
  return VIDU_CAPS_MAP[id.trim().toLowerCase()] ?? null;
}

export function videoControlCaps(
  modelId?: string | null, protocol?: string | null,
  cliEdition?: 'cn' | 'intl' | null, declared?: Pick<KeyModel, 'max_n' | 'max_refs'>,
): VideoControlCaps {
  const id = (modelId ?? '').toLowerCase();
  const p = protocol ?? '';
  if (p === 'web_account') return { ...STANDARD_CAPS, known: true, modes: ['omni'],
    resolutions: [], ratios: [], durations: [], maxFrames: 0, maxRefImages: declared?.max_refs ?? 0, maxCount: declared?.max_n ?? 1 };
  if (p === 'pippit_cli') return { ...STANDARD_CAPS, known: true, modes: ['omni', 'firstlast'],
    resolutions: [], ratios: [], durations: [], supportsAudio: false, maxFrames: 2,
    supportsReferenceVideo: true, supportsReferenceAudio: true };
  if (p === 'jimeng_cli') {
    const spec = jimengCaps('video', modelId, cliEdition);
    const refs = spec?.m2v_refs;
    return { ...STANDARD_CAPS, known: !!spec, maxCount: 1, modes: spec?.multimodal === false ? ['firstlast'] : ['firstlast', 'omni'],
      ratios: spec?.ratios ?? ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
      resolutions: spec?.resolutions ?? ['720p'], durations: durationRange(spec?.min_duration ?? 5, spec?.max_duration ?? 5),
      maxFrames: spec?.max_frames === 1 ? 1 : 2,
      supportsReferenceVideo: !!refs?.video, supportsReferenceAudio: !!refs?.audio,
      ...(refs ? { maxRefImages: refs.image ?? 0, maxRefVideos: refs.video ?? 0, maxRefAudios: refs.audio ?? 0 } : {}),
      cliEdition: cliEdition ?? undefined, vipResolutions: spec?.vip_resolutions };
  }
  // 显式协议优先：custom 模型 id 不含族关键词也能定族；id 仍用于族内分代（seedance 2.0 vs 1.5pro 等）。
  if (p === 'xai-video') return { ...STANDARD_CAPS, known: true, modes: ['firstlast'],
    maxFrames: id === 'grok-imagine-video-1.5' ? 2 : 1, maxCount: 1, supportsAudio: true,
    durations: durationRange(1, 15), ratios: ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9', '5:2'],
    resolutions: id.startsWith('grok-imagine-video-1.5') ? ['480p', '720p', '1080p'] : ['480p', '720p'] };
  if (p === 'minimax-video') return { ...STANDARD_CAPS, known: true, maxRefImages: 9, maxFrames: 2,
    maxCount: 1, supportsAudio: true, durations: durationRange(id === 'minimax-h3-max' ? 5 : 4, 15),
    ratios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
    resolutions: id === 'minimax-h3' ? ['768p', '2K'] : ['480p', '768p'] };
  if (p === 'agnes-video') return { ...STANDARD_CAPS, known: true, maxCount: 1, modes: ['firstlast', 'omni'], maxFrames: 2,
    maxRefImages: 5, maxRefVideos: 0, maxRefAudios: 3, supportsReferenceAudio: true, durations: durationRange(4, 12),
    ratios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'], resolutions: id === 'agnes-video-2.5' ? ['720P', '1080P', '1K', '2K'] : ['720P'] };
  if (p === 'modelscope-video') return { ...STANDARD_CAPS, known: true, maxCount: 1, modes: ['firstlast'],
    maxFrames: id.includes('t2v') ? 0 : 1, maxRefImages: 1,
    durations: id.includes('minimax') ? [3, 5, 10] : id.includes('ltx-2.3') ? [1, 2, 3, 4, 5, 10] : durationRange(1, 5),
    ratios: [], resolutions: ['768x1280', '1280x768'] };
  if (p === 'runninghub-app' || p === 'runninghub-workflow') return {
    ...STANDARD_CAPS, known: true, modes: ['omni'], maxCount: 1, maxFrames: 0, maxRefImages: 100,
    durations: [], ratios: [], resolutions: [], supportsReferenceVideo: false, supportsReferenceAudio: false,
    supportsAudio: false, supportsWatermark: false,
  };
  if (p === 'gemini-omni') return { ...STANDARD_CAPS, known: true, modes: ['firstlast', 'omni'], maxFrames: 2,
    maxRefImages: 6, durations: durationRange(3, 15), ratios: ['16:9', '9:16'], resolutions: ['360p', '720p', '1080p', '4k'] };
  if (p === 'seedance') return seedanceCaps(id);
  if (p === 'dashscope') return happyhorseCaps(id);
  if (p === 'kling') return klingCaps(id);
  if (p === 'happywan') return happywanCaps(id, p) ?? STANDARD_CAPS;
  if (p === 'magi' || p === 'zhenzhen-video') return happywanCaps(id, p) ?? magiCaps(id, p) ?? STANDARD_CAPS;
  if (p === 'klingai' || p === 'evolink') return happywanCaps(id, p) ?? magiCaps(id, p) ?? klingaiCaps(id, p) ?? STANDARD_CAPS;
  if (p === 'vidu') return viduCaps(id) ?? STANDARD_CAPS;
  if (p === 'openrouter') return happywanCaps(id, p) ?? OPENROUTER_VIDEO_CAPS;
  // 无协议 → 退回按 modelId 子串识别（命名 provider 历史调用兼容）。
  if (id.includes('seedance')) return seedanceCaps(id);
  if (id.includes('happyhorse')) return happyhorseCaps(id);
  if (isHappyWanVideoModel(id)) return happywanCaps(id, p) ?? STANDARD_CAPS;
  if (isMagiVideoModel(id)) return magiCaps(id, p) ?? STANDARD_CAPS;
  if (id.startsWith('kling')) return klingCaps(id);
  if (id in VIDU_CAPS_MAP) return VIDU_CAPS_MAP[id];
  return STANDARD_CAPS;
}

/** 时长是否为连续整数区间（≥3 档）：是则返回上下限，界面用滑杆；否则（如 5/10 两档）用分段按钮。 */
export function durationRangeOf(durations: number[]): { min: number; max: number } | null {
  if (durations.length < 3) return null;
  const min = durations[0];
  return durations.every((d, i) => d === min + i) ? { min, max: durations[durations.length - 1] } : null;
}

/** 把时长夹到该模型支持的档位：取最接近的一档（同距取较短）。切模型时用它，不再一律回到第一档。 */
export function nearestDuration(durations: number[], value: number): number {
  return durations.reduce((best, d) => (Math.abs(d - value) < Math.abs(best - value) ? d : best), durations[0]);
}

/** 可灵生成档位的中文标签。 */
export const VIDEO_QUALITY_LABELS: Record<VideoQuality, string> = {
  std: '标准',
  pro: '专家',
};

/** 各生成方式的中文标签（VideoControls 汇总弹窗用）。 */
export const VIDEO_MODE_LABELS: Record<VideoMode, string> = {
  firstlast: '首尾帧',
  omni: '全能参考',
};

export function videoModeLabel(caps: VideoControlCaps, mode: VideoMode): string {
  if (caps.requiredInput === 'video-url') return VIDEO_TASK_LABELS.edit;
  if (caps.requiredInput === 'image') return '参考图';
  if (mode === 'firstlast' && caps.maxFrames === 0) return '文生视频';
  if (mode === 'firstlast' && caps.maxFrames === 1) return '首帧';
  return VIDEO_MODE_LABELS[mode];
}

/** 比例的展示标签：adaptive 显示为中文，其余原样。 */
export function ratioLabel(ratio: string): string {
  return ratio === 'adaptive' ? '自适应' : ratio;
}

export interface VideoReferenceLimits {
  images: number;
  videos: number;
  audios: number;
  mixedTotal?: number;
}

export function videoReferenceLimits(
  caps: VideoControlCaps,
  mode: VideoMode,
): VideoReferenceLimits {
  if (mode === 'firstlast') {
    return { images: caps.maxFrames, videos: 0, audios: 0 };
  }
  return {
    images: caps.maxRefImages ?? 9,
    videos: caps.supportsReferenceVideo ? caps.maxRefVideos ?? 3 : 0,
    audios: caps.supportsReferenceAudio ? caps.maxRefAudios ?? 3 : 0,
    ...(caps.maxMixedReferences ? { mixedTotal: caps.maxMixedReferences } : {}),
  };
}

export function videoInputError(caps: VideoControlCaps, input: {
  firstFrame: boolean; images: number; videos: number; audios: number; task?: VideoTask;
}): string | null {
  const { firstFrame, images, videos, audios, task } = input;
  if (caps.requiredInput === 'first' && !firstFrame) return '请添加首帧图';
  if (caps.requiredInput === 'image' && !images) return '请添加参考图';
  // 本地编辑器只能选择本机文件。已有直链的历史任务仍能按原参数再次生成。
  if (caps.requiredInput === 'video-url') return 'HappyHorse 编辑仅支持公网视频直链';
  if (task && task !== 'generate' && caps.videoTasks?.includes(task)) {
    if (!videos) return task === 'edit' ? '请添加要编辑的视频' : '请添加要延长的视频';
    if (task === 'extend' && (images || audios)) return '延长视频时请移除图片和音频';
  }
  if (caps.requiredInput === 'media' && !images && !videos && !audios) return '请添加参考素材';
  if (caps.maxMixedReferences && images + videos + audios > caps.maxMixedReferences) {
    return `参考素材合计最多 ${caps.maxMixedReferences} 个`;
  }
  return null;
}

export function videoReferenceLimitLabel(limits: VideoReferenceLimits): string {
  const labels = [
    limits.images > 0 ? `最多 ${limits.images} 张图` : '不支持图片',
    limits.videos > 0 ? `最多 ${limits.videos} 个视频` : '不支持视频',
    limits.audios > 0 ? `最多 ${limits.audios} 段音频` : '不支持音频',
  ];
  if (limits.mixedTotal) labels.push(`混合最多 ${limits.mixedTotal} 个`);
  return labels.join(' · ');
}
