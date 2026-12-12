import { displaySubjectPrompt, SavedSubjectText } from '@/components/assets/SubjectMentions';
import type { Job, JobParams } from '@/schema/jobs';
import { type ButtonHTMLAttributes, forwardRef, Fragment, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AddImageIcon, AudioIcon, BookmarkIcon, CanvasIcon, CheckIcon, CopyIcon, DeleteIcon, DownloadIcon, EditIcon, FavoriteIcon, HideIcon, InfoIcon, MoreIcon, SaveAssetIcon, ShareIcon, ShowIcon, StopIcon, TextIcon, ToolsIcon, VideoIcon, WarningIcon, WorkflowIcon } from '@/components/ui/icons';
import { useLocation } from 'wouter';
import { request } from '@/api/http';
import { enqueueToolHandoff } from '@/tools/handoff';
import type { JobErrorAction } from '@/lib/errorPresentation';
import { useCopyFeedback } from '@/lib/useCopyFeedback';

import type { MjParams } from '@/lib/mjParams';
import type { VideoFrameMode } from '@/lib/videoControlCaps';
import { useVideoFrame } from '@/lib/videoFrame';
import type { AgentRound, GenMode, TimelineRound } from '@/lib/historyFilters';
import { isGalleryFavorited, isGalleryHidden } from '@/api/gallery';
import { formatBeijingTime } from '@/lib/time';
import { formatGenerationCost } from '@/lib/generationCost';
import { MetaTag } from '@/components/MetaTag';
import { ModelLogo } from '@/components/ProviderBrandIcon';
import { modelBrand, modelDisplayName } from '@/lib/modelCatalog';
import { COMPLEXITY_LABELS, QUALITY_LABELS, THINKING_LEVEL_LABELS } from '@/lib/imageControlCaps';
import { gifSummary } from './GptImage26Fields';
import { VIDEO_QUALITY_LABELS, ratioLabel } from '@/lib/videoControlCaps';
import type { RoundParameter } from '@/pages/studioParameterReuse';
import { imageSizeSummary } from '@/lib/imageSizeMode';
import { failureSummary } from '@/lib/failureSummary';
import {
  canonicalMentionLabel,
  createMentionTokenRegex,
  mentionKindFromToken,
  type MentionKind,
} from '@/lib/mentionTokens';

import { providerLabel } from '@/lib/providerLabels';
import { Lightbox, type LightboxMediaMeta } from '../Lightbox';
import {
  CompletionUnderlay,
  expectedDurationMs,
  ProgressLine,
  ResultVideo,
  RoundEnter,
  stageLabel,
  useLeavingRounds,
  useResultAspect,
} from './RoundMotion';
import { AnimatePresence, LayoutGroup, motion } from 'motion/react';
import { animate, clearOnFinish, MOTION_DURATION, MOTION_EASE, MOTION_SPRING, motionAvailable, prefersReducedMotion, shakeOnError, useAnimateOnChange } from '@/lib/motion';
import { Collapse } from '@/components/ui/collapse';
import { RevealImage } from '@/components/ui/reveal-image';
import { SwapIcon } from '@/components/ui/swap-icon';
import { SwapLabel } from '@/components/ui/swap-label';
import { Hint } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Disclosure } from '@/components/ui/disclosure';
import { DotFlow } from '@/components/ui/dot-flow';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { useRetained } from '@/components/ui/retained';
import { connectionFetch } from '@/api/connection';
import { AUDIO_TASK_LABELS, DUB_LANGUAGE_LABELS } from '@/components/audio/AudioSettings';
import { audioFormatLabel, audioSpeedLabel } from '@/lib/audioCaps';
import { pathFileName } from '@/lib/pathName';

const HISTORY_BATCH_SIZE = 30;
const MEDIA_ROOT_MARGIN = '600px 0px';
const HISTORY_LOAD_ROOT_MARGIN = '800px 0px 0px';

export interface RoundConfig {
  pippitOptions?: JobParams['pippit_options'];
  webThreadLink?: string;
  loras?: JobParams['loras'];
  lorasSent?: JobParams['loras_sent'];
  workflowInputs?: JobParams['workflow_inputs'];
  prompt: string;
  kind?: 'image' | 'video' | 'audio';
  alias?: string | null;
  provider?: string | null;
  model: string;
  modelName?: string;
  ratio?: string;
  resolution?: '512' | '1K' | '2K' | '3K' | '4K' | '8K';
  quality?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'auto';
  /** Nano Banana 3 / 2.1：思考等级，再次生成时原样回填。 */
  thinking_level?: 'minimal' | 'medium' | 'high';
  /** GPT Image 2.6：规划强度与 GIF 输出，字段名与 JobParams 一致，再次生成时原样回填。 */
  complexity?: 'low' | 'medium' | 'high';
  output_format?: 'gif';
  frame_count?: number;
  frame_duration_ms?: number;
  /** Seedream 5.5：transparent = 强制透明背景（其余值不展示）。 */
  background?: JobParams['background'];
  size?: string;
  sizeMode?: 'auto' | 'ratio' | 'custom';
  n?: number;
  referenceImages: string[];
  /** 使用创作资产时冻结的只读来源名称；不提供回跳或更新关系。 */
  sourceAssetTitle?: string;
  /** MJ 专属参数（family=midjourney）——「编辑导入 / 再次生成」靠它还原画师当时的选择，
   *  否则会拿默认值静默重出一张不一样的图。 */
  mjParams?: MjParams;
  /** 后端回写的真实 flag 串（如 "--ar 4:3 --v 8.2 --chaos 10"）。MJ 的参数全在 flag 里，
   *  不摊开显示的话画师从卡片上看不出这张是按什么参数出的。只读。 */
  mjFlags?: string;
  /** MJ 三个语义参考图的服务器路径（风格 / 角色 / Omni）——「再次生成」按原图复用，
   *  不带上就等于静默丢掉参考图重出一张。 */
  mjRefPaths?: { sref?: string[]; cref?: string[]; oref?: string[] };
  // 后端在跑 job 时回写的静默改写提示（尺寸被归一化 / 参考图被截断…）；只读展示，前端不产生。
  warnings?: string[];
  // 视频参数（kind=video）—— 再次生成时按原 job 完整还原；resolution 是图片语义（2K/4K），视频分辨率另存。
  duration?: number;
  videoResolution?: string;
  videoQuality?: 'std' | 'pro';
  frameMode?: VideoFrameMode;
  videoTask?: JobParams['video_task'];
  generateAudio?: boolean;
  videoSeed?: number;
  referenceVideos?: string[];
  referenceAudios?: string[];
  // 音频参数（kind=audio）与多产物角色映射。
  audioParams?: JobParams;
  outputRoles?: string[];
  audioTracks?: Array<{ track_id?: string; description?: string; duration_ms?: number }>;
  musicTracks?: Array<{ title?: string; lyrics?: string; duration_ms?: number }>;
}

export type RoundState = (
  | {
      kind: 'pending';
      mode?: GenMode;
      jobId?: string;
      startedAt: number;
      // 后端回写的真实进度卡点（sent=已提交上游 / downloading=产物下载中），无 job 或未提交时为空。
      progressPhase?: Job['progress_phase'];
      // 已按「停止」：后端登记了 cancel_requested_at，等 runner 在可中断点落 canceled。
      cancelRequested?: boolean;
      /** 本地占位：参考素材还在上传，任务尚未提交。 */
      uploading?: boolean;
      config: RoundConfig;
    }
  | {
      kind: 'done';
      mode?: GenMode;
      jobId: string;
      submittedAt: string;
      completedAt?: string | null;
      imagePaths: string[];
      generationCost?: number;
      runningHubCharge?: string;
      jimengCredits?: number | null;
      /** job.namespace === 'studio'：只有 Studio 自家出图能分享到团队库。 */
      shareable?: boolean;
      config: RoundConfig;
    }
  // canceled=画师主动停止（不是错误）：同一张卡，去掉警示色。
  | {
      kind: 'failed'; mode?: GenMode; jobId?: string; submittedAt: string;
      /** 原文：收进「查看技术详情」与「复制详情」。 */
      reason: string;
      canceled?: boolean; config?: RoundConfig;
      /** 一句原因 + 至多一个修复动作（按 error_code 选，见 presentJobError）。 */
      failure?: RoundFailure;
    }
) & {
  /** 本地提交时生成的客户端 id：占位、服务端任务、完成始终用它作 key，整卡不重挂。 */
  clientKey?: string;
};

export interface RoundFailure {
  message: string;
  action?: JobErrorAction;
}

/** 「加入画布」可选的目标画布。 */
export interface CanvasTarget {
  sharedBy?: string;
  projectId: string;
  name: string;
}

/** 出现过「生成中」的轮次第一次以失败出现时记下时刻，之后一直返回这个时刻；没经过生成中的历史记录返回 undefined。 */
function stampFailedAt(seenPending: Set<string>, failedAt: Map<string, number>, key: string): number | undefined {
  if (!seenPending.has(key)) return undefined;
  const known = failedAt.get(key);
  if (known !== undefined) return known;
  const now = Date.now();
  failedAt.set(key, now);
  return now;
}

/** 一轮记录的稳定 key：客户端 id 优先，其次 job_id。
 *  对话轮用 client_message_id：乐观轮与服务端确认后的正式轮共用它（turn_id 会从占位 id 换成正式 id），
 *  确认时整轮不重挂、不重播入场；正式 turn_id 仍只用于服务端操作。会话维度由 Studio 按会话 ID 给整个列表上 key。 */
function roundKey(round: TimelineRound): string {
  if (round.kind === 'agent') return `agent:${round.turn.client_message_id}`;
  if (round.clientKey) return round.clientKey;
  if (round.jobId) return round.jobId;
  return round.kind === 'pending' ? `pending-${round.startedAt}` : `${round.kind}-${round.submittedAt}`;
}

/** 生成中占位框的宽高比：按目标比例（"16:9"）→ 退回尺寸（"1024x1536"）→ 退回 1:1。
 *  别再固定 aspect-square，否则出竖图/宽图时占位是方框、出图后尺寸跳变。 */
// 一条记录上下三段：信息（提示词 + 参数标签）→ 结果 → 操作。
const ROUND_SECTION_CLASS = 'space-y-3';
const ROUND_HEADER_CLASS = 'flex flex-col gap-3 text-sm';
// 参考图只占提示词这一行的左侧——标签行与操作行始终从最左缘开始，有没有参考图都一样。
const ROUND_PROMPT_ROW_CLASS = 'flex items-start gap-4';
const ROUND_MEDIA_CLASS = 'flex flex-wrap gap-1';
const EMBEDDED_GRID_CLASS = 'grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4';
type EmbeddedMediaLayout = 'row' | 'grid';
/** 结果图拖到输入框当参考图：拖拽数据里放结果的服务器路径，落点按「用作参考」同一逻辑导入。 */
import { STUDIO_OUTPUT_DRAG_TYPE } from './studioDragTypes';
export { STUDIO_OUTPUT_DRAG_TYPE };

function buildLightboxMeta(item: {
  config: RoundConfig;
  jobId: string;
  submittedAt: string;
  completedAt?: string | null;
  generationCost?: number;
  runningHubCharge?: string;
  jimengCredits?: number | null;
}): LightboxMediaMeta {
  const { config, jobId, submittedAt, completedAt, generationCost } = item;
  const refs = allRefs(config).filter(isImagePath);
  const elapsedSec = submittedAt && completedAt
    ? Math.max(0, Math.round((Date.parse(completedAt) - Date.parse(submittedAt)) / 1000))
    : null;
  const sizeText = config.sizeMode === 'custom' && config.size
    ? config.size
    : [config.ratio, config.resolution].filter(Boolean).join(' · ') || config.size || undefined;
  const tags = [
    ...(config.lorasSent ? [typeof config.lorasSent === 'string' ? `LoRA ${config.lorasSent}` : Object.entries(config.lorasSent).map(([id, weight]) => `${id} ${weight}`).join('、')] : []),
    config.complexity ? COMPLEXITY_LABELS[config.complexity] : null,
    config.thinking_level ? `思考 ${THINKING_LEVEL_LABELS[config.thinking_level]}` : null,
    config.background === 'transparent' ? '透明背景' : null,
    config.output_format === 'gif' ? gifSummary(config) : null,
    config.sourceAssetTitle ? `来源：${config.sourceAssetTitle}` : null,
  ].filter((t): t is string => Boolean(t));
  const mjFlags = shownMjMetadata(config);
  return {
    title: '作品详情',
    prompt: config.prompt,
    model: config.modelName || modelDisplayName({ id: config.model }),
    modelId: config.model,
    provider: config.provider ? providerLabel(config.provider, config.alias ?? undefined) : (config.alias ?? undefined),
    dimensions: sizeText,
    quality: config.quality ? (QUALITY_LABELS[config.quality] ?? config.quality) : undefined,
    duration: elapsedSec != null && Number.isFinite(elapsedSec) ? `${elapsedSec}s` : undefined,
    cost: item.runningHubCharge ?? (item.jimengCredits != null ? `${item.jimengCredits} 积分` : generationCost != null ? formatGenerationCost(generationCost) : undefined),
    createdAt: submittedAt ? formatBeijingTime(submittedAt) : undefined,
    tags: tags.length > 0 ? tags : undefined,
    references: refs.length > 0 ? refs.map(path => ({ src: refImageSrc(path, jobId), alt: '参考图' })) : undefined,
    extra: mjFlags ? (
      <p className="break-words rounded-md bg-popover px-2.5 py-1.5 font-mono text-xs text-muted-foreground">{mjFlags}</p>
    ) : undefined,
  };
}
const ROUND_ACTIONS_CLASS = 'flex flex-wrap items-center gap-2';
const ROUND_RUN_META_CLASS = 'flex items-center gap-1.5 border-l border-border pl-3 text-xs tabular-nums text-muted-foreground';

function aspectStyle(config: RoundConfig): { aspectRatio: string } {
  const r = !config.sizeMode || config.sizeMode === 'ratio' ? config.ratio : undefined;
  if (r && /^\d+\s*:\s*\d+$/.test(r)) return { aspectRatio: r.replace(/\s*:\s*/, ' / ') };
  const m = config.sizeMode !== 'auto' ? config.size?.match(/^(\d+)\s*[x×]\s*(\d+)$/i) : null;
  if (m) return { aspectRatio: `${m[1]} / ${m[2]}` };
  return { aspectRatio: '1 / 1' };
}

type ParameterReuse = (config: RoundConfig, parameter: RoundParameter) => (() => void) | string | undefined;
type RegenerateHandler = (config: RoundConfig, failedJobId?: string, clientKey?: string) => void | Promise<void>;

function SpecChips({ config, reuseParameter, testId, children }: {
  config: RoundConfig; reuseParameter?: ParameterReuse; testId?: string; children?: ReactNode;
}) {
  const video = config.kind === 'video';
  const audio = config.kind === 'audio';
  const values: Array<{ parameter: RoundParameter; label: string }> = [
    { parameter: 'model', label: config.provider === 'chatgpt' ? 'GPT Image' : modelDisplayName({ id: config.model, name: config.modelName }) },
  ];
  const add = (parameter: RoundParameter, label: string | undefined) => {
    if (label) values.push({ parameter, label });
  };
  if (!audio) {
    add('size', video ? config.ratio && ratioLabel(config.ratio)
      : config.sizeMode === 'auto' || config.ratio || config.size
        ? imageSizeSummary({ size_mode: config.sizeMode ?? (!config.ratio && config.size !== 'auto' ? 'custom' : undefined), size: config.size, ratio: config.ratio }) : undefined);
    add('resolution', video ? config.videoResolution : config.resolution);
    if (video) add('duration', config.duration != null ? `${config.duration}s` : undefined);
    add('quality', video ? config.videoQuality && VIDEO_QUALITY_LABELS[config.videoQuality]
      : config.quality && QUALITY_LABELS[config.quality]);
    if (!video) {
      add('complexity', config.complexity && `规划 ${COMPLEXITY_LABELS[config.complexity]}`);
      add('thinking_level', config.thinking_level && `思考 ${THINKING_LEVEL_LABELS[config.thinking_level]}`);
      add('gif', gifSummary(config) ?? undefined);
      add('background', config.background === 'transparent' ? '透明背景' : undefined);
    }
    add('count', config.n != null ? `${config.n} 张` : undefined);
    if (video) add('audio', config.generateAudio != null ? config.generateAudio ? '有音频' : '无音频' : undefined);
  }
  const audioTags = audio ? [
    typeof config.audioParams?.audio_task === 'string' && config.audioParams.audio_task !== 'generate'
      ? (AUDIO_TASK_LABELS[config.audioParams.audio_task] ?? config.audioParams.audio_task)
      : null,
    typeof config.audioParams?.dub_language === 'string' && config.audioParams.dub_language
      ? (DUB_LANGUAGE_LABELS[config.audioParams.dub_language] ?? config.audioParams.dub_language)
      : null,
    typeof config.audioParams?.response_format === 'string' && config.audioParams.response_format
      ? audioFormatLabel(config.audioParams.response_format)
      : null,
    typeof config.audioParams?.speed === 'number' && config.audioParams.audio_task !== 'separate' && config.audioParams.audio_task !== 'dub'
      ? audioSpeedLabel(config.audioParams.speed)
      : null,
    config.audioParams?.instrumental === true ? '纯音乐' : null,
  ].filter((tag): tag is string => Boolean(tag)) : [];
  return (
    <div data-testid={testId} className="flex flex-wrap items-center gap-1.5 text-xs text-foreground">
      {config.webThreadLink?.startsWith('https://') && <a className="underline" href={config.webThreadLink} target="_blank" rel="noreferrer">小云雀网页任务</a>}
      {Boolean(config.loras?.length) && <MetaTag>LoRA ×{config.loras?.length}</MetaTag>}
      {config.provider === 'chatgpt' && <MetaTag>ChatGPT 订阅</MetaTag>}
      {config.provider === 'workbuddy' && <MetaTag>WorkBuddy 订阅</MetaTag>}
      {values.map(({ parameter, label }) => {
        const result = reuseParameter?.(config, parameter);
        const apply = typeof result === 'function' ? result : undefined;
        return <MetaTag key={parameter} className="inline-flex items-center gap-1"
          onClick={apply ?? (() => undefined)} disabled={!apply} disabledReason={typeof result === 'string' ? result : undefined}>
          {parameter === 'model' && (config.model?.startsWith('comfyui-') ? <WorkflowIcon size="sm" aria-hidden /> : <ModelLogo brand={modelBrand(config.model)} provider={config.provider ? { provider: config.provider, alias: config.alias ?? undefined } : null} size="sm" />)}
          {label}
        </MetaTag>;
      })}
      {audioTags.map(tag => <MetaTag key={tag}>{tag}</MetaTag>)}
      {children}
    </div>
  );
}

/** 嵌在 Agent 回合里的作品区顶栏：精简展示本批所用的模型与关键生成参数（不重复提示词或张数）。 */
function EmbeddedSpecMeta({ rounds, gridCountLabel }: { rounds: TimelineRound[]; gridCountLabel?: string }) {
  const configs = rounds.flatMap(r => (r.kind === 'agent' || !r.config ? [] : [r.config]));
  const models = new Map<string, RoundConfig>();
  for (const cfg of configs) {
    const label = cfg.provider === 'chatgpt' ? 'GPT Image' : modelDisplayName({ id: cfg.model, name: cfg.modelName });
    if (!models.has(label)) models.set(label, cfg);
  }
  const shared = (pick: (cfg: RoundConfig) => string | undefined): string | undefined => {
    if (configs.length === 0) return undefined;
    const first = pick(configs[0]);
    if (!first) return undefined;
    return configs.every(cfg => pick(cfg) === first) ? first : undefined;
  };
  const sharedTags = [
    shared(cfg => (cfg.kind === 'video'
      ? cfg.ratio && ratioLabel(cfg.ratio)
      : cfg.sizeMode === 'auto' || cfg.ratio || cfg.size
        ? imageSizeSummary({ size_mode: cfg.sizeMode ?? (!cfg.ratio && cfg.size !== 'auto' ? 'custom' : undefined), size: cfg.size, ratio: cfg.ratio })
        : undefined)),
    shared(cfg => (cfg.kind === 'video' ? cfg.videoResolution : cfg.resolution)),
    shared(cfg => (cfg.kind === 'video' && cfg.duration != null ? `${cfg.duration}s` : undefined)),
    shared(cfg => (cfg.kind !== 'video' && cfg.thinking_level ? `思考 ${THINKING_LEVEL_LABELS[cfg.thinking_level]}` : undefined)),
    shared(cfg => (cfg.kind !== 'video' && cfg.background === 'transparent' ? '透明背景' : undefined)),
  ].filter((tag): tag is string => Boolean(tag));

  if (models.size === 0 && !gridCountLabel) return null;
  return (
    <div data-testid="embedded-spec-meta" className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
      {[...models.entries()].map(([label, cfg]) => (
        <MetaTag key={label} className="text-foreground">
          {cfg.model?.startsWith('comfyui-')
            ? <WorkflowIcon size="sm" aria-hidden />
            : <ModelLogo brand={modelBrand(cfg.model)} provider={cfg.provider ? { provider: cfg.provider, alias: cfg.alias ?? undefined } : null} size="sm" />}
          {label}
        </MetaTag>
      ))}
      {sharedTags.map(tag => <MetaTag key={tag}>{tag}</MetaTag>)}
      {gridCountLabel && <span className="ml-auto text-xs tabular-nums text-muted-foreground">{gridCountLabel}</span>}
    </div>
  );
}

/** 来源提示词资产：描边标签，和实底的参数标签区分开。 */
function SourceChip({ title, testId }: { title: string; testId?: string }) {
  return (
    <span data-testid={testId} className="inline-flex items-center gap-1 rounded-sm border border-border px-2 py-0.5 text-muted-foreground">
      <BookmarkIcon size="sm" className="shrink-0" aria-hidden />
      <span className="sr-only">来源：</span>{title}
    </span>
  );
}

/** 记录所属的北京日期（YYYY-MM-DD），日期分组用。 */
function roundDate(round: TimelineRound): string {
  const iso = round.kind === 'pending'
    ? new Date(round.startedAt).toISOString()
    : round.submittedAt;
  return formatBeijingTime(iso).slice(0, 10);
}

function shownMjMetadata(config: RoundConfig): string {
  const flags = visibleMjFlags(config.mjFlags);
  const srefCode = config.mjParams?.srefCode.trim();
  const profile = config.mjParams?.profile.trim();
  const seed = config.mjParams?.seed.trim();
  const additions: string[] = [];
  if (srefCode) {
    additions.push(`--sref ${srefCode}`);
    if (config.mjParams?.sw !== null && config.mjParams?.sw !== undefined) {
      additions.push(`--sw ${config.mjParams.sw}`);
    }
  }
  if (profile && !/(?:^|\s)--(?:profile|p)(?:\s|$)/.test(flags)) {
    additions.push(`--profile ${profile}`);
  }
  if (seed && !/(?:^|\s)--seed(?:\s|$)/.test(flags)) additions.push(`--seed ${seed}`);
  return [flags, ...additions].filter(Boolean).join(' ');
}

export function RoundList({
  embedded = false,
  rounds,
  renderAgent,
  focusJobId,
  focusHighlight = false,
  favorites,
  onToggleFavorite,
  hiddenPaths,
  onToggleHidden,
  onDeleteFailed,
  onDismissLocal,
  onCancel,
  onReEdit,
  onUsePrompt,
  reuseParameter,
  onRegenerate,
  regenerateHint,
  onDeleteBatch,
  onDeleteResult,
  onFailureAction,
  onReuseReferences,
  onEditAsReference,
  onSavePromptAsset,
  onSaveResultAsset,
  onShareResult,
  canvasTargets,
  onAddToCanvas,
}: {
  embedded?: boolean;
  rounds: TimelineRound[];
  renderAgent?: (round: AgentRound) => ReactNode;
  focusJobId?: string;
  /** 深链定位到目标轮后的提示描边：true 时主题色描边 300ms 进，回到 false 时 150ms 淡出。 */
  focusHighlight?: boolean;
  favorites?: string[];
  onToggleFavorite?: (path: string) => void | Promise<void>;
  hiddenPaths?: string[];
  onToggleHidden?: (path: string) => void | Promise<void>;
  onDeleteFailed?: (jobId: string) => void | Promise<void>;
  /** 本地失败卡（提交前就失败、没有任务记录）：直接从列表移除。 */
  onDismissLocal?: (clientKey: string) => void;
  onCancel?: (jobId: string) => void | Promise<void>;
  onReEdit?: (config: RoundConfig, jobId?: string) => void | Promise<void>;
  /** 「使用提示词」：只填正文，不动模型、参数和参考。 */
  onUsePrompt?: (config: RoundConfig) => void;
  reuseParameter?: ParameterReuse;
  onRegenerate?: RegenerateHandler;
  /** 「再次生成」按钮的提示：模型名 · 约 x¥。 */
  regenerateHint?: (config: RoundConfig) => string;
  onDeleteBatch?: (jobId: string) => void | Promise<void>;
  /** 删一张结果（多张的一轮里只删这张；只剩一张时等同删这一轮）。 */
  onDeleteResult?: (jobId: string, path: string) => void | Promise<void>;
  onFailureAction?: (action: JobErrorAction, round: Extract<RoundState, { kind: 'failed' }>) => void;
  onReuseReferences?: (config: RoundConfig, jobId?: string) => void | Promise<void>;
  onEditAsReference?: (path: string) => void | Promise<void>;
  onSavePromptAsset?: (config: RoundConfig) => void;
  onSaveResultAsset?: SaveResultAssetHandler;
  /** index 是 imagePaths 下标（= Job.output_paths 下标），分享来源的 output_index 直接用它。 */
  onShareResult?: ShareResultHandler;
  canvasTargets?: CanvasTarget[];
  onAddToCanvas?: (jobId: string, index: number, projectId: string) => void | Promise<void>;
}) {
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const lightboxItems = useMemo(() => rounds.flatMap((round) => (
    round.kind === 'done' && round.config.kind !== 'video' && round.config.kind !== 'audio'
      ? round.imagePaths.map((path, index) => ({
        src: imageSrc(path),
        path,
        jobId: round.jobId,
        deletable: round.shareable !== false,
        config: round.config,
        submittedAt: round.submittedAt,
        completedAt: round.completedAt,
        generationCost: round.generationCost,
        runningHubCharge: round.runningHubCharge,
        jimengCredits: round.jimengCredits,
        name: pathFileName(path) || `${round.jobId}-${index + 1}.png`,
      }))
      : []
  )), [rounds]);
  const lightboxIndex = lightboxSrc ? lightboxItems.findIndex((item) => item.src === lightboxSrc) : -1;
  // 按身份记当前这张：Lightbox 删除时先翻页再回调，这里的闭包仍指向被删的那张。
  const lightboxCurrent = lightboxIndex >= 0 ? lightboxItems[lightboxIndex] : undefined;
  const [mountedHistoryCount, setMountedHistoryCount] = useState(HISTORY_BATCH_SIZE);
  const [historyAutoLoadArmed, setHistoryAutoLoadArmed] = useState(() => !focusJobId);
  const historySentinelRef = useRef<HTMLDivElement>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const roundsLengthRef = useRef(rounds.length);
  roundsLengthRef.current = rounds.length;
  const newestWindow = rounds.slice(-mountedHistoryCount);
  const focusedRound = focusJobId
    ? rounds.find((round) => round.kind === 'agent' ? round.jobs.some(job => job.job_id === focusJobId) : round.jobId === focusJobId)
    : undefined;
  const mountedRounds = focusedRound && !newestWindow.includes(focusedRound)
    ? [focusedRound, ...newestWindow]
    : newestWindow;
  const remainingCount = Math.max(0, rounds.length - mountedHistoryCount);
  const hasEarlierHistory = remainingCount > 0;
  useEffect(() => setHistoryAutoLoadArmed(!focusJobId), [focusJobId]);
  // 入场只给新到达的那一轮：排在已挂载记录之后、之前没见过的 key。首屏、往上加载的历史、
  // 深链置顶的记录都在已知记录之前或没有已知记录，不动。
  const mountedKeys = mountedRounds.map(roundKey);
  const knownKeys = useRef<Set<string> | null>(null);
  const known = knownKeys.current;
  let lastKnownIndex = -1;
  if (known) mountedKeys.forEach((key, index) => { if (known.has(key)) lastKnownIndex = index; });
  const enteringKeys = new Set(known && lastKnownIndex >= 0
    ? mountedKeys.slice(lastKnownIndex + 1).filter(key => !known.has(key))
    : []);
  useEffect(() => {
    const next = knownKeys.current ?? new Set<string>();
    for (const key of mountedKeys) next.add(key);
    knownKeys.current = next;
  });
  // 出现过「生成中」的轮次：完成时结果卡垫上占位交接层，结果在它上面淡入；历史记录直接显示。
  const seenPendingKeys = useRef(new Set<string>());
  // 失败交接按实际发生「生成中 → 失败」的那一刻计时：筛选藏起再放出、往上加载导致重挂时，
  // 只播还在有效期里的剩余部分，过了期就直接是提示行，不再重播一秒失败格。
  const failedAtByKey = useRef(new Map<string, number>());
  useEffect(() => {
    for (const round of rounds) {
      const key = roundKey(round);
      if (round.kind === 'pending') seenPendingKeys.current.add(key);
      // 失败时没挂载（在未加载的更早历史里）的轮次也从这一刻起算。
      else if (round.kind === 'failed') stampFailedAt(seenPendingKeys.current, failedAtByKey.current, key);
    }
  }, [rounds]);
  const failedAt = (key: string) => stampFailedAt(seenPendingKeys.current, failedAtByKey.current, key);
  const [leavingKeys, removeAfterFade] = useLeavingRounds();
  // 前后各一张先预取，翻页时新图多半已在缓存里，不经过空白。
  const lightboxNeighbours = useMemo(() => (lightboxIndex < 0 ? [] : [
    lightboxItems[lightboxIndex - 1]?.src,
    lightboxItems[lightboxIndex + 1]?.src,
  ].filter((src): src is string => Boolean(src))), [lightboxItems, lightboxIndex]);
  // 不循环：到头的一侧不给回调，大图层据此把那一侧箭头置灰。
  const lightboxStep = (offset: -1 | 1) => {
    const target = lightboxIndex < 0 ? undefined : lightboxItems[lightboxIndex + offset];
    return target ? () => setLightboxSrc(target.src) : undefined;
  };
  useEffect(() => {
    const sentinel = historySentinelRef.current;
    if (historyAutoLoadArmed || !hasEarlierHistory || !sentinel) return;
    const root = sentinel.closest('[data-studio-history-scroll]');
    if (!root) return;
    const armFromWheel = (event: Event) => {
      if ((event as WheelEvent).deltaY < 0) setHistoryAutoLoadArmed(true);
    };
    const captureTouchStart = (event: Event) => {
      const touch = (event as TouchEvent).touches[0];
      touchStartRef.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
    };
    const armFromTouch = (event: Event) => {
      const start = touchStartRef.current;
      const touch = (event as TouchEvent).touches[0];
      if (!start || !touch) return;
      const deltaX = touch.clientX - start.x;
      const deltaY = touch.clientY - start.y;
      // 历史在视口上方：手指向下拖才是向更早记录滚动。横向/反向轻扫不武装。
      if (deltaY > 8 && deltaY > Math.abs(deltaX)) setHistoryAutoLoadArmed(true);
    };
    const armFromKey = (event: Event) => {
      if (['ArrowUp', 'PageUp', 'Home'].includes((event as KeyboardEvent).key)) {
        setHistoryAutoLoadArmed(true);
      }
    };
    root.addEventListener('wheel', armFromWheel, { passive: true });
    root.addEventListener('touchstart', captureTouchStart, { passive: true });
    root.addEventListener('touchmove', armFromTouch, { passive: true });
    root.addEventListener('keydown', armFromKey);
    return () => {
      root.removeEventListener('wheel', armFromWheel);
      root.removeEventListener('touchstart', captureTouchStart);
      root.removeEventListener('touchmove', armFromTouch);
      root.removeEventListener('keydown', armFromKey);
    };
  }, [hasEarlierHistory, historyAutoLoadArmed]);
  // 复刻成熟无限列表的 loader-row 模式：顶部哨兵进入预加载区时再追加一页。
  // 观察器不随每批重建，一次进入只触发一次，避免哨兵停留时连续挂载全部历史。
  useEffect(() => {
    const sentinel = historySentinelRef.current;
    if (
      !historyAutoLoadArmed
      || !hasEarlierHistory
      || !sentinel
      || typeof IntersectionObserver === 'undefined'
    ) return;
    const root = sentinel.closest('[data-studio-history-scroll]');
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        setMountedHistoryCount((count) => Math.min(
          count + HISTORY_BATCH_SIZE,
          roundsLengthRef.current,
        ));
      },
      { root, rootMargin: HISTORY_LOAD_ROOT_MARGIN },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasEarlierHistory, historyAutoLoadArmed]);
  // 计划中的失败、取消和未产出的名额仍占原位，后续作品沿用自己的编号。
  const batch = useMemo(() => {
    const starts = new Map<string, number>();
    let planned = 0;
    let completed = 0;
    let includesVideo = false;
    if (embedded) {
      for (const round of rounds) {
        if (round.kind === 'agent') continue;
        const outputs = round.kind === 'done' ? round.imagePaths.length : 0;
        starts.set(roundKey(round), planned + 1);
        planned += Math.max(round.config?.n ?? 1, outputs);
        completed += outputs;
        includesVideo ||= round.config?.kind === 'video';
      }
    }
    return { starts, planned, completed, includesVideo };
  }, [embedded, rounds]);
  // 一旦换成网格就不再退回一排：删到 4 张以下时整组不再重排一次。
  const [gridLatched, setGridLatched] = useState(false);
  if (embedded && batch.planned >= 5 && !gridLatched) setGridLatched(true);
  const embeddedLayout: EmbeddedMediaLayout | undefined = embedded
    ? (gridLatched || batch.planned >= 5 ? 'grid' : 'row')
    : undefined;
  // 一排 → 网格是整组重排（尺寸、裁切都变）：容器 150ms 淡入接住，不硬切。
  const embeddedMediaRef = useRef<HTMLDivElement>(null);
  useAnimateOnChange(embeddedLayout, () => {
    const element = embeddedMediaRef.current;
    if (element) clearOnFinish(animate(element, { opacity: [0, 1] }, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle }), element, ['opacity']);
  }, { keepWhenReduced: true });

  // 嵌入式 Agent 网格的布局签名：只有本回合的卡片增删或状态切换时才变化，滚动与无关重渲染不触发 FLIP 投影。
  const embeddedLayoutDep = useMemo(() => {
    if (!embedded) return undefined;
    return rounds.map(r => {
      if (r.kind === 'agent') return '';
      if (r.kind === 'done') return `${roundKey(r)}:done:${r.imagePaths.join(',')}`;
      return `${roundKey(r)}:${r.kind}:${r.config?.n ?? 1}`;
    }).join('|');
  }, [embedded, rounds]);

  const renderMedia = (r: RoundState, mediaActive: boolean) => {
    const key = roundKey(r);
    const firstNumber = embeddedLayout === 'grid' ? batch.starts.get(key) : undefined;
    // 嵌在 Agent 回合里的结果没有单独的外层，删除不做整轮淡出。
    const fadeThen = <A extends unknown[]>(remove?: (...args: A) => void | Promise<void>) => (
      remove && !embedded ? (...args: A) => removeAfterFade(key, () => remove(...args)) : remove
    );
    return (
    <>
    {r.kind === 'pending' && (
      <PendingBatch
        round={r}
        embedded={embedded}
        embeddedLayout={embeddedLayout}
        embeddedLayoutDep={embeddedLayoutDep}
        firstNumber={firstNumber}
        showActions={!embedded || rounds.length === 1}
        onCancel={onCancel}
        onReEdit={onReEdit}
        onUsePrompt={onUsePrompt}
        reuseParameter={reuseParameter}
        onRegenerate={onRegenerate}
        regenerateHint={regenerateHint}
        onReuseReferences={onReuseReferences}
        mediaActive={mediaActive}
      />
    )}
    {r.kind === 'done' && (
      <DoneBatch
        round={r}
        embedded={embedded}
        embeddedLayout={embeddedLayout}
        embeddedLayoutDep={embeddedLayoutDep}
        firstNumber={firstNumber}
        showActions={!embedded || rounds.length === 1}
        favorites={favorites}
        onToggleFavorite={onToggleFavorite}
        hiddenPaths={hiddenPaths}
        onToggleHidden={onToggleHidden}
        onReEdit={onReEdit}
        onUsePrompt={onUsePrompt}
        reuseParameter={reuseParameter}
        onRegenerate={onRegenerate}
        regenerateHint={regenerateHint}
        onDeleteBatch={fadeThen(onDeleteBatch)}
        // 只有一张时删它就是删整轮：和操作行的「删除这一轮」一样先淡出。
        onDeleteResult={r.imagePaths.length === 1 ? fadeThen(onDeleteResult) : onDeleteResult}
        canvasTargets={canvasTargets}
        onAddToCanvas={onAddToCanvas}
        onLightbox={setLightboxSrc}
        justCompleted={seenPendingKeys.current.has(key)}
        onReuseReferences={onReuseReferences}
        onEditAsReference={onEditAsReference}
        onSavePromptAsset={onSavePromptAsset}
        onSaveResultAsset={onSaveResultAsset}
        onShareResult={onShareResult}
        mediaActive={mediaActive}
      />
    )}
    {r.kind === 'failed' && (
      <FailedCard
        firstNumber={firstNumber}
        round={r}
        failedAt={failedAt(key)}
        embedded={embedded}
        embeddedLayout={embeddedLayout}
        embeddedLayoutDep={embeddedLayoutDep}
        showActions={!embedded || rounds.length === 1}
        onDeleteFailed={fadeThen(onDeleteFailed)}
        onDismissLocal={fadeThen(onDismissLocal)}
        onReEdit={onReEdit}
        onUsePrompt={onUsePrompt}
        reuseParameter={reuseParameter}
        onRegenerate={onRegenerate}
        regenerateHint={regenerateHint}
        onFailureAction={onFailureAction}
        onReuseReferences={onReuseReferences}
        mediaActive={mediaActive}
      />
    )}
    </>
    );
  };
  if (rounds.length === 0) return null;
  const embeddedNeedsMediaActivation = embedded && rounds.some(r => r.kind !== 'agent' && needsMediaActivation(r));
  return (
    <>
      <div
        data-testid="studio-round-list"
        className={embedded ? "w-full space-y-2 text-left" : "content-swap-in mx-auto mt-8 mb-auto w-full min-w-0 max-w-[1024px] space-y-8 text-left"}
      >
        {hasEarlierHistory && (
          <div
            ref={historySentinelRef}
            data-testid="history-load-sentinel"
            aria-hidden="true"
            className="h-px w-full"
          />
        )}
        {embedded && (
          <EmbeddedSpecMeta
            rounds={rounds}
            gridCountLabel={embeddedLayout === 'grid'
              ? (batch.completed === batch.planned
                ? `共 ${batch.completed} ${batch.includesVideo ? '件' : '张'}作品`
                : `已产出 ${batch.completed} / ${batch.planned}`)
              : undefined}
          />
        )}
        {embedded ? <MediaActivationBoundary enabled={embeddedNeedsMediaActivation}>
          {/* 同一个网格里的占位格、失败格、结果格一套进退场：新格淡入，删掉的格淡出缩小，其余格用弹簧补位。 */}
          {active => <LayoutGroup><div ref={embeddedMediaRef} className={embeddedLayout === 'grid' ? EMBEDDED_GRID_CLASS : ROUND_MEDIA_CLASS}>
            <AnimatePresence initial={false}>{rounds.map(r => r.kind !== 'agent' && (
              <Fragment key={roundKey(r)}>{renderMedia(r, active)}</Fragment>
            ))}</AnimatePresence>
          </div></LayoutGroup>}
        </MediaActivationBoundary> : mountedRounds.map((r, index) => {
          const date = roundDate(r);
          const startsDate = index === 0 || roundDate(mountedRounds[index - 1]) !== date;
          const stableKey = mountedKeys[index];
          return (
            // data-round-job：首页作品深链（/studio?job=）滚动定位的锚点。
            <Fragment key={stableKey}>
            {/* 列表的 space-y-8 给每个子项加 2rem 下边距；组标题收成 0.75rem，贴近它带起的第一条记录 */}
            {!embedded && startsDate && <h3 data-testid="round-date" className="mb-3 text-xs tabular-nums text-muted-foreground">{date}</h3>}
            <RoundEnter enter={enteringKeys.has(stableKey)} leaving={leavingKeys.has(stableKey)}>
              <div className={r === focusedRound
                ? `rounded-xl outline-2 outline-offset-8 transition-[outline-color] ${focusHighlight ? 'outline-primary duration-300 ease-out' : 'outline-transparent duration-150'}`
                : undefined}>
              {r.kind === 'agent' ? renderAgent?.(r) : <MediaActivationBoundary jobId={r.jobId} enabled={needsMediaActivation(r)}>
                {(mediaActive) => (
                  renderMedia(r, mediaActive)
                )}
              </MediaActivationBoundary>}
              </div>
            </RoundEnter>
            </Fragment>
          );
        })}
      </div>
      {lightboxSrc && (
        <Lightbox
          src={lightboxSrc}
          sourceRect={() => visibleThumbnailRect(lightboxSrc)}
          onClose={() => setLightboxSrc(null)}
          onPrevious={lightboxStep(-1)}
          onNext={lightboxStep(1)}
          preloadSrcs={lightboxNeighbours}
          downloadName={lightboxCurrent?.name}
          counter={lightboxItems.length > 1 && lightboxIndex >= 0 ? { current: lightboxIndex + 1, total: lightboxItems.length } : undefined}
          meta={lightboxCurrent ? buildLightboxMeta(lightboxCurrent) : undefined}
          onUseAsReference={onEditAsReference && lightboxCurrent
            ? () => { void onEditAsReference(lightboxCurrent.path); } : undefined}
          onCopyPrompt={lightboxCurrent ? () => displaySubjectPrompt(lightboxCurrent.config.prompt) : undefined}
          onDelete={onDeleteResult && lightboxCurrent?.deletable
            ? () => { void onDeleteResult(lightboxCurrent.jobId, lightboxCurrent.path); } : undefined}
        />
      )}
    </>
  );
}

function PendingBatch({
  round, embedded, embeddedLayout, embeddedLayoutDep, firstNumber, showActions,
  onCancel,
  onReEdit,
  onUsePrompt,
  reuseParameter,
  onRegenerate,
  regenerateHint,
  onReuseReferences,
  mediaActive,
}: {
  embedded: boolean;
  embeddedLayout?: EmbeddedMediaLayout;
  embeddedLayoutDep?: string;
  firstNumber?: number;
  showActions: boolean;
  round: Extract<RoundState, { kind: 'pending' }>;
  onCancel?: (jobId: string) => void | Promise<void>;
  onReEdit?: (config: RoundConfig, jobId?: string) => void | Promise<void>;
  onUsePrompt?: (config: RoundConfig) => void;
  reuseParameter?: ParameterReuse;
  onRegenerate?: RegenerateHandler;
  regenerateHint?: (config: RoundConfig) => string;
  onReuseReferences?: (config: RoundConfig, jobId?: string) => void | Promise<void>;
  mediaActive: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const shownMjFlags = shownMjMetadata(round.config);
  const elapsedSec = Math.max(0, Math.floor((now - round.startedAt) / 1000));
  const submittedAt = formatBeijingTime(new Date(round.startedAt).toISOString()).slice(11);

  const cancel = round.jobId && onCancel && (
    <ActionButton
      data-testid="studio-cancel-round"
      disabled={round.cancelRequested}
      onClick={() => { void onCancel(round.jobId!); }}
    >
      <StopIcon size="sm" className="mr-1.5 fill-current" aria-hidden />
      <SwapLabel active={Boolean(round.cancelRequested)} on="停止中…" off="停止生成" />
    </ActionButton>
  );
  const isVideo = round.config.kind === 'video';
  const expectedMs = expectedDurationMs(
    round.config.kind,
    round.config.duration,
    typeof round.config.audioParams?.audio_task === 'string' ? round.config.audioParams.audio_task : undefined,
  );
  // 等待区只留一套信息：流动波点 + 底部渐近细条 + 阶段角标；耗时只在操作行显示一处。
  return (
      <section className={embedded ? "contents" : ROUND_SECTION_CLASS}>
        {!embedded && <div className={ROUND_HEADER_CLASS}>
          <div className={ROUND_PROMPT_ROW_CLASS}>
            <ReferenceStack
              config={round.config}
              jobId={round.jobId}
              onReuse={onReuseReferences}
              mediaActive={mediaActive}
            />
            <div className="min-w-0 flex-1">
              <MentionPrompt
                prompt={round.config.prompt}
                config={round.config}
                jobId={round.jobId}
                mediaActive={mediaActive}
                onUsePrompt={onUsePrompt ? () => onUsePrompt(round.config) : undefined}
              />
            </div>
          </div>
          <SpecChips testId="pending-spec-meta" config={round.config} reuseParameter={reuseParameter}>
            {round.config.sourceAssetTitle && <SourceChip title={round.config.sourceAssetTitle} />}
            {shownMjFlags && (
              <span className="basis-full break-words font-mono text-muted-foreground">{shownMjFlags}</span>
            )}
          </SpecChips>
        </div>}
        <div className={embedded ? "contents" : ROUND_MEDIA_CLASS}>
          {Array.from({ length: Math.max(1, round.config.n ?? 1) }, (_, i) => (
            <motion.div
              key={i}
              // 嵌在 Agent 回合里：新占格 4px 淡入（只给新到的格，打开历史不播），删除时与结果格同一套退场与补位。
              {...(embedded ? { ...EMBEDDED_TILE_MOTION, layoutDependency: embeddedLayoutDep } : { initial: false })}
              data-round-job={embedded && i === 0 ? round.jobId : undefined}
              data-testid={i === 0 && round.jobId ? `studio-pending-${round.jobId}` : undefined}
              data-skeleton
              aria-busy="true"
              style={embeddedLayout === 'grid' ? undefined : aspectStyle(round.config)}
              className={embeddedLayout === 'grid'
                ? 'relative flex aspect-square w-full items-center justify-center overflow-hidden rounded-lg'
                : 'relative flex w-[251.5px] items-center justify-center overflow-hidden rounded-md'}
            >
              <DotFlow seedKey={`${roundKey(round)}:${i}`} />
              {i === 0 && !showActions && cancel && <div className="absolute bottom-2 right-2">{cancel}</div>}
              <StageBadge label={`${firstNumber !== undefined ? `#${firstNumber + i} · ` : ''}${round.uploading ? '上传参考中…' : stageLabel(round.progressPhase, isVideo)}`} />
              <ProgressLine
                progressKey={roundKey(round)}
                startedAt={round.startedAt}
                expectedMs={expectedMs}
                phase={round.progressPhase}
                held={isVideo && !round.progressPhase}
              />
            </motion.div>
          ))}
        </div>
        {showActions && <div className={ROUND_ACTIONS_CLASS + (embedded ? " basis-full" : "")}>
          {!embedded && <ActionButton onClick={() => { void onReEdit?.(round.config, round.jobId); }}>重新编辑</ActionButton>}
          {!embedded && <RegenerateButton config={round.config} hint={regenerateHint} onClick={() => { void onRegenerate?.(round.config); }} />}
          {cancel}
          <Hint label="耗时 · 提交时间"><p data-testid="pending-run-meta" className={ROUND_RUN_META_CLASS}>
            {elapsedSec}s · {submittedAt}
          </p></Hint>
        </div>}
      </section>
  );
}

/** 结果缩略图此刻在屏上的位置（大图开合的起止点）：按地址找记录流里的那张图，不在视口里就是 null，大图原地淡出。 */
function visibleThumbnailRect(src: string): DOMRect | null {
  for (const image of Array.from(document.querySelectorAll<HTMLImageElement>('img'))) {
    if (image.getAttribute('src') !== src || image.closest('[role="dialog"]')) continue;
    const rect = image.getBoundingClientRect();
    if (rect.width > 0 && rect.bottom > 0 && rect.top < window.innerHeight) return rect;
  }
  return null;
}

/** 只有带视频产物或视频参考素材的轮次需要按视口启停（避免长列表同时挂大量 <video> / 抽帧）。
 *  纯图片轮次由 <img loading="lazy"> 自行懒加载，不建 IntersectionObserver，滚动时不触发无意义重渲染。 */
function needsMediaActivation(round: RoundState): boolean {
  const config = round.config;
  if (!config) return false;
  if (config.kind === 'video') return true;
  if (config.kind === 'audio' && config.outputRoles?.includes('video')) return true;
  return (config.referenceVideos?.length ?? 0) > 0;
}

function MediaActivationBoundary({
  jobId,
  enabled = true,
  children,
}: {
  jobId?: string;
  enabled?: boolean;
  children: (mediaActive: boolean) => ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [mediaActive, setMediaActive] = useState(() => !enabled || typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    if (!enabled) {
      setMediaActive(true);
      return;
    }
    const node = ref.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setMediaActive(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => setMediaActive(entry.isIntersecting),
      { rootMargin: MEDIA_ROOT_MARGIN },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled]);
  return (
    <div ref={ref} data-round-job={jobId ?? undefined}>
      {children(enabled ? mediaActive : true)}
    </div>
  );
}

function imageSrc(path: string) {
  return `/api/gallery/image?path=${encodeURIComponent(path)}`;
}

/** 固定卡片在 2× 屏只需 504px。高密度屏和更宽的网格保留 1024 档，大图与下载仍取原件。 */
function imagePreview(path: string, grid: boolean) {
  const url = imageSrc(path);
  return {
    src: `${url}&w=1024`,
    srcSet: `${url}&w=512 512w, ${url}&w=1024 1024w`,
    sizes: grid ? 'auto, 512px' : '252px',
  };
}

// 视频复用与图片相同的字节端点（output_paths 白名单内）。
function videoSrc(path: string) {
  return `/api/gallery/image?path=${encodeURIComponent(path)}`;
}

function isImagePath(path: string): boolean {
  return /\.(png|jpe?g|webp|gif|bmp|avif)(\?|#|$)/i.test(path);
}

function isAudioPath(path: string): boolean {
  return /\.(mp3|wav|m4a|ogg|flac|aac|opus)(\?|#|$)/i.test(path);
}

// 参考素材三类来源，分流到对应字节端点：
// - http(s) CDN 直链：原样返回
// - characters/* 与 studio/* 资产（skill 出图的参考＝角色立绘）：走 /api/gallery/image，
//   与结果图同端点（/api/raw 不带 job_id 只放行 .runtime/uploads/，角色绝对路径会 403 裂图）
// - 其余（.runtime/uploads/ 的画师临时上传）：走 /api/raw
function refImageSrc(path: string, jobId?: string) {
  if (path.startsWith('http')) return path;
  if (jobId) return `/api/raw?path=${encodeURIComponent(path)}&job_id=${encodeURIComponent(jobId)}`;
  if (/^(characters|studio)\//.test(path)) {
    return `/api/gallery/image?path=${encodeURIComponent(path)}`;
  }
  return `/api/raw?path=${encodeURIComponent(path)}`;
}

/** 参考缩略小图（18px–64px 槽位）走 256px WebP 缓存，大图查看仍走原图 refImageSrc。 */
function refThumbSrc(path: string, jobId?: string) {
  const full = refImageSrc(path, jobId);
  if (full.startsWith('http')) return full;
  return `${full}&w=256`;
}

// 历史参考堆叠合并三类素材（视频 round 常只有视频/音频参考，单看图片会整组消失）。
function allRefs(config: RoundConfig): string[] {
  return [
    ...config.referenceImages,
    ...(config.mjRefPaths?.sref ?? []),
    ...(config.mjRefPaths?.cref ?? []),
    ...(config.mjRefPaths?.oref ?? []),
    ...(config.referenceVideos ?? []),
    ...(config.referenceAudios ?? []),
  ];
}

const MJ_REFERENCE_FLAGS = new Set(['--sref', '--cref', '--oref']);
const MJ_REFERENCE_WEIGHT_FLAGS = new Set(['--sw', '--cw', '--ow']);

/** 参考图与权重已经由左侧缩略图表达，参数行只保留其余实际生效的 MJ 控制。 */
function visibleMjFlags(flags?: string): string {
  const tokens = flags?.trim().split(/\s+/).filter(Boolean) ?? [];
  const visible: string[] = [];
  for (let index = 0; index < tokens.length;) {
    const token = tokens[index];
    if (MJ_REFERENCE_FLAGS.has(token)) {
      index += 1;
      while (index < tokens.length && !tokens[index].startsWith('--')) index += 1;
      continue;
    }
    if (MJ_REFERENCE_WEIGHT_FLAGS.has(token)) {
      index += 2;
      continue;
    }
    visible.push(token);
    index += 1;
  }
  return visible.join(' ');
}

const REF_CARD_W = 46;
const REF_CARD_H = 58;
const REF_ROTATIONS = [-6, 5, -4, 7, -5, 4, -3, 6];
const REF_OVERLAP_REST = 30;
/** 散开步距 24：三张散开后最多多出 16px，正好落在与提示词之间的 gap-4 里，不盖字。 */
const REF_OVERLAP_HOVER = 22;
/** 历史里最多叠 3 张，其余记在第 3 张的 +N 上；全部在大图里翻看。 */
const REF_STACK_VISIBLE = 3;
/** 悬停放大与图片卡片统一 1.02：散开已经交代了「可以看」，当前那张只靠微放大和提到最上层区分。 */
const HOVER_SCALE = 1.02;

// 出图历史里提示词左侧的参考图堆叠：未 hover 重叠旋转成一叠；hover 时轻幅散开、当前那张微放大；点击在大图里翻看全部（或整组复用）。
function ReferenceStack({
  config,
  jobId,
  onReuse,
  mediaActive,
}: {
  config: RoundConfig;
  jobId?: string;
  onReuse?: (config: RoundConfig, jobId?: string) => void | Promise<void>;
  mediaActive: boolean;
}) {
  const refs = allRefs(config);
  const [hover, setHover] = useState(false);
  const [active, setActive] = useState<number | null>(null);
  const [viewing, setViewing] = useState<number | null>(null);
  if (refs.length === 0) return null;
  const shown = refs.slice(0, REF_STACK_VISIBLE);
  const extra = refs.length - shown.length;
  const images = refs.filter(isImagePath);
  // 点 +N 那张从第一张没露出来的开始看。
  const target = (i: number) => (i === shown.length - 1 && extra > 0 ? refs[REF_STACK_VISIBLE] : refs[i]);
  const view = (src: string) => {
    const index = images.indexOf(src);
    if (index >= 0) setViewing(index);
    else if (images.length) setViewing(0);
  };
  const viewingSrc = viewing === null ? null : images[viewing];
  return (
    <>
      {/* 单击看大图；复用（会替换输入框里的参考）是独立的按钮，悬停浮现，不和查看混在一次点击里。 */}
      <div className="group/stack relative shrink-0">
        <Hint label={images.length ? '查看大图' : undefined}><Button variant="bare"
          type="button"
          data-testid="reference-stack"
          aria-label="查看参考大图"
          onClick={() => view(target(active ?? 0))}
          onMouseEnter={() => setHover(true)}
          onMouseLeave={() => { setHover(false); setActive(null); }}
          style={{
            width: REF_CARD_W + Math.max(0, shown.length - 1) * (REF_CARD_W - REF_OVERLAP_REST),
            height: REF_CARD_H,
          }}
          className="group relative z-20 flex shrink-0 cursor-pointer items-center border-0 bg-transparent p-0"
        >
          {shown.map((src, i) => {
            const angle = REF_ROTATIONS[i % REF_ROTATIONS.length];
            const isActive = active === i;
            const scale = isActive ? HOVER_SCALE : 1;
            return (
              <span
                key={i}
                onMouseEnter={() => setActive(i)}
                onClick={e => {
                  e.stopPropagation();
                  view(target(i));
                }}
                style={{
                  width: REF_CARD_W,
                  height: REF_CARD_H,
                  left: 0,
                  top: 0,
                  zIndex: isActive ? 30 : i,
                  transform: `translateX(${i * (REF_CARD_W - (hover ? REF_OVERLAP_HOVER : REF_OVERLAP_REST))}px) rotate(${angle}deg) scale(${scale})`,
                  transformOrigin: 'center',
                }}
                className="absolute block overflow-hidden rounded-lg border-[1.5px] border-white bg-card transition-transform duration-200 ease-in-out"
              >
                <RefThumb src={src} jobId={jobId} mediaActive={mediaActive} />
                {i === shown.length - 1 && extra > 0 && (
                  <span data-testid="reference-stack-more" className="absolute inset-0 grid place-items-center bg-scrim text-xs font-medium tabular-nums text-white">
                    +{extra}
                  </span>
                )}
              </span>
            );
          })}
        </Button></Hint>
        {onReuse && <Hint label="复用参考"><Button variant="secondary" size="icon"
          type="button"
          aria-label="复用这组参考素材"
          onClick={() => { void onReuse(config, jobId); }}
          className="absolute -bottom-1.5 -right-1.5 z-30 size-8 rounded-full bg-scrim text-white transition-opacity duration-150 opacity-0 group-hover/stack:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
        ><AddImageIcon size="sm" aria-hidden /></Button></Hint>}
      </div>
      {viewing !== null && viewingSrc && <Lightbox
        src={refImageSrc(viewingSrc, jobId)}
        onClose={() => setViewing(null)}
        onPrevious={viewing > 0 ? () => setViewing(viewing - 1) : undefined}
        onNext={viewing < images.length - 1 ? () => setViewing(viewing + 1) : undefined}
        counter={{ current: viewing + 1, total: images.length }}
        preloadSrcs={[images[viewing - 1], images[viewing + 1]].filter(Boolean).map(src => refImageSrc(src, jobId))}
        bottomActions={onReuse && <Hint label="复用参考"><Button size="icon" variant="ghost" aria-label="复用这组参考素材" className="size-8 rounded-full"
          onClick={() => { setViewing(null); void onReuse(config, jobId); }}><AddImageIcon size="sm" aria-hidden /></Button></Hint>}
      />}
    </>
  );
}

// ---- 提示词 @引用只读 chip（与输入框 PromptInput 的 chip 同款视觉）----

// 提交链路会把 @视频1 序列化成 视频1（厂商契约要的形态），job 里存的是序列化后的
// prompt —— 所以这里 @ 可选；误伤靠「只有对应参考素材真实存在才 chip 化」兜底。
function mentionRefPath(config: RoundConfig, kind: MentionKind, n: number): string | null {
  const list = kind === 'image' ? config.referenceImages
    : kind === 'video' ? config.referenceVideos
    : config.referenceAudios;
  return list?.[n - 1] ?? null;
}

type MentionHover = { kind: MentionKind; path: string; left: number; top: number };

const PROMPT_HOVER_INTENT_MS = 200;
const PROMPT_OVERLAY_MAX_H = 480;
const PROMPT_OVERLAY_FADE = {
  initial: { opacity: 0 },
  animate: { opacity: 1 },
  exit: { opacity: 0 },
  transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle },
} as const;

type PromptOverlayPlace = { left: number; width: number; top: number; maxHeight: number; areaTop: number; areaBottom: number };

/** 全文浮层只落在历史区能看见内容的范围里：上沿让出查询条、下沿让出输入壳（即滚动容器上下的留白）。 */
function promptOverlayPlace(anchor: HTMLElement): PromptOverlayPlace {
  const rect = anchor.getBoundingClientRect();
  let areaTop = 8;
  let areaBottom = window.innerHeight - 8;
  const scroller = anchor.closest<HTMLElement>('[data-studio-history-scroll]');
  if (scroller) {
    const box = scroller.getBoundingClientRect();
    const style = getComputedStyle(scroller);
    areaTop = Math.max(areaTop, box.top + parseFloat(style.paddingTop));
    areaBottom = Math.min(areaBottom, box.bottom - parseFloat(style.paddingBottom));
  }
  return {
    left: rect.left - 13,
    width: rect.width + 26,
    top: Math.max(areaTop, rect.top - 9),
    maxHeight: Math.max(120, Math.min(PROMPT_OVERLAY_MAX_H, areaBottom - areaTop)),
    areaTop,
    areaBottom,
  };
}

/** 历史记录里的提示词：@图片N/@图N/@视频N/@音频N 渲染成同款 chip。
 *  真被两行截断的才在悬停时浮出全文（限高可滚动、底部常驻操作，点一下固定）；没截断的只在行尾浮现「使用提示词」，不遮下方参数。 */
function MentionPrompt({
  prompt,
  config,
  jobId,
  mediaActive,
  onUsePrompt,
}: {
  prompt: string;
  config: RoundConfig;
  jobId?: string;
  mediaActive: boolean;
  onUsePrompt?: () => void;
}) {
  const [hover, setHover] = useState<MentionHover | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [place, setPlace] = useState<PromptOverlayPlace | null>(null);
  const [pinned, setPinned] = useState(false);
  const [copyState, copy] = useCopyFeedback();
  const containerRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLParagraphElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  // 意图延迟：鼠标扫过记录列表时不让浮层一路闪；停留 200ms 才浮现。
  const intentTimer = useRef<number | null>(null);
  const clearIntent = () => {
    if (intentTimer.current !== null) window.clearTimeout(intentTimer.current);
    intentTimer.current = null;
  };
  useEffect(() => clearIntent, []);

  // 截断与否按实际排版量：同一段字在宽窄窗口里可能一行放得下，也可能被截。
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el) return;
    const measure = () => setTruncated(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [prompt]);

  // 浮层按自身实际高度贴在可视范围内：下方放不下就整体上移。
  useLayoutEffect(() => {
    const height = overlayRef.current?.offsetHeight;
    if (!place || !height) return;
    const top = Math.max(place.areaTop, Math.min(place.top, place.areaBottom - height));
    if (top !== place.top) setPlace({ ...place, top });
  }, [place]);

  const open = place !== null;
  useEffect(() => {
    if (!open) return;
    const close = () => { setPlace(null); setPinned(false); };
    const inside = (target: EventTarget | null) => target instanceof Node && Boolean(overlayRef.current?.contains(target));
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
    const onPointerDown = (event: PointerEvent) => { if (!inside(event.target)) close(); };
    // 浮层是 fixed 定位：历史区一滚动位置就对不上，直接收起。
    const onScroll = (event: Event) => { if (!inside(event.target)) close(); };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  const parts = useMemo(() => {
    const out: Array<string | { label: string; kind: MentionKind; path: string }> = [];
    let last = 0;
    for (const m of prompt.matchAll(createMentionTokenRegex(true))) {
      // 引用的素材不存在 → 当普通文本，不 chip 化（防止正文里碰巧出现"视频1"被误伤）。
      const kind = mentionKindFromToken(m[1]);
      const path = mentionRefPath(config, kind, parseInt(m[2], 10));
      if (!path) continue;
      if (m.index! > last) out.push(prompt.slice(last, m.index));
      out.push({ label: canonicalMentionLabel(m[1], m[2]), kind, path });
      last = m.index! + m[0].length;
    }
    if (last < prompt.length) out.push(prompt.slice(last));
    return out;
  }, [prompt, config]);

  const renderParts = () =>
    parts.map((part, i) =>
      typeof part === 'string' ? (
        <SavedSubjectText key={i} text={part} />
      ) : (
        <MentionChip
          key={i}
          label={part.label}
          kind={part.kind}
          path={part.path}
          jobId={jobId}
          onHover={setHover}
          mediaActive={mediaActive}
        />
      ),
    );

  return (
    <>
      <div
        ref={containerRef}
        data-testid="round-prompt-container"
        className="group/prompt relative"
        onMouseEnter={() => {
          clearIntent();
          if (!truncated || place) return;
          intentTimer.current = window.setTimeout(() => {
            if (!containerRef.current) return;
            setPinned(false);
            setPlace(promptOverlayPlace(containerRef.current));
          }, PROMPT_HOVER_INTENT_MS);
        }}
        onMouseLeave={() => {
          clearIntent();
          if (!pinned) setPlace(null);
        }}
      >
        <p ref={textRef} className="line-clamp-2 text-sm leading-6 text-foreground">
          {renderParts()}
          {/* 行尾常驻占位：没截断时悬停浮现，不挪动排版也不盖住下方参数；截断时由全文浮层提供。 */}
          {onUsePrompt && <UsePromptButton onClick={onUsePrompt} inline hidden={truncated} />}
        </p>
        {/* 浮层挂到 body，不受历史区层叠与输入壳遮挡；在 React 树里仍是这一行的子节点，移进浮层不算离开。 */}
        {createPortal(
          <AnimatePresence>
          {place && (
            <motion.div
              key="full"
              ref={overlayRef}
              {...PROMPT_OVERLAY_FADE}
              data-testid="round-prompt-expanded"
              data-pinned={pinned || undefined}
              onClick={() => setPinned(true)}
              style={{ left: place.left, top: place.top, width: place.width, maxHeight: place.maxHeight }}
              className={`shell-glow fixed z-50 flex flex-col overflow-hidden rounded-xl border bg-popover text-sm leading-6 text-foreground ${pinned ? 'border-primary/40' : 'border-border'}`}
            >
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-2">
                <p className="whitespace-pre-wrap break-words">
                  {renderParts()}
                </p>
              </div>
              <div className="flex shrink-0 items-center justify-end gap-1 border-t border-border px-2 py-1">
                <Hint label={copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制'}>
                  <Button variant="ghost" size="icon" type="button" aria-label="复制提示词"
                    onClick={() => copy(displaySubjectPrompt(prompt))}
                    className="size-6 text-muted-foreground hover:text-foreground">
                    <SwapIcon swapKey={copyState === 'copied'} variant="pop">{copyState === 'copied' ? <CheckIcon size="sm" aria-hidden /> : <CopyIcon size="sm" aria-hidden />}</SwapIcon>
                  </Button>
                </Hint>
                {onUsePrompt && <UsePromptButton onClick={() => { setPlace(null); onUsePrompt(); }} />}
              </div>
            </motion.div>
          )}
          </AnimatePresence>,
          document.body,
        )}
      </div>
      {hover && createPortal(
        <div
          data-testid="round-mention-preview"
          className="fixed z-50 pointer-events-none"
          style={{ left: hover.left, top: hover.top - 8, transform: 'translate(-50%, -100%)' }}
        >
          {hover.kind === 'video' ? (
            <video
              src={refImageSrc(hover.path, jobId)}
              autoPlay
              muted
              loop
              playsInline
              className="h-[150px] rounded-lg border border-border bg-card"
            />
          ) : hover.kind === 'image' ? (
            <img
              src={refImageSrc(hover.path, jobId)}
              alt=""
              className="h-[150px] rounded-lg border border-border bg-card object-contain"
            />
          ) : (
            <div className="flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-sm text-muted-foreground">
              <AudioIcon aria-hidden />
              <span className="max-w-[180px] truncate">{pathFileName(hover.path)}</span>
            </div>
          )}
        </div>,
        document.body,
      )}
    </>
  );
}

/** 只把提示词正文填进输入框，不换模型、参数和参考。 */
function UsePromptButton({ onClick, inline = false, hidden = false }: { onClick: () => void; inline?: boolean; hidden?: boolean }) {
  const reveal = hidden
    ? 'invisible'
    : 'opacity-0 transition-opacity duration-150 group-hover/prompt:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100';
  return (
    <Button
      variant="ghost"
      size="sm"
      type="button"
      data-testid={hidden ? undefined : 'round-use-prompt'}
      aria-hidden={hidden || undefined}
      onClick={onClick}
      className={`h-6 shrink-0 gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-secondary hover:text-foreground ${inline ? `ml-2 align-top ${reveal}` : ''}`}
    >
      <TextIcon size="sm" aria-hidden />
      使用提示词
    </Button>
  );
}

/** 「再次生成」按旧配置直接提交，不改输入壳；提示里写清用的是哪个模型、大概多少钱。 */
function RegenerateButton({ config, hint, onClick }: {
  config: RoundConfig; hint?: (config: RoundConfig) => string; onClick: () => void;
}) {
  const button = <ActionButton onClick={onClick}>再次生成</ActionButton>;
  return hint ? <Hint label={hint(config)}>{button}</Hint> : button;
}

function MentionChip({ label, kind, path, jobId, onHover, mediaActive }: {
  label: string;
  kind: MentionKind;
  path: string;
  jobId?: string;
  onHover: (h: MentionHover | null) => void;
  mediaActive: boolean;
}) {
  const frame = useVideoFrame(kind === 'video' ? refImageSrc(path, jobId) : null, mediaActive);
  const thumb = kind === 'image' ? refThumbSrc(path, jobId) : frame;
  return (
    <span
      data-mention={label}
      className="inline-flex items-center gap-1 align-middle text-primary"
      onMouseEnter={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        onHover({ kind, path, left: r.left + r.width / 2, top: r.top });
      }}
      onMouseLeave={() => onHover(null)}
    >
      {thumb ? (
        <img src={thumb} loading="lazy" alt="" draggable={false} className="pointer-events-none h-[18px] w-[18px] select-none rounded-sm object-cover" />
      ) : kind !== 'image' ? (
        <span className="grid h-[18px] w-[18px] select-none place-items-center rounded-sm bg-secondary text-muted-foreground">
          {kind === 'video' ? <VideoIcon size="sm" aria-hidden /> : <AudioIcon size="sm" aria-hidden />}
        </span>
      ) : null}
      <span>{label}</span>
    </span>
  );
}

// 堆叠卡内容：图片直出、视频抽首帧（失败退回 Film 图标）、音频固定 Music 图标。
function RefThumb({ src, jobId, mediaActive }: { src: string; jobId?: string; mediaActive: boolean }) {
  const isImage = isImagePath(src);
  const isAudio = !isImage && isAudioPath(src);
  const frame = useVideoFrame(
    !isImage && !isAudio ? refImageSrc(src, jobId) : null,
    mediaActive,
  );
  const thumb = isImage ? refThumbSrc(src, jobId) : frame;
  if (thumb) {
    return <img src={thumb} loading="lazy" alt="参考素材" className="h-full w-full object-cover" draggable={false} />;
  }
  return (
    <span className="flex h-full w-full items-center justify-center bg-card text-muted-foreground">
      {isAudio ? <AudioIcon /> : <VideoIcon />}
    </span>
  );
}

type ShareResultHandler = (jobId: string, index: number, path: string, config: RoundConfig) => void;

// 结果图上的悬停按钮用不透明底，不叠毛玻璃：每张图好几颗 backdrop-blur 在长列表里很贵。
const RESULT_BUTTON_BASE = 'grid size-8 place-items-center rounded-full border border-border bg-scrim transition-opacity duration-150 hover:bg-background/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary';
/** 悬停浮现；触屏没有悬停，常驻显示（按钮本身 32px，热区够大）。 */
const RESULT_REVEAL = 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100';
const RESULT_ACTION_CLASS = `${RESULT_BUTTON_BASE} text-white ${RESULT_REVEAL}`;
/** 喜欢、隐藏这类开关：打开时常驻显示，关着时随悬停浮现。 */
function resultToggleClass(on: boolean) {
  return `${RESULT_BUTTON_BASE} ${on ? 'text-primary opacity-100' : `text-white ${RESULT_REVEAL}`}`;
}

/** 保存一张生成结果。index 是 imagePaths 下标（= Job.output_paths 下标）；
 *  generated = Studio 自家出图（job.namespace === 'studio'），只有它能存成带配方的生成资产。 */
export interface SaveResultAssetRequest {
  jobId: string;
  index: number;
  path: string;
  mediaKind: 'image' | 'video' | 'audio';
  generated: boolean;
  config: RoundConfig;
}

type SaveResultAssetHandler = (request: SaveResultAssetRequest) => void;

/** 单张结果的「更多」菜单。没有可做的事就不渲染；删除排在最后，分隔线隔开，destructive 色。 */
function ResultMoreMenu({
  index, onSave, onShare, onEditInPhotoCraft, canvasTargets, onAddToCanvas, onReEdit, onDelete, deleteLabel, inline = false,
}: {
  index: number;
  onSave?: () => void;
  onShare?: () => void;
  onEditInPhotoCraft?: () => void;
  canvasTargets?: CanvasTarget[];
  onAddToCanvas?: (projectId: string) => void;
  onReEdit?: () => void;
  onDelete?: () => void;
  deleteLabel: string;
  inline?: boolean;
}) {
  const canvasMenu = onAddToCanvas && canvasTargets && canvasTargets.length > 0;
  const hasActions = Boolean(onSave || onShare || onEditInPhotoCraft || canvasMenu || onReEdit);
  if (!hasActions && !onDelete) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button variant={inline ? 'ghost' : 'secondary'} size="icon"
        aria-label={`生成结果 ${index + 1} 的更多操作`}
        className={inline
          ? 'size-8 rounded-full text-muted-foreground hover:text-foreground'
          : `size-8 rounded-full bg-scrim text-white transition-opacity duration-150 ${RESULT_REVEAL}`}
        onClick={event => event.stopPropagation()}><MoreIcon /></Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end" onClick={event => event.stopPropagation()}>
        {onReEdit && <DropdownMenuItem onSelect={onReEdit}><EditIcon />重新编辑</DropdownMenuItem>}
        {onEditInPhotoCraft && <DropdownMenuItem aria-label={`在 PhotoCraft 中编辑生成结果 ${index + 1}`} onSelect={onEditInPhotoCraft}><ToolsIcon />在 PhotoCraft 中编辑</DropdownMenuItem>}
        {onSave && <DropdownMenuItem aria-label={`保存生成结果 ${index + 1} 到资产`} onSelect={onSave}><SaveAssetIcon />保存到资产</DropdownMenuItem>}
        {onShare && <DropdownMenuItem aria-label={`分享生成结果 ${index + 1}`} onSelect={onShare}><ShareIcon />分享到团队库</DropdownMenuItem>}
        {canvasMenu && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger className="gap-2"><CanvasIcon />加入画布</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-72 overflow-y-auto">
              {canvasTargets.filter(target => !target.sharedBy).map(target => (
                <DropdownMenuItem key={target.projectId} onSelect={() => onAddToCanvas(target.projectId)}>
                  <span className="truncate">{target.name}</span>
                </DropdownMenuItem>
              ))}
              {canvasTargets.some(target => target.sharedBy) && <>
                <DropdownMenuLabel>共享画布</DropdownMenuLabel>
                {canvasTargets.filter(target => target.sharedBy).map(target =>
                  <DropdownMenuItem key={target.projectId} onSelect={() => onAddToCanvas(target.projectId)}>
                    {target.name} · {target.sharedBy}
                  </DropdownMenuItem>)}
              </>}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        {hasActions && onDelete && <DropdownMenuSeparator />}
        {onDelete && <DropdownMenuItem destructive onSelect={onDelete}><DeleteIcon />{deleteLabel}</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function DoneBatch({
  round, embedded, embeddedLayout, embeddedLayoutDep, firstNumber, showActions,
  favorites,
  onToggleFavorite,
  hiddenPaths,
  onToggleHidden,
  onReEdit,
  onUsePrompt,
  reuseParameter,
  onRegenerate,
  regenerateHint,
  onDeleteBatch,
  onDeleteResult,
  canvasTargets,
  onAddToCanvas,
  onLightbox,
  onReuseReferences,
  onEditAsReference,
  onSavePromptAsset,
  onSaveResultAsset,
  onShareResult,
  mediaActive,
  justCompleted,
}: {
  embedded: boolean;
  embeddedLayout?: EmbeddedMediaLayout;
  embeddedLayoutDep?: string;
  firstNumber?: number;
  showActions: boolean;
  round: Extract<RoundState, { kind: 'done' }>;
  /** 这一轮刚从「生成中」变成完成：结果在占位交接层上淡入。 */
  justCompleted: boolean;
  favorites?: string[];
  onToggleFavorite?: (path: string) => void | Promise<void>;
  hiddenPaths?: string[];
  onToggleHidden?: (path: string) => void | Promise<void>;
  onReEdit?: (config: RoundConfig, jobId?: string) => void | Promise<void>;
  onUsePrompt?: (config: RoundConfig) => void;
  reuseParameter?: ParameterReuse;
  onRegenerate?: RegenerateHandler;
  regenerateHint?: (config: RoundConfig) => string;
  onDeleteBatch?: (jobId: string) => void | Promise<void>;
  onDeleteResult?: (jobId: string, path: string) => void | Promise<void>;
  canvasTargets?: CanvasTarget[];
  onAddToCanvas?: (jobId: string, index: number, projectId: string) => void | Promise<void>;
  onLightbox?: (src: string) => void;
  onReuseReferences?: (config: RoundConfig, jobId?: string) => void | Promise<void>;
  onEditAsReference?: (path: string) => void | Promise<void>;
  onSavePromptAsset?: (config: RoundConfig) => void;
  onSaveResultAsset?: SaveResultAssetHandler;
  onShareResult?: ShareResultHandler;
  mediaActive: boolean;
}) {
  // 只有多图轮次（或嵌入式网格）才需要删除单张时的补位动画；单图轮次永不开 layout 投影。
  // 记住曾经多图：2 张删到 1 张的那次提交仍保持 layoutDependency 变化，让最后一张平滑补位。
  const [hadMultiple, setHadMultiple] = useState(() => round.imagePaths.length > 1);
  if (round.imagePaths.length > 1 && !hadMultiple) setHadMultiple(true);
  const frameLayoutDep = embedded ? embeddedLayoutDep : (hadMultiple ? round.imagePaths.join('\0') : undefined);
  const elapsedSec =
    round.completedAt && round.submittedAt
      ? Math.max(0, Math.round((Date.parse(round.completedAt) - Date.parse(round.submittedAt)) / 1000))
      : null;
  // 两行分层：出图参数（模型/尺寸/比例/清晰度/张数）是主元信息；耗时 + 生成时间是运行信息，
  // 降到更小更淡的次行，别和参数挤在一行。
  // 日期由分组标题承担，这里只留时分。
  const costLabel = round.runningHubCharge ?? (round.config.provider === 'jimeng_cli'
    ? (round.jimengCredits == null ? null : `${round.jimengCredits} 积分`)
    : round.generationCost != null ? formatGenerationCost(round.generationCost) : '未计价');
  const runMeta = [
    elapsedSec != null ? `${elapsedSec}s` : undefined,
    round.completedAt ? formatBeijingTime(round.completedAt).slice(11) : undefined,
  ].filter(Boolean);
  const shownMjFlags = shownMjMetadata(round.config);
  const share = round.shareable ? onShareResult : undefined;
  const [subtitlePreview, setSubtitlePreview] = useState<{ path: string; label: string } | null>(null);
  const saveResult = onSaveResultAsset
    ? (index: number, path: string, mediaKind: 'image' | 'video' | 'audio') => onSaveResultAsset({
        jobId: round.jobId,
        index,
        path,
        mediaKind,
        generated: round.shareable === true,
        config: round.config,
      })
    : undefined;
  const startedAt = Date.parse(round.submittedAt);
  // skill / 归档来的记录只作溯源展示，删除只对创作台自家出图开放。
  const [, setLocation] = useLocation();
  const deletable = round.shareable !== false;
  // 每张结果的「更多」：保存、分享、加入画布、发送到 PhotoCraft；嵌在 Agent 回合里没有整轮操作行时，重新编辑与删除也放这里。
  const resultMenu = (
    index: number,
    path: string,
    mediaKind: 'image' | 'video' | 'audio' | 'subtitle',
    inline = false,
  ) => (
    <ResultMoreMenu
      index={index}
      inline={inline}
      onEditInPhotoCraft={mediaKind === 'image' ? () => {
        const stem = (round.config.prompt || '创作台结果').replace(/[<>:"/\\|?*]/g, '-').trim().slice(0, 48) || 'studio';
        const extMatch = /\.(png|jpe?g|webp)$/i.exec(path);
        const filename = `${stem}${extMatch ? extMatch[0].toLowerCase() : '.png'}`;
        enqueueToolHandoff('photocraft', {
          mode: 'open',
          filename,
          mime: extMatch?.[1]?.toLowerCase() === 'webp' ? 'image/webp' : extMatch?.[1]?.toLowerCase()?.startsWith('jp') ? 'image/jpeg' : 'image/png',
          origin: { kind: 'studio', title: stem },
          loadBytes: async () => {
            const res = await request(imageSrc(path), '读取生成结果图片');
            return res.arrayBuffer();
          },
        });
        setLocation('/tools/photocraft');
      } : undefined}
      onSave={saveResult && mediaKind !== 'subtitle' ? () => saveResult(index, path, mediaKind) : undefined}
      onShare={share && mediaKind !== 'subtitle' ? () => share(round.jobId, index, path, round.config) : undefined}
      canvasTargets={round.shareable ? canvasTargets : undefined}
      onAddToCanvas={onAddToCanvas ? projectId => { void onAddToCanvas(round.jobId, index, projectId); } : undefined}
      onReEdit={!showActions && onReEdit ? () => { void onReEdit(round.config, round.jobId); } : undefined}
      onDelete={deletable && onDeleteResult ? () => { void onDeleteResult(round.jobId, path); } : undefined}
      deleteLabel={round.imagePaths.length > 1 ? (mediaKind === 'image' ? '删除这张' : '删除这条') : '删除这一轮'}
    />
  );

  const renderVideoResult = (path: string, index: number) => {
    const favorited = !!favorites && isGalleryFavorited(path, favorites);
    return (
      <ResultFrame
        key={path}
        config={round.config}
        batchNumber={firstNumber === undefined ? undefined : firstNumber + index}
        uniformSquare={embeddedLayout === 'grid'}
        layoutDependency={frameLayoutDep}
        justCompleted={justCompleted}
        startedAt={startedAt}
        progressKey={roundKey(round)}
        seedKey={`${roundKey(round)}:${index}`}
        roundJob={embedded && index === 0 ? round.jobId : undefined}
        testId={`studio-result-video-${index + 1}`}
        className={embeddedLayout === 'grid'
          ? 'group relative aspect-square w-full overflow-hidden rounded-lg border border-border bg-card'
          : 'group relative w-[251.5px] max-w-full overflow-hidden rounded-lg border border-border bg-card'}
        // 封面（图标占位）垫在底下，视频首帧可显示后在它上面淡入，换上去的过程不露黑帧也不露空白。
        media={({ onSize, onReady }) => <>
          <div
            data-testid={mediaActive ? undefined : 'studio-video-placeholder'}
            aria-hidden={mediaActive}
            className="absolute inset-0 flex items-center justify-center text-muted-foreground"
          >
            <VideoIcon size="xl" aria-hidden />
          </div>
          {mediaActive && <ResultVideo src={videoSrc(path)} onSize={onSize} onReady={onReady} />}
        </>}
      >
        <div className="absolute right-2 top-2 flex gap-1.5">
          {resultMenu(index, path, 'video')}

          <Hint label={favorited ? '取消喜欢' : '喜欢'}><Button variant="bare"
            type="button"
            onClick={(e) => { e.stopPropagation(); void onToggleFavorite?.(path); }}
            aria-label={favorited ? '取消喜欢' : '喜欢'}
            className={resultToggleClass(favorited)}
          >
            <SwapIcon swapKey={favorited} variant="pop"><FavoriteIcon className={favorited ? 'fill-current' : ''} aria-hidden /></SwapIcon>
          </Button></Hint>
          <Hint label="下载视频"><a
            href={videoSrc(path)}
            download={pathFileName(path) || `${round.jobId}-${index + 1}.mp4`}
            aria-label={`下载生成视频 ${index + 1}`}
            className={RESULT_ACTION_CLASS}
          >
            <DownloadIcon aria-hidden />
          </a></Hint>
        </div>
      </ResultFrame>
    );
  };

  const audioOutputCount = round.config.kind === 'audio'
    ? round.imagePaths.filter((_, idx) => (round.config.outputRoles?.[idx] ?? 'audio') === 'audio').length
    : 0;

  return (
    <section className={embedded ? "contents" : ROUND_SECTION_CLASS}>
      {!embedded && <div className={ROUND_HEADER_CLASS}>
        <div className={ROUND_PROMPT_ROW_CLASS}>
          <ReferenceStack
            config={round.config}
            jobId={round.jobId}
            onReuse={onReuseReferences}
            mediaActive={mediaActive}
          />
          <div className="min-w-0 flex-1">
            <MentionPrompt
              prompt={round.config.prompt}
              config={round.config}
              jobId={round.jobId}
              mediaActive={mediaActive}
              onUsePrompt={onUsePrompt ? () => onUsePrompt(round.config) : undefined}
            />
          </div>
        </div>
        <div>
          <SpecChips testId="round-spec-meta" config={round.config} reuseParameter={reuseParameter}>
            {round.config.sourceAssetTitle && <SourceChip testId="round-asset-source" title={round.config.sourceAssetTitle} />}
            {shownMjFlags && (
              <span data-testid="round-mj-flags" className="basis-full break-words font-mono text-muted-foreground">
                {shownMjFlags}
              </span>
            )}
          </SpecChips>
          {/* 后端回写的静默改写提示（尺寸归一化 / 参考图截断）——是提示不是错误，走 muted 灰不用暖红。 */}
          {(round.config.warnings?.length ?? 0) > 0 && (
            <ul data-testid="round-warnings" className="mt-1.5 space-y-1">
              {round.config.warnings!.map((warning, i) => (
                <li key={i} className="flex items-start gap-1.5 text-xs text-muted-foreground">
                  <InfoIcon size="sm" className="mt-px shrink-0" aria-hidden />
                  <span>{warning}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>}
      <div className={embedded ? "contents" : ROUND_MEDIA_CLASS}>
        {/* 删一张：它 150ms 淡出缩小并让出位置，其余结果滑过去补位。 */}
        <AnimatePresence mode="popLayout" initial={false} propagate>
        {round.config.kind === 'video'
          ? round.imagePaths.map((path, index) => renderVideoResult(path, index))
          : round.config.kind === 'audio'
            ? round.imagePaths.map((path, index) => {
                const role = round.config.outputRoles?.[index] ?? 'audio';
                if (role === 'video') return renderVideoResult(path, index);
                if (role === 'subtitle' || role === 'subtitle_source') {
                  const subtitleLabel = role === 'subtitle_source' ? '原文字幕' : '字幕';
                  return (
                    <div
                      key={path}
                      data-testid={`studio-result-subtitle-${index + 1}`}
                      className="flex w-full max-w-md items-center justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2.5"
                    >
                      <div className="flex min-w-0 items-center gap-2 text-sm text-foreground">
                        <TextIcon size="sm" className="shrink-0 text-muted-foreground" aria-hidden />
                        <span className="truncate font-medium">{subtitleLabel}</span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => setSubtitlePreview({ path, label: subtitleLabel })}
                        >
                          查看
                        </Button>
                        <Hint label={`下载${subtitleLabel}`}>
                          <a
                            href={videoSrc(path)}
                            download={pathFileName(path) || `${round.jobId}-${index + 1}.srt`}
                            aria-label={`下载${subtitleLabel}`}
                            className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                          >
                            <DownloadIcon size="sm" aria-hidden />
                          </a>
                        </Hint>
                        {resultMenu(index, path, 'subtitle', true)}
                      </div>
                    </div>
                  );
                }
                const audioRoleIndex = round.imagePaths
                  .slice(0, index)
                  .filter((_, prevIdx) => (round.config.outputRoles?.[prevIdx] ?? 'audio') === 'audio')
                  .length;
                const trackLabel = round.config.audioTracks?.[audioRoleIndex]?.description
                  || round.config.musicTracks?.[audioRoleIndex]?.title
                  || (audioOutputCount > 1 ? `音轨 ${audioRoleIndex + 1}` : null);
                return (
                  <div
                    key={path}
                    data-testid={`studio-result-audio-${index + 1}`}
                    className="flex w-full max-w-md flex-col gap-2 rounded-lg border border-border bg-card p-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2 text-sm text-foreground">
                        <AudioIcon size="sm" className="shrink-0 text-muted-foreground" aria-hidden />
                        <span className="truncate font-medium">{trackLabel ?? (pathFileName(path) || `音频 ${audioRoleIndex + 1}`)}</span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <Hint label="下载音频">
                          <a
                            href={videoSrc(path)}
                            download={pathFileName(path) || `${round.jobId}-${index + 1}.mp3`}
                            aria-label={`下载生成音频 ${index + 1}`}
                            className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                          >
                            <DownloadIcon size="sm" aria-hidden />
                          </a>
                        </Hint>
                        {resultMenu(index, path, 'audio', true)}
                      </div>
                    </div>
                    <audio controls preload="metadata" src={videoSrc(path)} className="w-full" />
                  </div>
                );
              })
          : round.imagePaths.map((path, index) => {
              const favorited = !!favorites && isGalleryFavorited(path, favorites);
              const hidden = !!hiddenPaths && isGalleryHidden(path, hiddenPaths);
              const isGrid = embeddedLayout === 'grid';
              const tileClass = isGrid
                ? 'media-edge group relative aspect-square w-full overflow-hidden rounded-lg bg-card cursor-pointer'
                : 'media-edge group w-[251.5px] overflow-hidden rounded-md bg-card cursor-pointer';
              return (
                <ResultFrame
                  key={path}
                  config={round.config}
                  batchNumber={firstNumber === undefined ? undefined : firstNumber + index}
                  uniformSquare={isGrid}
                  layoutDependency={frameLayoutDep}
                  justCompleted={justCompleted}
                  startedAt={startedAt}
                  progressKey={roundKey(round)}
                  seedKey={`${roundKey(round)}:${index}`}
                  roundJob={embedded && index === 0 ? round.jobId : undefined}
                  testId={`studio-result-thumb-${index + 1}`}
                  className={tileClass}
                  onClick={() => onLightbox?.(imageSrc(path))}
                  media={({ onSize, onReady }) => (
                    <RevealImage
                      {...imagePreview(path, isGrid)}
                      alt={`生成结果 ${index + 1}`}
                      draggable={Boolean(onEditAsReference)}
                      onDragStart={event => {
                        event.dataTransfer.setData(STUDIO_OUTPUT_DRAG_TYPE, path);
                        event.dataTransfer.effectAllowed = 'copy';
                      }}
                      loading="lazy"
                      decoding="async"
                      onLoad={event => onSize(event.currentTarget.naturalWidth, event.currentTarget.naturalHeight)}
                      onReady={onReady}
                      className={isGrid
                        ? 'media-checker relative h-full w-full object-cover'
                        : 'media-checker relative h-full w-full object-contain'}
                    />
                  )}
                >
                  <div className="absolute right-2 top-2 flex gap-1.5">
                    {resultMenu(index, path, 'image')}

                    <Hint label={favorited ? '取消喜欢' : '喜欢'}><Button variant="bare"
                      type="button"
                      onClick={(e) => { e.stopPropagation(); void onToggleFavorite?.(path); }}
                      aria-label={favorited ? '取消喜欢' : '喜欢'}
                      className={resultToggleClass(favorited)}
                    >
                      <SwapIcon swapKey={favorited} variant="pop"><FavoriteIcon className={favorited ? 'fill-current' : ''} aria-hidden /></SwapIcon>
                    </Button></Hint>
                    {/* 图标表示要做的动作（与画布一致）：在首页展示中 → 显示「从首页隐藏」的动作图标。 */}
                    {onToggleHidden && (
                      <Hint label={hidden ? '在首页展示' : '从首页隐藏'}><Button variant="bare"
                        type="button"
                        onClick={(e) => { e.stopPropagation(); void onToggleHidden(path); }}
                        aria-label={hidden ? '在首页展示' : '从首页隐藏'}
                        aria-pressed={hidden}
                        className={resultToggleClass(hidden)}
                      >
                        <SwapIcon swapKey={Boolean(hidden)}>{hidden ? <ShowIcon aria-hidden /> : <HideIcon aria-hidden />}</SwapIcon>
                      </Button></Hint>
                    )}
                    <Hint label="下载图片"><a
                      href={imageSrc(path)}
                      download={pathFileName(path) || `${round.jobId}-${index + 1}.png`}
                      onClick={(e) => e.stopPropagation()}
                      aria-label={`下载生成结果 ${index + 1}`}
                      className={RESULT_ACTION_CLASS}
                    >
                      <DownloadIcon aria-hidden />
                    </a></Hint>
                  </div>
                  {/* 左下角用作参考：把这张图导入下方输入框作参考图，继续图生图微调。 */}
                  {onEditAsReference && (
                    <Hint label="用作参考"><Button variant="bare"
                      type="button"
                      onClick={(e) => { e.stopPropagation(); void onEditAsReference(path); }}
                      aria-label={`生成结果 ${index + 1} 用作参考`}
                      className={`absolute bottom-2 left-2 ${RESULT_ACTION_CLASS}`}
                    >
                      <AddImageIcon aria-hidden />
                    </Button></Hint>
                  )}
                </ResultFrame>
              );
            })}
        </AnimatePresence>
      </div>
      {showActions && <div className={ROUND_ACTIONS_CLASS + (embedded ? " basis-full" : "")}>
        <ActionButton onClick={() => { void onReEdit?.(round.config, round.jobId); }}>重新编辑</ActionButton>
        <RegenerateButton config={round.config} hint={regenerateHint} onClick={() => { void onRegenerate?.(round.config); }} />
        {/* skill 出图（角色立绘/KV/三视图）在出图页只作溯源展示——删除会从磁盘抹掉角色资产，
            该操作只留在工坊页。这里仅对 studio 自家出图开放「删除这一轮」（进回收站，可撤销）。 */}
        {(onSavePromptAsset || deletable) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <ActionButton compact aria-label="更多操作"><MoreIcon size="sm" aria-hidden /></ActionButton>
          </DropdownMenuTrigger>
          {/* 空间不够时 Radix 自动翻到左侧，不再按断点手动改方向 */}
          <DropdownMenuContent data-testid="studio-more-menu" side="right" align="start" className="w-48 rounded-xl">
            {onSavePromptAsset && (
              <DropdownMenuItem onSelect={() => onSavePromptAsset(round.config)}>
                <SaveAssetIcon className="shrink-0" aria-hidden />
                保存资产
              </DropdownMenuItem>
            )}
            {onSavePromptAsset && deletable && <DropdownMenuSeparator />}
            {deletable && (
              <DropdownMenuItem destructive onSelect={() => { void onDeleteBatch?.(round.jobId); }}>
                <DeleteIcon className="shrink-0" aria-hidden />
                删除这一轮
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        )}
        {/* 费用常显：没有价格（渠道未核价、聚合商没填计费分组、旧记录）写「未计价」，不留空让人以为漏了。 */}
        <Hint label="耗时 · 完成时间 · 费用"><p data-testid="round-run-meta" className={ROUND_RUN_META_CLASS}>
          {runMeta.length > 0 && <span>{runMeta.join(' · ')}</span>}
          {runMeta.length > 0 && costLabel && <span aria-hidden>·</span>}
          {costLabel && <span data-testid="round-generation-cost" className="shrink-0">{costLabel}</span>}
        </p></Hint>
      </div>}
      <SubtitleViewerDialog target={subtitlePreview} onClose={() => setSubtitlePreview(null)} />
    </section>
  );
}

function SubtitleViewerDialog({ target, onClose }: {
  target: { path: string; label: string } | null;
  onClose: () => void;
}) {
  const shown = useRetained(target);
  const [content, setContent] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copyState, copy] = useCopyFeedback();

  useEffect(() => {
    if (!target) return;
    let active = true;
    setLoading(true);
    setError(null);
    setContent('');
    void connectionFetch(videoSrc(target.path))
      .then(async resp => {
        if (!resp.ok) throw new Error('读取字幕失败');
        return resp.text();
      })
      .then(text => {
        if (active) setContent(text);
      })
      .catch(err => {
        if (active) setError(err instanceof Error ? err.message : '读取字幕失败');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [target]);

  if (!shown) return null;
  return (
    <Dialog open={Boolean(target)} onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{shown.label}</DialogTitle>
        </DialogHeader>
        <div className="max-h-96 overflow-y-auto rounded-lg border border-border bg-popover p-3">
          {loading ? (
            <p className="text-sm text-muted-foreground">读取中…</p>
          ) : error ? (
            <p className="text-sm text-destructive">{error}</p>
          ) : (
            <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-foreground">{content}</pre>
          )}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!content}
            onClick={() => copy(content)}
          >
            <SwapIcon swapKey={copyState === 'copied'} variant="pop">
              {copyState === 'copied' ? <CheckIcon size="sm" aria-hidden /> : <CopyIcon size="sm" aria-hidden />}
            </SwapIcon>
            {copyState === 'copied' ? '已复制' : '复制'}
          </Button>
          <Button asChild variant="outline" size="sm">
            <a href={videoSrc(shown.path)} download={pathFileName(shown.path) || 'subtitles.srt'}>
              <DownloadIcon size="sm" aria-hidden />
              下载
            </a>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 结果卡：与占位卡同一个按目标比例的框（读到真实尺寸后改用真实比例）。
 *  刚生成完的结果先垫着占位交接层，媒体解码后在它上面淡入；历史结果直接在卡片底色上淡入。 */
const RESULT_EXIT = { opacity: 0, scale: 0.96, transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } };
/** Agent 回合网格里的占位格：后到的格 4px 淡入（200ms out），删掉时同结果格一样淡出缩小，其余格弹簧补位。 */
const EMBEDDED_TILE_MOTION = {
  layout: 'position' as const,
  initial: { opacity: 0, y: 4 },
  animate: { opacity: 1, y: 0, transition: { duration: MOTION_DURATION.base, ease: MOTION_EASE.out } },
  exit: RESULT_EXIT,
  transition: { layout: MOTION_SPRING.snappy },
};
/** 失败格：占位格原位换成失败格，只淡入（150ms），不再位移。 */
const EMBEDDED_FAILED_TILE_MOTION = {
  ...EMBEDDED_TILE_MOTION,
  initial: { opacity: 0 },
  animate: { opacity: 1, transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } },
};
/** 失败卡在占位的原位停留多久再收成提示行（DESIGN「列表里结束的一项」：先原位显示结果约 1 秒）。 */
const FAILURE_HOLD_MS = 1000;

// forwardRef：AnimatePresence popLayout 要拿到 figure 才能让退场的那张让出位置。
const ResultFrame = forwardRef<HTMLElement, {
  config: RoundConfig;
  batchNumber?: number;
  uniformSquare?: boolean;
  /** 仅在同组结果数量/顺序变化时触发 FLIP 补位；undefined 时完全不启用 layout 投影（单图轮次）。 */
  layoutDependency?: string;
  justCompleted: boolean;
  startedAt: number;
  /** 所属轮次的 key：交接层细条从占位细条画到的位置起冲。 */
  progressKey: string;
  /** 与同位占位格的波点同一个 key：交接层接着流。 */
  seedKey: string;
  roundJob?: string;
  testId: string;
  className: string;
  onClick?: () => void;
  media: (handlers: { onSize: (width: number, height: number) => void; onReady: () => void }) => ReactNode;
  children: ReactNode;
}>(function ResultFrame({ config, batchNumber, uniformSquare = false, layoutDependency, justCompleted, startedAt, progressKey, seedKey, roundJob, testId, className, onClick, media, children }, ref) {
  const [style, onSize] = useResultAspect(aspectStyle(config));
  const [revealed, setRevealed] = useState(false);
  return (
    <motion.figure
      ref={ref}
      layout={layoutDependency !== undefined ? 'position' : false}
      layoutDependency={layoutDependency}
      exit={RESULT_EXIT}
      transition={{ layout: MOTION_SPRING.snappy }}
      data-round-job={roundJob} data-testid={testId} style={uniformSquare ? undefined : style} className={className} onClick={onClick}>
      {justCompleted && (
        <CompletionUnderlay
          revealed={revealed}
          startedAt={startedAt}
          progressKey={progressKey}
          seedKey={seedKey}
          expectedMs={expectedDurationMs(
            config.kind,
            config.duration,
            typeof config.audioParams?.audio_task === 'string' ? config.audioParams.audio_task : undefined,
          )}
        />
      )}
      {media({ onSize, onReady: () => setRevealed(true) })}
      {batchNumber !== undefined && (
        <span className="pointer-events-none absolute left-2 top-2 rounded-sm bg-scrim px-1.5 py-0.5 text-xs font-medium tabular-nums text-white">
          #{batchNumber}
        </span>
      )}
      {children}
    </motion.figure>
  );
});

// forwardRef：作为 DropdownMenuTrigger 的 asChild 子元素要接住 ref 与注入的事件
const ActionButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { compact?: boolean }>(
  function ActionButton({ compact = false, className = '', ...props }, ref) {
    return (
      <Button variant="bare"
        ref={ref}
        type="button"
        // 文字操作是实心底的按钮；「…」这类图标按钮保持无底。
        className={`inline-flex items-center justify-center h-8 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${compact
          ? 'w-8 px-0 rounded-md text-muted-foreground hover:bg-secondary/60 hover:text-foreground'
          : 'px-3 rounded-md bg-secondary text-foreground hover:bg-secondary/70 disabled:opacity-50'} ${className}`}
        {...props}
      />
    );
  },
);

/** 失败格的警示图标：刚失败时原位微抖一次（DESIGN「失败反馈」），历史记录不抖。 */
function FailureWarningIcon({ shake }: { shake: boolean }) {
  const ref = useRef<HTMLSpanElement>(null);
  const shakeOnMount = useRef(shake);
  useEffect(() => {
    if (shakeOnMount.current) shakeOnError(ref.current);
  }, []);
  return <span ref={ref} className="inline-flex"><WarningIcon className="text-destructive/70" aria-hidden /></span>;
}

/** 占位格左上角的阶段角标：排队第 n 位 → 生成中… → 下载中… 换字时 150ms 淡入，不硬切。 */
function StageBadge({ label }: { label: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useAnimateOnChange(label, () => {
    const element = ref.current;
    if (element) clearOnFinish(animate(element, { opacity: [0, 1] }, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle }), element, ['opacity']);
  }, { keepWhenReduced: true });
  return (
    <span ref={ref} data-testid="progress-badge" className="absolute left-2 top-2 rounded-full bg-scrim px-2.5 py-1 text-xs text-white">
      {label}
    </span>
  );
}

function FailedCard({
  round, embedded, embeddedLayout, embeddedLayoutDep, firstNumber, showActions, failedAt,
  onDeleteFailed,
  onDismissLocal,
  onReEdit,
  onUsePrompt,
  reuseParameter,
  onRegenerate,
  regenerateHint,
  onFailureAction,
  onReuseReferences,
  mediaActive,
}: {
  embedded: boolean;
  embeddedLayout?: EmbeddedMediaLayout;
  embeddedLayoutDep?: string;
  showActions: boolean;
  round: Extract<RoundState, { kind: 'failed' }>;
  firstNumber?: number;
  /** 这一轮从「生成中」变成失败（或已停止）的时刻；历史记录没有。交接期内重挂只播剩余部分，过期不再重播。 */
  failedAt?: number;
  onDeleteFailed?: (jobId: string) => void | Promise<void>;
  onDismissLocal?: (clientKey: string) => void | Promise<void>;
  onReEdit?: (config: RoundConfig, jobId?: string) => void | Promise<void>;
  onUsePrompt?: (config: RoundConfig) => void;
  reuseParameter?: ParameterReuse;
  onRegenerate?: RegenerateHandler;
  regenerateHint?: (config: RoundConfig) => string;
  onFailureAction?: (action: JobErrorAction, round: Extract<RoundState, { kind: 'failed' }>) => void;
  onReuseReferences?: (config: RoundConfig, jobId?: string) => void | Promise<void>;
  mediaActive: boolean;
}) {
  const { config } = round;
  const planned = config?.n ?? 1;
  const summary = round.canceled ? round.reason : round.failure?.message ?? failureSummary(round.reason);
  const [copyState, copy] = useCopyFeedback();
  // 失败交接：只给刚失败、能按原比例排出失败格的整轮记录；减弱动态效果时直接是提示行。
  // 挂载那一刻还剩多少交接时间：刚失败是整整一秒，筛选藏起再放出时只剩余下的部分，过期为 0。
  const [holdMs] = useState(() => (failedAt === undefined ? 0 : Math.max(0, failedAt + FAILURE_HOLD_MS - Date.now())));
  const justFailed = holdMs > 0;
  const [handoff, setHandoff] = useState(() => justFailed && !embedded && Boolean(config) && motionAvailable() && !prefersReducedMotion());
  useEffect(() => {
    if (!handoff) return;
    const timer = setTimeout(() => setHandoff(false), holdMs);
    return () => clearTimeout(timer);
  }, [handoff, holdMs]);
  const actionRowShown = Boolean(config && showActions);
  // 主修复动作至多一个；「重试」与操作行的「再次生成」是同一件事，那时不重复给。
  const action = !round.canceled && onFailureAction ? round.failure?.action : undefined;
  const showAction = action && !(action.kind === 'retry' && actionRowShown);
  // 结局不明（上游可能还在跑、或提交可能已受理）：只给「重新查询」，不给「再次生成」，免得重复下单。
  const requeryFirst = action?.kind === 'requery';
  const canDelete = round.jobId ? Boolean(onDeleteFailed) : Boolean(round.clientKey && onDismissLocal);
  const remove = () => {
    if (round.jobId) void onDeleteFailed?.(round.jobId);
    else if (round.clientKey) void onDismissLocal?.(round.clientKey);
  };
  const detail = [
    summary,
    config && `模型：${config.modelName ?? config.model}`,
    config?.alias && `供应商：${config.alias}`,
    round.jobId && `任务：${round.jobId}`,
    `原文：${round.reason}`,
  ].filter(Boolean).join('\n');

  const tileClass = (layout: EmbeddedMediaLayout | undefined) => `relative flex flex-col items-center justify-center gap-2.5 overflow-hidden rounded-md border p-4 text-center ${
    layout === 'grid' || !config ? 'aspect-square' : ''} ${layout === 'grid' ? 'w-full' : 'w-[251.5px]'} ${
    round.canceled ? 'border-border bg-card/40' : 'border-destructive/25 bg-destructive/5'}`;
  const tileStyle = (layout: EmbeddedMediaLayout | undefined) => (layout === 'grid' || !config ? undefined : aspectStyle(config));
  const statusIcon = round.canceled
    ? <StopIcon size="sm" className="fill-current text-muted-foreground" aria-hidden />
    : <FailureWarningIcon shake={justFailed} />;
  // 计划出 n 张的一轮失败：仍占 n 格（第一格放原因与动作，其余格只放图标），格数不突然变少、后面的格不跳。
  const restTiles = (layout: EmbeddedMediaLayout | undefined, motionProps?: typeof EMBEDDED_FAILED_TILE_MOTION) =>
    Array.from({ length: Math.max(0, planned - 1) }, (_, i) => (
      <motion.div key={`rest-${i}`} {...(motionProps ? { ...motionProps, layoutDependency: embeddedLayoutDep } : { initial: false })} aria-hidden
        style={tileStyle(layout)} className={tileClass(layout)}>
        {statusIcon}
        {firstNumber !== undefined && <span className="absolute left-2 top-2 text-xs tabular-nums text-muted-foreground">#{firstNumber + i + 1}</span>}
      </motion.div>
    ));

  // 嵌在 Agent 回合里：失败占一格，和出图同尺寸，原因与修复动作都在格子里；操作行另起一行。
  if (embedded) {
    const number = firstNumber !== undefined
      ? `#${firstNumber}${planned > 1 ? `–#${firstNumber + planned - 1}` : ''}` : '';
    return (
      <>
        <motion.div
          {...EMBEDDED_FAILED_TILE_MOTION}
          layoutDependency={embeddedLayoutDep}
          data-round-job={round.jobId}
          data-testid={round.canceled ? 'studio-canceled-note' : 'studio-failed-tile'}
          style={tileStyle(embeddedLayout)}
          className={tileClass(embeddedLayout)}
        >
          {statusIcon}
          <p className="line-clamp-4 text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {number && <span className="mr-1 tabular-nums">{number}</span>}{summary}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-1">
            {showAction && (
              <Button variant="secondary" size="sm" type="button" onClick={() => onFailureAction?.(action, round)}
                className="h-7 px-2.5 text-xs">
                {action.label}
              </Button>
            )}
            {!round.canceled && !actionRowShown && config && onReEdit
              && action?.kind !== 'edit_prompt' && action?.kind !== 'change_model' && (
              <Button variant="outline" size="sm" type="button" onClick={() => { void onReEdit(config, round.jobId); }}
                className="h-7 px-2 text-xs text-foreground">
                修改
              </Button>
            )}
            {!round.canceled && !actionRowShown && config && onRegenerate && !requeryFirst && action?.kind !== 'retry' && (
              <Button variant="outline" size="sm" type="button"
                onClick={() => { void onRegenerate(config, round.jobId, round.jobId ? undefined : round.clientKey); }}
                className="h-7 px-2 text-xs text-foreground">
                重试
              </Button>
            )}
            {!round.canceled && (
              <Hint label={copyState === 'copied' ? '已复制' : '复制详情'}><Button variant="ghost" size="icon" type="button"
                aria-label="复制详情" onClick={() => copy(detail)} className="size-7 text-muted-foreground hover:text-foreground">
                <SwapIcon swapKey={copyState === 'copied'} variant="pop">{copyState === 'copied' ? <CheckIcon size="sm" aria-hidden /> : <CopyIcon size="sm" aria-hidden />}</SwapIcon>
              </Button></Hint>
            )}
            {canDelete && (
              <Hint label={round.canceled ? '删除已停止记录' : '删除失败记录'}><Button variant="ghost" size="icon" type="button"
                aria-label={round.canceled ? '删除已停止记录' : '删除失败记录'} onClick={remove}
                className="size-7 text-muted-foreground hover:text-destructive">
                <DeleteIcon size="sm" aria-hidden />
              </Button></Hint>
            )}
          </div>
        </motion.div>
        {restTiles(embeddedLayout, EMBEDDED_FAILED_TILE_MOTION)}
        {config && showActions && (
          <div className={ROUND_ACTIONS_CLASS + ' basis-full'}>
            <ActionButton onClick={() => { void onReEdit?.(config, round.jobId); }}>重新编辑</ActionButton>
            {!requeryFirst && <RegenerateButton config={config} hint={regenerateHint}
              onClick={() => { void onRegenerate?.(config, round.jobId, round.jobId ? undefined : round.clientKey); }} />}
          </div>
        )}
      </>
    );
  }

  return (
    <section className={ROUND_SECTION_CLASS}>
      {config && (
        <div className={ROUND_HEADER_CLASS}>
          <div className={ROUND_PROMPT_ROW_CLASS}>
            <ReferenceStack
              config={config}
              jobId={round.jobId}
              onReuse={onReuseReferences}
              mediaActive={mediaActive}
            />
            <div className="min-w-0 flex-1">
              <MentionPrompt
                prompt={config.prompt}
                config={config}
                jobId={round.jobId}
                mediaActive={mediaActive}
                onUsePrompt={onUsePrompt ? () => onUsePrompt(config) : undefined}
              />
            </div>
          </div>
          <SpecChips config={config} reuseParameter={reuseParameter} />
        </div>
      )}
      {/* 刚从「生成中」失败：先在占位的原位、同尺寸显示失败格约 1 秒，再收成提示行；不一帧矮几百像素。 */}
      {config && (
        <Collapse open={handoff}>
          <div className={`${ROUND_MEDIA_CLASS} content-swap-in`} aria-hidden>
            <div style={tileStyle('row')} className={tileClass('row')}>
              {statusIcon}
              <p className="line-clamp-4 text-xs text-muted-foreground [overflow-wrap:anywhere]">{summary}</p>
            </div>
            {restTiles('row')}
          </div>
        </Collapse>
      )}
      <Collapse open={!handoff}>
      <div
        data-testid={round.canceled ? 'studio-canceled-note' : undefined}
        className={`flex items-start gap-2 rounded-lg border px-4 py-3 text-sm ${round.canceled ? 'border-border bg-card/40' : 'border-destructive/30 bg-destructive/5'}`}
      >
        {round.canceled
          ? <StopIcon size="sm" className="mt-1 shrink-0 fill-current text-muted-foreground" aria-hidden />
          : <WarningIcon className="mt-0.5 shrink-0 text-destructive/70" aria-hidden />}
        <div className="min-w-0 flex-1 text-muted-foreground">
          <p className="[overflow-wrap:anywhere]">
            {firstNumber !== undefined && <span className="mr-1 tabular-nums">
              #{firstNumber}{planned > 1 && `–#${firstNumber + planned - 1}`}
            </span>}
            {summary}
          </p>
          {!round.canceled && summary !== round.reason && (
            <>
              {/* 折叠区拆进这一行：标题与「复制详情」并排，原文在整行下方展开。 */}
              <div className="mt-1 flex flex-wrap items-center gap-x-3">
                <Disclosure summary="查看技术详情" className="contents" triggerClassName="text-muted-foreground/80"
                  contentClassName="order-last basis-full">
                  <p className="mt-2 text-xs [overflow-wrap:anywhere]">{round.reason}</p>
                </Disclosure>
                <Button variant="link" size="sm"
                  type="button"
                  onClick={() => copy(detail)}
                  className="h-auto gap-1 p-0 text-xs font-normal text-muted-foreground/80 hover:text-foreground hover:no-underline"
                >
                  <SwapIcon swapKey={copyState === 'copied'} variant="pop">{copyState === 'copied' ? <CheckIcon size="sm" aria-hidden /> : <CopyIcon size="sm" aria-hidden />}</SwapIcon>
                  复制详情
                </Button>
              </div>
            </>
          )}
        </div>
        {showAction && (
          <Button variant="outline" size="sm"
            type="button"
            onClick={() => onFailureAction?.(action, round)}
            className="h-7 shrink-0 px-2"
          >
            {action.label}
          </Button>
        )}
        {canDelete && (
          <Hint label={round.canceled ? '删除已停止记录' : '删除失败记录'}><Button variant="bare"
            type="button"
            aria-label={round.canceled ? '删除已停止记录' : '删除失败记录'}
            onClick={remove}
            className={round.canceled
              ? 'shrink-0 whitespace-nowrap rounded-md border border-border px-2 py-1 text-xs text-muted-foreground hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary'
              : 'shrink-0 whitespace-nowrap rounded-md border border-destructive/30 px-2 py-1 text-xs text-destructive hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary'}
          >
            删除
          </Button></Hint>
        )}
      </div>
      </Collapse>
      {config && showActions && (
        <div className={ROUND_ACTIONS_CLASS}>
          <ActionButton onClick={() => { void onReEdit?.(config, round.jobId); }}>重新编辑</ActionButton>
          {!requeryFirst && <RegenerateButton config={config} hint={regenerateHint}
            onClick={() => { void onRegenerate?.(config, round.jobId, round.jobId ? undefined : round.clientKey); }} />}
        </div>
      )}
    </section>
  );
}
