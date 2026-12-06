import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  Background,
  MiniMap,
  ReactFlow,
  SelectionMode,
  useReactFlow,
  useStoreApi,
  type Edge,
  type EdgeChange,
  type NodeChange,
  type OnConnectEnd,
  type XYPosition,
} from '@xyflow/react';
import { AnimatePresence, motion } from 'motion/react';
import { Link } from 'wouter';
import { authenticateCollab, listCollabPeers } from '@/api/collab';
import { ApiError } from '@/api/http';
import { fetchProfile } from '@/api/teamLibraries';
import type { CanvasImageEditSavePayload } from '@/api/canvas';
import { Lightbox } from '@/components/Lightbox';
import { useCanvasAnnotation } from '@/components/canvas/annotation/useCanvasAnnotation';
import { CanvasArrangeMenu } from '@/components/canvas/CanvasArrangeMenu';
import { CanvasCommandPalette, useCanvasCommandPalette } from '@/components/canvas/CanvasCommandPalette';
import { CanvasCompareSurface } from '@/components/canvas/CanvasCompareSurface';
import { canvasEdgeTypes } from '@/components/canvas/CanvasConnectionEdge';
import { CanvasConnectionLine, CanvasPendingConnection } from '@/components/canvas/CanvasConnectionLine';
import { CanvasContextMenu, type CanvasContextMenuItem } from '@/components/canvas/CanvasContextMenu';
import {
  CanvasNodeContext,
  ToolButton,
  canvasNodeTypes,
  canvasStackMemberMotion,
  clearStackMemberMotion,
  playStackMemberExit,
  playStackMemberReturn,
  type CanvasStackMemberMotion,
  type FlowNode,
} from '@/components/canvas/CanvasEditorViews';
import { CanvasLayerStackPreview } from '@/components/canvas/CanvasLayerStackPreview';
import { CanvasMediaOperationDialog, type CanvasMediaTool } from '@/components/canvas/CanvasMediaOperationDialog';
import { CanvasSnapGuides } from '@/components/canvas/CanvasSnapGuides';
import { CanvasThemeSelector } from '@/components/canvas/CanvasThemeSelector';
import { FrozenGenerationDetails } from '@/components/canvas/FrozenGenerationDetails';
import type { CanvasMaskEditSubmission } from '@/components/canvas/ImageEditorShell';
import { SharedCanvasActions } from '@/components/canvas/SharedCanvasActions';
import { SharedCanvasPasscodeDialog } from '@/components/canvas/SharedCanvasPasscodeDialog';
import { SharedPluginNodeBody } from '@/components/canvas/SharedPluginNodeBody';
import { bindCanvasMagneticHandles } from '@/components/canvas/canvasMagneticInteraction';
import { markCanvasNodesEntering } from '@/components/canvas/canvasNodeAttention';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { FileInput } from '@/components/ui/file-input';
import {
  AddIcon,
  AudioFileIcon,
  BackIcon,
  BlankIcon,
  CloseIcon,
  CompareIcon,
  CopyIcon,
  DeleteIcon,
  DotGridIcon,
  DownloadIcon,
  ExpandIcon,
  FitScreenIcon,
  GridIcon,
  HelpIcon,
  HideIcon,
  ImageFileIcon,
  InfoIcon,
  LayersIcon,
  LoadingIcon,
  MinimapIcon,
  MinusIcon,
  MoreIcon,
  MusicFileIcon,
  RedoIcon,
  SearchIcon,
  SelectIcon,
  SettingsIcon,
  ShowIcon,
  TextIcon,
  TidyGridIcon,
  UndoIcon,
  UploadIcon,
  VideoFileIcon,
} from '@/components/ui/icons';
import { RailHover } from '@/components/ui/rail-hover';
import { useRetained, useRetainedSession } from '@/components/ui/retained';
import { SwapIcon } from '@/components/ui/swap-icon';
import { Toggle } from '@/components/ui/toggle';
import { Hint } from '@/components/ui/tooltip';
import { resultStackOwners } from '@/lib/canvasResultStacks';
import { errorText } from '@/lib/errorText';
import { MOTION_DURATION, MOTION_EASE, motionAvailable, prefersReducedMotion, shakeOnError, type AnimationPlaybackControls } from '@/lib/motion';
import { notify } from '@/lib/notify';
import { cn } from '@/lib/utils';
import { loadHostPlugin } from '@/plugin-host/hostPlugins';
import { enabledPlugins, usePlugins } from '@/plugin-host/registry';
import type {
  CanvasContentNode,
  CanvasContentVersion,
  CanvasDocument,
  CanvasMediaOperation,
  CanvasNode,
  CanvasPluginNode,
  CanvasPoint,
  JsonValue,
} from '@/schema/canvas';
import { COLLAB_PROTOCOL_VERSION, type CollabDocument } from '@/schema/collab';
import type { PluginNodeContribution, PluginPackageLock } from '@/schema/plugins';
import {
  canCreateCanvasInputConnection,
  canvasNodeRenderedSize,
  isCanvasCompareSlot,
  placeCanvasNodeWithoutOverlap,
} from '../canvasEditorModel';
import {
  CANVAS_CHROME_BUTTON_CLASS,
  CANVAS_DELETE_KEYS,
  CANVAS_MAX_ZOOM,
  CANVAS_MIN_ZOOM,
  CANVAS_MOD_KEY,
  CANVAS_MOUSE_PAN_BUTTONS,
  CANVAS_MULTI_SELECT_KEYS,
  CANVAS_NODE_CLIPBOARD_TYPE,
  CANVAS_PRO_OPTIONS,
  CANVAS_REDO_KEYS,
  CANVAS_UNDO_KEYS,
  CANVAS_WHEEL_ZOOMS,
  CanvasChromeFade,
  CanvasCreateMenuItems,
  CanvasShortcutList,
  CanvasZoomCssVars,
  CanvasZoomDock,
  MenuShortcut,
  backgroundVariant,
  canvasFitViewport,
} from './CanvasEditorChrome';
import { RoomPresence, RoomPresenceOverlay, focusPointForMember } from './RoomPresence';
import { SharedImageEdit } from './SharedNodeTools';
import { arrangeCanvasBoxes, canvasArrangeAvailable, type CanvasArrangeCommand } from './canvasArrange';
import type { CanvasCommand } from './canvasCommandSearch';
import {
  CANVAS_LOCKED_NOTICE,
  canvasImmovableIds,
  canvasLockedDeletionSuffix,
  canvasLockOrigins,
  canvasNodeLockView,
  partitionCanvasLockedDeletion,
} from './canvasLock';
import { canvasSnapFollowerIds, createCanvasSnapController } from './canvasSnapGuides';
import type { remoteCanvasTransport } from './canvasTransport';
import { canvasViewportMove } from './canvasViewportMove';
import { cloneSharedSelection, dragPositions, groupSharedNodes, newSharedNode, type SharedNodeKind } from './sharedGraph';
import { useCollabRoom, type BatchSubOp, type RoomMember } from './useCollabRoom';
import { useSharedNodeContext } from './useSharedNodeContext';

type Transport = ReturnType<typeof remoteCanvasTransport>;

interface GuestDisplayPrefs {
  background?: CanvasDocument['settings']['background'];
  show_minimap?: boolean;
  show_image_info?: boolean;
}

interface GuestCreateMenu {
  screen: XYPosition;
  flow: CanvasPoint;
  sourceId: string;
  sourceHandle: 'source' | 'target';
}

interface GuestContextMenu {
  x: number;
  y: number;
  flow: CanvasPoint;
  nodeId: string | null;
}

interface GuestClipboard {
  sourceProjectId: string;
  nodes: CanvasNode[];
  connections: CanvasDocument['connections'];
}

const GUEST_DISPLAY_PREFS_KEY = 'cobrush:shared-canvas-display-prefs';

function readGuestDisplayPrefs(): GuestDisplayPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(GUEST_DISPLAY_PREFS_KEY) ?? '{}');
    return raw && typeof raw === 'object' ? raw as GuestDisplayPrefs : {};
  } catch {
    return {};
  }
}

function saveGuestDisplayPrefs(prefs: GuestDisplayPrefs) {
  try {
    localStorage.setItem(GUEST_DISPLAY_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // 隐私模式或存储受限时静默忽略
  }
}

function nodeVersion(node: CanvasNode, document: CanvasDocument) {
  let id: string | null = null;
  if ('current_version_id' in node.data) id = node.data.current_version_id;
  else if (node.type === 'image_edit') id = node.data.source_version_id;
  else if (node.type === 'layer_stack') id = node.data.base_version_id || node.data.source_version_id;
  return id ? document.content_versions[id] : undefined;
}

function replacementAccept(kind: CanvasContentNode['type']) {
  if (kind === 'image') return '.png,.jpg,.jpeg,.webp';
  if (kind === 'video') return '.mp4,.webm,.mov';
  return '.mp3,.wav,.m4a,.aac';
}

function isShortcutBlockedTarget(target: EventTarget | null) {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return Boolean(target.closest(
    'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role=dialog],[role=alertdialog],[role=menu],[role=listbox]',
  ));
}

export function SharedCanvasView({ transport, projectId, onBack, zoomDock }: {
  transport: Transport; projectId: string; onBack: () => void; zoomDock?: ReactNode;
}) {
  const { peerKey } = transport;
  const plugins = enabledPlugins(usePlugins()).filter(plugin => plugin.runtime === 'host');
  const [room, setRoom] = useState<CollabDocument | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [challenge, setChallenge] = useState<{name: string; needsName: boolean; needsCode: boolean} | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [compareViewId, setCompareViewId] = useState<string | null>(null);
  const [layerPreviewId, setLayerPreviewId] = useState<string | null>(null);
  const [maskTool, setMaskTool] = useState<{ mode: 'inpaint' | 'outpaint'; nodeId: string; versionId: string } | null>(null);
  const [mediaOperation, setMediaOperation] = useState<{ nodeId: string; versionId: string; tool: CanvasMediaTool } | null>(null);
  const [mediaOpBusy, setMediaOpBusy] = useState(false);
  const [mediaOpError, setMediaOpError] = useState<string | null>(null);
  const [mediaReplaceTarget, setMediaReplaceTarget] = useState<{ nodeId: string; kind: CanvasContentNode['type'] } | null>(null);
  const [mediaReplaceBusy, setMediaReplaceBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [mediaReplaceError, setMediaReplaceError] = useState<{ nodeId: string; message: string } | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<GuestContextMenu | null>(null);
  const [createMenu, setCreateMenu] = useState<GuestCreateMenu | null>(null);
  const [displayPrefs, setDisplayPrefs] = useState<GuestDisplayPrefs>(readGuestDisplayPrefs);
  const clipboardRef = useRef<GuestClipboard | null>(null);

  const liveRoom = useCollabRoom(room ? transport.wsPath(projectId) : null);
  const connected = useRef(false);
  connected.current = liveRoom.connected;
  const editable = Boolean(room && liveRoom.connected && liveRoom.mode === 'edit');
  // 编辑入口跟着房主授权走，断线只把它们禁用：抖一下网不让整排按钮消失又弹回。
  const canEdit = Boolean(room && liveRoom.mode === 'edit');
  const offline = !liveRoom.connected;
  const [uploading, setUploading] = useState(0);
  const [connecting, setConnecting] = useState(false);
  const [dragging, setDragging] = useState<Record<string, CanvasPoint>>({});
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null);
  /** xyflow 量到的节点尺寸：受控节点每次换新对象都要带上，否则节点会被当成未测量而隐藏。 */
  const measured = useRef(new Map<string, {width: number; height: number}>());
  const [resizing, setResizing] = useState<Record<string, {position: CanvasPoint; size: {width: number; height: number}}>>({});
  const uploadRef = useRef<HTMLInputElement>(null);
  const replaceMediaRef = useRef<HTMLInputElement>(null);
  const uploadButtonRef = useRef<HTMLButtonElement>(null);
  const canvasMenuTriggerRef = useRef<HTMLButtonElement>(null);
  const addTriggerRef = useRef<HTMLButtonElement>(null);
  const region = useRef<HTMLElement>(null);
  const { screenToFlowPosition, flowToScreenPosition, setCenter, setViewport, zoomIn, zoomOut, zoomTo, getZoom, getNodes, getNodesBounds } = useReactFlow();
  const flowStore = useStoreApi();
  const snapController = useMemo(() => createCanvasSnapController(), []);
  const { updatePresence, submit, members, clientId } = liveRoom;
  const dragRevision = useRef<number>();
  const connectStartRef = useRef<{ nodeId: string; handle: 'source' | 'target' } | null>(null);

  const updateDisplayPrefs = useCallback((patch: GuestDisplayPrefs) => {
    setDisplayPrefs(current => {
      const next = { ...current, ...patch };
      saveGuestDisplayPrefs(next);
      return next;
    });
  }, []);

  const singleSelectedId = selectedIds.length === 1 ? selectedIds[0] : null;
  useEffect(() => {
    const el = region.current;
    if (!el) return;
    return bindCanvasMagneticHandles(el, singleSelectedId);
  }, [room, singleSelectedId]);

  useEffect(() => { updatePresence({ selected_node_ids: selectedIds }); }, [selectedIds, updatePresence]);

  useEffect(() => {
    let live = true;
    let timer: number;
    async function authorize(acceptCached: boolean) {
      const [profile, cards] = await Promise.all([fetchProfile(), listCollabPeers()]);
      if (!live) return false;
      const card = cards.find(item => item.peer_key === peerKey && item.project_id === projectId);
      if (!card) throw new Error('房主已离线');
      if (card.protocol_version !== COLLAB_PROTOCOL_VERSION) throw new Error('对方版本不兼容，请更新');
      if (acceptCached && card.authenticated) return true;
      const needsName = !profile.display_name?.trim();
      if (needsName || card.requires_passcode) {
        setChallenge({name: card.name, needsName, needsCode: card.requires_passcode});
        return false;
      }
      await authenticateCollab(peerKey, projectId);
      return live;
    }
    async function read(first = false) {
      if (!first && connected.current) {
        timer = window.setTimeout(() => void read(), 5000);
        return;
      }
      try {
        if (first && !(await authorize(true))) return;
        const result = await transport.read(projectId);
        if (!live) return;
        if (result.protocol_version !== COLLAB_PROTOCOL_VERSION) throw new Error('对方版本不兼容，请更新');
        setRoom(result);
        setChallenge(null);
        setError('');
      } catch (reason) {
        if (!live) return;
        if (reason instanceof ApiError && reason.status === 403) {
          setRoom(null);
          setDetailId(null);
          try {
            if (!(await authorize(false))) return;
          } catch (authError) { if (live) setError(errorText(authError)); }
        } else {
          if (reason instanceof ApiError && reason.status === 404) {
            setRoom(null);
            setDetailId(null);
          }
          setError(errorText(reason));
        }
      }
      if (live) timer = window.setTimeout(() => void read(), 5000);
    }
    void read(attempt === 0);
    return () => { live = false; window.clearTimeout(timer); };
  }, [transport, peerKey, projectId, attempt]);

  const doc = room ? liveRoom.document ?? room.document : undefined;
  const docRef = useRef(doc);
  docRef.current = doc;

  // 访客本地视图设置（背景 / 小地图 / 图片信息）默认继承画布设置，允许访客按个人偏好切换而不改房主文件。
  const effectiveBackground = displayPrefs.background ?? doc?.settings.background ?? 'none';
  const showMinimap = displayPrefs.show_minimap ?? doc?.settings.show_minimap ?? true;
  const showImageInfo = displayPrefs.show_image_info ?? doc?.settings.show_image_info ?? true;
  const bgVariant = backgroundVariant(effectiveBackground);

  // 首帧快照之后才出现的节点点名进场；节点卡片挂载时播。
  const knownNodeIds = useRef<Set<string> | null>(null);
  if (doc) {
    const ids = doc.nodes.map(node => node.id);
    const known = knownNodeIds.current;
    if (known) {
      const fresh = ids.filter(id => !known.has(id));
      if (fresh.length) markCanvasNodesEntering(fresh);
    }
    if (!known || ids.length !== known.size || ids.some(id => !known.has(id))) knownNodeIds.current = new Set(ids);
  }

  const [expandedStacks, setExpandedStacks] = useState<Set<string>>(() => new Set());
  const owners = useMemo(() => resultStackOwners(doc?.nodes ?? []), [doc?.nodes]);
  const collapsedMembers = useMemo(() => new Map(
    [...owners].filter(([, cover]) => !expandedStacks.has(cover)),
  ), [owners, expandedStacks]);

  const stackDoc = useRef(doc);
  stackDoc.current = doc;
  const stackOwners = useRef(owners);
  stackOwners.current = owners;
  const expandedStacksRef = useRef(expandedStacks);
  expandedStacksRef.current = expandedStacks;
  const stackEntrances = useRef(new Map<string, CanvasStackMemberMotion>());
  const stackCollapses = useRef(new Map<string, {controls: AnimationPlaybackControls[]; shells: Element[]}>());
  const consumeStackEntrance = useCallback((memberId: string) => {
    const entrance = stackEntrances.current.get(memberId) ?? null;
    stackEntrances.current.delete(memberId);
    return entrance;
  }, []);
  const toggleStack = useCallback((id: string) => {
    const nodes = stackDoc.current?.nodes ?? [];
    const cover = nodes.find(node => node.id === id);
    const setExpanded = (open: boolean) => setExpandedStacks(current => {
      const next = new Set(current);
      if (open) next.add(id);
      else next.delete(id);
      return next;
    });
    const collapsing = stackCollapses.current.get(id);
    if (collapsing) {
      stackCollapses.current.delete(id);
      playStackMemberReturn(collapsing.shells);
      return;
    }
    const motions = cover ? nodes
      .filter(node => stackOwners.current.get(node.id) === id)
      .sort((a, b) => Math.hypot(a.position.x - cover.position.x, a.position.y - cover.position.y)
        - Math.hypot(b.position.x - cover.position.x, b.position.y - cover.position.y))
      .map((member, index) => ({memberId: member.id, motion: canvasStackMemberMotion(cover.position, member.position, index)})) : [];
    if (!expandedStacksRef.current.has(id)) {
      for (const {memberId, motion} of motions) stackEntrances.current.set(memberId, motion);
      window.setTimeout(() => stackEntrances.current.clear(), MOTION_DURATION.slow * 1000);
      setExpanded(true);
      return;
    }
    const members = motions.flatMap(({memberId, motion}) => {
      const shell = region.current?.querySelector(`.react-flow__node[data-id="${CSS.escape(memberId)}"] .canvas-node-shell`);
      return shell ? [{shell, motion}] : [];
    });
    const shells = members.map(member => member.shell);
    const controls = playStackMemberExit(shells, members.map(member => member.motion));
    if (!controls) {
      setExpanded(false);
      return;
    }
    stackCollapses.current.set(id, {controls, shells});
    void Promise.all(controls.map(control => control.finished)).then(() => {
      if (stackCollapses.current.get(id)?.controls !== controls) return;
      stackCollapses.current.delete(id);
      setExpanded(false);
      window.requestAnimationFrame(() => clearStackMemberMotion(shells));
    });
  }, []);

  useEffect(() => {
    setSelectedIds(previous => previous.some(id => collapsedMembers.has(id))
      ? previous.filter(id => !collapsedMembers.has(id)) : previous);
  }, [collapsedMembers]);

  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const editDoc = useRetained(doc);

  // 在场动作：标注或局部编辑/扩图开启时上报实时语义动作
  const commitAnnotation = useCallback((updater: (current: CanvasDocument) => CanvasDocument) => {
    const current = docRef.current;
    if (!current || !editable) return;
    const next = updater(current);
    for (const nextNode of next.nodes) {
      if (nextNode.type !== 'image') continue;
      const before = current.nodes.find(item => item.id === nextNode.id);
      if (before?.type === 'image' && JSON.stringify(before.data.annotation) !== JSON.stringify(nextNode.data.annotation)) {
        submit({
          kind: 'annotation_update',
          node_id: nextNode.id,
          patch: { data: { annotation: nextNode.data.annotation } },
        });
      }
    }
  }, [editable, submit]);

  const annotationController = useCanvasAnnotation(
    doc ?? null,
    selectedIdSet,
    commitAnnotation,
    liveRoom.undo,
    liveRoom.redo,
    liveRoom.canUndo,
    liveRoom.canRedo,
  );

  useEffect(() => {
    if (maskTool) {
      updatePresence({ activity: { kind: maskTool.mode === 'outpaint' ? 'outpainting' : 'inpainting', node_id: maskTool.nodeId } });
      return;
    }
    if (annotationController.nodeId) {
      updatePresence({ activity: { kind: 'annotating', node_id: annotationController.nodeId } });
      return;
    }
    updatePresence({ activity: null });
  }, [maskTool, annotationController.nodeId, updatePresence]);

  const undoTop = useRef(liveRoom.undoTop);
  undoTop.current = liveRoom.undoTop;
  const undoRef = useRef(liveRoom.undo);
  undoRef.current = liveRoom.undo;
  const deleteToast = useRef<{id: string | number; opId: string} | null>(null);
  useEffect(() => {
    const toast = deleteToast.current;
    if (toast && liveRoom.undoTop !== toast.opId) { notify.dismiss(toast.id); deleteToast.current = null; }
  }, [liveRoom.undoTop]);

  // 房主锁定的节点访客只读：不能拖、不能删，访客也改不了锁。
  const directLocked = liveRoom.lockedNodeIds ?? (room as (CollabDocument & { locked_node_ids?: string[] }) | null)?.locked_node_ids;
  const lockOrigins = useMemo(() => canvasLockOrigins(doc?.nodes ?? [], directLocked ?? []), [doc?.nodes, directLocked]);
  const lockedIds = useMemo<ReadonlySet<string>>(() => new Set(lockOrigins.keys()), [lockOrigins]);
  const immovableIds = useMemo(() => canvasImmovableIds(doc?.nodes ?? [], lockedIds), [doc?.nodes, lockedIds]);

  const selectOne = useCallback((id: string) => { setSelectedIds([id]); setSelectedEdge(null); }, []);
  const openDetails = useCallback((id: string) => { setSelectedIds(previous => previous.includes(id) ? previous : [id]); setDetailId(id); }, []);
  const guestMediaUrl = useCallback((versionId: string, displayWidth?: number) => transport.mediaUrl(projectId, versionId, displayWidth), [transport, projectId]);
  const guestDownloadUrl = useCallback((versionId: string) => transport.downloadUrl(projectId, versionId), [transport, projectId]);

  const resize = useCallback((id: string, layout: {position: CanvasPoint; size: {width: number; height: number}} | null) => setResizing(current => {
    if (layout) return {...current, [id]: layout};
    const next = {...current};
    delete next[id];
    return next;
  }), []);

  const reveal = useCallback((node: CanvasNode) => {
    const current = docRef.current;
    if (!current || !region.current) return;
    const size = canvasNodeRenderedSize(node, current.content_versions);
    const box = region.current.getBoundingClientRect();
    const start = flowToScreenPosition(node.position);
    const end = flowToScreenPosition({x: node.position.x + size.width, y: node.position.y + size.height});
    if (start.x >= box.left && start.y >= box.top && end.x <= box.right && end.y <= box.bottom) return;
    void setCenter(node.position.x + size.width / 2, node.position.y + size.height / 2,
      {zoom: getZoom(), ...canvasViewportMove('travel')});
  }, [flowToScreenPosition, setCenter, getZoom]);

  const removeWithUndo = useCallback((op: Parameters<typeof liveRoom.submitAndWait>[0], message: string) => {
    liveRoom.submitAndWait(op).then(({opId}) => {
      if (deleteToast.current) notify.dismiss(deleteToast.current.id);
      const id = notify.undo(message, () => { if (undoTop.current === opId) undoRef.current(); });
      deleteToast.current = {id, opId};
    }, reason => notify.error(errorText(reason)));
  }, [liveRoom]);

  const deleteNodeIds = useCallback((ids: ReadonlySet<string>) => {
    const current = docRef.current;
    if (!current || !editable || ids.size === 0) return;
    const requested = [...ids];
    const { deletable: removable, lockedCount } = partitionCanvasLockedDeletion(requested, lockedIds);
    const removableIds = [...removable];
    if (!removableIds.length) {
      notify.info(CANVAS_LOCKED_NOTICE);
      return;
    }
    const owned = removableIds.filter(id => current.nodes.find(node => node.id === id)?.created_by_client === liveRoom.clientId);
    if (!owned.length) {
      notify.info('仅房主可删除他人创建的节点');
      return;
    }
    const skippedForeign = removableIds.length - owned.length;
    const suffix = [
      canvasLockedDeletionSuffix(lockedCount),
      skippedForeign > 0 ? `已跳过 ${skippedForeign} 个他人创建的节点` : '',
    ].filter(Boolean).join('，');
    removeWithUndo(
      { kind: 'node_delete', node_ids: owned },
      `${owned.length === 1 ? '已删除节点' : `已删除 ${owned.length} 个节点`}${suffix ? `，${suffix}` : ''}`,
    );
    const deletedSet = new Set(owned);
    setSelectedIds(prev => prev.filter(id => !deletedSet.has(id)));
  }, [editable, lockedIds, liveRoom.clientId, removeWithUndo]);

  const removeSelection = useCallback(() => {
    if (selectedEdge) {
      removeWithUndo({ kind: 'connection_delete', connection_id: selectedEdge }, '已删除连线');
      setSelectedEdge(null);
      return;
    }
    if (selectedIds.length) deleteNodeIds(new Set(selectedIds));
  }, [selectedEdge, selectedIds, removeWithUndo, deleteNodeIds]);

  const handleOpenMaskEdit = useCallback((node: CanvasContentNode, mode: 'inpaint' | 'outpaint' = 'inpaint') => {
    if (!editable || node.type !== 'image' || !node.data.current_version_id) return;
    setMaskTool({ mode, nodeId: node.id, versionId: node.data.current_version_id });
  }, [editable]);

  const handleOpenImageEdit = useCallback((nodeId: string) => {
    const current = docRef.current;
    if (!editable || !current) return;
    const target = current.nodes.find(item => item.id === nodeId);
    if (target?.type !== 'image_edit') return;
    setMaskTool({ mode: target.data.options.mode, nodeId: target.id, versionId: target.data.source_version_id });
  }, [editable]);

  const handleReplaceMediaTrigger = useCallback((node: CanvasContentNode) => {
    if (!editable) return;
    setMediaReplaceTarget({ nodeId: node.id, kind: node.type });
    requestAnimationFrame(() => replaceMediaRef.current?.click());
  }, [editable]);

  const handleReplaceMediaFile = useCallback(async (nodeId: string, file: File) => {
    if (!editable) return;
    setMediaReplaceError(null);
    setMediaReplaceBusy(prev => new Set(prev).add(nodeId));
    try {
      const result = await transport.replaceMedia(projectId, nodeId, file);
      liveRoom.recordCommand(result);
    } catch (reason) {
      const message = errorText(reason);
      setMediaReplaceError({ nodeId, message });
      notify.error(message);
    } finally {
      setMediaReplaceBusy(prev => {
        const next = new Set(prev);
        next.delete(nodeId);
        return next;
      });
    }
  }, [editable, transport, projectId, liveRoom]);

  const runMediaOp = useCallback(async (sourceNodeId: string, operation: CanvasMediaOperation) => {
    const current = docRef.current;
    if (!editable || !current) return false;
    setMediaOpBusy(true);
    setMediaOpError(null);
    try {
      const result = await transport.runMediaOperation(projectId, sourceNodeId, operation, current.revision);
      liveRoom.recordCommand(result);
      const created = result.node_ids?.length ? result.node_ids : result.node_id ? [result.node_id] : [];
      if (created.length) setSelectedIds(created);
      return true;
    } catch (reason) {
      const message = errorText(reason);
      setMediaOpError(message);
      notify.error(message);
      return false;
    } finally {
      setMediaOpBusy(false);
    }
  }, [editable, transport, projectId, liveRoom]);

  const handleOpenMediaOperation = useCallback((node: CanvasContentNode, tool: CanvasMediaTool) => {
    if (!editable || node.type !== 'image' || !node.data.current_version_id) return;
    setMediaOpError(null);
    setMediaOperation({ nodeId: node.id, versionId: node.data.current_version_id, tool });
  }, [editable]);

  const handleSplitImage = useCallback((node: CanvasContentNode, operation: Extract<CanvasMediaOperation, { kind: 'split' }>) => {
    void runMediaOp(node.id, operation);
  }, [runMediaOp]);

  const handleRemoveBackground = useCallback((node: CanvasContentNode) => {
    void runMediaOp(node.id, { kind: 'remove_background' });
  }, [runMediaOp]);

  const handleCreateImageFromSource = useCallback((sourceId: string) => {
    const current = docRef.current;
    if (!editable || !current) return;
    const source = current.nodes.find(item => item.id === sourceId);
    if (!source) return;
    const sourceSize = canvasNodeRenderedSize(source, current.content_versions);
    const created = newSharedNode('image', current, {
      x: source.position.x + sourceSize.width + 200,
      y: source.position.y + sourceSize.height / 2,
    });
    const ok = submit({
      kind: 'batch',
      ops: [
        { kind: 'node_add', node: created },
        {
          kind: 'connection_add',
          connection: {
            id: `edge-${crypto.randomUUID()}`,
            role: 'input',
            source_node_id: source.id,
            target_node_id: created.id,
            slot: null,
          },
        },
      ],
    });
    if (ok) {
      setSelectedIds([created.id]);
      setSelectedEdge(null);
      reveal(created);
    }
  }, [editable, submit, reveal]);

  const handleCreateLayerDecomposition = useCallback((source: Extract<CanvasContentNode, { type: 'image' }>) => {
    const current = docRef.current;
    if (!editable || !current || !source.data.current_version_id) return;
    const size = canvasNodeRenderedSize(source, current.content_versions);
    const position = placeCanvasNodeWithoutOverlap(
      { x: source.position.x + size.width + 40, y: source.position.y },
      current.nodes,
      size,
    );
    const stackNode: CanvasNode = {
      id: `layers-${crypto.randomUUID()}`,
      type: 'layer_stack',
      title: `${source.title} · 图层拆分`,
      size,
      position,
      z_index: source.z_index,
      data: {
        source_version_id: source.data.current_version_id,
        alias: null,
        model: null,
        prompt: '',
        resolution: 'auto',
        base_version_id: null,
        base_visible: true,
        base_z_index: 0,
        layers: [],
        active_run_id: null,
        error: null,
      },
    };
    const ok = submit({
      kind: 'batch',
      ops: [
        { kind: 'node_add', node: stackNode },
        {
          kind: 'connection_add',
          connection: {
            id: `edge-${crypto.randomUUID()}`,
            role: 'input',
            source_node_id: source.id,
            target_node_id: stackNode.id,
            slot: null,
          },
        },
      ],
    });
    if (ok) {
      setSelectedIds([stackNode.id]);
      reveal(stackNode);
    }
  }, [editable, submit, reveal]);

  const handleSwapCompareInputs = useCallback((nodeId: string) => {
    const current = docRef.current;
    if (!editable || !current) return;
    const beforeEdge = current.connections.find(edge => edge.role === 'input' && edge.target_node_id === nodeId && edge.slot === 'before');
    const afterEdge = current.connections.find(edge => edge.role === 'input' && edge.target_node_id === nodeId && edge.slot === 'after');
    if (!beforeEdge && !afterEdge) return;
    const ops: BatchSubOp[] = [];
    if (beforeEdge) ops.push({ kind: 'connection_delete', connection_id: beforeEdge.id });
    if (afterEdge) ops.push({ kind: 'connection_delete', connection_id: afterEdge.id });
    if (beforeEdge && beforeEdge.role === 'input') {
      ops.push({
        kind: 'connection_add',
        connection: { ...beforeEdge, role: 'input', id: `edge-${crypto.randomUUID()}`, slot: 'after' },
      });
    }
    if (afterEdge && afterEdge.role === 'input') {
      ops.push({
        kind: 'connection_add',
        connection: { ...afterEdge, role: 'input', id: `edge-${crypto.randomUUID()}`, slot: 'before' },
      });
    }
    submit({ kind: 'batch', ops });
  }, [editable, submit]);

  const renderPluginNode = useCallback((pluginNode: CanvasPluginNode) => {
    const current = docRef.current;
    if (!current) return null;
    return (
      <div className="size-full" onDoubleClick={event => { if (editable) event.stopPropagation(); }}>
        <SharedPluginNodeBody
          node={pluginNode}
          document={current}
          projectId={projectId}
          mediaUrl={id => transport.mediaUrl(projectId, id, 400)}
          editable={editable}
          onPayloadChange={(payload: JsonValue, basePayload: JsonValue) => {
            submit({ kind: 'plugin_payload_update', node_id: pluginNode.id, base_payload: basePayload, patch: { data: { payload } } });
          }}
        />
      </div>
    );
  }, [editable, projectId, transport, submit]);

  const guest = useSharedNodeContext({
    doc,
    room: liveRoom,
    peerKey,
    projectId,
    owner: room?.owner_display_name || '房主',
    editable,
    mediaUrl: guestMediaUrl,
    downloadUrl: guestDownloadUrl,
    surfaceRef: region,
    selectNode: selectOne,
    showDetails: openDetails,
    resultStackOwnerById: owners,
    expandedResultStackIds: expandedStacks,
    toggleResultStack: toggleStack,
    consumeResultStackEntrance: consumeStackEntrance,
    multiSelectionActive: selectedIds.length > 1,
    showImageInfo,
    annotationController: editable ? annotationController : undefined,
    mediaReplaceBusyNodeIds: mediaReplaceBusy,
    mediaReplaceError,
    onResize: resize,
    onReplaceMedia: handleReplaceMediaTrigger,
    onOpenMediaOperation: handleOpenMediaOperation,
    onSplitImage: handleSplitImage,
    onRemoveBackground: handleRemoveBackground,
    onOpenMaskEdit: handleOpenMaskEdit,
    onOpenImageEdit: handleOpenImageEdit,
    onCreateImageFromSource: handleCreateImageFromSource,
    onCreateLayerDecomposition: handleCreateLayerDecomposition,
    onPreviewLayerStack: setLayerPreviewId,
    onOpenCompare: setCompareViewId,
    onSwapCompareInputs: handleSwapCompareInputs,
    onDeleteNodes: deleteNodeIds,
    renderPluginNode,
  });

  const { viewNode, dismissPanel } = guest;
  useEffect(() => { dismissPanel(null); }, [selectedIds, dismissPanel]);
  const remoteMembers = useMemo(() => members.filter(member => member.client_id !== clientId), [members, clientId]);

  // 全部节点统一走房主同款 canvasNodeTypes（CanvasNodeCard），视觉、工具条、缩放手柄完全一致。
  const nodeCache = useRef(new Map<string, {key: readonly unknown[]; node: FlowNode}>());
  const nodes = useMemo<FlowNode[]>(() => {
    if (!doc) return [];
    const cache = new Map<string, {key: readonly unknown[]; node: FlowNode}>();
    const result = doc.nodes.map<FlowNode>(node => {
      const remote = dragging[node.id] ? undefined : remoteMembers.find(member => member.positions?.[node.id])?.positions[node.id];
      const position = dragging[node.id] ?? resizing[node.id]?.position ?? remote ?? node.position;
      const key = [
        node, viewNode, position.x, position.y, Boolean(remote), collapsedMembers.has(node.id),
        measured.current.get(node.id), editable, owners.has(node.id), immovableIds.has(node.id),
        resizing[node.id]?.size, selectedIds.includes(node.id), lockOrigins.get(node.id),
      ];
      const cached = nodeCache.current.get(node.id);
      const built: FlowNode = cached && cached.key.length === key.length && cached.key.every((value, index) => Object.is(value, key[index]))
        ? cached.node
        : {
          id: node.id,
          type: 'canvasNode',
          position,
          hidden: collapsedMembers.has(node.id),
          measured: measured.current.get(node.id),
          className: remote ? 'shared-remote-moving' : undefined,
          draggable: editable && !owners.has(node.id) && !immovableIds.has(node.id),
          zIndex: node.type === 'group' ? -1 : node.z_index,
          style: resizing[node.id]?.size ?? canvasNodeRenderedSize(node, doc.content_versions),
          selected: selectedIds.includes(node.id),
          data: {
            domain: viewNode(node),
            lock: canvasNodeLockView(lockOrigins.get(node.id), false)?.view,
          },
        };
      cache.set(node.id, { key, node: built });
      return built;
    });
    nodeCache.current = cache;
    return result;
  }, [doc, selectedIds, dragging, resizing, editable, remoteMembers, owners, immovableIds, lockOrigins, collapsedMembers, viewNode]);

  const edges = useMemo<Edge[]>(() => doc?.connections.flatMap(edge => {
    const source = collapsedMembers.get(edge.source_node_id) ?? edge.source_node_id;
    const target = collapsedMembers.get(edge.target_node_id) ?? edge.target_node_id;
    if (source === target) return [];
    return [{
      id: edge.id,
      type: 'canvasConnection',
      source,
      target,
      selected: edge.id === selectedEdge,
      deletable: editable,
      data: { annotated: edge.role === 'input' && Boolean(edge.annotated) },
      targetHandle: edge.role === 'input' && isCanvasCompareSlot(edge.slot) ? edge.slot : undefined,
    }];
  }) ?? [], [doc, selectedEdge, collapsedMembers, editable]);

  const shownDetailId = useRetained(detailId);
  const detailNode = doc?.nodes.find(node => node.id === shownDetailId);
  const detail = doc && detailNode && nodeVersion(detailNode, doc);

  const center = useCallback(() => {
    const box = region.current?.getBoundingClientRect();
    if (!box) return { x: 0, y: 0 };
    return screenToFlowPosition({ x: box.left + box.width / 2, y: box.top + box.height / 2 });
  }, [screenToFlowPosition]);

  const addNode = useCallback((node: CanvasNode, connectFrom?: GuestCreateMenu | null) => {
    const versions: CanvasContentVersion[] = [];
    let targetNode = node;
    if (targetNode.type === 'text' && !targetNode.data.current_version_id) {
      const id = 'version-' + crypto.randomUUID();
      versions.push({
        kind: 'text',
        version_id: id,
        text: '',
        origin: { kind: 'user_edit' },
        created_at: new Date().toISOString(),
        sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      });
      targetNode = { ...targetNode, data: { ...targetNode.data, current_version_id: id } };
    }
    const addOp: BatchSubOp = { kind: 'node_add', node: targetNode, text_versions: versions };
    let ok = false;
    if (connectFrom) {
      const sourceId = connectFrom.sourceHandle === 'target' ? targetNode.id : connectFrom.sourceId;
      const targetId = connectFrom.sourceHandle === 'target' ? connectFrom.sourceId : targetNode.id;
      ok = submit({
        kind: 'batch',
        ops: [
          addOp,
          {
            kind: 'connection_add',
            connection: {
              id: `edge-${crypto.randomUUID()}`,
              role: 'input',
              source_node_id: sourceId,
              target_node_id: targetId,
              slot: targetNode.type === 'compare' && connectFrom.sourceHandle === 'source' ? 'before' : null,
            },
          },
        ],
      });
    } else {
      ok = submit(addOp);
    }
    if (!ok) return;
    setSelectedIds([targetNode.id]);
    setSelectedEdge(null);
    setAddOpen(false);
    setCreateMenu(null);
    reveal(targetNode);
  }, [submit, reveal]);

  const addTypedNode = useCallback((
    kind: SharedNodeKind,
    options?: { audioTask?: 'speech' | 'music'; at?: CanvasPoint; connectFrom?: GuestCreateMenu | null },
  ) => {
    const current = docRef.current;
    if (!current || !editable) return;
    const anchor = options?.connectFrom?.flow ?? options?.at ?? center();
    addNode(newSharedNode(kind, current, anchor, { audioTask: options?.audioTask }), options?.connectFrom);
  }, [editable, center, addNode]);

  const addPlugin = useCallback(async (plugin: PluginPackageLock, contribution: PluginNodeContribution) => {
    const current = docRef.current;
    if (!current || !editable) return;
    const module = await loadHostPlugin(plugin.id);
    const type = module?.nodeTypes[contribution.type];
    if (!type?.SharedBody) return;
    addNode(type.create({
      id: 'plugin-' + crypto.randomUUID(),
      title: contribution.title,
      type: 'plugin',
      z_index: 0,
      size: contribution.default_size,
      position: placeCanvasNodeWithoutOverlap(center(), current.nodes, contribution.default_size),
      data: {
        plugin_id: plugin.id,
        node_type: contribution.type,
        plugin_version: plugin.version,
        package_digest: plugin.digest,
        data_schema_version: contribution.payload_schema_version,
        payload: {},
        generation_draft: null,
      },
    }));
  }, [editable, center, addNode]);

  const addGroup = useCallback(() => {
    const current = docRef.current;
    if (!current || !editable) return;
    try {
      addNode(groupSharedNodes(current, selectedIds));
    } catch (reason) {
      notify.info(errorText(reason));
    }
  }, [editable, selectedIds, addNode]);

  const arrangeSelection = useCallback((command: CanvasArrangeCommand) => {
    const current = docRef.current;
    if (!current || !editable) return;
    const candidates = current.nodes.filter(node => selectedIdSet.has(node.id) && !immovableIds.has(node.id) && !owners.has(node.id));
    if (!canvasArrangeAvailable(command, candidates.length)) return;
    const boxes = candidates.map(node => {
      const size = canvasNodeRenderedSize(node, current.content_versions);
      return { id: node.id, x: node.position.x, y: node.position.y, width: size.width, height: size.height };
    });
    const moved = arrangeCanvasBoxes(boxes, command);
    if (!moved.size) return;
    const positions = dragPositions(current, [...moved.entries()].map(([id, position]) => ({ id, position })), immovableIds);
    if (Object.keys(positions).length) submit({ kind: 'node_move_batch', positions });
  }, [editable, selectedIdSet, immovableIds, owners, submit]);

  const toggleSelectionHidden = useCallback(() => {
    const current = docRef.current;
    if (!current || !editable) return;
    const targets = current.nodes.filter(node => selectedIdSet.has(node.id) && node.type !== 'group');
    if (!targets.length) return;
    const allHidden = targets.every(node => Boolean(node.hidden));
    const ops: BatchSubOp[] = targets.map(node => ({ kind: 'node_update', node_id: node.id, patch: { hidden: !allHidden } }));
    submit(ops.length === 1 ? ops[0] : { kind: 'batch', ops });
  }, [editable, selectedIdSet, submit]);

  const adjustZIndex = useCallback((direction: 'front' | 'back') => {
    const current = docRef.current;
    if (!current || !editable || !selectedIds.length) return;
    const nonGroups = current.nodes.filter(node => node.type !== 'group');
    const extreme = direction === 'front'
      ? nonGroups.reduce((best, node) => Math.max(best, node.z_index), 0)
      : nonGroups.reduce((best, node) => Math.min(best, node.z_index), 0);
    const ops: BatchSubOp[] = selectedIds
      .filter(id => current.nodes.find(node => node.id === id)?.type !== 'group')
      .map((id, index) => ({
        kind: 'node_update',
        node_id: id,
        patch: { z_index: direction === 'front' ? extreme + index + 1 : extreme - index - 1 },
      }));
    if (ops.length) submit(ops.length === 1 ? ops[0] : { kind: 'batch', ops });
  }, [editable, selectedIds, submit]);

  const duplicateSelection = useCallback((explicitSource?: GuestClipboard, targetAnchor?: CanvasPoint) => {
    const current = docRef.current;
    if (!current || !editable) return;
    const sourceNodes = explicitSource
      ? explicitSource.nodes
      : current.nodes.filter(node => selectedIdSet.has(node.id));
    if (!sourceNodes.length) return;
    const sourceIds = new Set(sourceNodes.map(node => node.id));
    const sourceConnections = explicitSource
      ? explicitSource.connections
      : current.connections.filter(edge => sourceIds.has(edge.source_node_id) && sourceIds.has(edge.target_node_id));
    let offset: CanvasPoint = { x: 40, y: 40 };
    if (targetAnchor) {
      const minX = Math.min(...sourceNodes.map(node => node.position.x));
      const minY = Math.min(...sourceNodes.map(node => node.position.y));
      offset = { x: targetAnchor.x - minX, y: targetAnchor.y - minY };
    }
    const { ops, nodeIds } = cloneSharedSelection(current, sourceNodes, sourceConnections, offset);
    if (!ops.length) return;
    if (submit(ops.length === 1 ? ops[0] : { kind: 'batch', ops })) {
      setSelectedIds(nodeIds);
      setSelectedEdge(null);
    }
  }, [editable, selectedIdSet, submit]);

  const upload = useCallback(async (files: FileList | readonly File[] | null, at: CanvasPoint) => {
    const list = files ? Array.from(files) : [];
    if (!list.length || !editable) return;
    let offset = 0;
    setUploading(count => count + 1);
    try {
      for (const file of list) {
        try {
          const result = await transport.upload(projectId, file, { x: at.x + offset, y: at.y + offset });
          liveRoom.recordCommand(result);
          if (result.node_id) setSelectedIds([result.node_id]);
          offset += 32;
        } catch (reason) {
          notify.error(errorText(reason));
          shakeOnError(uploadButtonRef.current);
        }
      }
    } finally {
      setUploading(count => count - 1);
    }
  }, [editable, transport, projectId, liveRoom]);

  // 视口快捷命令
  const zoomInStep = useCallback(() => { void zoomIn(canvasViewportMove('step')); }, [zoomIn]);
  const zoomOutStep = useCallback(() => { void zoomOut(canvasViewportMove('step')); }, [zoomOut]);
  const zoomToActual = useCallback(() => { void zoomTo(1, canvasViewportMove('step')); }, [zoomTo]);
  const fitAllNodes = useCallback(() => {
    const visible = getNodes().filter(node => !node.hidden);
    if (!visible.length) return;
    void setViewport(canvasFitViewport(getNodesBounds(visible), flowStore.getState()), canvasViewportMove('travel'));
  }, [getNodes, getNodesBounds, flowStore, setViewport]);
  const fitSelectedNodes = useCallback(() => {
    const visible = getNodes().filter(node => !node.hidden && selectedIdSet.has(node.id));
    if (!visible.length) return;
    void setViewport(canvasFitViewport(getNodesBounds(visible), flowStore.getState()), canvasViewportMove('travel'));
  }, [getNodes, selectedIdSet, getNodesBounds, flowStore, setViewport]);

  const jumpToNode = useCallback((nodeId: string) => {
    const current = docRef.current;
    const node = current?.nodes.find(item => item.id === nodeId);
    if (!current || !node) return;
    const coverId = owners.get(nodeId);
    if (coverId && !expandedStacks.has(coverId)) toggleStack(coverId);
    setSelectedIds([nodeId]);
    setSelectedEdge(null);
    const size = canvasNodeRenderedSize(node, current.content_versions);
    void setCenter(node.position.x + size.width / 2, node.position.y + size.height / 2, {
      zoom: Math.max(getZoom(), 0.75),
      ...canvasViewportMove('travel'),
    });
  }, [owners, expandedStacks, toggleStack, setCenter, getZoom]);

  const focusMember = useCallback((member: RoomMember) => {
    const current = docRef.current;
    if (!current) return;
    const point = focusPointForMember(member, current);
    if (point) void setCenter(point.x, point.y, { zoom: getZoom(), ...canvasViewportMove('travel') });
  }, [setCenter, getZoom]);

  // ⌘K 命令面板
  const commandPalette = useCanvasCommandPalette(Boolean(doc && !challenge && !maskTool && !mediaOperation), () => region.current);
  const paletteCommands = useMemo<CanvasCommand[]>(() => [
    { id: 'add-text', label: '添加文本节点', icon: TextIcon, aliases: ['text', 'add'], available: () => editable, run: () => addTypedNode('text') },
    { id: 'add-image', label: '添加图片节点', icon: ImageFileIcon, aliases: ['image', 'add'], available: () => editable, run: () => addTypedNode('image') },
    { id: 'add-video', label: '添加视频节点', icon: VideoFileIcon, aliases: ['video', 'add'], available: () => editable, run: () => addTypedNode('video') },
    { id: 'upload', label: '上传素材', icon: UploadIcon, aliases: ['upload'], available: () => editable, run: () => uploadRef.current?.click() },
    { id: 'add-speech', label: '添加语音节点', icon: AudioFileIcon, aliases: ['speech', 'audio'], available: () => editable, run: () => addTypedNode('audio', { audioTask: 'speech' }) },
    { id: 'add-music', label: '添加音乐节点', icon: MusicFileIcon, aliases: ['music', 'audio'], available: () => editable, run: () => addTypedNode('audio', { audioTask: 'music' }) },
    { id: 'add-compare', label: '添加对比节点', icon: CompareIcon, aliases: ['compare'], available: () => editable, run: () => addTypedNode('compare') },
    { id: 'zoom-in', label: '放大画布', icon: AddIcon, aliases: ['zoom in'], shortcut: `${CANVAS_MOD_KEY} +`, available: () => getZoom() < CANVAS_MAX_ZOOM - 0.0005, run: zoomInStep },
    { id: 'zoom-out', label: '缩小画布', icon: MinusIcon, aliases: ['zoom out'], shortcut: `${CANVAS_MOD_KEY} -`, available: () => getZoom() > CANVAS_MIN_ZOOM + 0.0005, run: zoomOutStep },
    { id: 'zoom-reset', label: '缩放到 100%', icon: FitScreenIcon, aliases: ['zoom', 'reset'], shortcut: '⇧ 0', available: () => Math.abs(getZoom() - 1) >= 0.001, run: zoomToActual },
    { id: 'fit-all', label: '适应全部节点', icon: ExpandIcon, aliases: ['fit'], shortcut: '⇧ 1', available: () => Boolean(docRef.current?.nodes.length), run: fitAllNodes },
    { id: 'fit-selection', label: '适应选中节点', icon: ExpandIcon, aliases: ['fit', 'selection'], shortcut: '⇧ 2', available: () => selectedIds.length > 0, run: fitSelectedNodes },
    { id: 'tidy', label: '整理为网格', icon: TidyGridIcon, aliases: ['tidy', 'grid'], available: () => editable && selectedIds.length >= 2, run: () => arrangeSelection('tidy') },
    { id: 'select-all', label: '全选节点', icon: SelectIcon, aliases: ['select all'], shortcut: `${CANVAS_MOD_KEY} A`, available: () => Boolean(docRef.current?.nodes.length), run: () => setSelectedIds((docRef.current?.nodes ?? []).filter(n => !collapsedMembers.has(n.id)).map(n => n.id)) },
    { id: 'undo', label: '撤销', icon: UndoIcon, aliases: ['undo'], shortcut: CANVAS_UNDO_KEYS, available: () => editable && liveRoom.canUndo, run: liveRoom.undo },
    { id: 'redo', label: '重做', icon: RedoIcon, aliases: ['redo'], shortcut: CANVAS_REDO_KEYS, available: () => editable && liveRoom.canRedo, run: liveRoom.redo },
    { id: 'shortcuts', label: '快捷键', icon: HelpIcon, aliases: ['shortcuts', 'help'], run: () => setShortcutsOpen(true) },
  ], [editable, addTypedNode, getZoom, zoomInStep, zoomOutStep, zoomToActual, fitAllNodes, fitSelectedNodes, selectedIds.length, arrangeSelection, collapsedMembers, liveRoom.canUndo, liveRoom.canRedo, liveRoom.undo, liveRoom.redo]);

  // 剪贴板复制 / 粘贴
  useEffect(() => {
    if (!doc || detailId) return;
    function onCopy(event: ClipboardEvent) {
      const current = docRef.current;
      if (!current || !selectedIds.length || !event.clipboardData || window.getSelection()?.toString() || isShortcutBlockedTarget(event.target)) return;
      const ids = new Set(selectedIds);
      const copiedNodes = current.nodes.filter(node => ids.has(node.id));
      const copiedEdges = current.connections.filter(edge => ids.has(edge.source_node_id) && ids.has(edge.target_node_id));
      clipboardRef.current = { sourceProjectId: projectId, nodes: copiedNodes, connections: copiedEdges };
      event.clipboardData.setData(CANVAS_NODE_CLIPBOARD_TYPE, JSON.stringify({
        schema_version: 1,
        source_project_id: projectId,
        source: { kind: 'remote', peerKey, projectId },
        nodes: copiedNodes,
        connections: copiedEdges,
      }));
      event.preventDefault();
    }
    function onPaste(event: ClipboardEvent) {
      if (!editable || isShortcutBlockedTarget(event.target)) return;
      const files = Array.from(event.clipboardData?.files ?? []);
      if (files.length) {
        event.preventDefault();
        void upload(files, center());
        return;
      }
      const raw = event.clipboardData?.getData(CANVAS_NODE_CLIPBOARD_TYPE);
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as { source_project_id?: string; nodes?: CanvasNode[]; connections?: CanvasDocument['connections'] };
          if (parsed.source_project_id === projectId && Array.isArray(parsed.nodes) && parsed.nodes.length) {
            event.preventDefault();
            duplicateSelection({ sourceProjectId: projectId, nodes: parsed.nodes, connections: parsed.connections ?? [] });
            return;
          }
        } catch {
          // 忽略格式不符的数据
        }
      }
      if (clipboardRef.current?.sourceProjectId === projectId) {
        event.preventDefault();
        duplicateSelection(clipboardRef.current);
      }
    }
    window.addEventListener('copy', onCopy);
    window.addEventListener('paste', onPaste);
    return () => {
      window.removeEventListener('copy', onCopy);
      window.removeEventListener('paste', onPaste);
    };
  }, [doc, peerKey, projectId, selectedIds, detailId, editable, upload, center, duplicateSelection]);

  // 全局画布快捷键（与房主保持一致）
  useEffect(() => {
    if (!doc || maskTool || mediaOperation || detailId || compareViewId || layerPreviewId || shortcutsOpen || commandPalette.open) return;
    function onKeyDown(event: KeyboardEvent) {
      if (isShortcutBlockedTarget(event.target)) return;
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (event.key === 'Escape') {
        if (contextMenu) { setContextMenu(null); return; }
        if (createMenu) { setCreateMenu(null); return; }
        if (addOpen) { setAddOpen(false); return; }
        if (annotationController.nodeId) { annotationController.exit(); return; }
        setSelectedIds([]);
        setSelectedEdge(null);
        return;
      }
      if (event.key === '?' && !mod) { event.preventDefault(); setShortcutsOpen(true); return; }
      if (event.shiftKey && !mod && event.key === '0') { event.preventDefault(); zoomToActual(); return; }
      if (event.shiftKey && !mod && event.key === '1') { event.preventDefault(); fitAllNodes(); return; }
      if (event.shiftKey && !mod && event.key === '2') { event.preventDefault(); fitSelectedNodes(); return; }
      if (mod && (event.key === '=' || event.key === '+')) { event.preventDefault(); zoomInStep(); return; }
      if (mod && event.key === '-') { event.preventDefault(); zoomOutStep(); return; }
      if (!mod && !event.shiftKey && key === 'f' && selectedIds.length === 1) {
        const target = docRef.current?.nodes.find(item => item.id === selectedIds[0]);
        if (target && (target.type === 'image' || target.type === 'video')) {
          event.preventDefault();
          openDetails(target.id);
        }
        return;
      }
      if (mod && key === 'a') {
        event.preventDefault();
        setSelectedIds((docRef.current?.nodes ?? []).filter(item => !collapsedMembers.has(item.id)).map(item => item.id));
        return;
      }
      if (!editable) return;
      if (mod && key === 'z') { event.preventDefault(); if (event.shiftKey) liveRoom.redo(); else liveRoom.undo(); return; }
      if (mod && key === 'y') { event.preventDefault(); liveRoom.redo(); return; }
      if (mod && key === 'g' && selectedIds.length) { event.preventDefault(); addGroup(); return; }
      if (mod && key === 'd' && selectedIds.length) { event.preventDefault(); duplicateSelection(); return; }
      if (CANVAS_DELETE_KEYS.includes(event.key)) { event.preventDefault(); removeSelection(); }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    doc, maskTool, mediaOperation, detailId, compareViewId, layerPreviewId, shortcutsOpen, commandPalette.open,
    contextMenu, createMenu, addOpen, annotationController, selectedIds, collapsedMembers, editable,
    zoomToActual, fitAllNodes, fitSelectedNodes, zoomInStep, zoomOutStep, openDetails,
    liveRoom, addGroup, duplicateSelection, removeSelection,
  ]);

  // 蒙版保存（局部修改 / 扩图）
  const maskSourceNode = maskTool && doc?.nodes.find(node => node.id === maskTool.nodeId);
  const maskSourceVersion = maskTool && editDoc ? editDoc.content_versions[maskTool.versionId] : null;
  const imageEditBlocked = !editable ? (offline ? '连接已断开，重连后再保存' : '当前为仅查看')
    : !maskSourceNode ? '节点已被删除'
    : doc && maskTool && nodeVersion(maskSourceNode, doc)?.version_id !== maskTool.versionId ? '原图已更换' : null;
  const saveImageEdit = async (submission: CanvasMaskEditSubmission) => {
    if (imageEditBlocked || !doc || !maskTool || !maskSourceNode) return false;
    const payload: CanvasImageEditSavePayload = {
      expected_revision: doc.revision,
      options: submission.options,
      editor_state: submission.editorState,
      generation_draft: submission.draft,
      reference_node_id: submission.referenceNodeId,
      reference_version_id: submission.referenceVersionId,
      ...(maskSourceNode.type === 'image_edit'
        ? { node_id: maskSourceNode.id }
        : { source_node_id: maskSourceNode.id, source_version_id: maskTool.versionId }),
    };
    const result = await transport.saveImageEdit(projectId, payload, submission.mask);
    liveRoom.recordCommand(result);
    if (result.node_id) setSelectedIds([result.node_id]);
    setMaskTool(null);
    return true;
  };

  // 右键菜单项
  const contextMenuItems = useMemo<CanvasContextMenuItem[]>(() => {
    if (!contextMenu || !doc) return [];
    if (!contextMenu.nodeId) {
      const items: CanvasContextMenuItem[] = [];
      if (canEdit) {
        items.push(
          { key: 'add-text', label: '添加文本节点', icon: <TextIcon />, disabled: offline, onSelect: () => addTypedNode('text', { at: contextMenu.flow }) },
          { key: 'add-image', label: '添加图片节点', icon: <ImageFileIcon />, disabled: offline, onSelect: () => addTypedNode('image', { at: contextMenu.flow }) },
          { key: 'add-video', label: '添加视频节点', icon: <VideoFileIcon />, disabled: offline, onSelect: () => addTypedNode('video', { at: contextMenu.flow }) },
          { key: 'add-speech', label: '添加语音节点', icon: <AudioFileIcon />, disabled: offline, onSelect: () => addTypedNode('audio', { audioTask: 'speech', at: contextMenu.flow }) },
          { key: 'add-compare', label: '添加对比节点', icon: <CompareIcon />, disabled: offline, onSelect: () => addTypedNode('compare', { at: contextMenu.flow }) },
          { key: 'upload', label: '上传素材', icon: <UploadIcon />, disabled: offline, onSelect: () => uploadRef.current?.click() },
          'separator',
        );
        if (clipboardRef.current?.sourceProjectId === projectId) {
          items.push({
            key: 'paste',
            label: '粘贴',
            icon: <CopyIcon />,
            shortcut: `${CANVAS_MOD_KEY} V`,
            disabled: offline,
            onSelect: () => clipboardRef.current && duplicateSelection(clipboardRef.current, contextMenu.flow),
          });
        }
      }
      items.push(
        { key: 'select-all', label: '全选节点', icon: <SelectIcon />, shortcut: `${CANVAS_MOD_KEY} A`, disabled: !doc.nodes.length, onSelect: () => setSelectedIds(doc.nodes.filter(n => !collapsedMembers.has(n.id)).map(n => n.id)) },
        { key: 'fit-all', label: '适应全部节点', icon: <ExpandIcon />, shortcut: '⇧ 1', disabled: !doc.nodes.length, onSelect: fitAllNodes },
      );
      return items;
    }
    const targetNode = doc.nodes.find(node => node.id === contextMenu.nodeId);
    if (!targetNode) return [];
    const targetVersion = nodeVersion(targetNode, doc);
    const items: CanvasContextMenuItem[] = [
      { key: 'preview', label: '查看详情', icon: <ShowIcon />, shortcut: 'F', onSelect: () => openDetails(targetNode.id) },
    ];
    if (targetVersion && targetVersion.kind !== 'text') {
      items.push({ key: 'download', label: '下载原文件', icon: <DownloadIcon />, href: guestDownloadUrl(targetVersion.version_id) });
    }
    if (canEdit) {
      items.push(
        'separator',
        { key: 'duplicate', label: '创建副本', icon: <CopyIcon />, shortcut: `${CANVAS_MOD_KEY} D`, disabled: offline, onSelect: () => duplicateSelection() },
      );
      if (selectedIds.length > 1) {
        items.push({ key: 'group', label: '分组', icon: <LayersIcon />, shortcut: `${CANVAS_MOD_KEY} G`, disabled: offline, onSelect: addGroup });
      }
      if (targetNode.type !== 'group') {
        items.push(
          { key: 'front', label: '置顶', icon: <LayersIcon />, disabled: offline, onSelect: () => adjustZIndex('front') },
          { key: 'back', label: '置底', icon: <LayersIcon />, disabled: offline, onSelect: () => adjustZIndex('back') },
          { key: 'hide', label: targetNode.hidden ? '显示内容' : '遮盖内容', icon: targetNode.hidden ? <ShowIcon /> : <HideIcon />, disabled: offline, onSelect: toggleSelectionHidden },
        );
      }
      items.push(
        'separator',
        { key: 'delete', label: '删除', icon: <DeleteIcon />, shortcut: CANVAS_DELETE_KEYS[0], destructive: true, disabled: offline, onSelect: removeSelection },
      );
    }
    return items;
  }, [
    contextMenu, doc, canEdit, offline, addTypedNode, projectId, duplicateSelection, collapsedMembers,
    fitAllNodes, openDetails, guestDownloadUrl, selectedIds.length, addGroup, adjustZIndex,
    toggleSelectionHidden, removeSelection,
  ]);

  const onEdgesChange = useCallback((changes: EdgeChange[]) => {
    if (!editable) return;
    for (const change of changes) {
      if (change.type === 'remove') {
        removeWithUndo({ kind: 'connection_delete', connection_id: change.id }, '已删除连线');
        setSelectedEdge(current => current === change.id ? null : current);
      }
    }
  }, [editable, removeWithUndo]);

  const onNodesChange = useCallback((changes: NodeChange<FlowNode>[]) => {
    for (const change of changes) {
      if (change.type === 'dimensions' && change.dimensions) {
        measured.current.set(change.id, change.dimensions);
      }
    }
    const selections = changes.filter(change => change.type === 'select');
    if (selections.length) {
      setSelectedIds(previous => {
        const next = new Set(previous);
        selections.forEach(change => change.selected ? next.add(change.id) : next.delete(change.id));
        return Array.from(next);
      });
    }
  }, []);

  const handleConnectEnd: OnConnectEnd = useCallback((event, state) => {
    setConnecting(false);
    updatePresence({ activity: null });
    const start = connectStartRef.current;
    connectStartRef.current = null;
    if (!editable || !start || state.isValid || state.toNode) return;
    const pointer = 'clientX' in event ? { x: event.clientX, y: event.clientY }
      : event.changedTouches[0] ? { x: event.changedTouches[0].clientX, y: event.changedTouches[0].clientY } : null;
    if (!pointer) return;
    setCreateMenu({
      screen: pointer,
      flow: screenToFlowPosition(pointer),
      sourceId: start.nodeId,
      sourceHandle: start.handle,
    });
  }, [editable, updatePresence, screenToFlowPosition]);

  const pendingRunCount = useMemo(
    () => (doc?.nodes ?? []).filter(node => node.collab_run?.status === 'pending').length,
    [doc?.nodes],
  );
  const hideableSelection = useMemo(
    () => (doc?.nodes ?? []).filter(node => selectedIdSet.has(node.id) && node.type !== 'group'),
    [doc?.nodes, selectedIdSet],
  );
  const hideableSelectionAllHidden = hideableSelection.length > 0 && hideableSelection.every(node => Boolean(node.hidden));

  const shownChallenge = useRetainedSession(challenge);
  const shownMediaOperation = useRetained(mediaOperation);
  const mediaOpNode = shownMediaOperation && doc?.nodes.find(node => node.id === shownMediaOperation.nodeId);
  const mediaOpVersion = shownMediaOperation && doc ? doc.content_versions[shownMediaOperation.versionId] : undefined;
  const shownCompareNode = compareViewId && doc ? doc.nodes.find(node => node.id === compareViewId) : undefined;
  const compareInputs = shownCompareNode ? guest.context.compareInputsByNodeId?.get(shownCompareNode.id) : undefined;
  const shownLayerPreviewNode = layerPreviewId && doc ? doc.nodes.find(node => node.id === layerPreviewId) : undefined;

  const minimapToggle = (
    <Hint label={showMinimap ? '关闭小地图' : '打开小地图'}>
      <Toggle
        aria-label={showMinimap ? '关闭小地图' : '打开小地图'}
        pressed={showMinimap}
        className={CANVAS_CHROME_BUTTON_CLASS}
        onPressedChange={checked => updateDisplayPrefs({ show_minimap: checked })}
      >
        <MinimapIcon />
      </Toggle>
    </Hint>
  );

  const runningTray = pendingRunCount > 0 ? (
    <div
      role="status"
      className="pointer-events-auto flex items-center gap-1.5 rounded-full border border-border bg-glass px-3 py-2 text-xs text-foreground backdrop-blur-glass shell-glow"
    >
      <LoadingIcon size="sm" className="animate-spin text-primary" aria-hidden="true" />
      <span className="tabular-nums">{pendingRunCount} 个生成中</span>
    </div>
  ) : null;

  return (
    <section
      ref={region}
      tabIndex={-1}
      aria-label="共享画布编辑器"
      className="canvas-editor-region relative h-full min-h-0 overflow-hidden bg-background outline-none"
      onPointerMove={event => {
        if (!liveRoom.connected) return;
        updatePresence({ cursor: screenToFlowPosition({ x: event.clientX, y: event.clientY }) });
      }}
      onPointerLeave={() => {
        if (liveRoom.connected) updatePresence({ cursor: null });
      }}
      onMouseDown={event => {
        if (event.button === 1) event.preventDefault();
      }}
      onDragOver={event => { if (editable && event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
      onDrop={event => {
        if (editable && event.dataTransfer.files.length) {
          event.preventDefault();
          void upload(event.dataTransfer.files, screenToFlowPosition({ x: event.clientX, y: event.clientY }));
        }
      }}
    >
      {doc && (
        <CanvasNodeContext.Provider value={guest.context}>
          <ReactFlow<FlowNode>
            nodes={nodes}
            edges={edges}
            nodeTypes={canvasNodeTypes}
            edgeTypes={canvasEdgeTypes}
            connectionLineComponent={CanvasConnectionLine}
            proOptions={CANVAS_PRO_OPTIONS}
            nodesDraggable={editable}
            nodesConnectable={editable}
            edgesReconnectable={false}
            deleteKeyCode={null}
            multiSelectionKeyCode={CANVAS_MULTI_SELECT_KEYS}
            selectionKeyCode={null}
            selectionOnDrag
            selectionMode={SelectionMode.Partial}
            selectNodesOnDrag={false}
            zoomOnScroll={CANVAS_WHEEL_ZOOMS}
            zoomOnPinch
            panOnScroll={!CANVAS_WHEEL_ZOOMS}
            panOnDrag={CANVAS_MOUSE_PAN_BUTTONS}
            panActivationKeyCode={['Space', 'Control']}
            onlyRenderVisibleElements
            fitView
            fitViewOptions={{ maxZoom: 1 }}
            zoomOnDoubleClick={false}
            minZoom={CANVAS_MIN_ZOOM}
            maxZoom={CANVAS_MAX_ZOOM}
            className={cn(
              'canvas-flow canvas-flow-local',
              selectedIds.length > 1 && 'canvas-flow-multiselect',
              connecting && 'canvas-flow-connecting',
            )}
            onPaneClick={() => {
              annotationController.exit();
              setCreateMenu(null);
              setAddOpen(false);
              setSelectedIds([]);
              setSelectedEdge(null);
            }}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onNodeClick={(event, node) => {
              setSelectedEdge(null);
              if (event.ctrlKey || event.metaKey || event.shiftKey) return;
              setSelectedIds([node.id]);
            }}
            onNodeContextMenu={(event, node) => {
              event.preventDefault();
              setCreateMenu(null);
              setAddOpen(false);
              if (!selectedIdSet.has(node.id)) setSelectedIds([node.id]);
              setContextMenu({
                x: event.clientX,
                y: event.clientY,
                flow: screenToFlowPosition({ x: event.clientX, y: event.clientY }),
                nodeId: node.id,
              });
            }}
            onPaneContextMenu={event => {
              event.preventDefault();
              setCreateMenu(null);
              setAddOpen(false);
              setContextMenu({
                x: event.clientX,
                y: event.clientY,
                flow: screenToFlowPosition({ x: event.clientX, y: event.clientY }),
                nodeId: null,
              });
            }}
            onNodeDragStart={(event, _node, dragged) => {
              dragRevision.current = doc.revision;
              const draggedIds = dragged.map(item => item.id);
              snapController.begin(
                flowStore.getState(),
                draggedIds,
                canvasSnapFollowerIds(doc.nodes, new Set(draggedIds), immovableIds),
                { altKey: event.altKey, shiftKey: event.shiftKey },
                changes => {
                  const snapped = changes.flatMap(change => (
                    change.type === 'position' && change.position ? [{ id: change.id, position: change.position }] : []
                  ));
                  if (snapped.length) {
                    const positions = dragPositions(doc, snapped, immovableIds);
                    setDragging(positions);
                    updatePresence({ selected_node_ids: Object.keys(positions), positions });
                  }
                },
              );
            }}
            onNodeDrag={(_, node, moved) => {
              const positions = dragPositions(doc, moved.length ? moved : [node], immovableIds);
              setDragging(positions);
              updatePresence({
                selected_node_ids: Object.keys(positions),
                positions,
                activity: { kind: 'dragging', node_id: node.id },
              });
            }}
            onNodeDragStop={(_, node, moved) => {
              snapController.end();
              liveRoom.submit({ kind: 'node_move_batch', positions: dragPositions(doc, moved.length ? moved : [node], immovableIds) }, dragRevision.current);
              setDragging({});
              updatePresence({ selected_node_ids: selectedIds, positions: {}, activity: null });
            }}
            onEdgeClick={(_, edge) => {
              if (editable) {
                setSelectedEdge(edge.id);
                setSelectedIds([]);
              }
            }}
            onConnectStart={(_, params) => {
              setConnecting(true);
              if (params.nodeId) {
                connectStartRef.current = {
                  nodeId: params.nodeId,
                  handle: params.handleType === 'target' ? 'target' : 'source',
                };
              }
              updatePresence({ activity: { kind: 'connecting', ...(params.nodeId ? { node_id: params.nodeId } : {}) } });
            }}
            onConnectEnd={handleConnectEnd}
            isValidConnection={edge => canCreateCanvasInputConnection(doc, edge)}
            onConnect={edge => {
              if (editable && canCreateCanvasInputConnection(doc, edge)) {
                liveRoom.submit({
                  kind: 'connection_add',
                  connection: {
                    id: 'edge-' + crypto.randomUUID(),
                    role: 'input',
                    source_node_id: edge.source,
                    target_node_id: edge.target,
                    slot: isCanvasCompareSlot(edge.targetHandle) ? edge.targetHandle : null,
                  },
                });
              }
            }}
          >
            <CanvasZoomCssVars />
            <CanvasSnapGuides controller={snapController} />
            {liveRoom.connected && <RoomPresenceOverlay members={remoteMembers} document={doc} />}
            {bgVariant && <Background variant={bgVariant} gap={22} size={1} />}
            <AnimatePresence initial={false}>
              {showMinimap && (
                <CanvasChromeFade key="minimap">
                  <MiniMap
                    position="bottom-left"
                    className="canvas-minimap hidden sm:block"
                    pannable
                    zoomable
                    ariaLabel="画布小地图"
                    nodeColor="var(--primary)"
                    maskColor="var(--scrim)"
                    onClick={(event, position) => {
                      event.stopPropagation();
                      void setCenter(position.x, position.y, { zoom: getZoom(), ...canvasViewportMove('travel') });
                    }}
                  />
                </CanvasChromeFade>
              )}
            </AnimatePresence>
            {createMenu && (
              <CanvasPendingConnection
                sourceIds={[createMenu.sourceId]}
                handle={createMenu.sourceHandle}
                to={createMenu.flow}
              />
            )}
          </ReactFlow>
        </CanvasNodeContext.Provider>
      )}

      {/* 空画布引导卡（与房主完全一致） */}
      {doc && doc.nodes.length === 0 && (
        <div className="pointer-events-none absolute inset-0 z-10 grid place-items-center p-6">
          <div className="pointer-events-auto flex max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-glass p-6 text-center backdrop-blur-glass shell-glow">
            <p className="text-sm font-medium text-foreground">画布还是空的</p>
            {canEdit && (
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button size="sm" variant="outline" disabled={offline} onClick={() => addTypedNode('text')}>
                  <TextIcon aria-hidden="true" />文本节点
                </Button>
                <Button size="sm" variant="outline" disabled={offline} onClick={() => addTypedNode('image')}>
                  <ImageFileIcon aria-hidden="true" />图片节点
                </Button>
                <Button size="sm" variant="outline" disabled={offline} onClick={() => uploadRef.current?.click()}>
                  <UploadIcon aria-hidden="true" />上传素材
                </Button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 顶中多选浮条（与房主一致） */}
      <AnimatePresence>
        {doc && selectedIds.length > 1 && !detailId && (
          <CanvasChromeFade key="multi-select" offset={-4} className="pointer-events-auto absolute left-1/2 top-20 z-30 -translate-x-1/2">
            <div
              role="toolbar"
              aria-label={`已选择 ${selectedIds.length} 个节点`}
              className="flex items-center gap-1 rounded-xl border border-border bg-glass p-1.5 backdrop-blur-glass shell-glow"
            >
              <span className="px-2 text-xs font-medium tabular-nums text-foreground">
                已选 {selectedIds.length} 个节点
              </span>
              <span className="mx-1 h-5 w-px bg-border" aria-hidden="true" />
              {canEdit && (
                <>
                  <Button type="button" variant="ghost" size="sm" disabled={offline} onClick={addGroup}>
                    <LayersIcon aria-hidden="true" />分组
                  </Button>
                  <CanvasArrangeMenu count={selectedIds.length} onArrange={arrangeSelection} />
                  {hideableSelection.length > 0 && (
                    <Button type="button" variant="ghost" size="sm" disabled={offline} onClick={toggleSelectionHidden}>
                      {hideableSelectionAllHidden
                        ? <><ShowIcon aria-hidden="true" />显示内容</>
                        : <><HideIcon aria-hidden="true" />遮盖内容</>}
                    </Button>
                  )}
                </>
              )}
              <SharedCanvasActions peerKey={peerKey} projectId={projectId} document={doc} nodeIds={selectedIds} className="contents" />
              {canEdit && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={offline}
                  className="text-destructive hover:text-destructive"
                  onClick={removeSelection}
                >
                  <DeleteIcon aria-hidden="true" />删除
                </Button>
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-8"
                aria-label="取消多选"
                onClick={() => {
                  setSelectedIds([]);
                  setSelectedEdge(null);
                }}
              >
                <CloseIcon aria-hidden="true" />
              </Button>
            </div>
          </CanvasChromeFade>
        )}
      </AnimatePresence>

      {/* 顶栏（与房主同一容器与结构） */}
      <div className="canvas-editor-top pointer-events-none absolute inset-x-0 top-0 z-20 flex flex-col items-start gap-2 p-2 sm:gap-3 sm:p-3 md:p-4">
        <header className="pointer-events-auto flex min-w-0 max-w-full items-center gap-2 rounded-xl border border-border bg-glass p-1.5 pr-2 backdrop-blur-glass shell-glow">
          <Button variant="ghost" size="icon" className="size-9 shrink-0" aria-label="返回共享画布" onClick={onBack}><BackIcon /></Button>
          <div className="h-6 w-px bg-border" />
          {room && (
            <span className="truncate rounded-md bg-secondary/70 px-2 py-1 text-xs text-muted-foreground">
              {room.owner_display_name} · {canEdit ? '协作中' : '仅查看'}
            </span>
          )}
          <RoomPresence members={liveRoom.members} selfClientId={clientId} onFocusMember={focusMember} />
          <h1 className="max-w-32 truncate px-1 text-sm font-medium text-foreground sm:max-w-56">{room?.name ?? '共享画布'}</h1>
          {doc && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button ref={canvasMenuTriggerRef} variant="ghost" size="icon" className="size-8 shrink-0 data-[state=open]:bg-secondary" aria-label="画布菜单">
                  <MoreIcon aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="bottom" align="start" className="w-48 rounded-xl">
                {canEdit && (
                  <>
                    <DropdownMenuItem className="gap-2" disabled={offline || !liveRoom.canUndo} onSelect={liveRoom.undo}>
                      <UndoIcon aria-hidden="true" />撤销<MenuShortcut keys={CANVAS_UNDO_KEYS} />
                    </DropdownMenuItem>
                    <DropdownMenuItem className="gap-2" disabled={offline || !liveRoom.canRedo} onSelect={liveRoom.redo}>
                      <RedoIcon aria-hidden="true" />重做<MenuShortcut keys={CANVAS_REDO_KEYS} />
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                  </>
                )}
                <DropdownMenuItem className="gap-2" onSelect={() => commandPalette.show(canvasMenuTriggerRef.current)}>
                  <SearchIcon aria-hidden="true" />搜索与命令<MenuShortcut keys={`${CANVAS_MOD_KEY} K`} />
                </DropdownMenuItem>
                <DropdownMenuItem className="gap-2" onSelect={() => setShortcutsOpen(true)}>
                  <HelpIcon aria-hidden="true" />快捷键
                </DropdownMenuItem>
                <DropdownMenuItem asChild className="gap-2">
                  <Link href="/settings/providers"><SettingsIcon aria-hidden="true" />设置</Link>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>主题</DropdownMenuLabel>
                <CanvasThemeSelector />
                <DropdownMenuSeparator />
                <DropdownMenuLabel>画布背景</DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={effectiveBackground}
                  onValueChange={value => {
                    if (value === 'none' || value === 'dots' || value === 'lines') {
                      updateDisplayPrefs({ background: value });
                    }
                  }}
                >
                  {([
                    ['none', '空白', BlankIcon],
                    ['dots', '点阵', DotGridIcon],
                    ['lines', '线框', GridIcon],
                  ] as const).map(([value, label, Icon]) => (
                    <DropdownMenuRadioItem key={value} value={value} className="gap-2">
                      <Icon aria-hidden="true" />{label}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
                <DropdownMenuSeparator />
                <DropdownMenuCheckboxItem
                  checked={showImageInfo}
                  className="gap-2"
                  onCheckedChange={checked => updateDisplayPrefs({ show_image_info: checked })}
                >
                  <InfoIcon aria-hidden="true" />显示图片信息
                </DropdownMenuCheckboxItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </header>

        {/* 断线 400ms 后才出现 */}
        <AnimatePresence>
          {room && !error && (liveRoom.closed || liveRoom.reconnecting) && (
            <motion.p
              key="link-status"
              role="status"
              className="delayed-reveal rounded-lg border bg-card p-2 text-sm"
              style={{ '--reveal-delay': '400ms' } as CSSProperties}
              exit={{ opacity: 0, transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } }}
            >
              {liveRoom.closed || '恢复连接中…'}
            </motion.p>
          )}
        </AnimatePresence>
        {error && (
          <div role="alert" className="pointer-events-auto flex items-center gap-2 rounded-lg bg-card p-3 text-sm">
            {error}
            <Button size="sm" variant="outline" onClick={() => setAttempt(n => n + 1)}>重试</Button>
          </div>
        )}
      </div>

      {/* 左侧悬浮垂直工具栏（与房主 100% 同款） */}
      {doc && (
        <div className="canvas-mobile-rail absolute left-3 top-1/2 isolate z-20 flex max-h-[calc(100dvh-8rem)] -translate-y-1/2 flex-col items-center gap-1 overflow-y-auto rounded-full border border-border bg-glass p-1.5 backdrop-blur-glass shell-glow md:contents md:max-h-none md:overflow-visible">
          <div className="canvas-tool-dock contents md:absolute md:isolate md:z-20 md:flex md:max-h-[calc(100dvh-17rem)] md:flex-col md:items-center md:gap-0 md:overflow-y-auto md:rounded-full md:border md:border-border md:bg-glass md:p-1.5 md:backdrop-blur-glass md:shell-glow">
            <RailHover suppressTip={addOpen} />
            {canEdit && (
              <span className="xl:hidden">
                <ToolButton
                  buttonRef={addTriggerRef}
                  label={addOpen ? '关闭添加菜单' : '添加节点'}
                  active={addOpen}
                  disabled={offline}
                  expanded={addOpen}
                  controlsId="shared-canvas-add-menu"
                  onClick={() => { setCreateMenu(null); setAddOpen(value => !value); }}
                >
                  <SwapIcon swapKey={addOpen}>{addOpen ? <CloseIcon /> : <AddIcon />}</SwapIcon>
                </ToolButton>
              </span>
            )}
            <ToolButton label="选择工具" active={!addOpen && !createMenu} onClick={() => { setAddOpen(false); setCreateMenu(null); }}>
              <SelectIcon />
            </ToolButton>
            {canEdit && (
              <>
                <div className="my-1 hidden h-px w-7 bg-border xl:block" />
                <div className="hidden xl:contents">
                  <ToolButton label="添加文本节点" disabled={offline} onClick={() => addTypedNode('text')}><TextIcon /></ToolButton>
                  <ToolButton label="添加图片节点" disabled={offline} onClick={() => addTypedNode('image')}><ImageFileIcon /></ToolButton>
                  <ToolButton label="添加视频节点" disabled={offline} onClick={() => addTypedNode('video')}><VideoFileIcon /></ToolButton>
                  <ToolButton buttonRef={uploadButtonRef} label="上传素材" disabled={offline || uploading > 0} onClick={() => uploadRef.current?.click()}>
                    <SwapIcon swapKey={uploading > 0}>{uploading > 0 ? <LoadingIcon className="animate-spin" /> : <UploadIcon />}</SwapIcon>
                  </ToolButton>
                  <ToolButton label="添加语音节点" disabled={offline} onClick={() => addTypedNode('audio', { audioTask: 'speech' })}><AudioFileIcon /></ToolButton>
                  <ToolButton label="添加音乐节点" disabled={offline} onClick={() => addTypedNode('audio', { audioTask: 'music' })}><MusicFileIcon /></ToolButton>
                  <ToolButton label="添加对比节点" disabled={offline} onClick={() => addTypedNode('compare')}><CompareIcon /></ToolButton>
                </div>
              </>
            )}
          </div>
          <AnimatePresence>
            {canEdit && addOpen && (
              <motion.div
                key="add-menu"
                id="shared-canvas-add-menu"
                role="menu"
                aria-label="添加节点"
                exit={motionAvailable() ? { opacity: 0, transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } } : undefined}
                className="canvas-add-menu popover-in absolute left-14 top-0 w-56 rounded-xl border border-border bg-popover p-2 shell-glow"
              >
                <p className="px-2 pb-2 pt-1 text-xs text-muted-foreground">添加节点</p>
                <CanvasCreateMenuItems
                  allowEmptyNodes
                  allowUpload
                  onAddText={() => addTypedNode('text')}
                  onAddImage={() => addTypedNode('image')}
                  onAddVideo={() => addTypedNode('video')}
                  onAddAudio={() => addTypedNode('audio', { audioTask: 'speech' })}
                  onAddMusic={() => addTypedNode('audio', { audioTask: 'music' })}
                  onAddCompare={() => addTypedNode('compare')}
                  onUpload={() => { setAddOpen(false); uploadRef.current?.click(); }}
                />
                {plugins.flatMap(plugin => plugin.contributes.nodes.map(contribution => (
                  <Button
                    key={plugin.id + contribution.type}
                    variant="ghost"
                    size="sm"
                    className="w-full justify-start gap-2 font-normal"
                    onClick={() => void addPlugin(plugin, contribution).catch(reason => notify.error(errorText(reason)))}
                  >
                    <AddIcon aria-hidden="true" />{contribution.title}
                  </Button>
                )))}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}

      <FileInput
        ref={uploadRef}
        className="sr-only"
        aria-label="选择共享画布素材"
        multiple
        accept="image/*,video/*,audio/*"
        onChange={event => { void upload(event.target.files, center()); event.target.value = ''; }}
      />
      <FileInput
        ref={replaceMediaRef}
        className="sr-only"
        aria-label="选择替换媒体"
        accept={mediaReplaceTarget ? replacementAccept(mediaReplaceTarget.kind) : undefined}
        onChange={event => {
          const file = event.target.files?.[0];
          const target = mediaReplaceTarget;
          event.target.value = '';
          setMediaReplaceTarget(null);
          if (file && target) void handleReplaceMediaFile(target.nodeId, file);
        }}
      />

      {/* 右键菜单 */}
      {contextMenu && contextMenuItems.length > 0 && (
        <CanvasContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          label={contextMenu.nodeId ? '节点菜单' : '画布菜单'}
          items={contextMenuItems}
          onClose={() => setContextMenu(null)}
        />
      )}

      {/* 拖线松手创建并连接菜单 */}
      <AnimatePresence>
        {createMenu && canEdit && (
          <motion.div
            key="create-menu"
            role="menu"
            aria-label="连接创建节点"
            initial={motionAvailable() ? { opacity: 0, scale: prefersReducedMotion() ? 1 : 0.96 } : false}
            animate={{ opacity: 1, scale: 1, transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.out } }}
            exit={motionAvailable() ? { opacity: 0, transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } } : undefined}
            className="fixed z-30 max-h-[calc(100dvh-1.5rem)] w-56 overflow-y-auto rounded-xl border border-border bg-popover p-2 shell-glow"
            style={{
              left: Math.min(createMenu.screen.x + 12, window.innerWidth - 240),
              top: Math.min(createMenu.screen.y - 16, window.innerHeight - 320),
            }}
          >
            <div className="flex items-center justify-between px-2 pb-2 pt-1">
              <p className="text-xs text-muted-foreground">{createMenu.sourceHandle === 'target' ? '添加上游节点' : '添加下游节点'}</p>
              <Button variant="ghost" size="icon" className="size-7 rounded-full" aria-label="关闭连接创建菜单" onClick={() => setCreateMenu(null)}>
                <CloseIcon />
              </Button>
            </div>
            <CanvasCreateMenuItems
              allowEmptyNodes
              allowUpload={false}
              onAddText={() => addTypedNode('text', { connectFrom: createMenu })}
              onAddImage={() => addTypedNode('image', { connectFrom: createMenu })}
              onAddVideo={() => addTypedNode('video', { connectFrom: createMenu })}
              onAddAudio={() => addTypedNode('audio', { audioTask: 'speech', connectFrom: createMenu })}
              onAddMusic={() => addTypedNode('audio', { audioTask: 'music', connectFrom: createMenu })}
              onAddCompare={createMenu.sourceHandle === 'source' ? () => addTypedNode('compare', { connectFrom: createMenu }) : undefined}
              onUpload={() => undefined}
            />
          </motion.div>
        )}
      </AnimatePresence>

      {/* 底部缩放栏 + 小地图开关 + 进行中任务指示 */}
      {doc && (zoomDock !== undefined ? zoomDock : (
        <CanvasZoomDock
          assetControl={null}
          minimapToggle={minimapToggle}
          taskTray={runningTray}
          onZoomIn={zoomInStep}
          onZoomOut={zoomOutStep}
          onResetZoom={zoomToActual}
          onFitView={fitAllNodes}
        />
      ))}

      {!doc && !error && !challenge && (
        <p role="status" className="delayed-reveal absolute top-1/2 w-full text-center text-sm text-muted-foreground">加载中…</p>
      )}

      {/* 局部修改 / 扩图编辑器 */}
      {maskTool && maskSourceNode && maskSourceVersion?.kind === 'image' && (
        <SharedImageEdit
          key={`${maskTool.mode}:${maskTool.nodeId}:${maskTool.versionId}`}
          open
          node={maskSourceNode}
          version={maskSourceVersion}
          url={transport.mediaUrl(projectId, maskSourceVersion.version_id)}
          mode={maskTool.mode}
          blocked={imageEditBlocked}
          save={saveImageEdit}
          close={() => setMaskTool(null)}
        />
      )}

      {/* 裁剪 / 切分对话框（与房主同款） */}
      {shownMediaOperation && mediaOpNode && mediaOpVersion?.kind === 'image' && (
        <CanvasMediaOperationDialog
          open={Boolean(mediaOperation)}
          tool={shownMediaOperation.tool}
          title={mediaOpNode.title}
          version={mediaOpVersion}
          mediaUrl={transport.mediaUrl(projectId, mediaOpVersion.version_id)}
          busy={mediaOpBusy}
          error={mediaOpError}
          updatesMaterial={false}
          onOpenChange={open => { if (!open) setMediaOperation(null); }}
          onSubmit={op => {
            void runMediaOp(shownMediaOperation.nodeId, op).then(ok => {
              if (ok) setMediaOperation(null);
            });
          }}
        />
      )}

      {/* 图层拆分合成预览（与房主同款） */}
      <Dialog open={Boolean(layerPreviewId && shownLayerPreviewNode?.type === 'layer_stack')} onOpenChange={open => { if (!open) setLayerPreviewId(null); }}>
        {shownLayerPreviewNode?.type === 'layer_stack' && (
          <CanvasLayerStackPreview
            node={shownLayerPreviewNode}
            projectId={projectId}
            resolveVersion={guest.context.resolveVersion}
            mediaUrl={guestMediaUrl}
            downloadUrl={guestDownloadUrl}
            onCloseAutoFocus={event => event.preventDefault()}
          />
        )}
      </Dialog>

      {/* 全屏对比对话框 */}
      <Dialog open={Boolean(compareViewId && shownCompareNode?.type === 'compare')} onOpenChange={open => { if (!open) setCompareViewId(null); }}>
        <DialogContent className="flex h-[88dvh] max-w-6xl flex-col" aria-describedby={undefined}>
          <DialogHeader><DialogTitle>{shownCompareNode?.title ?? '对比'}</DialogTitle></DialogHeader>
          <div className="min-h-0 flex-1 overflow-hidden rounded-lg border border-border">
            <CanvasCompareSurface
              projectId={projectId}
              title={shownCompareNode?.title ?? '对比'}
              beforeVersionId={compareInputs?.before?.versionId ?? null}
              afterVersionId={compareInputs?.after?.versionId ?? null}
              frame={null}
              afterSize={null}
              bitmapWidth={1600}
              resolveMediaUrl={guestMediaUrl}
            />
          </div>
        </DialogContent>
      </Dialog>

      {/* ⌘K 搜索与命令面板 */}
      {doc && (
        <CanvasCommandPalette
          palette={commandPalette}
          nodes={doc.nodes}
          contentVersions={doc.content_versions}
          commands={paletteCommands}
          onJumpToNode={jumpToNode}
        />
      )}

      {/* 快捷键说明弹窗 */}
      <Dialog open={shortcutsOpen} onOpenChange={setShortcutsOpen}>
        <DialogContent className="max-h-[88dvh] max-w-xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>画布快捷键</DialogTitle>
            <DialogDescription>节点编辑、视口导航与剪贴板操作</DialogDescription>
          </DialogHeader>
          <CanvasShortcutList />
        </DialogContent>
      </Dialog>

      {/* 大图查看 / 非图片节点详情 */}
      {doc && detailId && detail?.kind === 'image' && (
        <Lightbox
          src={transport.mediaUrl(projectId, detail.version_id)}
          onClose={() => setDetailId(null)}
          meta={{
            title: detailNode?.title,
            frozenGeneration: detail.frozen_generation
              ? { generation: detail.frozen_generation, mediaUrl: id => transport.mediaUrl(projectId, id) }
              : undefined,
          }}
          details={<SharedCanvasActions peerKey={peerKey} projectId={projectId} document={doc} nodeIds={selectedIds} />}
        />
      )}
      <Dialog open={Boolean(detailId && detailNode && detail?.kind !== 'image')} onOpenChange={open => { if (!open) setDetailId(null); }}>
        <DialogContent className="max-h-[85vh] max-w-3xl overflow-y-auto" aria-describedby={undefined}>
          <DialogHeader><DialogTitle>{detailNode?.title}</DialogTitle></DialogHeader>
          {detail && (detail.kind === 'video' ? <video controls src={transport.mediaUrl(projectId, detail.version_id)} className="max-h-96 w-full" />
            : detail.kind === 'audio' ? <audio controls src={transport.mediaUrl(projectId, detail.version_id)} />
            : <p className="whitespace-pre-wrap break-words text-sm">{detail.kind === 'text' && detail.text}</p>)}
          {detail?.frozen_generation && <FrozenGenerationDetails generation={detail.frozen_generation} mediaUrl={id => transport.mediaUrl(projectId, id)} />}
          {doc && <SharedCanvasActions peerKey={peerKey} projectId={projectId} document={doc} nodeIds={selectedIds} />}
        </DialogContent>
      </Dialog>

      {shownChallenge && (
        <SharedCanvasPasscodeDialog
          key={shownChallenge.session}
          open={Boolean(challenge)}
          {...shownChallenge.value}
          peerKey={peerKey}
          projectId={projectId}
          onClose={onBack}
          onEntered={() => { setChallenge(null); setAttempt(n => n + 1); }}
        />
      )}
    </section>
  );
}
