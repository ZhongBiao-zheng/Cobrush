import type { KeyView } from '@/api/keys';
import type { RoundConfig } from '@/components/studio/RoundList';
import { imageSizeMode } from '@/lib/imageSizeMode';
import { mjParamsFromJob } from '@/lib/mjParams';
import { imageFamily } from '@/lib/modelFamily';
import type { VideoFrameMode } from '@/lib/videoControlCaps';
import type { Job, JobParams } from '@/schema/jobs';
import { pathSegments } from '@/lib/pathName';

export interface ReferenceCounts { images: number; videos: number; audios: number }

const VIDEO_FRAME_MODES: readonly VideoFrameMode[] = ['auto', 'first', 'last', 'firstlast'];
const VIDEO_TASKS: readonly NonNullable<JobParams['video_task']>[] = ['generate', 'edit', 'extend'];
const IMAGE_SIZE_MODES: readonly NonNullable<JobParams['size_mode']>[] = ['auto', 'ratio', 'custom'];

/** 带视频/音频参考、或参考图没有帧语义（无 frame_mode / auto）→ 全能参考，否则首尾帧。 */
export function isOmniVideoConfig(frameMode: VideoFrameMode | undefined, counts: ReferenceCounts): boolean {
  return Boolean(
    counts.videos
    || counts.audios
    || (counts.images && (!frameMode || frameMode === 'auto'))
  );
}

/** RoundConfig 上三组参考路径的数量，供 isOmniVideoConfig 判定。 */
export function referencePathCounts(config: RoundConfig): ReferenceCounts {
  return {
    images: config.referenceImages.length,
    videos: config.referenceVideos?.length ?? 0,
    audios: config.referenceAudios?.length ?? 0,
  };
}

export function referenceImagesFor(job: Job): string[] {
  const params = job.params ?? {};
  const refs = [
    job.source_image,
    ...(Array.isArray(params.reference_images) ? params.reference_images : []),
  ].filter((value): value is string => typeof value === 'string' && value.length > 0);
  // 同一资产可能因 data root 迁移（旧仓 game-ui-ai-workflow → 分离后的 game-atelier）以不同前缀
  // 重复登记：source_image 存新路径（可渲染）、reference_images 仍是旧仓路径（文件已不在 → 裂图）。
  // 按尾段（角色/槽位/文件名）去重并保留首个（source_image 在前＝有效路径），消除历史里
  // 「一张有效 + 一张裂图」的重复缩略图。本地上传走 .runtime/uploads/<uuid> 尾段唯一，不会误并。
  const seen = new Set<string>();
  const out: string[] = [];
  for (const ref of refs) {
    const key = ref.startsWith('http') ? ref : pathSegments(ref).slice(-3).join('/');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out;
}

export function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
}

export function configForJob(job: Job, keys: KeyView[] = []): RoundConfig {
  const selectedKey = keys.find((item) => item.alias === job.alias);
  const selectedModel = selectedKey?.models.find((item) => item.id === job.model);
  const isVideo = job.kind === 'video';
  const isAudio = job.kind === 'audio';
  // 记录统一后更多 job 流经此处（含 skill 出图 / 乐观提交回包），params 缺省给 {} 兜底，免渲染期崩溃。
  const p = job.params ?? {};
  return {
    prompt: p.subject_prompt ?? job.prompt ?? '',
    ...(p.pippit_options ? { pippitOptions: p.pippit_options } : {}),
    ...(p.web_thread_link ? { webThreadLink: p.web_thread_link } : {}),
    ...(p.loras?.length ? { loras: p.loras, lorasSent: p.loras_sent } : {}),
    ...(p.workflow_inputs != null ? { workflowInputs: p.workflow_inputs } : {}),
    kind: isVideo ? 'video' : isAudio ? 'audio' : 'image',
    alias: job.alias,
    provider: job.provider,
    model: job.model,
    modelName: selectedModel?.name,
    ratio: typeof p.ratio === 'string' ? p.ratio : undefined,
    resolution: ['512', '1K', '2K', '3K', '4K', '8K'].includes(p.resolution ?? '') ? p.resolution as RoundConfig['resolution'] : undefined,
    size: typeof p.size === 'string' ? p.size : undefined,
    // 非法 size_mode 当缺省处理，交给 imageSizeMode 按 size 推断。
    sizeMode: imageSizeMode({ ...p, size_mode: enumValue(p.size_mode, IMAGE_SIZE_MODES) }),
    n: typeof p.n === 'number' ? clampImageCount(p.n, job.kind === 'image' ? 6 : 4) : undefined,
    quality: (p.quality === 'low' || p.quality === 'medium'
      || p.quality === 'high' || p.quality === 'xhigh' || p.quality === 'max' || p.quality === 'auto')
      ? p.quality
      : undefined,
    ...(p.complexity === 'low' || p.complexity === 'medium' || p.complexity === 'high' ? { complexity: p.complexity } : {}),
    ...(p.thinking_level === 'minimal' || p.thinking_level === 'medium' || p.thinking_level === 'high'
      ? { thinking_level: p.thinking_level } : {}),
    ...(p.output_format === 'gif' ? {
      output_format: 'gif' as const,
      ...(typeof p.frame_count === 'number' ? { frame_count: p.frame_count } : {}),
      ...(typeof p.frame_duration_ms === 'number' ? { frame_duration_ms: p.frame_duration_ms } : {}),
    } : {}),
    ...(p.background === 'transparent' ? { background: 'transparent' as const } : {}),
    referenceImages: referenceImagesFor(p.subjects?.length ? {
      ...job, params: { ...p, reference_images: p.reference_images?.slice(0,
        Math.max(0, p.reference_images.length - p.subjects.reduce((count, s) => count + s.item_ids.length, 0))) },
    } : job),
    sourceAssetTitle: typeof p.creation_asset_source_title === 'string'
      ? p.creation_asset_source_title
      : undefined,
    // 后端跑 job 时回写的静默改写提示（尺寸归一化 / 参考图截断）——两端 schema 早有此字段。
    warnings: stringList(p.warnings),
    // MJ 参数从 job 还原：编辑导入 / 再次生成不带上就等于拿默认值重出一张不一样的图。
    ...(imageFamily(job.model) === 'midjourney'
      ? {
          mjParams: mjParamsFromJob(p),
          mjFlags: typeof p.mj_flags === 'string' ? p.mj_flags : undefined,
          mjRefPaths: {
            sref: stringList(p.mj_sref),
            cref: stringList(p.mj_cref),
            oref: stringList(p.mj_oref),
          },
        }
      : {}),
    // 视频参数：再次生成时从原 job 还原（上面只认图片分辨率档位，视频的 720p/1080p 存这里）。
    // referenceVideos/Audios 给空数组而非 undefined，避免 onSubmitVideo 的 ?? 回落到当前表单文件。
    ...(isVideo
      ? {
          videoSeed: typeof p.seed === 'number' && p.seed >= 0 ? p.seed : undefined,
          duration: typeof p.duration === 'number' ? p.duration : undefined,
          videoResolution: typeof p.resolution === 'string' ? p.resolution : undefined,
          videoQuality: (p.mode === 'std' || p.mode === 'pro') ? p.mode : undefined,
          frameMode: enumValue(p.frame_mode, VIDEO_FRAME_MODES),
          videoTask: enumValue(p.video_task, VIDEO_TASKS),
          generateAudio: typeof p.generate_audio === 'boolean' ? p.generate_audio : undefined,
          referenceVideos: stringList(p.reference_videos),
          referenceAudios: stringList(p.reference_audios),
        }
      : {}),
    ...(isAudio
      ? {
          audioParams: {
            ...(p.audio_task != null ? { audio_task: p.audio_task } : {}),
            ...(typeof p.voice === 'string' ? { voice: p.voice } : {}),
            ...(typeof p.response_format === 'string' ? { response_format: p.response_format } : {}),
            ...(typeof p.speed === 'number' ? { speed: p.speed } : {}),
            ...(typeof p.loudness === 'number' ? { loudness: p.loudness } : {}),
            ...(typeof p.pitch === 'number' ? { pitch: p.pitch } : {}),
            ...(typeof p.subtitles === 'boolean' ? { subtitles: p.subtitles } : {}),
            ...(typeof p.dub_language === 'string' ? { dub_language: p.dub_language } : {}),
            ...(typeof p.dub_video === 'boolean' ? { dub_video: p.dub_video } : {}),
            ...(typeof p.instructions === 'string' ? { instructions: p.instructions } : {}),
            ...(typeof p.instrumental === 'boolean' ? { instrumental: p.instrumental } : {}),
            ...(typeof p.lyrics === 'string' ? { lyrics: p.lyrics } : {}),
            ...(typeof p.n === 'number' ? { n: p.n } : {}),
          },
          outputRoles: stringList(p.output_roles),
          audioTracks: Array.isArray(p.audio_tracks) ? p.audio_tracks : undefined,
          musicTracks: Array.isArray(p.music_tracks) ? p.music_tracks : undefined,
          referenceVideos: stringList(p.reference_videos),
          referenceAudios: stringList(p.reference_audios),
        }
      : {}),
  };
}

export function clampImageCount(value: unknown, max = 4): number {
  const parsed = typeof value === 'number' ? value : parseInt(String(value ?? 1), 10);
  if (!Number.isFinite(parsed)) return 1;
  return Math.min(max, Math.max(1, Math.floor(parsed)));
}

function enumValue<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return allowed.includes(value as T) ? value as T : undefined;
}
