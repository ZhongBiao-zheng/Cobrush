import { PippitParameters } from '@/components/PippitParameters';
import { ControlButton } from './ControlButton';
import { useVipResolutionFallback } from '@/lib/jimengVip';
import { WorkflowParameters } from './WorkflowParameters';
import { webAccountReferenceError } from '@/lib/webAccountInputs';
import { compatibleWorkflowValues, workflowReferenceError } from '@/lib/workflowInputs';
import { ModelLogo, ProviderBrandIcon } from '@/components/ProviderBrandIcon';
import { type KeyboardEvent, type ReactNode, type RefObject, useImperativeHandle, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { openOnboarding } from '@/lib/onboardingGuide';
import { AddIcon, AiIcon, ArrowUpIcon, StopIcon, AspectRatioIcon, AudioFileIcon, AudioIcon, ChevronLeftIcon, ChevronRightIcon, CloseIcon, CollapseIcon, ImageIcon, ImagesIcon, SaveAssetIcon, VideoIcon, WorkflowIcon, iconMarkup } from '@/components/ui/icons';
import { AudioSettings } from '@/components/audio/AudioSettings';
import { CanvasMusicSettings } from '@/components/canvas/CanvasGenerationControls';
import type { AudioCaps } from '@/lib/audioCaps';
import { prefetchModelPickerMetrics } from '@/lib/useModelPickerMetrics';
import { Segmented, SegmentedItem } from '@/components/ui/segmented';
import { ModelPickerList } from '@/components/ModelPickerList';
import { modelBrand, sortModels } from '@/lib/modelCatalog';
import { modelPickerName } from '@/lib/modelVariants';
import { modelModality, type KeyView } from '@/api/keys';
import { hasImageSizeSelection, imageSizeMode, imageSizeSummary, imageSizeError, normalizeImageSizeParams } from '@/lib/imageSizeMode';
import { evolinkImageSpec } from '@/lib/imageSizeCatalog';
import { isAutoProvider, routeChannel, sizeContext } from '@/lib/modelRoutes';
import { localComfyUrl, useComfyStatus } from '@/lib/useComfyStatus';
import { normalizeImagePixelSize } from '@/lib/studioSize';
import { LoraList } from './LoraList';
import { ImageSizeFields } from './ImageSizeFields';
import { GptImage26Fields, gifSummary } from './GptImage26Fields';
import { ThinkingLevelField } from './ThinkingLevelField';
import { TransparentBackgroundField } from './TransparentBackgroundField';
import { keyName, providerLabel } from '@/lib/providerLabels';
import { promptVariableError, promptVariableParts, readablePromptVariables, resolvePromptVariables } from '@/lib/promptVariables';
import { focusEmptyVariable, syncVariableInput, variableInput, variablePromptNodes } from '@/lib/promptVariableEditor';
import { maxReferenceImages } from '@/lib/referenceLimits';
import { imageFamily, isEvolinkMidjourney } from '@/lib/modelFamily';
import {
  MJ_IMAGES_PER_TASK,
  QUALITY_LABELS,
  type Quality,
} from '@/lib/imageControlCaps';
import { evolinkMjParams, hasSrefCode, MJ_DEFAULTS, type MjParams } from '@/lib/mjParams';
import { MjControls } from './MjControls';
import { EMPTY_MJ_REFS, MjReferenceSlots, type MjRefSlots } from './MjReferenceSlots';
import { captureVideoFrame } from '@/lib/videoFrame';
import { VideoControls } from './VideoControls';
import { TypewriterPlaceholder, resolveStudioPlaceholder } from './TypewriterPlaceholder';
import {
  FirstLastFrames,
  MAX_REF_IMAGES,
  type FrameSlots,
} from './VideoReferenceAssets';
import { Lightbox } from '../Lightbox';
import { ToolbarPopover } from './ToolbarPopover';
import { videoInputError, videoReferenceLimits, type VideoControlCaps, type VideoMode, type VideoQuality, type VideoTask } from '@/lib/videoControlCaps';
import type { StudioInputMode } from '@/pages/studioDraft';
import type { JobParams } from '@/schema/jobs';
import {
  canonicalMentionLabel,
  createMentionTokenRegex,
  mentionTokenPatternForLabel,
} from '@/lib/mentionTokens';
import { FileInput } from '@/components/ui/file-input';
import { Hint } from '@/components/ui/tooltip';
import { Collapse } from '@/components/ui/collapse';
import { animate, clearOnFinish, MOTION_DURATION, MOTION_EASE, shakeOnError, useAnimateOnChange, motionAvailable, prefersReducedMotion } from '@/lib/motion';
import { ReferenceItemMotion, useArrivingKeys, useFileKeys, useLeavingRefs, useSlideOnReorder, withLeaving } from './ReferenceMotion';
import { SwapIcon } from '@/components/ui/swap-icon';
import { MentionTabs, SubjectFeedback, subjectChip, subjectToken, useSubjects, withSubjectChips } from '@/components/assets/SubjectMentions';
import { itemThumb } from '@/api/library';
import { Button } from '@/components/ui/button';
import { announcePromptSubmitted } from '@/lib/promptEvents';
import { useImeGuard } from '@/lib/ime';
import { editorText } from '@/lib/editorText';

interface Props {
  onSubmit: (prompt: string, promptTemplate?: string) => void | Promise<void>;
  disabled?: boolean;
  value?: string;
  onValueChange?: (value: string) => void;
  /** 外部资产面板要求在最后一次编辑光标处插入文本。 */
  insertTextRequest?: { requestId: string; text: string } | null;
  onSavePromptAsset?: () => void;
  /** 仅兼容保留（创作台入口已上移至全局顶栏），输入框内不再渲染资产库按钮。 */
  onToggleAssetPanel?: () => void;
  assetPanelOpen?: boolean;
  providers?: KeyView[];
  providerAlias?: string;
  model?: string;
  loras?: JobParams['loras'];
  onLorasChange?: (value: NonNullable<JobParams['loras']>) => void;
  sizeParams?: JobParams;
  onSizeParamsChange?: (patch: JobParams) => void;
  count?: number;
  onProviderChange?: (alias: string) => void;
  onModelChange?: (model: string) => void;
  onCountChange?: (count: number) => void;
  quality?: Quality;
  onQualityChange?: (quality: Quality) => void;
  /** Midjourney 专属参数（family=midjourney 时才渲染面板）。 */
  mjParams?: MjParams;
  onMjParamsChange?: (patch: Partial<MjParams>) => void;
  /** MJ 的三个语义参考槽（风格 / 角色 / Omni）。垫图仍走通用参考图栏位。 */
  mjRefs?: MjRefSlots;
  onMjRefsChange?: (refs: MjRefSlots) => void;
  menuDirection?: 'up' | 'down';
  /** Studio 滚动联动：true 时收成单行胶囊（控件行折叠、参考区缩放、rounded-full）。 */
  collapsed?: boolean;
  /** 收缩态被点击（用户想输入）——父级应展开但不滚动。 */
  onExpandRequest?: () => void;
  /** 焦点进出输入壳；父级用它在输入期间保持展开。 */
  onShellFocusChange?: (focused: boolean) => void;
  referenceImages?: File[];
  onReferenceImagesChange?: (files: File[]) => void;
  // --- video mode (optional; only used when kind === 'video') ---
  kind?: StudioInputMode;
  inputRef?: RefObject<HTMLDivElement>;
  agentControls?: ReactNode;
  onStop?: () => void;
  onKindChange?: (kind: StudioInputMode) => void;
  videoMode?: VideoMode;
  videoTask?: VideoTask;
  videoCaps?: VideoControlCaps;
  duration?: number;
  videoResolution?: string;
  videoRatio?: string;
  videoQuality?: VideoQuality;
  videoCount?: number;
  generateAudio?: boolean;
  onVideoModeChange?: (mode: VideoMode) => void;
  onVideoTaskChange?: (task: VideoTask) => void;
  onDurationChange?: (duration: number) => void;
  onVideoResolutionChange?: (resolution: string) => void;
  onVideoRatioChange?: (ratio: string) => void;
  onVideoQualityChange?: (quality: VideoQuality) => void;
  onVideoCountChange?: (count: number) => void;
  videoSeed?: number;
  onClearVideoSeed?: () => void;
  onGenerateAudioChange?: (generateAudio: boolean) => void;
  referenceVideos?: File[];
  referenceAudios?: File[];
  onReferenceVideosChange?: (files: File[]) => void;
  onReferenceAudiosChange?: (files: File[]) => void;
  videoFrames?: FrameSlots;
  onVideoFramesChange?: (frames: FrameSlots) => void;
  // --- audio mode (optional; only used when kind === 'audio') ---
  audioCaps?: AudioCaps | null;
  audioParams?: JobParams;
  onAudioParamsChange?: (patch: JobParams) => void;
  /** 提交失败的标识（错误文案或计数）：每次变成新的非空值，提交按钮水平微抖一次。 */
  submitErrorKey?: string | number | null;
  /** 从记录里带进来的内容落在哪：每个新 id 让那一块闪一次主题色描边。 */
  flashRequest?: InputFlashRequest | null;
  /** 提交按钮悬停提示里的估价（「约 1.4¥」）；null = 未计价。 */
  estimateLabel?: string | null;
  /** 输入壳上方的状态条：一次选的参考超过上限时说明只加入了几张。 */
  onNotice?: (text: string) => void;
}

export type InputFlashRequest = { id: number; area: 'prompt' | 'references' };

/** 带入提示：描边 300ms 亮起，停一下，再 300ms 褪掉（跟随所在行的收放时长与曲线）。 */
const INPUT_FLASH_HOLD_MS = 600;

const REF_W = 48;
const REF_H = 60;
const INLINE_REF_GAP = 8;
const ADD_BTN_SIZE = 26;
// 2–3 张点击原地横向丝滑展开；>= 4 张（会明显挤占输入宽度）点击向上展开顶部抽屉。
const DRAWER_THRESHOLD = 4;
// 堆叠最多叠 3 张：后面的每张右移一点、小角度错开，露出边缘；总数看角标。
const STACK_LAYERS = [
  { x: 0, y: 0, angle: -4 },
  { x: 4, y: 0, angle: 3 },
  { x: 8, y: 0, angle: 8 },
] as const;
// hover 堆叠时统一水平基线（y = -4px）+ 偏下枢轴（50% 85%），首图左倾、后图右倾展开约 35%–42%，
// 容器保持 62px 不推右侧输入文字；仅点击原地展开时再平滑让位。
const STACK_HOVER_LAYERS_1 = [
  { x: 0, y: -4, angle: -6 },
] as const;
const STACK_HOVER_LAYERS_2 = [
  { x: 0, y: -4, angle: -8 },
  { x: 15, y: -4, angle: 8 },
] as const;
const STACK_HOVER_LAYERS_3 = [
  { x: 0, y: -4, angle: -8 },
  { x: 15, y: -4, angle: 3 },
  { x: 30, y: -4, angle: 9 },
] as const;
// hover 单张时微放大（与图片卡片统一 1.02）+ 微上抬
const REF_HOVER_SCALE = 1.02;
const REF_HOVER_LIFT = -5;

function providerName(provider?: KeyView) {
  if (!provider) return '未配置供应商';
  return providerLabel(provider.provider, keyName(provider));
}

/** @引用的素材类目标签。契约（seedance 官方 / happyhorse [Image N]）按「类型 + 序号」指代素材。 */
const MENTION_LABELS = { image: '图', video: '视频', audio: '音频' } as const;

/** 参考区显示的一张素材。live 是它在当前素材里的下标；为 null 时是删除后正在退场的缩略图副本。 */
interface ReferenceEntry {
  key: string;
  kind: keyof typeof MENTION_LABELS;
  file: File;
  thumb: string | null;
  url: string;
  label: string | undefined;
  live: number | null;
}

/** 删除素材后重写 prompt 里的 @引用：被删序号的引用移除，更大序号依次前移。 */
export function renumberMentions(input: string, label: string, removed: number): string {
  const token = mentionTokenPatternForLabel(label);
  return input.replace(new RegExp(`@${token}(\\d+)`, 'g'), (match, num: string) => {
    const n = parseInt(num, 10);
    if (n === removed) return '';
    if (n > removed) return `@${label}${n - 1}`;
    return match;
  });
}

/** 提交序列化：@图1 → 图1。API 契约靠序号自然语言绑定素材，@ 只是输入框里的交互糖。 */
export function serializeMentions(prompt: string): string {
  return prompt.replace(createMentionTokenRegex(), (_match, kind: string, n: string) => (
    canonicalMentionLabel(kind, n)
  ));
}

// ---- @引用 chip 化：编辑器 DOM 与 prompt 字符串互转 ----
// 编辑器是 contentEditable（chip 是 contentEditable=false 的原子 span，整删 / hover 预览），
// 但状态层仍是带 @图N 字面量的纯字符串——重编号 / 序列化逻辑因此完全不变。

type ChipMeta = { kind: 'image' | 'video' | 'audio'; thumb: string | null };

/** chip 走命令式 DOM 构建，用不了 React 图标组件；SVG 字符串取自同一份图标数据。 */
const CHIP_ICON_SVG: Record<'video' | 'audio', string> = {
  video: iconMarkup(VideoIcon, 'sm'),
  audio: iconMarkup(AudioIcon, 'sm'),
};

function decorateChip(span: HTMLSpanElement, label: string, meta: ChipMeta | undefined) {
  span.textContent = '';
  const kind = meta?.kind
    ?? (label.startsWith('视频') ? 'video' : label.startsWith('音频') ? 'audio' : 'image');
  if (meta?.thumb) {
    const img = document.createElement('img');
    img.src = meta.thumb;
    img.alt = '';
    img.className = 'h-[18px] w-[18px] rounded-sm object-cover';
    span.appendChild(img);
  } else if (kind !== 'image') {
    const icon = document.createElement('span');
    icon.className = 'grid h-[18px] w-[18px] place-items-center rounded-sm bg-secondary text-muted-foreground';
    icon.innerHTML = CHIP_ICON_SVG[kind];
    span.appendChild(icon);
  }
  span.appendChild(document.createTextNode(label));
}

function buildChipEl(label: string, meta: ChipMeta | undefined): HTMLSpanElement {
  const span = document.createElement('span');
  // 原子标记靠 contentEditable=false 整体编辑。select-none 会让 Chromium 把插入后的光标留在标记前。
  span.setAttribute('data-mention', label);
  span.contentEditable = 'false';
  span.className = 'inline-flex items-center gap-1 align-middle text-primary cursor-default';
  decorateChip(span, label, meta);
  return span;
}

/** 编辑器 DOM → prompt 字符串：chip 还原成 @图N 字面量，块级/BR 还原成换行。 */
export function domToText(root: HTMLElement): string {
  return editorText(root.childNodes, element => {
    if (element.dataset.subjectToken) return element.dataset.subjectToken;
    if (element.dataset.promptVariable) return element.dataset.promptVariable;
    const label = element.getAttribute('data-mention');
    return label ? `@${label}` : null;
  }).replace(/\u00a0/g, ' ');
}

export function PromptInput({
  onSubmit,
  disabled,
  value,
  onValueChange,
  insertTextRequest,
  onSavePromptAsset,
  providers = [],
  providerAlias,
  model,
  loras, onLorasChange,
  sizeParams = { size_mode: 'ratio', ratio: '1:1', resolution: '2K' },
  onSizeParamsChange,
  count = 1,
  onProviderChange,
  onModelChange,
  onCountChange,
  quality = 'medium' as Quality,
  mjParams = MJ_DEFAULTS,
  onMjParamsChange,
  mjRefs = EMPTY_MJ_REFS,
  onMjRefsChange,
  onQualityChange,
  menuDirection = 'up',
  collapsed = false,
  onExpandRequest,
  onShellFocusChange,
  referenceImages = [],
  onReferenceImagesChange,
  kind = 'image',
  onKindChange, inputRef, agentControls, onStop,
  videoMode = 'firstlast',
  videoTask = 'generate',
  videoCaps,
  duration = 5,
  videoResolution = '720p',
  videoRatio = '16:9',
  videoQuality,
  videoCount = 1,
  generateAudio = false,
  onVideoModeChange,
  onVideoTaskChange,
  onDurationChange,
  onVideoResolutionChange,
  onVideoRatioChange,
  onVideoQualityChange,
  onVideoCountChange,
  onGenerateAudioChange,
  videoSeed,
  onClearVideoSeed,
  referenceVideos = [],
  referenceAudios = [],
  onReferenceVideosChange,
  onReferenceAudiosChange,
  videoFrames = { first: null, last: null },
  onVideoFramesChange,
  audioCaps = null,
  audioParams,
  onAudioParamsChange,
  submitErrorKey,
  flashRequest,
  estimateLabel = null,
  onNotice,
}: Props) {
  const isVideo = kind === 'video';
  const isAudio = kind === 'audio';
  const isAgent = kind === 'agent';
  const isAudioDubbing = isAudio && audioParams?.audio_task === 'dub';
  const ActionIcon = isAgent && onStop ? StopIcon : ArrowUpIcon;
  const [internalText, setInternalText] = useState('');
  const text = value ?? internalText;
  const setText = onValueChange ?? setInternalText;
  const [openPanel, setOpenPanel] = useState<'kind' | 'provider' | 'model' | 'size' | 'count' | null>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const submitButtonRef = useRef<HTMLButtonElement>(null);
  const [flashArea, setFlashArea] = useState<InputFlashRequest['area'] | null>(null);
  useEffect(() => {
    if (!flashRequest) return;
    setFlashArea(flashRequest.area);
    const timer = window.setTimeout(() => setFlashArea(null), INPUT_FLASH_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [flashRequest]);
  // 提交失败：只抖提交按钮这一处局部元素，错误文案由调用方用错误色显示。
  useAnimateOnChange(submitErrorKey ?? null, next => {
    if (next != null && next !== '') shakeOnError(submitButtonRef.current);
  });
  // 控件 chip 外壳锚点：弹窗 portal 出横滚容器后靠这些 ref 定位。
  const kindRef = useRef<HTMLDivElement>(null);
  const providerRef = useRef<HTMLDivElement>(null);
  const modelRef = useRef<HTMLDivElement>(null);
  const sizeRef = useRef<HTMLDivElement>(null);
  const countRef = useRef<HTMLDivElement>(null);
  // 控件行横滚：鼠标用户向右看完参数后也能点回模型和模式。
  const trackRef = useRef<HTMLDivElement>(null);
  // 切换 图片 / 视频 / Agent：控件行整排换成另一套，新的一排 150ms 淡入，不硬切。
  useAnimateOnChange(kind, (_next, _previous, reduced) => {
    const element = trackRef.current;
    if (!element) return;
    clearOnFinish(animate(element, reduced ? { opacity: [0, 1] } : { opacity: [0, 1], x: [-4, 0] },
      { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle }), element);
  }, { keepWhenReduced: true });
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const [barHovering, setBarHovering] = useState(false);
  const [refHovered, setRefHovered] = useState<number | null>(null);
  const [refPanelHovered, setRefPanelHovered] = useState(false);
  const [refInlineOpen, setRefInlineOpen] = useState(false);
  const [refDrawerOpen, setRefDrawerOpen] = useState(false);
  const [refDrawerTab, setRefDrawerTab] = useState<'all' | 'image' | 'video' | 'audio'>('all');
  const refPanelRef = useRef<HTMLDivElement>(null);
  const isLongPrompt = text.length > 140 || text.split('\n').length > 4;
  // 参考图槽位的大图层（堆叠里的图片素材点开）。Lightbox 自带 portal：壳上的
  // backdrop-filter 会给 fixed 后代造 containing block，挂在壳内的 fixed 会缩进壳里。
  const [slotLightbox, setSlotLightbox] = useState<string | null>(null);
  const refFileInputRef = useRef<HTMLInputElement>(null);
  const refInputId = useId();
  const variableErrorId = useId();
  // @引用编辑器：contentEditable DOM 是输入现场，text 字符串是状态层；
  // lastSynced 区分「用户输入回流」与「外部改写」——只有外部改写才重建 DOM。
  const editorRef = useRef<HTMLDivElement>(null);
  useImperativeHandle(inputRef, () => editorRef.current!, []);
  const lastEditorRange = useRef<Range | null>(null);
  const handledInsertRequest = useRef<string | null>(null);
  const lastSynced = useRef<string | null>(null);
  const ime = useImeGuard();
  // 组合期间编辑器里已有拼音字母，但 text 要到 compositionend 才同步；占位文字靠它先藏起来。
  const [composing, setComposing] = useState(false);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionTab, setMentionTab] = useState('all');
  const subjects = useSubjects(!isAgent && !isAudio && (mentionOpen || text.includes('@[subject:')));
  const subjectsRef = useRef(subjects);
  subjectsRef.current = subjects;
  // chip hover 预览：标签 + fixed 锚点坐标（portal 到 body，浮在参考内容上方）
  const [chipHover, setChipHover] = useState<{ label: string; left: number; top: number } | null>(null);
  // 厂商/模型列表按当前生成类型过滤：模型级 modality 标注优先，未标注按 key 级 modalities 兜底。
  const wantedModality = isVideo ? 'video' : isAudio ? 'audio' : 'image';
  const isVisibleEvolinkModel = (m: KeyView['models'][number], p: KeyView) => p.provider !== 'evolink'
    || ((isEvolinkMidjourney(m.id, p.provider) || Boolean(evolinkImageSpec(m.id))) && (!m.protocol || m.protocol === 'evolink'));
  const visibleModel = (m: KeyView['models'][number], p: KeyView) => modelModality(m, p) === wantedModality
    && isVisibleEvolinkModel(m, p);
  const visibleProviders = providers.filter(
    (p) => (p.models ?? []).some((m) => visibleModel(m, p)),
  );
  const provider = visibleProviders.find((item) => item.alias === providerAlias) ?? visibleProviders[0];
  const providerDisplayName = providerName(provider);
  const models = sortModels(provider?.models.filter((m) => visibleModel(m, provider)) ?? []);
  const pickerModels = (key: KeyView) => key.models.filter(m =>
    (isAudio
      ? modelModality(m, key) === 'audio'
      : ['image', 'video'].includes(modelModality(m, key)))
    && isVisibleEvolinkModel(m, key)
  );
  const pickerChoices = provider ? pickerModels(provider).map(model => ({ key: provider, model })) : [];
  // 模型不在当前列表时模型位空着、不能生成，不偷偷换成第一个模型：换类型后的收敛由上层做。
  const selectedModel = isAgent ? undefined : models.find((item) => item.id === model);
  const channel = provider && selectedModel ? routeChannel(provider, selectedModel) : null;
  const { status: comfyStatus, recheck: recheckComfy } = useComfyStatus(isAgent || isAudio ? null : localComfyUrl(provider, selectedModel));
  const comfyStopped = comfyStatus === 'stopped';
  const loraEditor = onLorasChange && (selectedModel?.protocol === 'modelscope-image' || selectedModel?.protocol === 'modelscope-video')
    ? <LoraList value={loras} onChange={onLorasChange} /> : null;
  const workflowInputs = selectedModel?.workflow_inputs;
  const fixedWorkflowSeed = workflowInputs?.some(input => input.type === 'seed' && sizeParams.workflow_inputs?.[input.id] != null) ?? false;
  const noWorkflowPrompt = workflowInputs != null && !workflowInputs.some(input => input.type === 'prompt');
  const webRefKinds = [
    ...(referenceVideos.length ? ['video'] : []),
    ...(referenceAudios.length ? ['audio'] : []),
  ];
  const isOmni = isVideo && videoMode === 'omni' && Boolean(videoCaps);
  const videoLimits = isVideo && videoCaps ? videoReferenceLimits(videoCaps, videoMode) : null;
  const videoProblem = videoLimits && videoCaps ? videoInputError(videoCaps, {
    firstFrame: !isOmni && Boolean(videoFrames?.first),
    images: isOmni ? Math.min(videoLimits.images, referenceImages.length) : 0,
    videos: Math.min(videoLimits.videos, referenceVideos.length),
    audios: Math.min(videoLimits.audios, referenceAudios.length),
    task: videoTask,
  }) : null;
  const referenceProblem = webAccountReferenceError(selectedModel, referenceImages.length, webRefKinds)
    ?? workflowReferenceError(workflowInputs, referenceImages.length, Boolean(sizeParams.mask_image))
    ?? videoProblem;
  const audioMaxRefImgs = isAudio ? (audioCaps?.maxReferenceImages ?? 0) : 0;
  const audioMaxRefVids = isAudio ? (audioCaps?.maxReferenceVideos ?? 0) : 0;
  const audioMaxRefAudios = isAudio ? (audioCaps?.maxReferenceAudios ?? 0) : 0;
  const isAudioMultiRef = isAudio && (audioMaxRefImgs > 0 || audioMaxRefVids > 0 || audioMaxRefAudios > 0);
  const isMultiRef = isOmni || isAudioMultiRef;
  // @引用开放给多参考模式（视频全能参考、支持参考素材的音频模型），以及图片图生图（MJ 除外）。
  const mentionsEnabled = isMultiRef
    || (!isVideo && !isAudio && Boolean(onReferenceImagesChange) && imageFamily(selectedModel?.id) !== 'midjourney');
  // 参考堆叠的数据源：图片模式只有参考图；多参考模式图/视频/音频混排进同一叠扇形。
  const stackItems = useMemo(() => {
    const images = referenceImages.map((file) => ({ kind: 'image' as const, file }));
    if (!isMultiRef) return images;
    return [
      ...images,
      ...referenceVideos.map((file) => ({ kind: 'video' as const, file })),
      ...referenceAudios.map((file) => ({ kind: 'audio' as const, file })),
    ];
  }, [isMultiRef, referenceImages, referenceVideos, referenceAudios]);
  // 全类型素材都建 objectURL：图片直接当缩略图，视频喂给抽帧 + hover 预览播放，音频留给预览卡。
  const mediaUrls = useMemo(() => stackItems.map((item) => URL.createObjectURL(item.file)), [stackItems]);
  // 退场副本还在用的地址先不回收，副本卸载时再回收（见 removeRef）。
  const heldRefUrls = useRef(new Set<string>());
  useEffect(() => () => mediaUrls.forEach((u) => { if (!heldRefUrls.current.has(u)) URL.revokeObjectURL(u); }), [mediaUrls]);
  useEffect(() => {
    const held = heldRefUrls.current;
    return () => held.forEach((u) => URL.revokeObjectURL(u));
  }, []);
  // 视频首帧缩略图（异步抽帧，按 objectURL 缓存）；抽不出来退回 Film 图标
  const [videoThumbs, setVideoThumbs] = useState<Record<string, string>>({});
  const thumbRequested = useRef(new Set<string>());
  useEffect(() => {
    let alive = true;
    stackItems.forEach((item, i) => {
      const url = mediaUrls[i];
      if (item.kind !== 'video' || !url || thumbRequested.current.has(url)) return;
      thumbRequested.current.add(url);
      captureVideoFrame(url).then((thumb) => {
        if (alive && thumb) setVideoThumbs((prev) => ({ ...prev, [url]: thumb }));
      });
    });
    return () => { alive = false; };
  }, [stackItems, mediaUrls]);
  const thumbFor = useCallback((i: number) => {
    const item = stackItems[i];
    const url = mediaUrls[i];
    if (!item || !url) return null;
    if (item.kind === 'image') return url;
    if (item.kind === 'video') return videoThumbs[url] ?? null;
    return null;
  }, [stackItems, mediaUrls, videoThumbs]);
  // 每个素材的 @引用标签：按类目独立编号（图1、图2、视频1、音频1），与 content[] 顺序一致。
  const mentionItems = useMemo(() => {
    const counters = { image: 0, video: 0, audio: 0 };
    return stackItems.map((item, index) => ({
      ...item,
      index,
      label: `${MENTION_LABELS[item.kind]}${++counters[item.kind]}`,
    }));
  }, [stackItems]);
  // chip 元数据按标签索引；命令式构建路径（renderDom / insertMention）经 ref 取最新值。
  const chipMeta = useMemo(() => {
    const map = new Map<string, ChipMeta>();
    mentionItems.forEach((item) => map.set(item.label, { kind: item.kind, thumb: thumbFor(item.index) }));
    return map;
  }, [mentionItems, thumbFor]);
  const chipMetaRef = useRef(chipMeta);
  chipMetaRef.current = chipMeta;
  // 用 ref 让 renderDom（[] 依赖、命令式构建）能读到最新开关而不必进依赖数组。
  const mentionsEnabledRef = useRef(mentionsEnabled);
  mentionsEnabledRef.current = mentionsEnabled;

  /** prompt 字符串 → 编辑器 DOM：@图N 字面量渲染成原子 chip。仅外部改写时调用。 */
  const promptNodes = useCallback((value: string) => variablePromptNodes(value, part => withSubjectChips(part, subjectsRef.current, 'studio', plain => {
    if (!mentionsEnabledRef.current) return [document.createTextNode(plain)];
    const nodes: Node[] = [];
    let last = 0;
    for (const m of plain.matchAll(createMentionTokenRegex())) {
      const idx = m.index ?? 0;
      if (idx > last) nodes.push(document.createTextNode(plain.slice(last, idx)));
      const label = canonicalMentionLabel(m[1], m[2]);
      nodes.push(buildChipEl(label, chipMetaRef.current.get(label)));
      last = idx + m[0].length;
    }
    if (last < plain.length) nodes.push(document.createTextNode(plain.slice(last)));
    return nodes;
  })), []);
  const renderDom = useCallback((value: string) => {
    editorRef.current?.replaceChildren(...promptNodes(value));
  }, [promptNodes]);

  /** 编辑器 DOM → 状态层。输入回流的唯一入口；lastSynced 同步防止 effect 重建 DOM。 */
  const syncFromDom = useCallback(() => {
    const root = editorRef.current;
    if (!root) return;
    let parsed = domToText(root);
    // 删空或只剩换行时浏览器会留下 <br>、<div><br></div>：清掉，光标回到首行，占位文字跟着回来。
    if (/^\n*$/.test(parsed) && root.childNodes.length > 0) {
      root.replaceChildren();
      parsed = '';
    }
    lastSynced.current = parsed;
    setText(parsed);
  }, [setText]);

  // 外部改写（重编号 / 再次编辑回填 / 提交清空）→ 重建 DOM；光标语义已失效，聚焦时落到末尾。
  useEffect(() => {
    const rendered = noWorkflowPrompt ? '' : text;
    if (rendered === lastSynced.current) return;
    renderDom(rendered);
    lastSynced.current = rendered;
    const root = editorRef.current;
    if (root && focusEmptyVariable(root)) return;
    if (root && document.activeElement === root) {
      const sel = window.getSelection();
      if (sel) {
        const r = document.createRange();
        r.selectNodeContents(root);
        r.collapse(false);
        sel.removeAllRanges();
        sel.addRange(r);
      }
    }
  }, [text, renderDom, noWorkflowPrompt]);

  useEffect(() => {
    editorRef.current?.querySelectorAll<HTMLElement>('[data-subject-token]').forEach(span => {
      span.replaceWith(subjectChip(span.dataset.subjectToken!, subjects, 'studio'));
    });
  }, [subjects]);

  // 视频抽帧是异步的：thumb 到位后原地补进已渲染的 chip，不重建 DOM（保光标）。
  useEffect(() => {
    const root = editorRef.current;
    if (!root) return;
    root.querySelectorAll<HTMLSpanElement>('[data-mention]').forEach((span) => {
      const label = span.getAttribute('data-mention') ?? '';
      const meta = chipMeta.get(label);
      if (meta?.thumb && !span.querySelector('img')) decorateChip(span, label, meta);
    });
  }, [chipMeta]);

  /** 光标前一字符是 @ 且有素材 → 弹引用菜单。 */
  const updateMentionMenu = useCallback(() => {
    if (isAgent && (!mentionsEnabled || stackItems.length === 0)) {
      setMentionOpen(false);
      return;
    }
    const sel = window.getSelection();
    let open = false;
    if (sel && sel.rangeCount > 0) {
      const r = sel.getRangeAt(0);
      if (r.collapsed && r.startContainer.nodeType === Node.TEXT_NODE) {
        open = (r.startContainer.textContent ?? '')[r.startOffset - 1] === '@';
      }
    }
    if (open) { setMentionTab('all'); setMentionIndex(0); }
    setMentionOpen(open);
  }, [mentionsEnabled, stackItems.length, isAgent]);

  /** 在光标处插入纯文本（Enter 换行 / 粘贴去格式共用）。execCommand 保原生撤销栈，jsdom 无则 Range 兜底。 */
  function insertPlainText(value: string) {
    const root = editorRef.current;
    if (!root) return;
    if (typeof document.execCommand === 'function') {
      document.execCommand('insertText', false, value);
      return; // execCommand 触发 input 事件 → onEditorInput 回流
    }
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const r = sel.getRangeAt(0);
    r.deleteContents();
    const node = document.createTextNode(value);
    r.insertNode(node);
    r.setStartAfter(node);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
    syncFromDom();
  }

  const rememberEditorRange = useCallback(() => {
    const root = editorRef.current;
    const selection = window.getSelection();
    if (!root || !selection || selection.rangeCount === 0) return;
    const range = selection.getRangeAt(0);
    if (root.contains(range.startContainer) && root.contains(range.endContainer)) {
      lastEditorRange.current = range.cloneRange();
    }
  }, []);

  useEffect(() => {
    if (!insertTextRequest || handledInsertRequest.current === insertTextRequest.requestId) return;
    handledInsertRequest.current = insertTextRequest.requestId;
    const root = editorRef.current;
    if (!root) return;
    root.focus();
    const selection = window.getSelection();
    const saved = lastEditorRange.current;
    if (selection && saved && root.contains(saved.startContainer) && root.contains(saved.endContainer)) {
      selection.removeAllRanges();
      selection.addRange(saved);
    } else if (selection) {
      const range = document.createRange();
      range.selectNodeContents(root);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    const fragment = document.createElement('div');
    fragment.append(...promptNodes(insertTextRequest.text));
    if (fragment.querySelector('[data-prompt-variable]')) {
      if (typeof document.execCommand === 'function') {
        document.execCommand('insertHTML', false, fragment.innerHTML);
      } else if (selection?.rangeCount) {
        const range = selection.getRangeAt(0);
        range.deleteContents();
        const nodes = document.createDocumentFragment();
        nodes.append(...fragment.childNodes);
        range.insertNode(nodes);
      }
      syncFromDom();
      focusEmptyVariable(root);
    } else {
      insertPlainText(insertTextRequest.text);
    }
    rememberEditorRange();
  }, [insertTextRequest, rememberEditorRange]); // eslint-disable-line react-hooks/exhaustive-deps

  function insertMention(label: string) {
    const root = editorRef.current;
    if (!root) return;
    // 先捕获 range 再 focus：focus() 可能把 selection 重置到编辑器起点（jsdom 实测会）
    const sel = window.getSelection();
    let range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
    if (range && !root.contains(range.startContainer)) range = null;
    const chip = label.startsWith('@[subject:') ? subjectChip(label, subjects, 'studio') : buildChipEl(label, chipMetaRef.current.get(label));
    if (!range) {
      // 光标不在编辑器内（异常路径）：chip 追加到末尾，光标落到尾部
      root.appendChild(chip);
      root.appendChild(document.createTextNode(' '));
      root.focus();
      if (sel) {
        const r = document.createRange();
        r.selectNodeContents(root);
        r.collapse(false);
        sel.removeAllRanges();
        sel.addRange(r);
      }
    } else {
      // 菜单由敲 @ 触发：把触发字符一并替换
      const n = range.startContainer;
      if (range.collapsed && n.nodeType === Node.TEXT_NODE && range.startOffset > 0
          && (n.textContent ?? '')[range.startOffset - 1] === '@') {
        range.setStart(n, range.startOffset - 1);
      }
      root.focus();
      sel!.removeAllRanges();
      sel!.addRange(range);
      if (typeof document.execCommand === 'function') {
        document.execCommand('insertHTML', false, `${chip.outerHTML}&nbsp;`);
      } else {
        range.deleteContents();
        const space = document.createTextNode(' ');
        range.insertNode(space);
        range.insertNode(chip);
        range.setStartAfter(space);
        range.collapse(true);
        sel!.removeAllRanges();
        sel!.addRange(range);
      }
    }
    setMentionOpen(false);
    syncFromDom();
  }

  // 厂商、模型、模式变化都会改 scrollWidth。
  const updateScroll = useCallback(() => {
    const el = trackRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 1);
    setCanScrollRight(el.scrollLeft < el.scrollWidth - el.clientWidth - 1);
  }, []);

  useEffect(() => {
    updateScroll();
    const el = trackRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(updateScroll);
    ro.observe(el);
    return () => ro.disconnect();
  }, [updateScroll, isVideo, isAudio, audioCaps?.protocol, videoMode, model, providerAlias, providers, collapsed]);
  // 能力四项按模型族判（provider 只决定端点/协议，openrouter 另外改 size 语义）；「自动」取成员交集。
  const size = sizeContext(providers, provider, selectedModel?.id ?? '');
  const caps = size.caps;
  const gifActive = caps.gifOutput && sizeParams.output_format === 'gif' && referenceImages.length === 0;
  const promptGif = gifActive && caps.gifViaPrompt;
  useVipResolutionFallback(isVideo || isAudio ? undefined : caps.vipResolutions, caps.resolutions.map(String),
    sizeParams.resolution, resolution => onSizeParamsChange?.({ resolution, size: undefined }), caps.cliEdition);
  const sizeModelRef = useRef<string | null>(null);
  useEffect(() => {
    if (isVideo || isAudio || !selectedModel || !provider) {
      sizeModelRef.current = null;
      return;
    }
    const identity = `${provider.alias}:${selectedModel.id}:${provider.base_url ?? ''}`;
    const changedModel = sizeModelRef.current !== null && sizeModelRef.current !== identity;
    const initialize = sizeModelRef.current === null;
    sizeModelRef.current = identity;
    const context = sizeContext(providers, provider, selectedModel.id);
    const normalized = normalizeImageSizeParams(context.modelId, context.provider, context.baseUrl, sizeParams, context.caps);
    if (changedModel || initialize) {
      normalized.workflow_inputs = compatibleWorkflowValues(selectedModel.workflow_inputs, sizeParams.workflow_inputs);
    }
    const modeChanged = hasImageSizeSelection(sizeParams) && imageSizeMode(normalized) !== imageSizeMode(sizeParams);
    if (!modeChanged && (changedModel || initialize) && imageSizeMode(normalized) === 'custom' && !imageSizeError(normalized, context.modelId)) {
      const pixels = normalizeImagePixelSize(normalized.size!, context.modelId, context.baseUrl);
      normalized.size = pixels;
      normalized.custom_size = pixels;
    }
    if (JSON.stringify(normalized) !== JSON.stringify(sizeParams)) onSizeParamsChange?.(normalized);
  }, [isVideo, isAudio, selectedModel, provider, providers, sizeParams, onSizeParamsChange]);
  const sizeControlDetail = caps.showResolution && (
    imageSizeMode(sizeParams) === 'ratio' || (imageSizeMode(sizeParams) === 'auto' && caps.resolutionInAuto)
  )
    ? (sizeParams.resolution ?? (caps.sizeKind === 'ratio' ? null : '2K'))
    : caps.qualities?.length
      ? (QUALITY_LABELS[quality] ?? quality)
      : null;
  // MJ 的比例/版本/stylize 由渠道固定注入，张数也固定 4 —— 这些控件不能装作可选。
  const isMj = !isAgent && !isVideo && !isAudio && caps.family === 'midjourney';
  const isEvoMj = isEvolinkMidjourney(size.modelId, size.provider);
  const maxRef = isAgent ? 16 : caps.maxRefImages ?? maxReferenceImages(selectedModel?.id);
  // 多参考上限：视频 omni 按族覆盖（缺省 9/3/3）；音频按 audioCaps。
  const maxRefImgs = isAudio ? audioMaxRefImgs : (videoLimits?.images ?? MAX_REF_IMAGES);
  const maxRefVids = isAudio ? audioMaxRefVids : (videoLimits?.videos ?? 0);
  const maxRefAudios = isAudio ? audioMaxRefAudios : (videoLimits?.audios ?? 0);
  const supportsRefImg = isAudio ? audioMaxRefImgs > 0 : maxRefImgs > 0;
  const supportsRefVid = maxRefVids > 0;
  const supportsRefAudio = maxRefAudios > 0;
  const stackAccept = isMultiRef
    ? [supportsRefImg && 'image/*', supportsRefVid && 'video/*', supportsRefAudio && 'audio/*']
        .filter(Boolean)
        .join(',')
    : 'image/*';
  const stackCanAdd = isMultiRef
    ? (supportsRefImg && referenceImages.length < maxRefImgs) ||
      (supportsRefVid && referenceVideos.length < maxRefVids) ||
      (supportsRefAudio && referenceAudios.length < maxRefAudios)
    : referenceImages.length < maxRef;
  // Seedance（火山 Ark）与可灵 3.0 / 4.0 都不支持只给尾帧：last_frame 必须配 first_frame。只填尾帧槽时在客户端
  // 拦下并禁用生成，不浪费一轮注定被上游拒的 API 往返（其余族 / 模式 / 再次生成路径不受影响）。
  const blockLastFrameOnly = videoCaps?.blockLastFrameOnly
    ?? (videoCaps?.family === 'seedance' || videoCaps?.family === 'klingai' || videoCaps?.family === 'vidu' || videoCaps?.family === 'magi');
  const lastFrameOnlyBlocked =
    isVideo &&
    videoMode === 'firstlast' &&
    blockLastFrameOnly &&
    videoCaps?.requiredInput !== 'first' &&
    (videoCaps?.maxFrames ?? 0) >= 2 &&
    !videoFrames?.first &&
    Boolean(videoFrames?.last);
  const allowEmptyPrompt = noWorkflowPrompt || isAudioDubbing;
  const variableError = isAgent || noWorkflowPrompt ? null : promptVariableError(text);
  const canSubmit = isAgent ? Boolean(!disabled && (text.trim() || referenceImages.length)) :
    Boolean(provider && selectedModel && (text.trim() || allowEmptyPrompt) && !disabled) && !lastFrameOnlyBlocked
      && !variableError
      && !referenceProblem
      && (isVideo || isAudio || !imageSizeError(sizeParams, selectedModel?.id));
  const pickerParams = { image: { ...sizeParams, quality,
                  reference_images: referenceImages.map(() => 'reference'),
                }, video: {
                  duration, resolution: videoResolution, ratio: videoRatio, quality: videoQuality,
                  generate_audio: generateAudio,
                  reference_videos: isOmni && maxRefVids && referenceVideos.length ? ['reference'] : [],
                } };

  // 给两端箭头与渐隐带留出空间，窄屏每次翻动不超过可点击的宽度。
  const SCROLL_ARROW = 36;
  const SCROLL_FADE = 24;
  const scrollReserve = barHovering ? SCROLL_ARROW : 0;
  const scrollBlockWidth = scrollReserve + SCROLL_FADE;
  const leftMask = canScrollLeft ? `transparent ${scrollReserve}px, black ${scrollBlockWidth}px` : 'black';
  const rightMask = canScrollRight ? `black calc(100% - ${scrollBlockWidth}px), transparent calc(100% - ${scrollReserve}px)` : 'black';
  const trackMask = canScrollLeft || canScrollRight ? `linear-gradient(to right, ${leftMask}, ${rightMask})` : undefined;
  function scrollControls(direction: number) {
    const track = trackRef.current;
    if (!track) return;
    const distance = Math.min(200, Math.max(56, track.clientWidth - 2 * (SCROLL_ARROW + SCROLL_FADE)));
    track.scrollBy({ left: direction * distance, behavior: 'smooth' });
  }

  // 切换模型（16 张的 gpt-image → 3 张的 nano-banana）不截参考：超出上限的留在堆叠里置灰，
  // 提交时只发前 N 张（Studio 负责截取并在输入壳上方说明），换回模型后自动恢复。
  const refImagesLimit = isAgent ? null : isAudio ? (isAudioMultiRef ? maxRefImgs : null) : isVideo ? (isOmni ? maxRefImgs : null) : maxRef;
  const overLimitReference = (item: { kind: string; live: number | null }) => {
    if (item.live === null) return false;
    if (item.kind === 'image') return refImagesLimit !== null && item.live >= refImagesLimit;
    // 堆叠下标按图片、视频、音频排列。切回原模型时，超出本模型上限的素材仍可恢复。
    const offset = item.live - referenceImages.length;
    return item.kind === 'video' ? offset >= maxRefVids : offset - referenceVideos.length >= maxRefAudios;
  };

  const submit = useCallback(() => {
    if (isAgent) {
      if (!canSubmit) return;
      announcePromptSubmitted(editorRef.current);
      void onSubmit(serializeMentions(text.trim()));
      return;
    }
    if (referenceProblem) return;
    if (!noWorkflowPrompt && promptVariableError(text)) {
      if (editorRef.current) focusEmptyVariable(editorRef.current, true);
      return;
    }
    // @图1 → 图1：API 按序号自然语言绑定素材，@ 不出现在最终 prompt 里。
    const template = noWorkflowPrompt ? '' : serializeMentions(text).trim();
    const trimmed = resolvePromptVariables(template).trim();
    if ((!trimmed && !allowEmptyPrompt) || disabled || !provider || !selectedModel || lastFrameOnlyBlocked || (!isVideo && !isAudio && imageSizeError(sizeParams, selectedModel?.id))) return;
    announcePromptSubmitted(editorRef.current);
    if (promptVariableParts(template).some(part => part.kind === 'variable')) onSubmit(trimmed, template);
    else onSubmit(trimmed);
  }, [isAgent, isAudio, allowEmptyPrompt, canSubmit, text, disabled, provider, selectedModel, onSubmit, lastFrameOnlyBlocked, isVideo, sizeParams, noWorkflowPrompt, referenceProblem]);

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (variableInput(e.target)) return;
    // 输入法确认候选的 Enter、取消拼音的 Esc 都不是命令：不提交、不换行、不关菜单。
    if (ime.isComposing(e)) return;
    if (e.key === 'Escape' && mentionOpen) {
      e.preventDefault();
      setMentionOpen(false);
      return;
    }
    if (mentionOpen && !e.ctrlKey && !e.metaKey) {
      const labels = [...subjects.map(subjectToken), ...(mentionTab === 'all' && mentionsEnabled ? mentionItems.map(item => item.label) : [])];
      if (labels.length && ['ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) {
        e.preventDefault();
        if (e.key === 'Enter') insertMention(labels[mentionIndex % labels.length]);
        else setMentionIndex(index => (index + (e.key === 'ArrowDown' ? 1 : -1) + labels.length) % labels.length);
        return;
      }
    }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    // 图片 / 视频会花钱：⌘↵ / Ctrl+↵ 提交，Enter 换行（D5）。Agent 是对话：Enter 发送，Shift+Enter 换行。
    const submits = isAgent ? !e.shiftKey : e.metaKey || e.ctrlKey;
    // 换行：contentEditable 原生 Enter 会包 <div>，统一改插 '\n'（pre-wrap 渲染换行）。
    if (submits) submit();
    else insertPlainText('\n');
  };

  function onEditorInput(e: React.FormEvent<HTMLDivElement>) {
    if (ime.composing()) return; // 中文输入法组合期不回流，compositionend 一次性同步
    const isVariable = editorRef.current && syncVariableInput(editorRef.current, e.target);
    syncFromDom();
    if (isVariable) setMentionOpen(false);
    else updateMentionMenu();
  }

  function onEditorPaste(e: React.ClipboardEvent<HTMLDivElement>) {
    if (variableInput(e.target)) return;
    e.preventDefault();
    const editor = editorRef.current;
    const before = editor?.getBoundingClientRect().height ?? 0;
    insertPlainText(e.clipboardData.getData('text/plain'));
    smoothPasteGrowth(editor, before);
  }

  function onEditorCopy(e: React.ClipboardEvent<HTMLDivElement>) {
    if (variableInput(e.target)) return;
    const selection = window.getSelection();
    if (!selection?.rangeCount) return;
    const fragment = document.createElement('div');
    fragment.append(selection.getRangeAt(0).cloneContents());
    if (!fragment.querySelector('[data-prompt-variable]')) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', readablePromptVariables(domToText(fragment)));
  }

  function onEditorCut(e: React.ClipboardEvent<HTMLDivElement>) {
    onEditorCopy(e);
    if (!e.isDefaultPrevented()) return;
    if (typeof document.execCommand === 'function') document.execCommand('delete');
    else window.getSelection()?.getRangeAt(0).deleteContents();
    syncFromDom();
  }

  // chip hover 预览：事件委托在编辑器上，进出 [data-mention] 时开关
  function onEditorMouseOver(e: React.MouseEvent<HTMLDivElement>) {
    const span = (e.target as HTMLElement).closest?.('[data-mention]');
    if (span && editorRef.current?.contains(span)) {
      const r = span.getBoundingClientRect();
      setChipHover({ label: span.getAttribute('data-mention') ?? '', left: r.left + r.width / 2, top: r.top });
    }
  }

  function onEditorMouseOut(e: React.MouseEvent<HTMLDivElement>) {
    if ((e.target as HTMLElement).closest?.('[data-mention]')) setChipHover(null);
  }

  function handleRefAdd(e: React.ChangeEvent<HTMLInputElement>) {
    const files = e.target.files;
    if (!files?.length) return;
    if (isMultiRef) {
      // 单入口收所有类型：按 MIME 分流进各自数组并执行上限，超限的不加入并在状态条说明。
      const images = [...referenceImages];
      const videos = [...referenceVideos];
      const audios = [...referenceAudios];
      let dropped = 0;
      for (const file of Array.from(files)) {
        if (file.type.startsWith('video/')) {
          if (supportsRefVid && videos.length < maxRefVids) videos.push(file);
          else dropped += 1;
        } else if (file.type.startsWith('audio/')) {
          if (supportsRefAudio && audios.length < maxRefAudios) audios.push(file);
          else dropped += 1;
        } else if (file.type.startsWith('image/')) {
          if (supportsRefImg && images.length < maxRefImgs) images.push(file);
          else dropped += 1;
        }
      }
      onReferenceImagesChange?.(images);
      onReferenceVideosChange?.(videos);
      onReferenceAudiosChange?.(audios);
      if (dropped > 0) onNotice?.(`${dropped} 个素材超出上限（图片 ${maxRefImgs} / 视频 ${maxRefVids} / 音频 ${maxRefAudios}），没有加入`);
    } else {
      const picked = Array.from(files).filter(file => !isAgent || file.type.startsWith('image/'));
      const room = Math.max(0, maxRef - referenceImages.length);
      onReferenceImagesChange?.([...referenceImages, ...picked.slice(0, room)]);
      if (picked.length > room) onNotice?.(`只加入了前 ${room} 张（上限 ${maxRef}）`);
    }
    e.target.value = '';
  }

  function handleRefRemove(file: File) {
    const idx = stackItems.findIndex(item => item.file === file);
    const item = stackItems[idx];
    if (!item) return;
    let removedNumber = idx + 1;
    if (item.kind === 'video') {
      const j = idx - referenceImages.length;
      removedNumber = j + 1;
      onReferenceVideosChange?.(referenceVideos.filter((_, i) => i !== j));
    } else if (item.kind === 'audio') {
      const j = idx - referenceImages.length - referenceVideos.length;
      removedNumber = j + 1;
      onReferenceAudiosChange?.(referenceAudios.filter((_, i) => i !== j));
    } else {
      onReferenceImagesChange?.(referenceImages.filter((_, i) => i !== idx));
    }
    // prompt 里的 @引用跟着素材删除重编号，避免「图2」悬空指错素材。
    if (text.includes('@')) setText(renumberMentions(text, MENTION_LABELS[item.kind], removedNumber));
  }

  function handleRefClearAll() {
    onReferenceImagesChange?.([]);
    onReferenceVideosChange?.([]);
    onReferenceAudiosChange?.([]);
    if (text.includes('@')) {
      setText(text.replace(/@(?:图片|图|视频|音频)\d+\s?/g, ''));
    }
    setRefDrawerOpen(false);
    setRefInlineOpen(false);
    setRefPanelHovered(false);
    setRefHovered(null);
  }

  useEffect(() => {
    if (stackItems.length === 0) {
      setRefDrawerOpen(false);
      setRefInlineOpen(false);
      setRefPanelHovered(false);
    } else if (stackItems.length === 1) {
      setRefInlineOpen(false);
    } else if (stackItems.length >= DRAWER_THRESHOLD && refInlineOpen) {
      // 原地展开 2–3 张时通过「+」加到 4 张及以上，自动切到顶部抽屉，避免挤压输入区。
      setRefInlineOpen(false);
      setRefPanelHovered(false);
      setRefDrawerOpen(true);
    }
  }, [stackItems.length, refInlineOpen]);

  useEffect(() => {
    if (collapsed) {
      setRefInlineOpen(false);
      setRefPanelHovered(false);
    }
  }, [collapsed]);

  // 2–3 张原地横向展开后：点输入框、外部空白或按 Esc 即丝滑收起回堆叠态。
  useEffect(() => {
    if (!refInlineOpen) return;
    const closeOnOutside = (event: Event) => {
      if (slotLightbox) return;
      const target = event.target as Node | null;
      if (target && refPanelRef.current?.contains(target)) return;
      setRefInlineOpen(false);
      setRefHovered(null);
      setRefPanelHovered(false);
    };
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !slotLightbox) {
        setRefInlineOpen(false);
        setRefHovered(null);
      }
    };
    document.addEventListener('pointerdown', closeOnOutside, true);
    document.addEventListener('mousedown', closeOnOutside, true);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside, true);
      document.removeEventListener('mousedown', closeOnOutside, true);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [refInlineOpen, slotLightbox]);

  // 参考素材按 File 身份取稳定 key：删中间一张时其余各张不重挂，新加的淡入放大。
  // 删除时业务引用当场移除（提交与 @ 编号立即生效），显示列表里留一份缩略图副本在原位淡出缩小。
  const fileKey = useFileKeys();
  const [leavingRefs, keepLeavingRef] = useLeavingRefs<ReferenceEntry>((entry) => {
    heldRefUrls.current.delete(entry.url);
    URL.revokeObjectURL(entry.url);
  });
  const imageInputLabels = workflowInputs?.filter(input => input.type === 'image');
  const liveRefs: ReferenceEntry[] = stackItems.map((item, i) => ({
    key: fileKey(item.file), kind: item.kind, file: item.file, thumb: thumbFor(i), url: mediaUrls[i],
    label: imageInputLabels?.[i]?.label ?? mentionItems[i]?.label, live: i,
  }));
  const displayRefs = withLeaving(liveRefs, leavingRefs.filter(entry => !stackItems.some(item => item.file === entry.snapshot.file)));
  const displayKeys = displayRefs.map(entry => entry.key);
  const arrivingRefs = useArrivingKeys(displayKeys);
  const drawerRowRef = useRef<HTMLDivElement>(null);
  useSlideOnReorder(drawerRowRef, displayKeys, refDrawerTab);
  const hoveredSlot = refHovered === null ? 0 : Math.max(0, displayRefs.findIndex(entry => entry.live === refHovered));

  function removeRef(file: File) {
    const slot = displayRefs.findIndex(entry => entry.live !== null && entry.file === file);
    if (slot < 0) return;
    const entry = displayRefs[slot];
    handleRefRemove(file);
    setRefHovered(null);
    heldRefUrls.current.add(entry.url);
    keepLeavingRef({ slot, snapshot: { ...entry, live: null } });
  }

  const showRefPanel = !isMj && (isMultiRef || (!isVideo && !isAudio && onReferenceImagesChange && maxRef > 0));
  const inlineExpanded = refInlineOpen && !collapsed && stackItems.length > 1 && stackItems.length < DRAWER_THRESHOLD;
  const hoveredRefItem = refHovered !== null ? stackItems[refHovered] : null;
  const hoveredRefThumb = refHovered !== null ? thumbFor(refHovered) : null;
  const hoveredRefUrl = refHovered !== null ? mediaUrls[refHovered] : null;

  return (
    <div
      ref={shellRef}
      data-testid="studio-prompt-shell"
      data-state={collapsed ? 'collapsed' : 'expanded'}
      onClick={collapsed ? () => onExpandRequest?.() : undefined}
      onFocus={() => onShellFocusChange?.(true)}
      onBlur={(e) => {
        if (!shellRef.current?.contains(e.relatedTarget as Node)) onShellFocusChange?.(false);
      }}
      // backdrop-blur 已让外壳自成 stacking context，z-20 把它（含内部弹窗）整体抬到
      // 首页作品墙之上；全局梯度：内容卡片 auto < 外壳 20 < sticky 头 30 < lightbox/loading 50。
      // collapsed（Studio 滚动联动）收成单行条；圆角与展开态保持一致。
      // 外壳本身不做过渡（毛玻璃补间很贵）：内边距恒定，展开多出来的间距都放在下面同步收放的行里，
      // 高度走 grid-rows 0fr↔1fr，位置与大小只动 transform，统一 300ms in-out。
      className="bg-glass shell-glow rounded-xl border border-input px-4 py-2 max-w-[780px] mx-auto relative z-20 backdrop-blur-glass h-auto flex flex-col pointer-events-auto"
    >
      {showRefPanel && (
        <FileInput
          ref={refFileInputRef}
          id={refInputId}
          accept={stackAccept}
          multiple
          className="hidden"
          onChange={handleRefAdd}
        />
      )}
      {hoveredRefItem && !collapsed && (
        <div
          data-testid="reference-hover-preview"
          // 出现时 150ms 淡入；换悬停项时只用 translate 滑到新位置，与卡片同一条 300ms in-out，不动 left。
          className="content-swap-in shell-glow pointer-events-none absolute -top-3 left-0 z-50 w-[168px] overflow-hidden rounded-xl transition-[translate] duration-300 ease-in-out"
          style={{
            translate: `${16 + (refDrawerOpen || inlineExpanded ? hoveredSlot * (REF_W + INLINE_REF_GAP) : 0)}px -100%`,
          }}
        >
          {hoveredRefItem.kind === 'video' && hoveredRefUrl ? (
            <video src={hoveredRefUrl} autoPlay muted loop playsInline className="max-h-[220px] w-full rounded-xl object-cover" />
          ) : hoveredRefItem.kind === 'image' && hoveredRefThumb ? (
            <img src={hoveredRefThumb} alt="参考素材预览" className="max-h-[220px] w-full rounded-xl object-cover" />
          ) : (
            <div className="flex items-center gap-2 rounded-xl bg-card px-2.5 py-2 text-xs text-muted-foreground">
              <AudioIcon size="sm" aria-hidden />
              <span className="truncate">{hoveredRefItem.file.name}</span>
            </div>
          )}
        </div>
      )}
      <ShellCollapse open={!collapsed}><div className="h-1.5" /></ShellCollapse>
      <Collapse open={Boolean(showRefPanel && refDrawerOpen && !collapsed && stackItems.length > 0)}>
        <div className="pb-3">
        <div data-testid="reference-drawer" className="border-b border-border/70 pb-3">
          <div className="mb-2.5 flex items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1">
              {([
                { key: 'all', label: `全部 (${stackItems.length})`, show: true },
                { key: 'image', label: `图片 (${referenceImages.length})`, show: !isAudio || supportsRefImg || referenceImages.length > 0 },
                { key: 'video', label: `视频${referenceVideos.length ? ` (${referenceVideos.length})` : ''}`, show: (isMultiRef && supportsRefVid) || referenceVideos.length > 0 },
                { key: 'audio', label: `音频${referenceAudios.length ? ` (${referenceAudios.length})` : ''}`, show: (isMultiRef && supportsRefAudio) || referenceAudios.length > 0 },
              ] as const).filter(tab => tab.show).map((tab) => (
                <Button
                  key={tab.key}
                  variant={refDrawerTab === tab.key ? 'secondary' : 'ghost'}
                  size="sm"
                  type="button"
                  onClick={() => setRefDrawerTab(tab.key)}
                  className="h-7 rounded-lg px-2.5 text-xs"
                >
                  {tab.label}
                </Button>
              ))}
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                variant="ghost"
                size="sm"
                type="button"
                data-testid="reference-drawer-clear"
                onClick={handleRefClearAll}
                className="h-7 rounded-lg px-2 text-xs text-muted-foreground hover:text-foreground"
              >
                清空全部素材
              </Button>
              <Button
                variant="ghost"
                size="icon"
                type="button"
                data-testid="reference-drawer-collapse"
                aria-label="收起参考素材"
                onClick={() => { setRefDrawerOpen(false); setRefHovered(null); }}
                className="size-7 rounded-lg text-muted-foreground hover:text-foreground"
              >
                <CollapseIcon size="sm" />
              </Button>
            </div>
          </div>
          <div ref={drawerRowRef} key={refDrawerTab} className="thin-scrollbar flex items-center gap-2 overflow-x-auto px-1.5 pb-1.5 pt-2.5">
            {displayRefs.map((item) => {
              if (refDrawerTab !== 'all' && item.kind !== refDrawerTab) return null;
              const i = item.live;
              const { thumb, label } = item;
              const leaving = i === null;
              return (
                <div
                  key={item.key}
                  data-ref-key={item.key}
                  data-testid={leaving ? undefined : 'reference-drawer-item'}
                  data-over-limit={overLimitReference(item) || undefined}
                  aria-hidden={leaving || undefined}
                  className={`group relative shrink-0 ${overLimitReference(item) ? 'opacity-40' : ''}`}
                  style={{ width: REF_W, height: REF_H }}
                  onMouseEnter={leaving ? undefined : () => setRefHovered(i)}
                  onMouseLeave={leaving ? undefined : () => setRefHovered(null)}
                >
                  <ReferenceItemMotion appear={arrivingRefs.has(item.key)} leaving={leaving}>
                  <div
                    role={item.kind === 'image' ? 'button' : undefined}
                    tabIndex={item.kind === 'image' && !leaving ? 0 : undefined}
                    aria-label={item.kind === 'image' ? '查看参考图大图' : undefined}
                    onClick={item.kind === 'image' && thumb ? () => setSlotLightbox(thumb) : undefined}
                    onKeyDown={item.kind === 'image' && thumb
                      ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSlotLightbox(thumb); } }
                      : undefined}
                    className={`relative h-full w-full overflow-hidden rounded-lg border-[1.5px] border-white bg-card ${
                      item.kind === 'image' ? 'cursor-zoom-in' : ''
                    }`}
                  >
                    {thumb ? (
                      <img src={thumb} alt="" className="h-full w-full object-cover" />
                    ) : (
                      <div className="flex h-full w-full flex-col items-center justify-center gap-1 px-1 text-muted-foreground">
                        {item.kind === 'video' ? <VideoIcon size="lg" aria-hidden /> : <AudioIcon size="lg" aria-hidden />}
                        <span className="w-full truncate text-center text-xs">{item.file.name}</span>
                      </div>
                    )}
                    {mentionsEnabled && label && (
                      <span className="pointer-events-none absolute bottom-0.5 left-0.5 rounded bg-scrim px-1 text-xs leading-4 text-foreground/90">
                        {label}
                      </span>
                    )}
                  </div>
                  </ReferenceItemMotion>
                  {/* 触屏没有悬停：× 常驻，热区向外扩到 28px。 */}
                  <Button
                    variant="secondary"
                    size="icon"
                    type="button"
                    aria-label={`移除参考素材 ${(i ?? 0) + 1}`}
                    disabled={leaving}
                    onClick={(e) => { e.stopPropagation(); removeRef(item.file); }}
                    className="absolute -right-1.5 -top-1.5 z-10 flex size-[18px] items-center justify-center rounded-full border border-border bg-scrim p-0 text-foreground/80 opacity-0 transition-[opacity,background-color,color] duration-150 before:absolute before:-inset-[5px] hover:bg-destructive hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"
                  >
                    <CloseIcon size="sm" />
                  </Button>
                </div>
              );
            })}
            {stackCanAdd && (
              <Button variant="ghost" size="icon" type="button"
                aria-controls={refInputId} onClick={() => refFileInputRef.current?.click()}
                className="flex shrink-0 cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-border bg-secondary text-muted-foreground transition-colors hover:border-input hover:text-foreground"
                style={{ width: REF_W, height: REF_H }}
              >
                <AddIcon size="md" />
                <span className="text-xs">添加</span>
              </Button>
            )}
          </div>
        </div>
        </div>
      </Collapse>
      {/* 第一行：版面高度恒为 60px 起，展开时由编辑器撑到 92px 以上；参考区只用 transform 落位
          （展开下移 16px 对齐 92px 行的中线，收起缩到 80%），不参与高度变化。 */}
      <div className="flex min-h-[60px] items-start gap-3.5">
        {showRefPanel && !(refDrawerOpen && !collapsed && stackItems.length > 0) && (() => {
          const multiple = displayRefs.length > 1;
          const useDrawer = stackItems.length >= DRAWER_THRESHOLD;
          const stackHovered = refPanelHovered && !collapsed && !inlineExpanded;
          const visibleRefs = inlineExpanded ? displayRefs : displayRefs.slice(0, STACK_LAYERS.length);
          const cardsWidth = inlineExpanded
            ? visibleRefs.length * REF_W + Math.max(0, visibleRefs.length - 1) * INLINE_REF_GAP
            : REF_W + 14;
          const panelWidth = inlineExpanded
            ? cardsWidth + (stackCanAdd ? INLINE_REF_GAP + ADD_BTN_SIZE : 0)
            : REF_W + 14;
          const visibleStackLayers = Math.min(displayRefs.length, STACK_LAYERS.length);
          const hoverStackLayers = visibleStackLayers <= 1
            ? STACK_HOVER_LAYERS_1
            : visibleStackLayers === 2
              ? STACK_HOVER_LAYERS_2
              : STACK_HOVER_LAYERS_3;
          const stackHoverAddX = visibleStackLayers <= 1
            ? 40
            : visibleStackLayers === 2
              ? 60
              : 76;
          const addX = inlineExpanded
            ? cardsWidth + INLINE_REF_GAP
            : stackHovered
              ? stackHoverAddX
              : REF_W - 14;
          const addY = inlineExpanded ? 0 : REF_H / 2 - 8;
          const top = displayRefs[0];
          const stackInteractive = multiple && !inlineExpanded;
          const activateStack = useDrawer
            ? () => { setRefDrawerOpen(true); setRefHovered(null); setRefPanelHovered(false); }
            : () => { setRefInlineOpen(true); setRefHovered(null); };

          return (
          <div
            ref={refPanelRef}
            data-testid="reference-images-panel"
            data-inline-expanded={inlineExpanded ? 'true' : undefined}
            className={`relative z-10 shrink-0 h-[60px] overflow-visible origin-left transition-[width,transform,translate,scale,outline-color] duration-300 ease-out ${collapsed ? 'scale-80' : 'translate-y-4'} rounded-lg outline-2 outline-offset-4 ${flashArea === 'references' ? 'outline-primary' : 'outline-transparent'}`}
            style={{ width: panelWidth }}
            onMouseEnter={() => { if (!collapsed && displayRefs.length > 0) setRefPanelHovered(true); }}
            onMouseLeave={() => { setRefPanelHovered(false); setRefHovered(null); }}
          >
            {displayRefs.length === 0 ? (
              <Button variant="ghost" size="icon" type="button"
                aria-controls={refInputId} onClick={() => refFileInputRef.current?.click()}
                aria-label={isMultiRef ? '添加参考内容' : '添加参考图'}
                className="absolute top-1/2 left-0 flex flex-col items-center justify-center gap-1 cursor-pointer rounded-lg border border-dashed border-border bg-secondary transition-[scale,border-color] duration-150 hover:scale-[1.02] hover:border-input"
                style={{ width: REF_W, height: REF_H, transform: 'translateY(-50%) rotate(-8deg)' }}
              >
                <AddIcon size="lg" className="text-muted-foreground" />
              </Button>
            ) : (
              <>
                {/* 1 张：点击看大图、悬停出 ×；2–3 张：悬停微散开，点击原地横向丝滑展开；
                    >= 4 张：点击向上展开顶部抽屉。整个组件悬停时角标跟首图同浮，「+」滑到最右侧且常驻最顶层。 */}
                <div
                  role={stackInteractive ? 'button' : undefined}
                  tabIndex={stackInteractive ? 0 : undefined}
                  data-testid={stackInteractive ? (useDrawer ? 'reference-drawer-expand' : 'reference-inline-expand') : undefined}
                  aria-label={stackInteractive
                    ? (useDrawer ? `展开全部参考素材（${stackItems.length}）` : `展开参考素材（${stackItems.length}）`)
                    : undefined}
                  onClick={stackInteractive ? activateStack : undefined}
                  onKeyDown={stackInteractive ? (e) => {
                    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activateStack(); }
                  } : undefined}
                  onMouseEnter={stackInteractive ? () => {
                    if (!collapsed && top && top.live !== null) {
                      setRefPanelHovered(true);
                      setRefHovered(top.live);
                    }
                  } : undefined}
                  onMouseLeave={stackInteractive ? () => setRefHovered(null) : undefined}
                  className={`absolute inset-0 ${stackInteractive ? 'cursor-pointer' : ''}`}
                >
                  {visibleRefs.map((item, slot) => {
                    const leaving = item.live === null;
                    const cardHovered = inlineExpanded && !leaving && refHovered !== null && refHovered === item.live;
                    const stackLayer = stackHovered ? hoverStackLayers[slot] : STACK_LAYERS[slot];
                    const x = inlineExpanded ? slot * (REF_W + INLINE_REF_GAP) : stackLayer.x;
                    const y = inlineExpanded
                      ? (cardHovered ? REF_HOVER_LIFT : 0)
                      : stackLayer.y;
                    const angle = inlineExpanded ? 0 : stackLayer.angle;
                    const scale = inlineExpanded
                      ? (cardHovered ? REF_HOVER_SCALE : 1)
                      : (slot === 0 && !leaving && stackHovered ? REF_HOVER_SCALE : 1);
                    const zIndex = inlineExpanded
                      ? (cardHovered ? 35 : 30 - slot)
                      : (30 - slot * 10);
                    const { thumb } = item;
                    const canZoom = !stackInteractive && !leaving && item.kind === 'image' && Boolean(thumb);
                    const showRemove = !leaving && (inlineExpanded || (!multiple && (refPanelHovered || refHovered !== null)));
                    const showLabel = mentionsEnabled && (inlineExpanded || !multiple) && Boolean(item.label);

                    return (
                      <div
                        key={item.key}
                        data-testid={leaving ? undefined : 'reference-stack-item'}
                        data-over-limit={overLimitReference(item) || undefined}
                        aria-hidden={leaving || undefined}
                        onMouseEnter={!stackInteractive && !leaving ? () => {
                          if (!collapsed && item.live !== null) {
                            setRefPanelHovered(true);
                            setRefHovered(item.live);
                          }
                        } : undefined}
                        onMouseLeave={!stackInteractive && !leaving ? () => setRefHovered(null) : undefined}
                        className={`group absolute top-1/2 left-0 transition-[transform,opacity] duration-300 ease-out ${overLimitReference(item) ? 'opacity-40' : ''}`}
                        style={{
                          width: REF_W,
                          height: REF_H,
                          zIndex,
                          transformOrigin: '50% 85%',
                          transform: `translateX(${x}px) translateY(calc(-50% + ${y}px)) rotate(${angle}deg) scale(${scale})`,
                        }}
                      >
                        <ReferenceItemMotion appear={arrivingRefs.has(item.key)} leaving={leaving}>
                          <div
                            role={canZoom ? 'button' : undefined}
                            tabIndex={canZoom ? 0 : undefined}
                            aria-label={canZoom ? '查看参考图大图' : undefined}
                            onMouseEnter={!stackInteractive && !leaving ? () => {
                              if (!collapsed && item.live !== null) {
                                setRefPanelHovered(true);
                                setRefHovered(item.live);
                              }
                            } : undefined}
                            onClick={canZoom ? () => setSlotLightbox(thumb!) : undefined}
                            onKeyDown={canZoom ? (e) => {
                              if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSlotLightbox(thumb!); }
                            } : undefined}
                            className={`relative h-full w-full overflow-hidden rounded-lg border-[1.5px] border-white bg-card ${canZoom ? 'cursor-zoom-in' : ''}`}
                          >
                            {thumb ? (
                              <img src={thumb} alt="" className="h-full w-full object-cover" />
                            ) : (
                              <div className="flex h-full w-full flex-col items-center justify-center gap-1 px-1 text-muted-foreground">
                                {item.kind === 'video' ? <VideoIcon size="lg" aria-hidden /> : <AudioIcon size="lg" aria-hidden />}
                                <span className="w-full truncate text-center text-xs">{item.file.name}</span>
                              </div>
                            )}
                            {showLabel && (
                              <span className="pointer-events-none absolute bottom-0.5 left-0.5 rounded bg-scrim px-1 text-xs leading-4 text-foreground/90">
                                {item.label}
                              </span>
                            )}
                          </div>
                        </ReferenceItemMotion>
                        {/* 角标挂在首图外层容器里，悬停时与首图 1:1 同步上下浮动；原地展开时平滑淡出，避免挡住首图 × */}
                        {slot === 0 && stackItems.length > 1 && !leaving && (
                          <span
                            data-testid="reference-stack-count"
                            data-hidden={inlineExpanded || undefined}
                            aria-hidden
                            className="pointer-events-none absolute -right-2 -top-1.5 z-10 h-[18px] min-w-[18px] rounded-full bg-primary px-1 text-center text-xs font-medium leading-[18px] text-primary-foreground tabular-nums transition-[opacity,transform] duration-200 ease-out"
                            style={{
                              transform: `rotate(${-angle}deg) scale(${inlineExpanded ? 0.75 : 1})`,
                              opacity: inlineExpanded ? 0 : 1,
                            }}
                          >
                            {stackItems.length}
                          </span>
                        )}
                        {showRemove && (
                          <Button
                            variant="secondary"
                            size="icon"
                            type="button"
                            aria-label={`移除参考素材 ${(item.live ?? 0) + 1}`}
                            onClick={(e) => { e.stopPropagation(); removeRef(item.file); }}
                            style={angle !== 0 ? { transform: `rotate(${-angle}deg)` } : undefined}
                            className={`absolute -right-1.5 -top-1.5 z-20 flex size-[18px] items-center justify-center rounded-full border border-border bg-scrim p-0 text-foreground/80 transition-[opacity,background-color,color] duration-150 before:absolute before:-inset-[5px] hover:bg-destructive hover:text-foreground ${inlineExpanded ? 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100' : 'opacity-100'}`}
                          >
                            <CloseIcon size="sm" />
                          </Button>
                        )}
                      </div>
                    );
                  })}
                </div>
                {stackCanAdd && (
                  <div
                    className="pointer-events-none absolute left-0 top-1/2 z-50 transition-[transform] duration-300 ease-out"
                    style={{ transform: `translate(${addX}px, ${addY}px) translateY(-50%)` }}
                  >
                    <Button variant="ghost" size="icon" type="button"
                      data-testid="reference-stack-add"
                      aria-controls={refInputId} onClick={() => refFileInputRef.current?.click()}
                      aria-label={isMultiRef ? '添加参考内容' : '添加参考图'}
                      onMouseEnter={() => { if (!collapsed) { setRefPanelHovered(true); setRefHovered(null); } }}
                      className="pointer-events-auto flex size-[26px] cursor-pointer items-center justify-center rounded-full border border-border bg-secondary text-muted-foreground transition-[scale,border-color,background-color,color] duration-150 ease-out hover:scale-110 hover:border-input hover:bg-card hover:text-foreground active:scale-95"
                    >
                      <AddIcon size="sm" className="shrink-0" />
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
          );
        })()}
        {isMj && onMjRefsChange && (
          <div className={slotRowClass(collapsed, flashArea === 'references')}>
            <MjReferenceSlots
              refs={mjRefs}
              onChange={onMjRefsChange}
              version={mjParams.version}
              srefCodeActive={hasSrefCode(mjParams)}
              evolink={isEvoMj}
            />
          </div>
        )}
        {isVideo && videoMode === 'firstlast' && onVideoFramesChange && (videoCaps?.maxFrames ?? 2) > 0 && (
          <div className={slotRowClass(collapsed, flashArea === 'references')}>
            <FirstLastFrames
              frames={videoFrames}
              onChange={onVideoFramesChange}
              maxFrames={(videoCaps?.maxFrames ?? 2) >= 2 ? 2 : 1}
            />
          </div>
        )}
        {/* 编辑器高度走 grid-rows：收起时只留首行（32px 窗口裁掉其余行），整块下移 14px 落到 60px 行的中线。 */}
        <div className={`grid min-w-0 flex-1 rounded-md outline-2 outline-offset-2 transition-[grid-template-rows,translate,outline-color] duration-300 ease-in-out ${collapsed ? 'grid-rows-[0fr] translate-y-3.5' : 'grid-rows-[1fr]'} ${flashArea === 'prompt' ? 'outline-primary' : 'outline-transparent'}`}>
        <div className="relative min-h-8 overflow-hidden">
        {/* 占位文字按状态层显示：不靠 :empty（换行删空后浏览器会留下空块），拼音组合期间先藏起来。 */}
        {!composing && (noWorkflowPrompt || !text) && (() => {
          const spec = resolveStudioPlaceholder({
            isAgent,
            noWorkflowPrompt,
            isAudio,
            isAudioDubbing,
            audioFamily: audioCaps?.family,
            audioTask: audioParams?.audio_task,
            audioSupportsSeparate: audioCaps?.tasks.includes('separate'),
            isVideo,
            hasMentionableRefs: mentionsEnabled && stackItems.length > 0,
          });
          return (
            <TypewriterPlaceholder
              phrases={spec.phrases}
              animated={spec.animated && !collapsed}
              className={`pointer-events-none absolute inset-x-0 top-0 select-none py-1 pl-2 text-sm leading-6 text-muted-foreground ${collapsed || onSavePromptAsset ? 'pr-10' : 'pr-2'}`}
            />
          );
        })()}
        <div
          ref={editorRef}
          contentEditable={!noWorkflowPrompt}
          aria-disabled={noWorkflowPrompt}
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="true"
          aria-label={isAgent ? 'Agent 消息' : isVideo ? '视频提示词' : isAudio ? '音频提示词' : '图片提示词'}
          aria-describedby={variableError ? variableErrorId : undefined}
          onInput={onEditorInput}
          onKeyDown={onKey}
          onKeyUp={rememberEditorRange}
          onMouseUp={rememberEditorRange}
          onBlur={rememberEditorRange}
          onFocus={() => {
            if (refInlineOpen) {
              setRefInlineOpen(false);
              setRefHovered(null);
            }
          }}
          onPaste={onEditorPaste}
          onCopy={onEditorCopy}
          onCut={onEditorCut}
          onCompositionStart={() => { ime.compositionProps.onCompositionStart(); setComposing(true); }}
          onCompositionEnd={(e) => { ime.compositionProps.onCompositionEnd(); setComposing(false); onEditorInput(e); }}
          onMouseOver={onEditorMouseOver}
          onMouseOut={onEditorMouseOut}
          className={`${isLongPrompt && !collapsed ? 'thin-scrollbar' : 'no-scrollbar'} w-full min-h-[var(--studio-prompt-min-height,92px)] max-h-[220px] py-1 cursor-text whitespace-pre-wrap break-words bg-transparent text-sm leading-6 text-foreground focus:outline-none rounded-md pl-2 ${
            collapsed ? 'overflow-hidden pr-10' : `overflow-y-auto ${onSavePromptAsset ? 'pr-10' : 'pr-2'}`
          }`}
        />
        </div>
        </div>
        {!isAudio && <SubjectFeedback prompt={text} rows={subjects} model={model} mode={isVideo ? 'video' : 'image'}
          frameMode={isVideo && videoMode === 'firstlast' ? 'firstlast' : undefined} explicit={isMj ? mjRefs.image.length : referenceImages.length} />}
        {variableError && <span id={variableErrorId} className="sr-only">{variableError}</span>}
        {onSavePromptAsset && !collapsed && text.trim() && (
          <Button variant="bare"
            type="button"
            aria-label="保存当前提示词为资产"
            onClick={onSavePromptAsset}
            className="absolute right-3 top-3 rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
          >
            <SaveAssetIcon />
          </Button>
        )}
        {/* chip hover 预览：视频静音循环播放 / 图片放大 / 音频文件卡，浮在 chip 上方 */}
        {chipHover && (() => {
          const item = mentionItems.find((m) => m.label === chipHover.label);
          if (!item) return null;
          const url = mediaUrls[item.index];
          return createPortal(
            <div
              data-testid="mention-preview"
              className="fixed z-50 pointer-events-none"
              style={{ left: chipHover.left, top: chipHover.top - 8, transform: 'translate(-50%, -100%)' }}
            >
              {item.kind === 'video' ? (
                <video src={url} autoPlay muted loop playsInline className="h-[150px] rounded-lg border border-border bg-card" />
              ) : item.kind === 'image' ? (
                <img src={url} alt="" className="h-[150px] rounded-lg border border-border object-cover" />
              ) : (
                <div className="flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-sm text-foreground">
                  <AudioIcon aria-hidden />
                  <span className="max-w-[200px] truncate">{item.file.name}</span>
                </div>
              )}
            </div>,
            document.body,
          );
        })()}
        <ToolbarPopover
          open={mentionOpen && (mentionItems.length > 0 || subjects.length > 0)}
          onClose={() => setMentionOpen(false)}
          anchorRef={editorRef}
          direction={menuDirection}
          role="listbox"
          aria-label="引用参考素材"
          data-testid="mention-popover"
          maxHeight={280}
          className="w-[260px] max-h-[280px] overflow-y-auto rounded-xl border border-border bg-card p-1"
        >
          {!isAgent && <MentionTabs value={mentionTab} change={value => { setMentionTab(value); setMentionIndex(0); }} />}
          {subjects.map((s, i) => <Button key={s.id} role="option" aria-selected={mentionIndex === i} variant="ghost" className="w-full justify-start aria-selected:bg-secondary"
            onMouseDown={e => e.preventDefault()} onClick={() => insertMention(subjectToken(s))}>
            {s.cover_item_id ? <img src={itemThumb(s.cover_item_id)} className="size-8 rounded-md object-cover" alt="" /> : <span className="grid size-8 place-items-center rounded-md bg-secondary"><ImageIcon /></span>}
            {s.name}<span className="text-xs text-muted-foreground">@{s.handle}</span></Button>)}
          {mentionTab === 'all' && mentionsEnabled && mentionItems.map((item, i) => (
            <Button variant="bare"
              key={item.index}
              type="button"
              role="option"
              aria-selected={mentionIndex === subjects.length + i}
              // 按下不抢编辑器焦点：插入要依赖编辑器里的光标位置（@ 触发字符所在处）
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => insertMention(item.label)}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-foreground hover:bg-secondary/60 transition-colors"
            >
              {thumbFor(item.index) ? (
                <img src={thumbFor(item.index)!} alt="" className="h-8 w-8 shrink-0 rounded-md object-cover" />
              ) : (
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-secondary text-muted-foreground">
                  {item.kind === 'video' ? <VideoIcon size="sm" aria-hidden /> : <AudioIcon size="sm" aria-hidden />}
                </span>
              )}
              <span className="shrink-0 font-medium">{item.label}</span>
              <span className="min-w-0 truncate text-muted-foreground">{item.file.name}</span>
            </Button>
          ))}
        </ToolbarPopover>
      </div>
      {/* 控件行收放：grid-rows 0fr/1fr 让 auto 高度可动画；内容层 origin-bottom 向中下缩放并渐隐，
          中层常驻 overflow-hidden 把整个过程关在壳内部（弹窗已全部 portal 出壳，不受裁剪）。
          展开时与上一行的 12px 间距、底部多出的 8px 都在这一层里，跟着一起收。 */}
      <div
        className={`grid transition-[grid-template-rows] duration-300 ease-in-out ${
          collapsed ? 'grid-rows-[0fr] pointer-events-none' : 'grid-rows-[1fr]'
        }`}
      >
        <div className="min-h-0 min-w-0 overflow-hidden">
          <div
            className={`origin-bottom pt-3 pb-3 transition-[opacity,scale,translate] duration-300 ease-in-out ${
              collapsed ? 'scale-90 translate-y-2 opacity-0' : 'opacity-100'
            }`}
          >
      <div
        onMouseEnter={() => setBarHovering(true)}
        onMouseLeave={() => setBarHovering(false)}
        className="flex flex-wrap-reverse items-center gap-x-3 gap-y-2 pr-12"
      >
        {/* 提示放不下时换到上方，给单排横滚的控件留出宽度。 */}
        <div className="relative min-w-0 flex-1 basis-56">
          <div
            ref={trackRef}
            onScroll={updateScroll}
            className="flex gap-2 overflow-x-auto scroll-px-14 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            style={{ maskImage: trackMask, WebkitMaskImage: trackMask }}
          >
          <div ref={kindRef} data-testid="kind-control-wrap" className="relative shrink-0">
            <ControlButton
              active={openPanel === 'kind'}
              aria-label="选择生成模式"
              onClick={() => setOpenPanel(openPanel === 'kind' ? null : 'kind')}
            >
              <SwapIcon swapKey={kind}>
                {isAgent ? <AiIcon size="sm" aria-hidden /> : isVideo ? <VideoIcon size="sm" aria-hidden /> : isAudio ? <AudioFileIcon size="sm" aria-hidden /> : <ImageIcon size="sm" aria-hidden />}
              </SwapIcon>
              {isAgent ? 'Agent' : isVideo ? '视频' : isAudio ? '音频' : '图片'}
            </ControlButton>
            <ToolbarPopover
              open={openPanel === 'kind'}
              onClose={() => setOpenPanel(null)}
              anchorRef={kindRef}
              direction={menuDirection}
              role="listbox"
              aria-label="生成模式列表"
              className="flex flex-col gap-2 w-[200px] rounded-xl border border-border bg-card p-2"
            >
                <div className="px-3 py-2 text-sm text-muted-foreground">生成模式</div>
                {([
                  { key: 'agent', label: 'Agent', icon: <AiIcon size="lg" aria-hidden /> },
                  { key: 'image', label: '图片', icon: <ImageIcon size="lg" aria-hidden /> },
                  { key: 'video', label: '视频', icon: <VideoIcon size="lg" aria-hidden /> },
                  { key: 'audio', label: '音频', icon: <AudioFileIcon size="lg" aria-hidden /> },
                ] as const).map((item) => (
                  <Button variant="bare"
                    key={item.key}
                    type="button"
                    role="option"
                    aria-selected={kind === item.key}
                    onClick={() => {
                      onKindChange?.(item.key);
                      setOpenPanel(null);
                    }}
                    className="flex h-10 w-full items-center gap-3 rounded-lg px-3 text-left text-sm hover:bg-secondary/60 aria-selected:bg-secondary aria-selected:ring-inset aria-selected:ring-1 aria-selected:ring-primary/50"
                  >
                    {item.icon}
                    {item.label}
                  </Button>
                ))}
            </ToolbarPopover>
          </div>

          {isAgent ? agentControls : <>
          <div ref={providerRef} data-testid="provider-control-wrap" className="relative shrink-0">
            <ControlButton
              active={openPanel === 'provider'}
              aria-label="选择供应商"
              onClick={() => visibleProviders.length === 0 ? openOnboarding('model_chip') : setOpenPanel(openPanel === 'provider' ? null : 'provider')}
            >
              <ProviderBrandIcon provider={provider} size="sm" /> {providerDisplayName}
            </ControlButton>
            <ToolbarPopover
              open={openPanel === 'provider'}
              onClose={() => setOpenPanel(null)}
              anchorRef={providerRef}
              direction={menuDirection}
              role="listbox"
              aria-label="选择供应商列表"
              maxHeight={400}
              className="flex flex-col gap-2 w-[280px] max-h-[400px] overflow-y-auto no-scrollbar rounded-xl border border-border bg-card p-2"
            >
                <div className="px-3 py-2 text-sm text-muted-foreground">选择供应商</div>
                {visibleProviders.map((item) => (
                  <Button variant="bare"
                    key={item.alias}
                    type="button"
                    role="option"
                    aria-selected={item.alias === provider?.alias}
                    onClick={() => {
                      onProviderChange?.(item.alias);
                      onModelChange?.(
                        models.some(m => m.id === model) && item.models.some(m => m.id === model && visibleModel(m, item))
                          ? model! : sortModels(item.models.filter(m => visibleModel(m, item)))[0]?.id ?? '',
                      );
                      setOpenPanel(null);
                    }}
                    className="flex shrink-0 h-[58px] w-full items-center gap-3 rounded-lg px-3 text-left text-sm hover:bg-secondary/60 aria-selected:bg-secondary aria-selected:ring-inset aria-selected:ring-1 aria-selected:ring-primary/50"
                  >
                    <ProviderBrandIcon provider={item} />
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium">{providerName(item)}</span>
                      <span className="block truncate text-xs text-muted-foreground">{isAutoProvider(item) ? '' : `${keyName(item)} · `}{pickerModels(item).length} 个模型</span>
                    </span>
                  </Button>
                ))}
            </ToolbarPopover>
          </div>

          <div ref={modelRef} data-testid="model-control-wrap" className="relative shrink-0">
            <ControlButton
              active={openPanel === 'model'}
              aria-label="选择模型"
              onPointerEnter={() => void prefetchModelPickerMetrics(pickerChoices, pickerParams)}
              onFocus={() => void prefetchModelPickerMetrics(pickerChoices, pickerParams)}
              onClick={() => !provider || models.length === 0 ? openOnboarding('model_chip') : setOpenPanel(openPanel === 'model' ? null : 'model')}
            >
              {selectedModel?.id.startsWith('comfyui-') ? <WorkflowIcon size="sm" aria-hidden /> : <ModelLogo brand={modelBrand(selectedModel?.id ?? '')} provider={selectedModel ? provider : null} size="sm" />} {selectedModel ? modelPickerName(selectedModel, (provider?.models ?? []).map(item => item.id)) : models.length > 0 ? '选择模型' : '未配置模型'}
            </ControlButton>
            <ToolbarPopover
              open={openPanel === 'model'}
              onClose={() => setOpenPanel(null)}
              anchorRef={modelRef}
              direction={menuDirection}
              autoFocus
              maxHeight={400}
              className="flex w-80 flex-col rounded-xl border border-border bg-card p-2"
            >
              <ModelPickerList choices={pickerChoices} selected={`${provider?.alias}:${model}`}
                initialKind={wantedModality} sections={!isAudio}
                params={pickerParams}
                onSelect={choice => {
                  const modality = modelModality(choice.model, choice.key);
                  const nextKind: StudioInputMode = modality === 'video' ? 'video' : modality === 'audio' ? 'audio' : 'image';
                  if (nextKind !== kind) onKindChange?.(nextKind);
                  onModelChange?.(choice.model.id);
                  setOpenPanel(null);
                  modelRef.current?.querySelector('button')?.focus();
                }} />
            </ToolbarPopover>
          </div>

          {!isVideo && !isAudio && (
            <>
          {(caps.ratios.length > 0 || caps.showAutoSize || caps.showCustomSize || caps.qualities) && <div ref={sizeRef} data-testid="size-control-wrap" className="relative shrink-0">
            <ControlButton
              active={openPanel === 'size'}
              aria-label="选择比例和分辨率"
              onClick={() => setOpenPanel(openPanel === 'size' ? null : 'size')}
            >
              <AspectRatioIcon size="sm" aria-hidden />
              {promptGif ? gifSummary(sizeParams) : imageSizeSummary(sizeParams)}
              {/* 第二段没有实际参数时连分隔符一起省掉，避免按钮末尾挂一根竖线。 */}
              {!promptGif && sizeControlDetail && (
                <>
                  <span className="text-muted-foreground">|</span>
                  {sizeControlDetail}
                </>
              )}
            </ControlButton>
            <ToolbarPopover
              open={openPanel === 'size'}
              onClose={() => setOpenPanel(null)}
              anchorRef={sizeRef}
              direction={menuDirection}
              data-testid="size-popover"
              className="w-[320px] max-h-[70vh] overflow-y-auto rounded-xl border border-border bg-card p-3"
            >
                <div className="space-y-4">
                  {loraEditor}
                  {!promptGif && <ImageSizeFields caps={caps} model={size.modelId} baseUrl={size.baseUrl} params={sizeParams} onPatch={patch => onSizeParamsChange?.(patch)} />}

                  {!promptGif && caps.qualities && (
                    <section className="w-[296px]">
                      <div className="py-1 px-1 text-xs text-muted-foreground">质量</div>
                      <Segmented
                        aria-label="选择质量"
                        className={`grid h-9 ${caps.qualities.length === 5 ? 'grid-cols-5' : caps.qualities.length >= 4 ? 'grid-cols-4' : 'grid-cols-3'} rounded-lg bg-popover p-0.5`}
                      >
                        {caps.qualities.map((item) => (
                          <SegmentedItem key={item} value={item} selected={quality === item}
                            onSelect={() => onQualityChange?.(item)}>
                            {QUALITY_LABELS[item]}
                          </SegmentedItem>
                        ))}
                      </Segmented>
                    </section>
                  )}

                  <GptImage26Fields caps={caps} params={gifActive ? sizeParams : { ...sizeParams, output_format: undefined }}
                    hasReferences={referenceImages.length > 0}
                    onPatch={patch => onSizeParamsChange?.(patch)} />
                  <ThinkingLevelField caps={caps} params={sizeParams}
                    onPatch={patch => onSizeParamsChange?.(patch)} />
                  <TransparentBackgroundField caps={caps} params={sizeParams}
                    onPatch={patch => onSizeParamsChange?.(patch)} />
                </div>
            </ToolbarPopover>
          </div>}

          {isMj && (
            <MjControls
              value={isEvoMj ? evolinkMjParams(mjParams) : mjParams}
              onChange={(patch) => onMjParamsChange?.(patch)}
              filledRefs={{
                image: mjRefs.image.length > 0,
                sref: mjRefs.sref.length > 0 || hasSrefCode(mjParams),
                cref: mjRefs.cref.length > 0,
                oref: mjRefs.oref.length > 0,
              }}
              menuDirection={menuDirection}
              evolink={isEvoMj}
            />
          )}

          <div ref={countRef} data-testid="count-control-wrap" className="relative shrink-0">
            {/* MJ 一次固定出 4 张：张数做成禁用态，说明放在提示里（禁用按钮收不到悬停，套一层 span）。 */}
            {isMj ? (
              <Hint label="Midjourney 一次出 4 张，张数不可调"><span className="inline-flex">
                <ControlButton active={false} aria-label="选择出图数量" disabled>
                  <ImagesIcon size="sm" aria-hidden /> {MJ_IMAGES_PER_TASK} 张
                </ControlButton>
              </span></Hint>
            ) : (
              <ControlButton
                active={openPanel === 'count'}
                aria-label="选择出图数量"
                disabled={fixedWorkflowSeed || caps.minCount === caps.maxCount && caps.minCount != null}
                onClick={() => setOpenPanel(openPanel === 'count' ? null : 'count')}
              >
                <ImagesIcon size="sm" aria-hidden /> {fixedWorkflowSeed ? 1 : Math.max(caps.minCount ?? 1, Math.min(count, caps.maxCount ?? 4))} 张
              </ControlButton>
            )}
            <ToolbarPopover
              open={openPanel === 'count'}
              onClose={() => setOpenPanel(null)}
              anchorRef={countRef}
              direction={menuDirection}
              aria-label="选择出图数量列表"
              className="rounded-xl border border-border bg-card p-3"
            >
                <CountOptions
                  value={Math.min(count, caps.maxCount ?? 4)}
                  max={caps.maxCount}
                  onSelect={(item) => {
                    onCountChange?.(item);
                    setOpenPanel(null);
                  }}
                />
            </ToolbarPopover>
          </div>
          {workflowInputs != null && <WorkflowParameters inputs={workflowInputs} params={{ ...sizeParams, n: count }} menuDirection={menuDirection} onPatch={patch => { onSizeParamsChange?.(patch); if (patch.n != null) onCountChange?.(patch.n); }} />}
            </>
          )}
          {channel?.model.protocol === 'pippit_cli' && <PippitParameters
            key={channel.key.alias + channel.model.id} alias={channel.key.alias} model={channel.model.id} kind={isVideo ? 'video' : 'image'}
            value={sizeParams.pippit_options} onChange={pippit_options => onSizeParamsChange?.({ pippit_options })} />}
          {isVideo && workflowInputs != null && <WorkflowParameters inputs={workflowInputs} params={sizeParams} menuDirection={menuDirection} onPatch={patch => onSizeParamsChange?.(patch)} />}
          {isVideo && videoCaps && workflowInputs == null && (
            <>
              <VideoControls
                extraControls={loraEditor}
                seed={videoSeed}
                onClearSeed={onClearVideoSeed}
                caps={videoCaps}
                mode={videoMode}
                videoTask={videoTask}
                duration={duration}
                resolution={videoResolution}
                ratio={videoRatio}
                quality={videoQuality}
                generateAudio={generateAudio}
                onModeChange={(m) => onVideoModeChange?.(m)}
                onVideoTaskChange={(t) => onVideoTaskChange?.(t)}
                onDurationChange={(d) => onDurationChange?.(d)}
                onResolutionChange={(r) => onVideoResolutionChange?.(r)}
                onRatioChange={(r) => onVideoRatioChange?.(r)}
                onQualityChange={(q) => onVideoQualityChange?.(q)}
                onGenerateAudioChange={(g) => onGenerateAudioChange?.(g)}
                menuDirection={menuDirection}
              />
              <div ref={countRef} data-testid="video-count-control-wrap" className="relative shrink-0">
                <ControlButton
                  active={openPanel === 'count'}
                  aria-label="选择视频生成数量"
                  onClick={() => setOpenPanel(openPanel === 'count' ? null : 'count')}
                >
                  <ImagesIcon size="sm" aria-hidden /> {Math.min(videoCount, videoCaps.maxCount ?? 4)} 条
                </ControlButton>
                <ToolbarPopover
                  open={openPanel === 'count'}
                  onClose={() => setOpenPanel(null)}
                  anchorRef={countRef}
                  direction={menuDirection}
                  aria-label="选择视频生成数量列表"
                  className="rounded-xl border border-border bg-card p-3"
                >
                    <CountOptions
                      value={Math.min(videoCount, videoCaps.maxCount ?? 4)}
                      max={videoCaps.maxCount}
                      onSelect={(item) => {
                        onVideoCountChange?.(item);
                        setOpenPanel(null);
                      }}
                    />
                </ToolbarPopover>
              </div>
            </>
          )}
          {isAudio && audioCaps && selectedModel && (
            audioCaps.family === 'music' ? (
              <CanvasMusicSettings
                caps={audioCaps}
                modelId={selectedModel.id}
                params={audioParams ?? {}}
                onPatch={patch => onAudioParamsChange?.(patch)}
                menuDirection={menuDirection}
              />
            ) : (
              <AudioSettings
                caps={audioCaps}
                params={audioParams ?? {}}
                hasVideoReference={referenceVideos.length > 0}
                onPatch={patch => onAudioParamsChange?.(patch)}
                menuDirection={menuDirection}
              />
            )
          )}
          </>}
          </div>
          {(['left', 'right'] as const).map(side => {
            const left = side === 'left';
            if (!(left ? canScrollLeft : canScrollRight)) return null;
            const Icon = left ? ChevronLeftIcon : ChevronRightIcon;
            return (
              <div key={side} className={`absolute inset-y-0 ${left ? 'left-0' : 'right-0'}`} style={{ width: scrollBlockWidth }}>
                <Button variant="bare" type="button"
                  aria-label={left ? '向左滚动查看更多' : '向右滚动查看更多'}
                  onClick={() => scrollControls(left ? -1 : 1)}
                  className={`absolute ${left ? 'left-0' : 'right-0'} top-1/2 -translate-y-1/2 inline-flex size-9 items-center justify-center rounded-md border border-border bg-secondary text-foreground transition-opacity focus-visible:opacity-100 ${
                    barHovering ? 'opacity-100' : 'pointer-events-none opacity-0'
                  }`}
                >
                  <Icon size="lg" aria-hidden />
                </Button>
              </div>
            );
          })}
        </div>
        {/* 估价与「ComfyUI 未启动」「需先放首帧」等提示互相替换时 150ms 淡入，不硬切。 */}
        <div className="flex max-w-full flex-wrap items-center gap-3 empty:hidden">
          {kind === 'image' && referenceImages.length > 0 && caps.editPromptNotice && (
            <span role="status" className="text-xs text-muted-foreground">{caps.editPromptNotice}</span>
          )}
          {referenceProblem && <span role="status" className="content-swap-in text-xs text-muted-foreground">{referenceProblem}</span>}
          {!referenceProblem && !lastFrameOnlyBlocked && comfyStopped && (
            <Hint label="点击重新检查连接">
              <Button
                variant="ghost"
                size="sm"
                type="button"
                data-testid="comfy-stopped-hint"
                onClick={recheckComfy}
                className="content-swap-in h-auto gap-1.5 px-1.5 py-0.5 font-normal text-[color:var(--status-failed)] hover:text-[color:var(--status-failed)]"
              >
                <span aria-hidden className="size-1.5 rounded-full bg-current" />
                ComfyUI 未启动
              </Button>
            </Hint>
          )}
          {lastFrameOnlyBlocked && (
            <span
              data-testid="frame-block-hint"
              className="content-swap-in inline-flex items-center gap-1 text-xs text-destructive"
            >
              <VideoIcon size="sm" aria-hidden />
              需先放首帧
            </span>
          )}
        </div>
      </div>
          </div>
        </div>
      </div>
      {/* 提交按钮：唯一一颗，锚定壳右下角，固定 40px。估价收进按钮 hover 提示，保持输入壳视觉纯净。 */}
      <div className={`absolute bottom-4 right-4 origin-center transition-transform duration-300 ease-in-out ${collapsed ? '-translate-y-0.5 scale-80' : ''}`}>
      <Hint label={isAgent
        ? (onStop ? '停止当前回复' : '发送 ↵')
        : referenceProblem
          ?? (lastFrameOnlyBlocked
            ? '当前模型不支持只给尾帧，请先放首帧'
            : estimateLabel && !comfyStopped ? `${estimateLabel} · ⌘↵ 生成` : '生成 ⌘↵ / Ctrl+↵')}><Button variant="bare"
        ref={submitButtonRef}
        type="button"
        data-estimate={estimateLabel && !referenceProblem && !lastFrameOnlyBlocked && !comfyStopped ? estimateLabel : undefined}
        onClick={(e) => { e.stopPropagation(); if (onStop) onStop(); else submit(); }}
        disabled={!onStop && !canSubmit}
        aria-label={isAgent ? (onStop ? "停止当前回复" : "发送") : "生成"}
        className="inline-flex size-10 items-center justify-center rounded-full bg-primary text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ring-offset-2 ring-offset-background"
      >
        <SwapIcon swapKey={ActionIcon === StopIcon ? 'stop' : 'send'}><ActionIcon size="lg" aria-hidden /></SwapIcon>
      </Button></Hint>
      </div>
      {slotLightbox && <Lightbox src={slotLightbox} onClose={() => setSlotLightbox(null)} />}
    </div>
  );
}

/** 粘贴大段文字时编辑器一次长高好几行：用 150ms 补上这段高度，逐字输入的单行增高不经过这里，照旧跟手。
 *  外壳贴底悬浮，高度从上沿长出，底边始终不动。 */
const PASTE_GROWTH_MIN_PX = 24;
function smoothPasteGrowth(editor: HTMLElement | null, before: number) {
  if (!editor || !motionAvailable() || prefersReducedMotion()) return;
  const after = editor.getBoundingClientRect().height;
  if (Math.abs(after - before) < PASTE_GROWTH_MIN_PX) return;
  clearOnFinish(
    animate(editor, { height: [`${before}px`, `${after}px`] }, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle }),
    editor,
    ['height'],
  );
}

/** 输入壳里随收放出现/消失的一段：grid-rows 0fr↔1fr，与壳内其他收放同一时长与曲线。 */
function ShellCollapse({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <div className={`grid transition-[grid-template-rows] duration-300 ease-in-out ${open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}>
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  );
}

/** MJ 参考槽、首尾帧：版面固定 60px 高，展开下移 16px 对齐 92px 行的中线，收起缩到 80%，只动 transform。 */
function slotRowClass(collapsed: boolean, flash: boolean) {
  return `flex h-[60px] shrink-0 items-center origin-left rounded-lg outline-2 outline-offset-4 transition-[transform,translate,scale,outline-color] duration-300 ease-in-out ${collapsed ? 'scale-80' : 'translate-y-4'} ${flash ? 'outline-primary' : 'outline-transparent'}`;
}

/** 数量弹窗的 1-4 选项（图片张数 / 视频条数共用同一配方）：与质量等单选同一个分段控件，选中底色滑到新位置。 */
function CountOptions({ value, onSelect, max = 4 }: { value: number; max?: number; onSelect: (n: number) => void }) {
  return (
    <Segmented aria-label="数量" className="h-9 auto-cols-[36px] grid-flow-col">
      {Array.from({ length: max }, (_, i) => i + 1).map((item) => (
        <SegmentedItem key={item} value={String(item)} selected={value === item} onSelect={() => onSelect(item)}
          className="font-medium tabular-nums">
          {item}
        </SegmentedItem>
      ))}
    </Segmented>
  );
}
