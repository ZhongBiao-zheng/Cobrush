import { isRunningHubMedia, runningHubBilling } from '@/lib/runninghub';
import type { KeyView } from '@/api/keys';
import { MAX_REF_IMAGES } from '@/components/studio/VideoReferenceAssets';
import type { AudioCaps } from '@/lib/audioCaps';
import { audioUnitPriceLabel, estimateGenerationCostForSubmission, formatGenerationCost } from '@/lib/generationCost';
import { MJ_IMAGES_PER_TASK, type ImageControlCaps, type Quality } from '@/lib/imageControlCaps';
import { imageSizeMode } from '@/lib/imageSizeMode';
import { routeChannel } from '@/lib/modelRoutes';
import { maxReferenceImages } from '@/lib/referenceLimits';
import type { VideoControlCaps, VideoMode, VideoQuality } from '@/lib/videoControlCaps';
import type { JobParams } from '@/schema/jobs';
import { clampImageCount } from './studioJobConfig';

/** 估价文案：「约 1.4¥」，金额写法与画布、用量同一个 formatGenerationCost。 */
export function costLabel(amount: number): string {
  return `约 ${formatGenerationCost(amount)}`;
}

/** 本次提交真正会发出的参考图张数上限；null = 这一栏不按通用参考图计（Agent、MJ、首尾帧）。
 *  切模型不截参考：超出的留在输入里置灰，提交时只取前 N 张。 */
export function referenceImageLimit({ agent, kind, videoMode, imageCaps, videoCaps, audioCaps, model }: {
  agent: boolean;
  kind: 'image' | 'video' | 'audio';
  videoMode: VideoMode;
  imageCaps: ImageControlCaps;
  videoCaps: VideoControlCaps;
  audioCaps?: AudioCaps | null;
  model: string;
}): number | null {
  if (agent) return null;
  if (kind === 'audio') return audioCaps?.maxReferenceImages ?? 0;
  if (kind === 'video') return videoMode === 'omni' ? videoCaps.maxRefImages ?? MAX_REF_IMAGES : null;
  return imageCaps.family === 'midjourney' ? null : imageCaps.maxRefImages ?? maxReferenceImages(model);
}

/** 提交按钮旁常显的估价（D7）：「4 张 · 约 1.4¥」或音频单价「1¥/分钟」；未计价、自动尺寸时返回 null。 */
export function studioEstimateLabel(input: {
  key: KeyView | undefined;
  modelId: string;
  kind: 'image' | 'video' | 'audio';
  imageCaps: ImageControlCaps;
  sizeParams: JobParams;
  count: number;
  quality: Quality;
  referenceImages: number;
  videoCaps: VideoControlCaps;
  videoCount: number;
  duration: number;
  videoResolution: string;
  videoRatio: string;
  videoQuality: VideoQuality;
  generateAudio: boolean;
  referenceVideos: number;
  audioParams?: JobParams;
}): string | null {
  const { key, modelId, imageCaps, videoCaps } = input;
  if (!key || !modelId) return null;
  const configured = key.models.find(item => item.id === modelId);
  if (key.provider === 'web_account') return configured?.price_label || '网页额度';
  if (configured && routeChannel(key, configured)?.model.protocol?.startsWith('modelscope-')) return '免费额度';
  if (isRunningHubMedia(key.models.find(model => model.id === modelId)?.protocol)) return runningHubBilling;
  if (input.kind === 'audio') {
    const selectedModel = key.models.find(item => item.id === modelId);
    const channel = selectedModel ? routeChannel(key, selectedModel) : null;
    const targetKey = channel?.key ?? key;
    const targetModel = channel?.model ?? selectedModel;
    return audioUnitPriceLabel({
      provider: {
        provider: targetKey.provider,
        baseUrl: targetKey.base_url,
        billingGroup: targetKey.billing_group,
      },
      model: { id: targetModel?.id ?? modelId, protocol: targetModel?.protocol },
      audioTask: typeof input.audioParams?.audio_task === 'string' ? input.audioParams.audio_task : undefined,
      hasReferenceVideo: input.referenceVideos > 0,
    });
  }
  if (input.kind === 'video') {
    const n = clampImageCount(input.videoCount);
    const cost = estimateGenerationCostForSubmission(key, modelId, 'video', {
      ...(videoCaps.durations.length > 0 ? { duration: input.duration } : {}),
      ...(videoCaps.resolutions.length > 0 ? { resolution: input.videoResolution } : {}),
      ...(videoCaps.ratios.length > 0 ? { ratio: input.videoRatio } : {}),
      n,
      ...(videoCaps.qualities ? { mode: input.videoQuality } : {}),
      ...(videoCaps.supportsAudio ? { generate_audio: input.generateAudio } : {}),
      ...(input.referenceVideos ? { reference_videos: Array(input.referenceVideos).fill('reference') } : {}),
    });
    return cost != null ? `${n} 条 · ${cost === 0 && modelId.startsWith('agnes-') ? '免费' : costLabel(cost)}` : null;
  }
  if (imageSizeMode(input.sizeParams) === 'auto') return null;
  const n = imageCaps.family === 'midjourney'
    ? MJ_IMAGES_PER_TASK
    : Math.min(imageCaps.maxCount ?? 4, clampImageCount(input.count));
  const cost = estimateGenerationCostForSubmission(key, modelId, 'image', {
    ...input.sizeParams,
    n,
    quality: imageCaps.qualities?.includes(input.quality) ? input.quality : undefined,
    ...(input.referenceImages ? { reference_images: Array(input.referenceImages).fill('reference') } : {}),
  });
  return cost != null ? `${n} 张 · ${cost === 0 && modelId.startsWith('agnes-') ? '免费' : costLabel(cost)}` : null;
}
