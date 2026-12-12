import { isRunningHubMedia, runningHubBilling } from '@/lib/runninghub';
import type { KeyView } from '@/api/keys';
import { MAX_REF_IMAGES } from '@/components/studio/VideoReferenceAssets';
import type { AudioCaps } from '@/lib/audioCaps';
import { audioEstimateLabel, estimateGenerationCostForSubmission, formatGenerationCost } from '@/lib/generationCost';
import { MJ_IMAGES_PER_TASK, type ImageControlCaps, type Quality } from '@/lib/imageControlCaps';
import { imageSizeMode } from '@/lib/imageSizeMode';
import { routeChannel } from '@/lib/modelRoutes';
import { maxReferenceImages } from '@/lib/referenceLimits';
import { useGenerationEstimate } from '@/lib/useGenerationEstimate';
import { videoReferenceLimits, type VideoControlCaps, type VideoMode, type VideoQuality } from '@/lib/videoControlCaps';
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

interface StudioEstimateInput {
  alias: string;
  model: string;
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
  videoMode: VideoMode;
  duration: number;
  videoResolution: string;
  videoRatio: string;
  videoQuality: VideoQuality;
  generateAudio: boolean;
  referenceVideos: number;
  prompt: string;
  audioParams?: JobParams;
}

/** 按当前数量和参考素材计价，只发计价字段，不带提示词、真实文件路径或工作流输入。 */
function estimateParams(input: StudioEstimateInput): JobParams {
  const { imageCaps, videoCaps } = input;
  if (input.kind === 'video') {
    const references = Math.min(input.referenceVideos, videoReferenceLimits(videoCaps, input.videoMode).videos);
    return {
      ...(videoCaps.durations.length > 0 ? { duration: input.duration } : {}),
      ...(videoCaps.resolutions.length > 0 ? { resolution: input.videoResolution } : {}),
      ...(videoCaps.ratios.length > 0 ? { ratio: input.videoRatio } : {}),
      n: clampImageCount(input.videoCount),
      ...(videoCaps.qualities ? { mode: input.videoQuality } : {}),
      ...(videoCaps.supportsAudio ? { generate_audio: input.generateAudio } : {}),
      ...(references ? { reference_videos: Array(references).fill('reference') } : {}),
    };
  }
  if (input.kind === 'audio') return {};
  const { size_mode, size, ratio, resolution } = input.sizeParams;
  const limit = imageCaps.maxRefImages ?? maxReferenceImages(input.modelId);
  const references = imageCaps.family === 'midjourney' ? 0 : Math.min(input.referenceImages, limit);
  return {
    size_mode, size, ratio, resolution,
    ...(imageCaps.gifOutput && !references && input.sizeParams.output_format === 'gif'
      ? { output_format: 'gif' } : {}),
    n: imageCaps.family === 'midjourney' ? MJ_IMAGES_PER_TASK
      : Math.max(imageCaps.minCount ?? 1, clampImageCount(input.count, imageCaps.maxCount)),
    quality: imageCaps.qualities?.includes(input.quality) ? input.quality : undefined,
    ...(references ? { reference_images: Array(references).fill('reference') } : {}),
  };
}

function localEstimateLabel(input: StudioEstimateInput, params: JobParams): string | null {
  const { key, modelId } = input;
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
    return audioEstimateLabel({
      prompt: input.prompt,
      count: input.audioParams?.n,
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
  const cost = estimateGenerationCostForSubmission(key, modelId, input.kind, params);
  return cost != null ? (cost === 0 && modelId.startsWith('agnes-') ? '免费' : costLabel(cost)) : null;
}

/** Tuzi、OpenAI-HK 等由服务端快照计价。只在本地无报价时请求，自动尺寸仍不估。 */
export function useStudioEstimateLabel(input: StudioEstimateInput): string | null {
  const promptGif = input.imageCaps.gifViaPrompt && input.sizeParams.output_format === 'gif' && !input.referenceImages;
  const enabled = Boolean(input.key && input.model)
    && !(input.kind === 'image' && imageSizeMode(input.sizeParams) === 'auto' && !promptGif);
  const params = enabled ? estimateParams(input) : {};
  const local = enabled ? localEstimateLabel(input, params) : null;
  const remote = useGenerationEstimate(input.alias, input.model, params,
    enabled && !local && input.kind !== 'audio', input.kind === 'video' ? 'video' : 'image');
  return local ?? (remote != null ? costLabel(remote) : null);
}
