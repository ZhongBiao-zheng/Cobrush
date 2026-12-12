import { useJimengApproval } from '@/components/useJimengApproval';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { animate, clearOnFinish, MOTION_DURATION, MOTION_EASE, useAnimateOnChange } from '@/lib/motion';
import { useHeicAsJpeg } from '@/lib/heicImages';
import { useLocation } from 'wouter';

import {
  createStudioJob, findStudioJobByRequest, newStudioRequestId, resolveImageReferencePaths, submissionRejected,
  uploadReferenceImage, type StudioJobCreate,
} from '@/api/studio';
import type { HistoryReference } from '@/api/history';
import { generationKeys, listKeys, modelModality, type KeyView } from '@/api/keys';
import { loadTokenDancePrices } from '@/api/usage';
import { listModelRoutes, type ModelRoute } from '@/api/models';
import { useGlobalAssetPanel, type GlobalAssetPanelBridge } from '@/components/assets/AssetPanelContext';
import { StudioComposer, useStudioComposer } from '@/components/studio/StudioComposer';
import { MAX_REF_IMAGES, type FrameSlots } from '@/components/studio/VideoReferenceAssets';
import { maxReferenceImages } from '@/lib/referenceLimits';
import { useStudioEstimateLabel } from './studioEstimate';
import { errorText } from '@/lib/errorText';
import { notify } from '@/lib/notify';
import type { RoundConfig } from '@/components/studio/RoundList';
import { gptImage26JobParams, imageSizeMode, normalizeImageSizeParams, prepareImageSizeSubmission } from '@/lib/imageSizeMode';
import { imageControlCaps, MJ_IMAGES_PER_TASK, type Quality } from '@/lib/imageControlCaps';
import { hasSrefCode, MJ_DEFAULTS, mjParamsToJob, type MjParams } from '@/lib/mjParams';
import { EMPTY_MJ_REFS, type MjRefSlots } from '@/components/studio/MjReferenceSlots';
import { agnesInputError, nearestDuration, videoControlCaps, videoFrameDurationError, videoReferenceLimits, type VideoMode, type VideoQuality, type VideoTask } from '@/lib/videoControlCaps';
import { audioCapsOf, musicDraftParams, normalizeMusicParams, normalizeSpeechParams } from '@/lib/audioCaps';
import { estimateGenerationCostForSubmission } from '@/lib/generationCost';
import { isAutoProvider, resolveChannel, sizeContext, withAutoProvider } from '@/lib/modelRoutes';
import type { JobKind, JobParams } from '@/schema/jobs';
import {
  DEFAULT_STUDIO_SESSION_ID, audioSelectionParams, markStudioInputSubmitted, updateStudioView, readStudioDraft, writeStudioDraft,
} from './studioDraft';
import { routeStudioMediaAsset } from './studioAssetRouting';
import { convergeModelSelection, modelsForKind } from './studioModelSelection';
import { KEYS_CHANGED_EVENT } from '@/lib/announcements';
import { HomeMascot } from '@/components/HomeMascot';

const SELECTION_STORAGE_KEY = 'studio:selection';
const COMPACT_NOTICE_MS = 2400;

interface SavedSelection {
  providerAlias?: string;
  model?: string;
  sizeParams?: JobParams;
  count?: number;
  quality?: Quality;
  kind?: JobKind;
  videoMode?: VideoMode;
  duration?: number;
  videoResolution?: string;
  videoRatio?: string;
  videoQuality?: VideoQuality;
  videoCount?: number;
  generateAudio?: boolean;
  audioParams?: JobParams;
  audioProviderAlias?: string;
  audioModel?: string;
}

function loadSelection(): SavedSelection {
  try {
    const raw = localStorage.getItem(SELECTION_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as SavedSelection) : {};
  } catch {
    return {};
  }
}

function saveSelection(sel: SavedSelection): void {
  try {
    localStorage.setItem(SELECTION_STORAGE_KEY, JSON.stringify(sel));
  } catch {
    // localStorage 不可用时不影响首页输入。
  }
}

export function StudioCompact({ active = true }: { active?: boolean } = {}) {
  const { approve: approveCredits, beginPreparation, dialog: creditDialog } = useJimengApproval();
  const composer = useStudioComposer(true);
  const [, setLocation] = useLocation();
  const [saved] = useState(loadSelection);
  const [draft] = useState(readStudioDraft);
  const [pending, setPending] = useState(false);
  const [compactError, setCompactError] = useState<string | null>(null);
  // 非错误的一句提示（参考超出上限只加入了几张）。
  const [compactNotice, setCompactNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!compactNotice) return;
    const timer = window.setTimeout(() => setCompactNotice(null), COMPACT_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [compactNotice]);
  const [keys, setKeys] = useState<KeyView[]>([]);
  const [routes, setRoutes] = useState<ModelRoute[]>([]);
  // 厂商列表 =「自动」+ 真实 KEY（同 Studio）。
  const providers = useMemo(() => withAutoProvider(keys, routes), [keys, routes]);
  // 公告「快速添加」等别处改了密钥的模型列表：只刷新列表，不动当前选中的供应商 / 模型。
  useEffect(() => {
    const refresh = () => {
      void listKeys().then(resp => setKeys(generationKeys(resp.keys).filter(key => key.models.length > 0))).catch(() => undefined);
      void listModelRoutes().then(setRoutes).catch(() => undefined);
    };
    window.addEventListener(KEYS_CHANGED_EVENT, refresh);
    return () => window.removeEventListener(KEYS_CHANGED_EVENT, refresh);
  }, []);
  const [providerAlias, setProviderAlias] = useState('');
  const [model, setModel] = useState('');
  const [loras, setLoras] = useState<NonNullable<JobParams['loras']>>([]);
  const [sizeParams, setSizeParams] = useState<JobParams>(draft?.sizeParams ?? saved.sizeParams ?? {});
  // 张数与质量也记住（D7，与完整创作台同一份存档）。
  const [count, setCount] = useState(draft?.count ?? clampImageCount(saved.count ?? 1, 6));
  const [quality, setQuality] = useState<Quality>(draft?.quality ?? saved.quality ?? 'low');
  // 与 StudioFull 同一政策：MJ 参数不进 localStorage，每次启动回默认。
  const [mjParams, setMjParams] = useState<MjParams>(draft?.mjParams ?? MJ_DEFAULTS);
  const [mjRefs, setMjRefs] = useState<MjRefSlots>(draft?.mjRefs ?? EMPTY_MJ_REFS);
  const [promptText, setPromptText] = useState(draft?.promptText ?? '');
  const [referenceImages, setReferenceImages] = useState<File[]>(draft?.referenceImages ?? []);
  const kind: JobKind = composer.mode === 'video' ? 'video' : composer.mode === 'audio' ? 'audio' : 'image';
  const [videoMode, setVideoMode] = useState<VideoMode>(draft?.videoMode ?? (saved.videoMode === 'omni' ? 'omni' : 'firstlast'));
  const [videoTask, setVideoTask] = useState<VideoTask>('generate');
  const [duration, setDuration] = useState<number>(draft?.duration ?? saved.duration ?? 5);
  const [videoResolution, setVideoResolution] = useState<string>(draft?.videoResolution ?? saved.videoResolution ?? '720p');
  const [videoRatio, setVideoRatio] = useState<string>(draft?.videoRatio ?? saved.videoRatio ?? '16:9');
  const [videoQuality, setVideoQuality] = useState<VideoQuality>(draft?.videoQuality ?? (saved.videoQuality === 'pro' ? 'pro' : 'std'));
  const [videoCount, setVideoCount] = useState<number>(draft?.videoCount ?? clampImageCount(saved.videoCount ?? 1));
  const [generateAudio, setGenerateAudio] = useState<boolean>(draft?.generateAudio ?? saved.generateAudio ?? false);
  const [audioParams, setAudioParams] = useState<JobParams>(() => draft?.audioParams ?? audioSelectionParams(saved.audioParams));
  const rememberedSelection = useRef<Partial<Record<JobKind, { alias: string; model: string }>>>({
    ...(saved.audioProviderAlias && saved.audioModel ? { audio: { alias: saved.audioProviderAlias, model: saved.audioModel } } : {}),
  });
  const [referenceVideos, setReferenceVideos] = useState<File[]>(draft?.referenceVideos ?? []);
  const [referenceAudios, setReferenceAudios] = useState<File[]>(draft?.referenceAudios ?? []);
  const [videoFrames, setVideoFrames] = useState<FrameSlots>(draft?.videoFrames ?? { first: null, last: null });
  const referenceSlots = useRef({ referenceImages, referenceVideos, referenceAudios, videoFrames, mjRefs });
  referenceSlots.current = { referenceImages, referenceVideos, referenceAudios, videoFrames, mjRefs };
  // iPhone 的 HEIC 照片 Chrome 预览不了：无论从哪个入口进来，都在后台换成 JPEG。
  useHeicAsJpeg(referenceImages, setReferenceImages, setCompactError);
  useHeicAsJpeg(mjRefs, setMjRefs, setCompactError);
  useHeicAsJpeg(videoFrames, setVideoFrames, setCompactError);

  // 每次改动都把未提交的输入写进内存草稿；切页卸载后回来按它恢复，刷新即清空。
  useEffect(() => {
    writeStudioDraft({
      providerAlias, model, kind, promptText, promptAssetSourceTitle: null,
      referenceImages, referenceVideos, referenceAudios, videoFrames, mjRefs, mjParams,
      sizeParams, count, quality,
      videoMode, duration, videoResolution, videoRatio, videoQuality, videoCount, generateAudio, audioParams,
    }, DEFAULT_STUDIO_SESSION_ID);
  }, [
    providerAlias, model, kind, promptText,
    referenceImages, referenceVideos, referenceAudios, videoFrames, mjRefs, mjParams,
    sizeParams, count, quality,
    videoMode, duration, videoResolution, videoRatio, videoQuality, videoCount, generateAudio, audioParams,
  ]);
  const channel = resolveChannel(keys, providers.find((k) => k.alias === providerAlias), model);
  const selectedModelObj = channel.key?.models.find((m) => m.id === channel.modelId);
  const videoCaps = videoControlCaps(channel.modelId, selectedModelObj?.protocol, channel.key?.cli_edition, selectedModelObj);
  const audioCaps = kind === 'audio' && channel.key
    ? audioCapsOf(channel.modelId, channel.key.provider, selectedModelObj?.protocol)
    : null;
  const estimateLabel = useStudioEstimateLabel({
    alias: providerAlias, model, key: composer.mode === 'agent' ? undefined : channel.key,
    modelId: channel.modelId, kind,
    imageCaps: sizeContext(providers, providers.find(item => item.alias === providerAlias), model).caps,
    sizeParams, count, quality, referenceImages: referenceImages.length, videoCaps, videoCount, duration,
    videoResolution, videoRatio, videoQuality, generateAudio, videoMode, referenceVideos: referenceVideos.length, audioParams, prompt: promptText,
  });

  useEffect(() => {
    let cancelled = false;
    // TokenDance 价格快照与密钥一起就绪，首屏费用预估才不会先显示未计价。
    Promise.all([listKeys(), listModelRoutes().catch(() => [] as ModelRoute[]), loadTokenDancePrices()])
      .then(([resp, loadedRoutes]) => {
        if (cancelled) return;
        const usable = generationKeys(resp.keys).filter((key) => key.models.length > 0);
        setKeys(usable);
        setRoutes(loadedRoutes);
        const choices = withAutoProvider(usable, loadedRoutes);
        const wantedAlias = draft?.providerAlias || saved.providerAlias;
        const wantedModel = draft?.model || saved.model;
        const savedKey = wantedAlias
          ? choices.find((key) => key.alias === wantedAlias)
          : undefined;
        const selected = savedKey ?? choices[0];
        setProviderAlias(selected?.alias ?? '');
        const savedModelValid = wantedModel && selected?.models.some((m) => m.id === wantedModel);
        // 没有可恢复的模型时取本类第一个；该 key 没有本类模型就先占一个，交给收敛 effect 换 key。
        const initialKind = draft?.kind ?? saved.kind ?? 'image';
        const nextModel = savedModelValid
          ? wantedModel!
          : modelsForKind(selected, initialKind)[0]?.id ?? selected?.models[0]?.id ?? '';
        setModel(nextModel);
      })
      .catch(() => {
        if (!cancelled) setKeys([]);
      });
    return () => {
      cancelled = true;
    };
  }, [saved, draft]);

  useEffect(() => {
    if (!providerAlias || !model) return;
    const key = providers.find(item => item.alias === providerAlias);
    if (modelsForKind(key, kind).some(item => item.id === model)) {
      rememberedSelection.current[kind] = { alias: providerAlias, model };
    }
  }, [kind, providers, providerAlias, model]);

  // 只在切换生成类型 / keys 加载时收敛；alias / model 不入依赖，用户手动改选不被抢回。
  useEffect(() => {
    const next = convergeModelSelection(providers, kind, providerAlias, model);
    if (!next) return;
    const remembered = rememberedSelection.current[kind];
    if (remembered) {
      const rememberedKey = providers.find(item => item.alias === remembered.alias);
      if (modelsForKind(rememberedKey, kind).some(item => item.id === remembered.model)) {
        setProviderAlias(remembered.alias);
        setModel(remembered.model);
        return;
      }
    }
    setProviderAlias(next.alias);
    setModel(next.model);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, providers]);

  useEffect(() => {
    // 模型未定时不按兜底 caps 钳制，选了模型再按它的能力收。
    if (kind !== 'video' || !model) return;
    const selected = resolveChannel(keys, providers.find((k) => k.alias === providerAlias), model);
    const selModel = selected.key?.models.find((m) => m.id === selected.modelId);
    const caps = videoControlCaps(selected.modelId, selModel?.protocol, selected.key?.cli_edition, selModel);
    if (!caps.modes.includes(videoMode)) setVideoMode(caps.modes[0]);
    if (videoTask !== 'generate' && !caps.videoTasks?.includes(videoTask)) setVideoTask('generate');
    if (caps.ratios.length > 0 && !caps.ratios.includes(videoRatio)) setVideoRatio(caps.ratios[0]);
    if (caps.durations.length > 0 && !caps.durations.includes(duration)) setDuration(nearestDuration(caps.durations, duration));
    if (caps.resolutions.length > 0 && !caps.resolutions.includes(videoResolution)) {
      setVideoResolution(caps.resolutions[0]);
    }
    if (caps.qualities && !caps.qualities.includes(videoQuality)) setVideoQuality(caps.qualities[0]);
  }, [kind, model, videoMode, videoTask, videoRatio, duration, videoResolution, videoQuality, keys, providers, providerAlias]);

  useEffect(() => {
    if (!providerAlias) return;
    const savedAudio = rememberedSelection.current.audio;
    saveSelection({
      providerAlias, model, sizeParams, count, quality,
      kind, videoMode, duration, videoResolution, videoRatio, videoQuality, videoCount, generateAudio,
      audioParams: audioSelectionParams(audioParams),
      ...(savedAudio ? { audioProviderAlias: savedAudio.alias, audioModel: savedAudio.model } : {}),
    });
  }, [
    providerAlias, model, sizeParams, count, quality,
    kind, videoMode, duration, videoResolution, videoRatio, videoQuality, videoCount, generateAudio,
    audioParams,
  ]);

  const handleSizeParamsChange = useCallback((patch: JobParams) => {
    setSizeParams(previous => {
      const size = sizeContext(providers, providers.find(key => key.alias === providerAlias), model);
      return normalizeImageSizeParams(size.modelId, size.provider, size.baseUrl, { ...previous, ...patch }, size.caps);
    });
  }, [providers, providerAlias, model]);

  const handleAudioParamsChange = useCallback((patch: JobParams) => {
    setAudioParams(previous => {
      const merged = { ...previous, ...patch };
      if (!audioCaps) return merged;
      return audioCaps.family === 'music'
        ? musicDraftParams(audioCaps, channel.modelId, merged as Record<string, unknown>)
        : normalizeSpeechParams(audioCaps, merged as Record<string, unknown>);
    });
  }, [audioCaps, channel.modelId]);

  // 受理未知的那次提交（回包途中断开）的请求 ID：下次生成先按它核对，查到就去创作台看原任务，
  // 查不到才沿用它重新提交；核对失败什么都不发。
  const unconfirmedRequest = useRef<string | null>(null);
  const submitJob = async (body: StudioJobCreate, overrideConfig?: RoundConfig) => {
    const submittedInput = overrideConfig ? null : {
      promptText, referenceImages, referenceVideos, referenceAudios, videoFrames, mjRefs,
      audioParams: body.kind === 'audio' ? body.params : undefined,
    };
    const pendingRequest = unconfirmedRequest.current;
    const requestId = pendingRequest ?? newStudioRequestId();
    try {
      const adopted = pendingRequest ? await findStudioJobByRequest(pendingRequest) : null;
      if (!adopted) {
        try {
          const payload = { ...body, client_request_id: requestId };
          const selected = resolveChannel(keys, providers.find(k => k.alias === (body.alias ?? providerAlias)), body.model);
          if (selected.key?.provider === 'jimeng_cli') {
            const job = await approveCredits([payload], ([id]) => createStudioJob({ ...payload, params: { ...payload.params, jimeng_quote_id: id } }));
            if (!job) return;
          } else await createStudioJob(payload);
        } catch (error) {
          unconfirmedRequest.current = submissionRejected(error) ? null : requestId;
          throw error;
        }
      }
      unconfirmedRequest.current = null;
      if (submittedInput && !adopted) markStudioInputSubmitted(DEFAULT_STUDIO_SESSION_ID, submittedInput);
      updateStudioView({ activeSessionId: DEFAULT_STUDIO_SESSION_ID });
      setLocation('/studio');
    } catch (e: any) {
      setCompactError(unconfirmedRequest.current
        ? '没有收到 Cobrush 的确认，生成可能已提交；再次生成会先核对'
        : errorText(e));
    } finally {
      setPending(false);
    }
  };

  const onSubmit = async (prompt: string, overrideConfig?: RoundConfig, promptTemplate?: string) => {
    const wantVideo = overrideConfig ? overrideConfig.kind === 'video' : kind === 'video';
    if (wantVideo) {
      await onSubmitVideo(prompt, overrideConfig, promptTemplate);
      return;
    }
    const wantAudio = overrideConfig ? overrideConfig.kind === 'audio' : kind === 'audio';
    if (wantAudio) {
      await onSubmitAudio(prompt, overrideConfig, promptTemplate);
      return;
    }
    const effectiveAlias = overrideConfig?.alias ?? providerAlias;
    const effectiveModel = overrideConfig?.model ?? model;
    const selectedKey = providers.find((item) => item.alias === effectiveAlias);
    // 「自动」按组内第一个成员归一尺寸、估价；能力取全部成员的交集（同 Studio.onSubmit）。
    const channel = resolveChannel(keys, selectedKey, effectiveModel);
    const size = sizeContext(providers, selectedKey, effectiveModel);
    const effectiveProvider = channel.key?.provider ?? overrideConfig?.provider;
    // 与 Studio.onSubmit 同一套判据：能力按模型族，provider 只在 openrouter 上改 size 语义。
    const caps = selectedKey ? size.caps : imageControlCaps(effectiveModel, effectiveProvider, undefined);
    // MJ 一次 imagine 固定回 4 张方案（同 Studio.onSubmit）。
    const effectiveCount = caps.family === 'midjourney'
      ? MJ_IMAGES_PER_TASK
      : Math.max(caps.minCount ?? 1, Math.min(caps.maxCount ?? 4, clampImageCount(overrideConfig?.n ?? count, caps.maxCount)));
    const rawSizeParams: JobParams = overrideConfig
      ? { workflow_inputs: overrideConfig.workflowInputs, pippit_options: overrideConfig.pippitOptions, size_mode: overrideConfig.sizeMode ?? 'ratio', size: overrideConfig.size, ratio: overrideConfig.ratio, resolution: overrideConfig.resolution }
      : sizeParams;
    const preparedSize = prepareImageSizeSubmission(size.modelId, effectiveProvider, size.baseUrl, rawSizeParams, caps);
    if (preparedSize.error) {
      setCompactError(preparedSize.error);
      return;
    }
    const effectiveSizeParams = preparedSize.params!;
    const effectiveMode = imageSizeMode(effectiveSizeParams);
    if (effectiveMode === 'custom' && !overrideConfig) {
      setSizeParams(previous => ({ ...previous, size: effectiveSizeParams.size, custom_size: effectiveSizeParams.size }));
    }
    const effectiveSize = effectiveSizeParams.size;
    const effectiveRatio = effectiveMode === 'ratio' ? effectiveSizeParams.ratio : undefined;
    const effectiveResolution = effectiveMode === 'ratio' ? effectiveSizeParams.resolution as RoundConfig['resolution'] : undefined;
    const rawQuality = overrideConfig?.quality ?? quality;
    const effectiveQuality = caps.qualities?.includes(rawQuality) ? rawQuality : undefined;
    const effectiveMjParams = overrideConfig?.mjParams ?? mjParams;

    const finishPreparation = channel.key?.provider === 'jimeng_cli' ? beginPreparation() : undefined;
    setPending(true);
    setCompactError(null);
    let refPaths: string[];
    let mjRefPaths: { sref?: string[]; cref?: string[]; oref?: string[] } = {};
    try {
      ({ referenceImages: refPaths, mjRefPaths } = await resolveImageReferencePaths({
        midjourney: caps.family === 'midjourney',
        // 超出本模型上限的参考留在输入里（置灰），只发前 N 张。
        referenceImages: referenceImages.slice(0, caps.maxRefImages ?? maxReferenceImages(effectiveModel)), mjRefs,
        overrideReferenceImages: overrideConfig?.referenceImages,
        overrideMjRefPaths: overrideConfig?.mjRefPaths,
        srefCodeActive: hasSrefCode(effectiveMjParams),
      }));
    } catch (e: any) {
      finishPreparation?.();
      setPending(false);
      setCompactError(errorText(e));
      return;
    }

    // 控件隐藏的参数不写进 params（同 Studio.onSubmit）：openrouter 会把 resolution 当 API 参数发。
    const jobParams: JobParams = {
      ...(channel.key?.models.find(m => m.id === channel.modelId)?.protocol === "modelscope-image"
        ? { loras: overrideConfig ? overrideConfig.loras : loras } : {}),
      ...(effectiveProvider === 'pippit_cli' ? { pippit_options: effectiveSizeParams.pippit_options } : {}),
      ...(selectedKey?.models.find(item => item.id === effectiveModel)?.workflow_inputs != null ? { workflow_inputs: effectiveSizeParams.workflow_inputs } : {}),
      ...(caps.ratios.length || caps.showCustomSize || caps.showAutoSize ? { size_mode: effectiveMode } : {}),
      ...(effectiveSize ? { size: effectiveSize } : {}),
      ...(effectiveRatio ? { ratio: effectiveRatio } : {}),
      ...(effectiveResolution ? { resolution: effectiveResolution } : {}),
      n: effectiveCount,
      ...(effectiveQuality ? { quality: effectiveQuality } : {}),
      ...gptImage26JobParams(caps, overrideConfig ?? effectiveSizeParams, refPaths.length > 0),
      ...(refPaths.length > 0 ? { reference_images: refPaths } : {}),
      // MJ 的控制全在 prompt flag 里，由后端 mj_image 拼接（同 StudioFull）。
      ...(caps.family === 'midjourney'
        ? {
            ...mjParamsToJob(effectiveMjParams),
            ...(mjRefPaths.sref ? { mj_sref: mjRefPaths.sref } : {}),
            ...(mjRefPaths.cref ? { mj_cref: mjRefPaths.cref } : {}),
            ...(mjRefPaths.oref ? { mj_oref: mjRefPaths.oref } : {}),
          }
        : {}),
    };
    const estimatedCost = estimateGenerationCostForSubmission(
      channel.key,
      channel.modelId,
      'image',
      jobParams,
    );
    if (estimatedCost != null && effectiveMode !== 'auto') jobParams.estimated_cost_cny = estimatedCost;

    if (finishPreparation && !finishPreparation()) { setPending(false); return; }
    await submitJob({
      studio_agent_session_id: DEFAULT_STUDIO_SESSION_ID,
      prompt,
      ...(promptTemplate ? { prompt_template: promptTemplate } : {}),
      alias: isAutoProvider({ alias: effectiveAlias }) ? undefined : effectiveAlias ?? undefined,
      model: effectiveModel,
      params: jobParams,
    }, overrideConfig);
  };

  const onSubmitVideo = async (prompt: string, overrideConfig?: RoundConfig, promptTemplate?: string) => {
    const videoModelsOf = (k: KeyView) => (k.models ?? []).filter((m) => modelModality(m, k) === 'video');
    const videoKeys = providers.filter((item) => videoModelsOf(item).length > 0);
    const selectedKey =
      (overrideConfig?.alias ? providers.find((item) => item.alias === overrideConfig.alias) : undefined)
      ?? videoKeys.find((item) => item.alias === providerAlias)
      ?? videoKeys[0];
    const selectedVideoModels = selectedKey ? videoModelsOf(selectedKey) : [];
    const effectiveAlias = overrideConfig?.alias ?? selectedKey?.alias ?? providerAlias;
    const effectiveModel = overrideConfig?.model
      ?? (selectedVideoModels.some((m) => m.id === model) ? model : selectedVideoModels[0]?.id)
      ?? model;
    const selectedModel = selectedKey?.models.find((item) => item.id === effectiveModel);
    const channel = resolveChannel(keys, selectedKey, effectiveModel);
    const effectiveCaps = videoControlCaps(channel.modelId, selectedModel?.protocol, channel.key?.cli_edition, selectedModel);
    const limits = videoReferenceLimits(effectiveCaps, videoMode);
    const bothFrames = overrideConfig ? overrideConfig.frameMode === 'firstlast'
      : videoMode === 'firstlast' && !!videoFrames.first && !!videoFrames.last;
    const frameError = videoFrameDurationError(selectedModel?.protocol, bothFrames, overrideConfig?.duration ?? duration);
    const frameMode = overrideConfig ? !!overrideConfig.frameMode && overrideConfig.frameMode !== 'auto' : videoMode === 'firstlast';
    const mediaError = agnesInputError(selectedModel?.protocol, frameMode,
      overrideConfig?.referenceImages?.length ?? (frameMode ? Number(!!videoFrames.first) + Number(!!videoFrames.last) : referenceImages.length),
      overrideConfig?.referenceAudios?.length ?? Math.min(referenceAudios.length, limits.audios),
      overrideConfig?.referenceVideos?.length ?? Math.min(referenceVideos.length, limits.videos),
      overrideConfig && frameMode ? (bothFrames ? 2 : 1) : undefined);
    if (mediaError) {
      setCompactError(mediaError);
      return;
    }
    if (frameError) {
      setCompactError(frameError);
      return;
    }

    const finishPreparation = channel.key?.provider === 'jimeng_cli' ? beginPreparation() : undefined;
    setPending(true);
    setCompactError(null);
    let imgPaths: string[];
    let vidPaths: string[];
    let audPaths: string[];
    const firstFrame = effectiveCaps.maxFrames >= 1 ? videoFrames.first : null;
    const lastFrame = effectiveCaps.maxFrames >= 2 ? videoFrames.last : null;
    const frameFiles = selectedModel?.workflow_inputs == null && videoMode === 'firstlast'
      ? [firstFrame, lastFrame].filter((f): f is File => f !== null)
      : null;
    try {
      imgPaths = overrideConfig?.referenceImages
        ?? (frameFiles
          ? await Promise.all(frameFiles.map(uploadReferenceImage))
          : referenceImages.length > 0
            ? await Promise.all(referenceImages.slice(0, effectiveCaps.maxRefImages ?? MAX_REF_IMAGES).map(uploadReferenceImage))
            : []);
      vidPaths = overrideConfig?.referenceVideos
        ?? await Promise.all(referenceVideos.slice(0, limits.videos).map(uploadReferenceImage));
      audPaths = overrideConfig?.referenceAudios
        ?? await Promise.all(referenceAudios.slice(0, limits.audios).map(uploadReferenceImage));
    } catch (e: any) {
      finishPreparation?.();
      setPending(false);
      setCompactError(errorText(e));
      return;
    }

    const effectiveDuration = overrideConfig?.duration ?? duration;
    const effectiveResolution = overrideConfig
      ? overrideConfig.videoResolution
      : (effectiveCaps.resolutions.length > 0 ? videoResolution : undefined);
    const effectiveRatio = overrideConfig?.ratio ?? videoRatio;
    const effectiveQuality = overrideConfig
      ? overrideConfig.videoQuality
      : (effectiveCaps.qualities ? videoQuality : undefined);
    const effectiveCount = Math.min(effectiveCaps.maxCount ?? 4, clampImageCount(overrideConfig?.n ?? videoCount));
    const effectiveFrameMode = overrideConfig
      ? overrideConfig.frameMode
      : (videoMode === 'firstlast'
          ? (firstFrame && lastFrame ? 'firstlast'
            : firstFrame ? 'first'
            : lastFrame ? 'last'
            : undefined)
          : undefined);
    const effectiveGenerateAudio = overrideConfig ? !!overrideConfig.generateAudio : generateAudio;

    const rawVideoTask = overrideConfig ? (overrideConfig.videoTask ?? 'generate') : videoTask;
    const effectiveVideoTask: VideoTask | undefined = effectiveCaps.videoTasks?.includes(rawVideoTask) && rawVideoTask !== 'generate'
      ? rawVideoTask : undefined;
    const isTaskEdit = effectiveVideoTask === 'edit';
    const isTaskExtend = effectiveVideoTask === 'extend';

    const videoParams: JobParams = {
      ...(channel.key?.models.find(m => m.id === channel.modelId)?.protocol === "modelscope-video"
        ? { loras: overrideConfig ? overrideConfig.loras : loras } : {}),
      ...(selectedModel?.protocol === 'pippit_cli' ? { pippit_options: overrideConfig ? overrideConfig.pippitOptions : sizeParams.pippit_options } : {}),
      ...(selectedModel?.workflow_inputs != null ? { workflow_inputs: overrideConfig ? overrideConfig.workflowInputs : sizeParams.workflow_inputs } : {}),
      ...(effectiveCaps.durations.length > 0 && !isTaskEdit ? { duration: effectiveDuration } : {}),
      ...(effectiveResolution ? { resolution: effectiveResolution } : {}),
      ...(effectiveCaps.ratios.length > 0 && !isTaskEdit && !isTaskExtend ? { ratio: effectiveRatio } : {}),
      n: effectiveCount,
      ...(effectiveQuality ? { mode: effectiveQuality } : {}),
      ...(effectiveFrameMode && !isTaskEdit && !isTaskExtend ? { frame_mode: effectiveFrameMode } : {}),
      ...(effectiveVideoTask ? { video_task: effectiveVideoTask } : {}),
      ...(effectiveCaps.supportsAudio ? { generate_audio: effectiveGenerateAudio } : {}),
      ...(imgPaths.length ? { reference_images: imgPaths } : {}),
      ...(vidPaths.length ? { reference_videos: vidPaths } : {}),
      ...(audPaths.length ? { reference_audios: audPaths } : {}),
    };
    const estimatedCost = estimateGenerationCostForSubmission(
      channel.key,
      channel.modelId,
      'video',
      videoParams,
    );
    if (estimatedCost != null) videoParams.estimated_cost_cny = estimatedCost;

    if (finishPreparation && !finishPreparation()) { setPending(false); return; }
    await submitJob({
      studio_agent_session_id: DEFAULT_STUDIO_SESSION_ID,
      prompt,
      ...(promptTemplate ? { prompt_template: promptTemplate } : {}),
      alias: isAutoProvider({ alias: effectiveAlias }) ? undefined : effectiveAlias ?? undefined,
      model: effectiveModel,
      params: videoParams,
      kind: 'video',
    }, overrideConfig);
  };

  const onSubmitAudio = async (prompt: string, overrideConfig?: RoundConfig, promptTemplate?: string) => {
    const audioModelsOf = (k: KeyView) => (k.models ?? []).filter((m) => modelModality(m, k) === 'audio');
    const audioKeys = providers.filter((item) => audioModelsOf(item).length > 0);
    const selectedKey =
      (overrideConfig?.alias ? providers.find((item) => item.alias === overrideConfig.alias) : undefined)
      ?? audioKeys.find((item) => item.alias === providerAlias)
      ?? audioKeys[0];
    const selectedAudioModels = selectedKey ? audioModelsOf(selectedKey) : [];
    const effectiveAlias = overrideConfig?.alias ?? selectedKey?.alias ?? providerAlias;
    const effectiveModel = overrideConfig?.model
      ?? (selectedAudioModels.some((m) => m.id === model) ? model : selectedAudioModels[0]?.id)
      ?? model;
    const selectedModel = selectedKey?.models.find((item) => item.id === effectiveModel);
    const channel = resolveChannel(keys, selectedKey, effectiveModel);
    const effectiveCaps = audioCapsOf(channel.modelId, channel.key?.provider, selectedModel?.protocol);

    setPending(true);
    setCompactError(null);
    let imgPaths: string[];
    let vidPaths: string[];
    let audPaths: string[];
    try {
      const maxImgs = effectiveCaps?.maxReferenceImages ?? 0;
      const maxVids = effectiveCaps?.maxReferenceVideos ?? 0;
      const maxAuds = effectiveCaps?.maxReferenceAudios ?? 0;
      imgPaths = overrideConfig?.referenceImages
        ?? (referenceImages.length > 0 && maxImgs > 0
          ? await Promise.all(referenceImages.slice(0, maxImgs).map(uploadReferenceImage))
          : []);
      vidPaths = overrideConfig?.referenceVideos
        ?? (referenceVideos.length > 0 && maxVids > 0
          ? await Promise.all(referenceVideos.slice(0, maxVids).map(uploadReferenceImage))
          : []);
      audPaths = overrideConfig?.referenceAudios
        ?? (referenceAudios.length > 0 && maxAuds > 0
          ? await Promise.all(referenceAudios.slice(0, maxAuds).map(uploadReferenceImage))
          : []);
    } catch (e: any) {
      setPending(false);
      setCompactError(errorText(e));
      return;
    }

    const rawAudioParams = overrideConfig?.audioParams ?? audioParams;
    const normalizedAudio: JobParams = effectiveCaps
      ? (effectiveCaps.family === 'music'
          ? normalizeMusicParams(effectiveCaps, channel.modelId, rawAudioParams as Record<string, unknown>)
          : normalizeSpeechParams(effectiveCaps, rawAudioParams as Record<string, unknown>))
      : { ...rawAudioParams };
    const jobParams: JobParams = {
      ...normalizedAudio,
      ...(imgPaths.length ? { reference_images: imgPaths } : {}),
      ...(vidPaths.length ? { reference_videos: vidPaths } : {}),
      ...(audPaths.length ? { reference_audios: audPaths } : {}),
    };
    await submitJob({
      studio_agent_session_id: DEFAULT_STUDIO_SESSION_ID,
      prompt,
      ...(promptTemplate ? { prompt_template: promptTemplate } : {}),
      alias: isAutoProvider({ alias: effectiveAlias }) ? undefined : effectiveAlias ?? undefined,
      model: effectiveModel,
      params: jobParams,
      kind: 'audio',
    }, overrideConfig);
  };

  const heroHeading = composer.mode === 'agent'
    ? '今天想一起创作什么？'
    : kind === 'video'
      ? '描述你想生成的镜头'
      : kind === 'audio'
        ? '描述你想生成的音频'
        : '描述你想生成的图片';
  // 切模式换标题：文案换态，新标题 150ms 淡入，不硬切（减弱动态效果时同样是这 150ms）。
  const headingRef = useRef<HTMLSpanElement>(null);
  /** 小球看着的输入区：在这里打字它会转头倾听，提交时笑一下 */
  const composerAreaRef = useRef<HTMLDivElement>(null);

  function showImportNotice(message: string) {
    setCompactNotice(message);
    const rect = composerAreaRef.current?.getBoundingClientRect();
    if (rect && rect.height > 0 && rect.bottom < 80) {
      notify.info(message);
    }
  }

  function mediaReferenceRoute(mime: string, empty = false): ReturnType<typeof routeStudioMediaAsset> {
    if (composer.mode === 'agent') {
      if (!mime.startsWith('image/')) return { notice: '只支持图片参考' } as const;
      if (!empty && referenceSlots.current.referenceImages.length >= 16) return { notice: '参考图已满' } as const;
      return { target: 'images' } as const;
    }
    const slots = referenceSlots.current;
    return routeStudioMediaAsset(mime, {
      kind, videoMode, model, videoCaps: kind === 'video' ? videoCaps : null,
      audioCaps: kind === 'audio' ? audioCaps : null,
      maxImageReferences: sizeContext(providers, providers.find(item => item.alias === providerAlias), model).caps.maxRefImages,
      counts: empty ? { images: 0, mj: 0, videos: 0, audios: 0 } : {
        images: slots.referenceImages.length, mj: slots.mjRefs.image.length,
        videos: slots.referenceVideos.length, audios: slots.referenceAudios.length,
      },
    });
  }

  function addReferenceFile(file: File, mime: string) {
    if (composer.mode === 'agent') {
      if (!mime.startsWith('image/')) return false;
      const next = [...referenceSlots.current.referenceImages, file].slice(0, 16);
      referenceSlots.current.referenceImages = next;
      setReferenceImages(next);
      showImportNotice('已加入参考图');
      return true;
    }
    const slots = referenceSlots.current;
    const target = mediaReferenceRoute(mime, true);
    if ('notice' in target) { showImportNotice(target.notice); return false; }
    const current = target.target === 'frame' ? [slots.videoFrames.first, slots.videoFrames.last]
      : target.target === 'mj' ? slots.mjRefs.image : target.target === 'videos' ? slots.referenceVideos
        : target.target === 'audios' ? slots.referenceAudios : slots.referenceImages;
    if (current.includes(file)) { showImportNotice('已在参考图中'); return false; }
    const route = mediaReferenceRoute(mime);
    if ('notice' in route) { showImportNotice(route.notice); return false; }
    if (route.target === 'frame') {
      const slot = !slots.videoFrames.first ? 'first' : !slots.videoFrames.last && (videoCaps?.maxFrames ?? 2) >= 2 ? 'last' : null;
      if (!slot) { showImportNotice('参考图已满'); return false; }
      slots.videoFrames = { ...slots.videoFrames, [slot]: file }; setVideoFrames(slots.videoFrames);
      showImportNotice('已加入参考图');
    } else if (route.target === 'mj') {
      slots.mjRefs = { ...slots.mjRefs, image: [...slots.mjRefs.image, file] }; setMjRefs(slots.mjRefs);
      showImportNotice('已加入参考图');
    } else if (route.target === 'videos') {
      slots.referenceVideos = [...slots.referenceVideos, file]; setReferenceVideos(slots.referenceVideos);
      showImportNotice('已加入参考视频');
    } else if (route.target === 'audios') {
      slots.referenceAudios = [...slots.referenceAudios, file]; setReferenceAudios(slots.referenceAudios);
      showImportNotice('已加入参考音频');
    } else {
      slots.referenceImages = [...slots.referenceImages, file]; setReferenceImages(slots.referenceImages);
      showImportNotice('已加入参考图');
    }
    return true;
  }

  async function handleHistoryReference(items: HistoryReference[]) {
    let added = 0;
    let firstNotice: string | null = null;
    const texts: string[] = [];
    const agentImages: File[] = [];
    for (const item of items) {
      if (item.kind === 'text') {
        texts.push(await (await item.read()).text());
        added++;
      } else if (composer.mode === 'agent') {
        if (item.kind !== 'image') { firstNotice ??= '只支持图片参考'; continue; }
        if (referenceSlots.current.referenceImages.length + agentImages.length >= 16) { firstNotice ??= '参考图已满'; continue; }
        agentImages.push(await item.read());
        added++;
      } else {
        const route = mediaReferenceRoute(`${item.kind}/`);
        if ('notice' in route) { firstNotice ??= route.notice; continue; }
        const frames = referenceSlots.current.videoFrames;
        if (route.target === 'frame' && frames.first && (frames.last || (videoCaps?.maxFrames ?? 2) < 2)) {
          firstNotice ??= '参考图已满';
          continue;
        }
        const file = await item.read();
        if (addReferenceFile(file, file.type || `${item.kind}/`)) added++;
      }
    }
    if (agentImages.length) {
      const next = [...referenceSlots.current.referenceImages, ...agentImages].slice(0, 16);
      referenceSlots.current.referenceImages = next;
      setReferenceImages(next);
      showImportNotice('已加入参考图');
    }
    if (texts.length) {
      setPromptText(current => [current, ...texts].filter(Boolean).join('\n'));
      if (added === texts.length) showImportNotice('已加入提示词');
    }
    if (added < items.length) {
      showImportNotice(added === 0 && firstNotice
        ? firstNotice
        : `只加入了 ${added} ${items.every(item => item.kind === 'image') ? '张' : '项'}`);
    }
  }

  function handleSubject(token: string) {
    if (composer.mode === 'agent') composer.switchMode('image');
    setPromptText(current => [current, token].filter(Boolean).join(' '));
  }

  const bridgeHandlers = useRef<{
    onHistoryReference: GlobalAssetPanelBridge['onHistoryReference'];
    onSubject: NonNullable<GlobalAssetPanelBridge['onSubject']>;
  }>({ onHistoryReference: handleHistoryReference, onSubject: handleSubject });
  bridgeHandlers.current = { onHistoryReference: handleHistoryReference, onSubject: handleSubject };

  const globalAssetPanel = useGlobalAssetPanel();
  const registerBridge = globalAssetPanel?.registerBridge;
  useEffect(() => {
    if (!registerBridge || !active) return;
    registerBridge({
      onHistoryReference: (items, placeOnCanvas) => bridgeHandlers.current.onHistoryReference(items, placeOnCanvas),
      onSubject: token => bridgeHandlers.current.onSubject(token),
    });
    return () => registerBridge(null);
  }, [registerBridge, active]);

  useAnimateOnChange(heroHeading, () => {
    const element = headingRef.current;
    if (!element) return;
    clearOnFinish(animate(element, { opacity: [0, 1] }, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle }), element, ['opacity']);
  }, { keepWhenReduced: true });

  return (
    <div ref={composerAreaRef} className="py-8" aria-label="生图沙箱">
      {creditDialog}
      <h1 className="flex items-start gap-3 font-display text-display leading-tight mb-6 sm:mb-8 max-w-[780px] mx-auto">
        <HomeMascot watchRef={composerAreaRef} />
        <span ref={headingRef}>{heroHeading}</span>
      </h1>
      <StudioComposer state={composer}
        onSubmit={(prompt, template) => onSubmit(prompt, undefined, template)}
        estimateLabel={estimateLabel}
        onNotice={setCompactNotice}
        onOpenProviders={() => setLocation('/settings/providers')}
        disabled={pending}
        submitErrorKey={compactError}
        value={promptText}
        onValueChange={setPromptText}
        providers={providers}
        providerAlias={providerAlias}
        model={model}
        loras={loras} onLorasChange={setLoras}
          sizeParams={sizeParams}
        onSizeParamsChange={handleSizeParamsChange}
        count={count}
        quality={quality}
        mjParams={mjParams}
        onMjParamsChange={(patch) => setMjParams((prev) => ({ ...prev, ...patch }))}
        mjRefs={mjRefs}
        onMjRefsChange={setMjRefs}
        onProviderChange={alias => {
          setProviderAlias(alias);
          setSizeParams(previous => imageSizeMode(previous) === 'ratio' ? { ...previous, size: undefined } : previous);
        }}
        onModelChange={next => {
          setModel(next);
          setSizeParams(previous => imageSizeMode(previous) === 'ratio' ? { ...previous, size: undefined } : previous);
        }}
        onCountChange={setCount}
        onQualityChange={setQuality}
        menuDirection="down"
        referenceImages={referenceImages}
        onReferenceImagesChange={setReferenceImages}
        videoMode={videoMode}
        videoTask={videoTask}
        videoCaps={videoCaps}
        duration={duration}
        videoResolution={videoResolution}
        videoRatio={videoRatio}
        videoQuality={videoQuality}
        videoCount={videoCount}
        generateAudio={generateAudio}
        onVideoModeChange={setVideoMode}
        onVideoTaskChange={(next) => {
          setVideoTask(next);
          if ((next === 'edit' || next === 'extend') && videoCaps.modes.includes('omni')) {
            setVideoMode('omni');
          }
        }}
        onDurationChange={setDuration}
        onVideoResolutionChange={setVideoResolution}
        onVideoRatioChange={setVideoRatio}
        onVideoQualityChange={setVideoQuality}
        onVideoCountChange={setVideoCount}
        onGenerateAudioChange={setGenerateAudio}
        referenceVideos={referenceVideos}
        referenceAudios={referenceAudios}
        onReferenceVideosChange={setReferenceVideos}
        onReferenceAudiosChange={setReferenceAudios}
        videoFrames={videoFrames}
        onVideoFramesChange={setVideoFrames}
        audioCaps={audioCaps}
        audioParams={audioParams}
        onAudioParamsChange={handleAudioParamsChange}
      />
      {compactError && (
        <p role="alert" className="mt-3 max-w-[780px] mx-auto text-sm text-destructive">
          {compactError}
        </p>
      )}
      {!compactError && compactNotice && (
        <p role="status" className="mt-3 max-w-[780px] mx-auto text-sm text-muted-foreground">
          {compactNotice}
        </p>
      )}
    </div>
  );
}

function clampImageCount(value: unknown, max = 4): number {
  const parsed = typeof value === 'number' ? value : parseInt(String(value ?? 1), 10);
  if (!Number.isFinite(parsed)) return 1;
  return Math.min(max, Math.max(1, Math.floor(parsed)));
}
