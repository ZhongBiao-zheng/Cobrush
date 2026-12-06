import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { remoteProjectPath } from '@/api/collab';
import { requestJson } from '@/api/http';
import { generationKeys, listKeys, type KeyView } from '@/api/keys';
import type { CanvasNodeContextValue } from '@/components/canvas/CanvasEditorViews';
import { DEFAULT_CANVAS_UI_PREFERENCES } from '@/components/canvas/canvasImageToolbar';
import { submitSharedRun } from '@/components/canvas/sharedRunAttempts';
import { errorText } from '@/lib/errorText';
import { notify } from '@/lib/notify';
import type { CanvasContentVersion, CanvasDocument, CanvasGenerationDraft, CanvasNode, CanvasTextVersion } from '@/schema/canvas';
import { createCanvasGenerationDraft } from '../canvasEditorModel';
import type { CollabRoom, RoomActivity } from './useCollabRoom';

/** 房主开放借用的模型（`borrowable-models`）。 */
export interface BorrowableModel {
  channel_id: string; model: string; name: string; mode: CanvasGenerationDraft['mode']; provider: string;
  provider_label?: string; icon?: string | null; protocol?: string | null;
}

/** 访客改共享草稿的节流：连续输入合成一次操作。 */
const DRAFT_DEBOUNCE_MS = 400;
/** 文本/草稿输入停止后自动收起「编辑中」在场态的延迟。 */
const EDIT_ACTIVITY_IDLE_MS = 2500;
const GENERATED_NODE_TYPES = new Set(['image', 'video', 'audio', 'text']);
const noop = () => {};
const asyncNoop = async () => {};

/** 访客自己的生成渠道（选了哪家供应商付钱）只存本机，不写进节点。 */
function readChannels(key: string): Record<string, string> {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? '{}');
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  } catch { return {}; }
}

/** 房主的借用渠道包成供应商，模型菜单里和自己的供应商并列。 */
export function hostProviders(models: readonly BorrowableModel[], owner: string) {
  const byChannel = new Map<string, BorrowableModel[]>();
  for (const model of models) byChannel.set(model.channel_id, [...byChannel.get(model.channel_id) ?? [], model]);
  const used = new Set<string>();
  const channels = new Map<string, string>();
  const keys: KeyView[] = [...byChannel].map(([channel, rows]) => {
    const base = `${owner} · ${rows[0].provider_label || rows[0].provider}`;
    let alias = base;
    for (let index = 2; used.has(alias); index += 1) alias = `${base} ${index}`;
    used.add(alias);
    channels.set(alias, channel);
    return {
      alias, provider: rows[0].provider, icon: rows[0].icon ?? null, base_url: null, access_key: '', secret_key: null,
      capabilities: [], notes: '', created_at: '',
      models: rows.map(row => ({id: row.model, name: row.name, modality: row.mode, protocol: row.protocol ?? null})),
    };
  });
  return {keys, channels};
}

/** 默认用自己的供应商；自己没有这个模型才落到房主的。本机记过且仍提供该模型的优先。 */
export function pickChannel(model: string, stored: string | undefined, mine: readonly KeyView[], host: readonly KeyView[]) {
  const offers = (key: KeyView) => key.models.some(item => item.id === model);
  if (stored && [...mine, ...host].some(key => key.alias === stored && offers(key))) return stored;
  return mine.find(offers)?.alias ?? host.find(offers)?.alias ?? null;
}

function publicDraft(draft: CanvasGenerationDraft) {
  const {mode, prompt, input_policy, model, params} = draft;
  return {mode, prompt, input_policy, model, params};
}

async function textVersion(text: string): Promise<CanvasTextVersion> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return {
    version_id: 'version-' + crypto.randomUUID(), created_at: new Date().toISOString(), origin: {kind: 'user_edit'},
    sha256: Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join(''), kind: 'text', text,
  };
}

function without<T>(map: ReadonlyMap<string, T>, ids: ReadonlySet<string>) {
  return [...map.keys()].some(id => ids.has(id)) ? new Map([...map].filter(([id]) => !ids.has(id))) : map;
}

/** 共享画布访客的节点上下文：节点卡和节点内输入框与房主同款，写入经协作操作交给房主。
 *  节点草稿（提示词、模型、公开参数）是共享的；用谁的供应商生成是每个人自己的选择，存本机。 */
export function useSharedNodeContext({
  doc, room, peerKey, projectId, owner, editable, mediaUrl, surfaceRef, selectNode, showDetails,
  resultStackOwnerById, expandedResultStackIds, toggleResultStack, consumeResultStackEntrance, onResize,
}: {
  doc: CanvasDocument | undefined; room: CollabRoom; peerKey: string; projectId: string; owner: string;
  editable: boolean; mediaUrl: (versionId: string, displayWidth?: number) => string;
  surfaceRef: RefObject<HTMLElement | null>; selectNode: (id: string) => void; showDetails: (id: string) => void;
  resultStackOwnerById: ReadonlyMap<string, string>; expandedResultStackIds: ReadonlySet<string>;
  toggleResultStack: (id: string) => void;
  /** 展开结果组时成员从封面背后抽出（与主画布同一套）：成员卡片挂载时各取一次起点。 */
  consumeResultStackEntrance?: CanvasNodeContextValue['consumeResultStackEntrance'];
  onResize: (id: string, layout: {position: CanvasNode['position']; size: NonNullable<CanvasNode['size']>} | null) => void;
}) {
  const {submit, submitAndWait, allowBorrow, updatePresence} = room;
  const base = remoteProjectPath(peerKey, projectId);
  const channelsKey = 'shared-channels:' + JSON.stringify([peerKey, projectId]);
  const [mine, setMine] = useState<KeyView[]>([]);
  const [borrowable, setBorrowable] = useState<BorrowableModel[]>([]);
  const [channels, setChannels] = useState(() => readChannels(channelsKey));
  /** 本机还没被房主确认的草稿与正文：输入期间不被房主回传的旧值盖掉。 */
  const [drafts, setDrafts] = useState<ReadonlyMap<string, CanvasGenerationDraft>>(new Map());
  const [texts, setTexts] = useState<ReadonlyMap<string, string>>(new Map());
  const [submitting, setSubmitting] = useState<ReadonlySet<string>>(new Set());
  const [dismissedNodeId, setDismissedNodeId] = useState<string | null>(null);
  const latest = useRef({doc, drafts, texts});
  latest.current.doc = doc;
  const timers = useRef(new Map<string, number>());
  const activityTimer = useRef<number>();
  const pulseActivity = useCallback((activity: RoomActivity) => {
    updatePresence({ activity });
    window.clearTimeout(activityTimer.current);
    activityTimer.current = window.setTimeout(() => {
      activityTimer.current = undefined;
      updatePresence({ activity: null });
    }, EDIT_ACTIVITY_IDLE_MS);
  }, [updatePresence]);
  /** 节点 → 回传文档追上这个版本号后清掉本机覆盖（0 = 被拒，下次回传就清）。 */
  const confirmedAt = useRef(new Map<string, number>());

  useEffect(() => {
    let active = true;
    listKeys().then(({keys}) => { if (active) setMine(generationKeys(keys)); })
      .catch(reason => { if (active) notify.error(errorText(reason)); });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!allowBorrow) { setBorrowable([]); return; }
    let active = true;
    requestJson<{models: BorrowableModel[]}>(base + '/borrowable-models', '读取房主供应商')
      .then(result => { if (active) setBorrowable(result.models); })
      .catch(() => { if (active) setBorrowable([]); });
    return () => { active = false; };
  }, [base, allowBorrow]);
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending.values()) window.clearTimeout(timer);
      window.clearTimeout(activityTimer.current);
    };
  }, []);

  const host = useMemo(() => hostProviders(borrowable, owner), [borrowable, owner]);
  const keys = useMemo(() => [...mine, ...host.keys], [mine, host.keys]);

  const setOverlay = useCallback(<T,>(kind: 'drafts' | 'texts', id: string, value: T) => {
    const next = new Map(latest.current[kind] as ReadonlyMap<string, T>).set(id, value);
    (latest.current[kind] as ReadonlyMap<string, T>) = next;
    if (kind === 'drafts') setDrafts(next as unknown as ReadonlyMap<string, CanvasGenerationDraft>);
    else setTexts(next as unknown as ReadonlyMap<string, string>);
  }, []);

  // 房主回传的文档追上确认的版本后，本机覆盖让位给回传内容。
  useEffect(() => {
    if (!doc) return;
    const done = new Set([...confirmedAt.current]
      .filter(([id, revision]) => doc.revision >= revision && !timers.current.has(id)).map(([id]) => id));
    if (!done.size) return;
    for (const id of done) confirmedAt.current.delete(id);
    latest.current.drafts = without(latest.current.drafts, done);
    latest.current.texts = without(latest.current.texts, done);
    setDrafts(latest.current.drafts);
    setTexts(latest.current.texts);
  }, [doc]);

  const viewNode = useCallback((node: CanvasNode): CanvasNode => {
    if (!GENERATED_NODE_TYPES.has(node.type) || !('generation_draft' in node.data)) return node;
    let data = node.data;
    if (node.type === 'text' && texts.has(node.id)) data = {...data, current_version_id: 'local-' + node.id} as typeof data;
    const shared = drafts.get(node.id) ?? node.data.generation_draft
      ?? (node.type !== 'text' && 'current_version_id' in node.data && !node.data.current_version_id
        ? createCanvasGenerationDraft(keys, node.type as CanvasGenerationDraft['mode']) : null);
    if (shared) {
      const alias = pickChannel(shared.model, channels[node.id], mine, host.keys);
      data = {...data, generation_draft: {...shared, alias}} as typeof data;
    }
    return data === node.data ? node : {...node, data} as CanvasNode;
  }, [drafts, texts, keys, channels, mine, host.keys]);

  const resolveVersion = useCallback((versionId: string | null | undefined): CanvasContentVersion | undefined => {
    if (!versionId) return undefined;
    if (!versionId.startsWith('local-')) return latest.current.doc?.content_versions[versionId];
    const nodeId = versionId.slice('local-'.length);
    const text = latest.current.texts.get(nodeId);
    const node = latest.current.doc?.nodes.find(item => item.id === nodeId);
    const original = node?.type === 'text' && node.data.current_version_id
      ? latest.current.doc?.content_versions[node.data.current_version_id] : undefined;
    if (text === undefined) return original;
    return {version_id: versionId, created_at: original?.created_at ?? '', origin: {kind: 'user_edit'}, sha256: '', kind: 'text', text};
  }, []);

  const settle = useCallback((id: string, sent: unknown, current: () => unknown, revision: number) => {
    if (current() === sent) confirmedAt.current.set(id, revision);
  }, []);

  const sendDraft = useCallback((id: string) => {
    timers.current.delete(id);
    const draft = latest.current.drafts.get(id);
    if (!draft) return;
    submitAndWait({kind: 'node_update', node_id: id, patch: {data: {generation_draft: publicDraft(draft)}}})
      .then(({revision}) => settle(id, draft, () => latest.current.drafts.get(id), revision))
      .catch(reason => {
        notify.error(errorText(reason));
        settle(id, draft, () => latest.current.drafts.get(id), 0);
      });
  }, [submitAndWait, settle]);

  const sendText = useCallback(async (id: string) => {
    timers.current.delete(id);
    const text = latest.current.texts.get(id);
    const node = latest.current.doc?.nodes.find(item => item.id === id);
    if (text === undefined || node?.type !== 'text') return;
    const version = await textVersion(text);
    try {
      // 正文写入带上基于的版本，期间被别人改过房主会拒绝，不静默覆盖。
      const {revision} = await submitAndWait({kind: 'node_update', node_id: id,
        patch: {data: {current_version_id: version.version_id}}, text_versions: [version],
        base_version_id: node.data.current_version_id});
      settle(id, text, () => latest.current.texts.get(id), revision);
    } catch (reason) {
      notify.error(errorText(reason));
      settle(id, text, () => latest.current.texts.get(id), 0);
    }
  }, [submitAndWait, settle]);

  const schedule = useCallback((id: string, send: (id: string) => void) => {
    window.clearTimeout(timers.current.get(id));
    confirmedAt.current.delete(id);
    timers.current.set(id, window.setTimeout(() => send(id), DRAFT_DEBOUNCE_MS));
  }, []);

  const rememberChannel = useCallback((id: string, alias: string) => {
    setChannels(current => {
      if (current[id] === alias) return current;
      const next = {...current, [id]: alias};
      localStorage.setItem(channelsKey, JSON.stringify(next));
      return next;
    });
  }, [channelsKey]);

  const updateNode = useCallback((id: string, updater: (node: CanvasNode) => CanvasNode) => {
    if (!editable) return;
    const original = latest.current.doc?.nodes.find(node => node.id === id);
    if (!original) return;
    const current = viewNode(original);
    const next = updater(current);
    if (next === current) return;
    const patch: Record<string, unknown> = {};
    for (const field of ['title', 'hidden', 'size', 'position'] as const) {
      if (JSON.stringify(next[field]) !== JSON.stringify(current[field])) patch[field] = next[field];
    }
    const data: Record<string, unknown> = {};
    const before = current.data as Record<string, unknown>;
    for (const [key, value] of Object.entries(next.data)) {
      if (key === 'generation_draft' || key === 'current_version_id') continue;
      if (JSON.stringify(value) !== JSON.stringify(before[key])) data[key] = value;
    }
    const draft = 'generation_draft' in next.data ? next.data.generation_draft : null;
    const previous = before.generation_draft as CanvasGenerationDraft | null | undefined;
    if (draft) {
      if (draft.alias && draft.alias !== previous?.alias) rememberChannel(id, draft.alias);
      if (JSON.stringify(publicDraft(draft)) !== JSON.stringify(previous ? publicDraft(previous) : null)) {
        setOverlay('drafts', id, draft);
        pulseActivity({ kind: 'editing_draft', node_id: id });
        schedule(id, sendDraft);
      }
    }
    if (Object.keys(data).length) patch.data = data;
    if (Object.keys(patch).length) submit({kind: 'node_update', node_id: id, patch});
  }, [editable, viewNode, rememberChannel, setOverlay, pulseActivity, schedule, sendDraft, submit]);

  const updateText = useCallback((id: string, text: string) => {
    if (!editable) return;
    setOverlay('texts', id, text);
    pulseActivity({ kind: 'editing_text', node_id: id });
    schedule(id, id => void sendText(id));
  }, [editable, setOverlay, pulseActivity, schedule, sendText]);

  const submitRun = useCallback(async (id: string) => {
    const original = latest.current.doc?.nodes.find(node => node.id === id);
    if (!original) return;
    if (timers.current.has(id)) {
      window.clearTimeout(timers.current.get(id));
      sendDraft(id);
    }
    const node = viewNode(original);
    const draft = 'generation_draft' in node.data ? node.data.generation_draft : null;
    if (!draft?.alias || !draft.model) { notify.error('请选择生成模型'); return; }
    const borrowed = host.channels.get(draft.alias);
    setSubmitting(set => new Set(set).add(id));
    updatePresence({ activity: { kind: 'generating', node_id: id } });
    try {
      await submitSharedRun(base, 'shared-generation:' + JSON.stringify([peerKey, projectId, id]), {
        source: borrowed ? 'borrowed' : 'local', channel: borrowed ?? draft.alias, model: draft.model,
        prompt: draft.prompt, count: Math.max(1, Math.min(4, Number(draft.params.n) || 1)),
        params: draft.params as Record<string, unknown>, nodeId: id, revision: latest.current.doc?.revision ?? 0,
      });
    } catch (reason) {
      notify.error(errorText(reason));
    } finally {
      setSubmitting(set => { const next = new Set(set); next.delete(id); return next; });
      updatePresence({ activity: null });
    }
  }, [base, peerKey, projectId, host.channels, viewNode, sendDraft, updatePresence]);

  const submittingNodeIds = useMemo<ReadonlySet<string>>(() => new Set([
    ...submitting, ...(doc?.nodes ?? []).filter(node => node.collab_run?.status === 'pending').map(node => node.id),
  ]), [submitting, doc?.nodes]);

  const context = useMemo<CanvasNodeContextValue>(() => ({
    projectId, mediaUrl, nodeToolbar: false, readOnly: !editable,
    keys, generationProviders: keys,
    resolveVersion,
    findNode: id => latest.current.doc?.nodes.find(node => node.id === id),
    listNodes: () => latest.current.doc?.nodes ?? [],
    materialReferences: [], connectedMaterialNodeIdsByNodeId: new Map(), mentionReferencesByNodeId: new Map(),
    jobsByRunId: new Map(), jobsByResultNodeId: new Map(), submittingNodeIds,
    mediaReplaceBusyNodeIds: new Set(), mediaReplaceError: null,
    canvasUiPreferences: DEFAULT_CANVAS_UI_PREFERENCES, canvasUiPreferencesError: null,
    showImageInfo: false, libraryBusy: false,
    generationPanel: {dismissedNodeId, narrowViewport: false, dismiss: setDismissedNodeId, surfaceRef},
    resultStackOwnerById, expandedResultStackIds, toggleResultStack, consumeResultStackEntrance,
    selectNode, previewContent: (_versionId, _title, nodeId) => showDetails(nodeId),
    submitRun, updateNode, updateText,
    renameNode: (id, title) => updateNode(id, node => ({...node, title})),
    previewNodeResize: editable ? (id, layout) => {
      onResize(id, layout);
      updatePresence({ activity: { kind: 'resizing', node_id: id } });
    } : undefined,
    completeNodeResize: editable ? (id, layout) => {
      onResize(id, null);
      updatePresence({ activity: null });
      submit({kind: 'node_update', node_id: id, patch: {position: layout.position, size: layout.size}});
    } : undefined,
    recordHistory: noop,
    // 以下只在节点工具条里用到；访客的工具条关着，第二步再逐项开放。
    setMaterialConnected: noop, previewLayerStack: noop, selectCandidate: noop,
    cancelRun: asyncNoop, dismissCandidate: asyncNoop, createImageFromSource: noop, saveAsset: asyncNoop,
    copyPrompt: asyncNoop, reversePrompt: asyncNoop, createLayerDecomposition: noop, expandLayerStack: noop,
    submitLayerDecomposition: asyncNoop, replaceLayerStackSource: noop, recoverReversePromptConfig: asyncNoop,
    reversePromptConfiguredNodeIds: new Set(), replaceMedia: noop, toggleFreeResize: noop, splitImage: noop,
    openMediaOperation: noop, removeBackground: noop, openMaskEdit: noop, openAngle: noop, upscaleImage: noop,
    editVideo: noop, saveImageToolbarPreferences: asyncNoop, deleteNode: noop,
  }), [projectId, mediaUrl, editable, keys, resolveVersion, submittingNodeIds, dismissedNodeId, surfaceRef,
    resultStackOwnerById, expandedResultStackIds, toggleResultStack, consumeResultStackEntrance, selectNode, showDetails,
    submitRun, updateNode, updateText, onResize, submit, updatePresence]);

  return {context, viewNode, dismissPanel: setDismissedNodeId};
}
