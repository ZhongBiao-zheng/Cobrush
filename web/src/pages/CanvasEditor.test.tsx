import * as libraryApi from '@/api/library';
import { composeAnnotatedImage } from '@/components/canvas/annotation/composeAnnotatedImage';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { useContext } from 'react';
import * as historyApi from '@/api/history';
import * as templateApi from '@/api/templates';
import * as connection from '@/api/connection';
import { useReactFlow } from '@xyflow/react';
import { createTestEventStream } from '@/test/eventStream';

import { CanvasEditor, canvasMentionGraphSignature } from './CanvasEditor';
import { notify } from '@/lib/notify';
import { setPluginsSnapshot } from '@/plugin-host/registry';
import type { PluginPackageLock } from '@/schema/plugins';
import spriteLock from '../../../plugins/sprite-sheet/package/manifest.lock.json';
import { CanvasNodeContext, type CanvasNodeContextValue } from '@/components/canvas/CanvasEditorViews';
import {
  createCanvasReversePromptConfig,
  getCanvasDocument,
  listCanvasJobs,
  listCanvasProjects,
  pasteIntoCanvas,
  reproduceIntoCanvas,
  replaceCanvasNodeMedia,
  resumeCanvasMjEdit,
  saveCanvasDocument,
  saveCanvasImageEdit,
  submitCanvasImageEdit,
  submitCanvasLayerDecomposition,
  submitCanvasRun,
  uploadCanvasMedia,
} from '@/api/canvas';
import { getCanvasUiPreferences } from '@/api/canvasUi';
import { listKeys } from '@/api/keys';
import {
  insertCreationAssetIntoCanvas,
  listCreationAssets,
} from '@/api/creationAssets';
import { readTeamMedia } from '@/components/assets/teamAssetUse';
vi.mock('@/components/assets/teamAssetUse', () => ({ readTeamMedia: vi.fn() }));
import { adoptTeamAsset, listRelatedTeamAssets, listTeamLibraries } from '@/api/teamLibraries';
import { ApiError } from '@/api/http';
import { dispatchTeamAssetAction } from '@/lib/teamAssetActions';
import type { CreationAsset } from '@/schema/creationAssets';
import { DEFAULT_CANVAS_UI_PREFERENCES } from '@/components/canvas/canvasImageToolbar';
import type { Job } from '@/schema/jobs';
import { CANVAS_GROUP_HEADER_SPACE } from './canvasEditorModel';
import type {
  CanvasDocument,
  CanvasGenerationDraft,
  CanvasImageNode,
  CanvasImageEditNode,
  CanvasNode,
  CanvasPoint,
  CanvasProject,
  CanvasProjectSummary,
  CanvasTextNode,
} from '@/schema/canvas';

vi.mock('@/components/canvas/annotation/composeAnnotatedImage', () => ({ composeAnnotatedImage: vi.fn() }));

// 默认视口固定在原点；需要断言视口平移的用例把 tracking 打开，setViewport 才会真的改它。
const flowViewport = vi.hoisted(() => ({ tracking: false, x: 0, y: 0, zoom: 1 }));

vi.mock('@xyflow/react', () => {
  // 生成面板按「画布 transform」和「锚点节点自己的几何」两路重新定位，所以 mock 的 store
  // 得把这两样都提供成**真实的稳定值**：
  // - transform 必须是同一个数组引用。原来写的是 `selector({ transform: [0, 0, 1] })`，每次
  //   调用都是新数组，于是面板在测试里每次 render 都重新定位一次 —— 「拖动节点时面板不跟随」
  //   这个 bug 因此在测试里完全看不出来（注释当时写的是常量数组，代码并没有做到）。
  // - nodeLookup 用 ReactFlow 收到的 nodes 重建，位置 / 尺寸变了 useStore 才看得见。
  type MockInternalNode = {
    internals: { positionAbsolute: { x: number; y: number } };
    measured: { width?: number; height?: number };
    data: unknown;
  };
  const flowTransform: [number, number, number] = [0, 0, 1];
  let flowNodeLookup = new Map<string, MockInternalNode>();
  // 只模拟框选矩形这一路：CanvasEditor 订阅 userSelectionRect 自己算框选命中。
  type MockSelectionState = {
    transform: [number, number, number];
    userSelectionRect: { x: number; y: number; width: number; height: number } | null;
  };
  const selectionListeners = new Set<(state: MockSelectionState, previous: MockSelectionState) => void>();
  let selectionState: MockSelectionState = { transform: flowTransform, userSelectionRect: null };
  const flowStoreApi = {
    getState: () => ({ transform: flowTransform, nodeLookup: flowNodeLookup }),
    setState: () => undefined,
    subscribe: (listener: (state: MockSelectionState, previous: MockSelectionState) => void) => {
      selectionListeners.add(listener);
      return () => { selectionListeners.delete(listener); };
    },
  };
  const setSelectionRect = (userSelectionRect: MockSelectionState['userSelectionRect']) => {
    const previous = selectionState;
    selectionState = { ...selectionState, userSelectionRect };
    for (const listener of selectionListeners) listener(selectionState, previous);
  };
  // React Flow 的 useViewportHelper/useReactFlow 用 useMemo 保持这些方法的引用稳定。
  const viewportHelpers = {
    fitBounds: vi.fn().mockResolvedValue(true),
    setCenter: vi.fn().mockResolvedValue(true),
    getViewport: () => ({ x: flowViewport.x, y: flowViewport.y, zoom: flowViewport.zoom }),
    setViewport: vi.fn(async (viewport: { x: number; y: number; zoom: number }) => {
      if (flowViewport.tracking) Object.assign(flowViewport, viewport);
      return true;
    }),
  };
  return {
    useStore: (selector: (state: {
      transform: [number, number, number];
      nodeLookup: Map<string, MockInternalNode>;
    }) => unknown) => selector({ transform: flowTransform, nodeLookup: flowNodeLookup }),
    ReactFlowProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    ViewportPortal: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    getBezierPath: ({ targetX, targetY }: { targetX: number; targetY: number }) => [`M0 0 L${targetX} ${targetY}`],
    ReactFlow: ({ children, edges, nodes, nodeTypes, onlyRenderVisibleElements, multiSelectionKeyCode, selectionKeyCode, onConnect, onConnectEnd, onEdgesChange, onNodesChange, onNodeClick, onNodeMouseEnter, onMove, onMoveEnd, onDragOver, onDrop, onSelectionStart, onSelectionEnd }: {
      children: React.ReactNode;
      edges: Array<{ id: string; selected?: boolean }>;
      nodes: Array<{
        id: string;
        selected?: boolean;
        hidden?: boolean;
        data: unknown;
        position?: { x: number; y: number };
        className?: string;
        width?: number;
        height?: number;
      }>;
      nodeTypes?: Record<string, React.ComponentType<Record<string, unknown>>>;
      onlyRenderVisibleElements?: boolean;
      onConnect?: (connection: { source: string; target: string; sourceHandle: null; targetHandle: null }) => void;
      onConnectEnd?: (event: MouseEvent, state: { isValid: boolean; fromNode: { id: string }; fromHandle: { type: 'source' | 'target' }; toNode?: { id: string } }) => void;
      onEdgesChange?: (changes: Array<{ id: string; type: 'select'; selected: boolean } | { id: string; type: 'remove' }>) => void;
      onSelectionStart?: (event: { clientX: number; clientY: number }) => void;
      onSelectionEnd?: (event: { clientX: number; clientY: number }) => void;
      onNodesChange?: (changes: Array<{ id: string; type: string; selected?: boolean; position?: { x: number; y: number } }>) => void;
      onNodeClick?: (event: React.MouseEvent, node: { id: string }) => void;
      onNodeMouseEnter?: (event: unknown, node: { id: string }) => void;
      multiSelectionKeyCode?: string[];
      selectionKeyCode?: string[] | null;
      onMoveEnd?: (event: unknown, viewport: { x: number; y: number; zoom: number }) => void;
      onMove?: (event: unknown, viewport: { x: number; y: number; zoom: number }) => void;
      onDragOver?: (event: unknown) => void;
      onDrop?: (event: unknown) => void;
    }) => {
      const CanvasNode = nodeTypes?.canvasNode;
      if (flowEdgeIdentities[flowEdgeIdentities.length - 1] !== edges) flowEdgeIdentities.push(edges);
      flowHandlers.nodesChange = onNodesChange;
      flowHandlers.edgesChange = onEdgesChange;
      flowNodeLookup = new Map(nodes.map(node => [node.id, {
        internals: { positionAbsolute: node.position ?? { x: 0, y: 0 } },
        measured: { width: node.width, height: node.height },
        data: node.data,
      }]));
      return (
        <div data-testid="react-flow" data-node-count={nodes.length} data-visible-only={onlyRenderVisibleElements} data-multi-select-keys={(multiSelectionKeyCode ?? []).join(',')} data-selection-key={selectionKeyCode === null ? 'none' : String(selectionKeyCode)}>
          {nodes.map(node => (
            <button
              type="button"
              key={node.id}
              aria-label={`flow-node-${node.id}`}
              data-width={node.width}
              data-height={node.height}
              data-hidden={node.hidden ? 'true' : undefined}
              onClick={event => {
                // 复刻 xyflow 的真实顺序：handleNodeClick 先按 multiSelectionKeyCode 更新选择集，
                // 之后才轮到 onNodeClick。B2 的 bug 就藏在这个顺序里。
                if (event.shiftKey || event.metaKey || event.ctrlKey) {
                  onNodesChange?.([{ id: node.id, type: 'select', selected: !node.selected }]);
                }
                onNodeClick?.(event, node);
              }}
            />
          ))}
          {CanvasNode && nodes.filter(node => node.selected).map(node => (
            <div key={`view-${node.id}`} className={`react-flow__node ${node.className ?? ''}`} data-id={node.id}><CanvasNode id={node.id} data={node.data} selected={true} /></div>
          ))}
          {nodes.length > 1 && (
            <button
              type="button"
              aria-label="simulate node connection"
              onClick={() => onConnect?.({ source: nodes[0].id, target: nodes[1].id, sourceHandle: null, targetHandle: null })}
            />
          )}
          {nodes.length > 0 && (
            <>
              <button
                type="button"
                aria-label="simulate blank connection"
                onClick={() => onConnectEnd?.(
                  new MouseEvent('mouseup', { clientX: 480, clientY: 320 }),
                  { isValid: false, fromNode: { id: nodes[0].id }, fromHandle: { type: 'source' } },
                )}
              />
              <button
                type="button"
                aria-label="simulate drop connection on last node"
                onClick={() => onConnectEnd?.(
                  new MouseEvent('mouseup', { clientX: 10, clientY: 10 }),
                  { isValid: false, fromNode: { id: nodes[0].id }, fromHandle: { type: 'source' }, toNode: { id: nodes[nodes.length - 1].id } },
                )}
              />
              <button
                type="button"
                aria-label="simulate blank target connection"
                onClick={() => onConnectEnd?.(
                  new MouseEvent('mouseup', { clientX: 520, clientY: 360 }),
                  { isValid: false, fromNode: { id: nodes[0].id }, fromHandle: { type: 'target' } },
                )}
              />
              <button
                type="button"
                aria-label="simulate node select"
                onClick={() => onNodesChange?.([{ id: nodes[0].id, type: 'select', selected: true }])}
              />
              {nodes.map(node => (
                <button
                  key={`hover-${node.id}`}
                  type="button"
                  aria-label={`simulate hover ${node.id}`}
                  onClick={() => onNodeMouseEnter?.({}, node)}
                />
              ))}
            </>
          )}
          {edges.length > 0 && (
            <>
              <button
                type="button"
                aria-label="simulate edge selection"
                data-edge-selected={edges[0].selected}
                onClick={() => onEdgesChange?.([{ id: edges[0].id, type: 'select', selected: true }])}
              />
              <button
                type="button"
                aria-label="simulate box selection over edge"
                onClick={() => {
                  onSelectionStart?.({ clientX: 0, clientY: 0 });
                  onNodesChange?.(nodes.map(node => ({ id: node.id, type: 'select', selected: true })));
                  setSelectionRect({ x: -10000, y: -10000, width: 20000, height: 20000 });
                  onEdgesChange?.([{ id: edges[0].id, type: 'select', selected: true }]);
                  onSelectionEnd?.({ clientX: 0, clientY: 0 });
                  setSelectionRect(null);
                }}
              />
            </>
          )}
          <button type="button" aria-label="simulate viewport change" onClick={() => onMoveEnd?.({}, { x: 120, y: -40, zoom: 0.7 })} />
          <button type="button" aria-label="simulate live zoom" onClick={() => onMove?.({}, { x: 0, y: 0, zoom: 0.42 })} />
          <CanvasContextIdentityProbe />
          <button
            type="button"
            aria-label="simulate team asset drop"
            onClick={event => {
              let dropPrevented = false;
              const dataTransfer = {
                files: [],
                types: ['application/x-game-atelier-team-asset'],
                getData: (type: string) => (
                  type === 'application/x-game-atelier-team-asset'
                    ? JSON.stringify({ library_id: 'lib_0123456789abcdef', entry_id: 'ta-entry' })
                    : ''
                ),
                dropEffect: '',
              };
              onDragOver?.({ dataTransfer, preventDefault: () => {} });
              onDrop?.({ dataTransfer, clientX: 240, clientY: 180, preventDefault: () => { dropPrevented = true; } });
              event.currentTarget.dataset.dropEffect = dataTransfer.dropEffect;
              event.currentTarget.dataset.dropPrevented = String(dropPrevented);
            }}
          />
          <button
            type="button"
            aria-label="simulate file drop"
            onDrop={onDrop}
            onClick={event => {
              let overPrevented = false;
              let dropPrevented = false;
              const dataTransfer = {
                files: [new File(['x'], 'shot.png', { type: 'image/png' })],
                types: ['Files'],
                getData: () => '',
                dropEffect: '',
              };
              onDragOver?.({ dataTransfer, preventDefault: () => { overPrevented = true; } });
              onDrop?.({ dataTransfer, clientX: 200, clientY: 160, preventDefault: () => { dropPrevented = true; } });
              event.currentTarget.dataset.overPrevented = String(overPrevented);
              event.currentTarget.dataset.dropPrevented = String(dropPrevented);
            }}
          />
          {children}
        </div>
      );
    },
    useStoreApi: () => flowStoreApi,
    useReactFlow: () => ({
      screenToFlowPosition: ({ x, y }: { x: number; y: number }) => ({
        x: (x - flowViewport.x) / flowViewport.zoom, y: (y - flowViewport.y) / flowViewport.zoom,
      }),
      flowToScreenPosition: ({ x, y }: { x: number; y: number }) => ({
        x: x * flowViewport.zoom + flowViewport.x, y: y * flowViewport.zoom + flowViewport.y,
      }),
      fitView: vi.fn(),
      ...viewportHelpers,
      getZoom: () => flowViewport.zoom,
      zoomIn: vi.fn(),
      zoomOut: vi.fn(),
      zoomTo: vi.fn(),
    }),
    Background: ({ variant }: { variant: string }) => <div data-testid="flow-background" data-variant={variant} />,
    MiniMap: () => <div data-testid="flow-minimap" />,
    NodeResizer: ({ isVisible, maxWidth, maxHeight, onResizeStart, onResizeEnd }: {
      isVisible: boolean;
      maxWidth?: number;
      maxHeight?: number;
      onResizeStart?: (event: unknown, params: unknown) => void;
      onResizeEnd?: (event: unknown, params: { x: number; y: number; width: number; height: number }) => void;
    }) => isVisible ? (
      <>
        <button
          type="button"
          aria-label="simulate node resize"
          data-max-width={maxWidth}
          data-max-height={maxHeight}
          onClick={() => {
            onResizeStart?.({}, {});
            onResizeEnd?.({}, { x: 0, y: 0, width: 420, height: 260 });
          }}
        />
        <button
          type="button"
          aria-label="simulate oversize node resize"
          onClick={() => {
            onResizeStart?.({}, {});
            onResizeEnd?.({}, { x: 0, y: 0, width: 9000, height: 260 });
          }}
        />
      </>
    ) : null,
    NodeToolbar: ({ children, isVisible, ...props }: {
      children?: React.ReactNode;
      isVisible?: boolean;
    } & React.HTMLAttributes<HTMLDivElement>) => isVisible ? <div {...props}>{children}</div> : null,
    Handle: ({ type, children, ...props }: { type: 'source' | 'target'; children?: React.ReactNode; 'aria-label'?: string; 'data-magnetic-side'?: string }) => (
      <button type="button" data-magnetic-side={props['data-magnetic-side']} aria-label={props['aria-label'] ?? type}>{children}</button>
    ),
    Position: { Left: 'left', Right: 'right', Top: 'top', Bottom: 'bottom' },
    SelectionMode: { Partial: 'partial', Full: 'full' },
    BackgroundVariant: { Dots: 'dots', Lines: 'lines' },
  };
});

vi.mock('@/api/canvas', () => ({
  canvasDownloadUrl: vi.fn(() => '/download'),
  canvasMediaUrl: vi.fn(() => '/media'),
  canvasMediaUrlAtWidth: vi.fn(() => '/media'),
  canvasThumbnailWidth: vi.fn(() => 1024),
  cancelCanvasRun: vi.fn(),
  discardEmptyCanvasProject: vi.fn(async () => false),
  listCanvasAgentSessions: vi.fn(async () => ({ sessions: [], corrupt_session_ids: [] })),
  listCanvasAgentGenerationModels: vi.fn(async () => ({ models: [] })),
  listCanvasAgentChatModels: vi.fn(async () => ({ models: [] })),
  listCanvasAgentSkills: vi.fn(async () => ({ skills: [] })),
  getCanvasAgentSettings: vi.fn(async () => ({ confirm_above_cny: 1 })),
  createCanvasReversePromptConfig: vi.fn(),
  dismissCanvasCandidate: vi.fn(),
  getCanvasDocument: vi.fn(),
  getCanvasLocks: vi.fn(async () => ({ node_ids: [], revision: 0 })),
  updateCanvasLocks: vi.fn(),
  listCanvasJobs: vi.fn(),
  listCanvasProjects: vi.fn(),
  renameCanvasProject: vi.fn(),
  replaceCanvasNodeMedia: vi.fn(),
  resumeCanvasMjEdit: vi.fn(),
  pasteIntoCanvas: vi.fn(),
  reproduceIntoCanvas: vi.fn(),
  runCanvasMediaOperation: vi.fn(),
  saveCanvasDocument: vi.fn(),
  submitCanvasAngleRun: vi.fn(),
  submitCanvasLayerDecomposition: vi.fn(),
  saveCanvasImageEdit: vi.fn(),
  submitCanvasImageEdit: vi.fn(),
  submitCanvasReversePrompt: vi.fn(),
  submitCanvasRun: vi.fn(),
  uploadCanvasMedia: vi.fn(),
}));

vi.mock('@/api/canvasUi', () => ({
  getCanvasUiPreferences: vi.fn(),
  saveCanvasUiPreferences: vi.fn(),
}));

vi.mock('@/api/creationAssets', async importOriginal => {
  const original = await importOriginal<typeof import('@/api/creationAssets')>();
  return {
    ...original,
    insertCreationAssetIntoCanvas: vi.fn(),
    listCreationAssets: vi.fn(),
    markCreationAssetUsed: vi.fn(),
  };
});

vi.mock('@/api/teamLibraries', async importOriginal => {
  const original = await importOriginal<typeof import('@/api/teamLibraries')>();
  return {
    ...original,
    adoptTeamAsset: vi.fn(),
    listTeamLibraries: vi.fn(),
    listTeamAssets: vi.fn(),
    // 团队栏挂载就读显示名；不 mock 会发真实请求。画布用例不断言显示名，保持 pending：
    // resolve 的话 setDisplayName 落在 act 之外，每个团队栏用例多出 act 警告。
    fetchProfile: vi.fn(() => new Promise(() => {})),
    listRelatedTeamAssets: vi.fn().mockResolvedValue([]),
  };
});

vi.mock('@/api/keys', async importOriginal => {
  const original = await importOriginal<typeof import('@/api/keys')>();
  return { ...original, listKeys: vi.fn() };
});

/** 节点卡的 memo 挡不住 context 变化：provider 的 value 换一次引用，所有订阅它的节点卡就全部
 *  重渲染一次。所以「context 换了几次引用」就是 C1 要压住的那个数。探针挂在 ReactFlow mock 的
 *  children 里，正好在 provider 内部。 */
const canvasContextIdentities: unknown[] = [];
/** 每次交给 ReactFlow 的 edges 数组换引用就记一笔——xyflow 的 EdgeWrapper 按对象引用重渲染。 */
const flowEdgeIdentities: unknown[] = [];
/** 直接拿到 ReactFlow 收到的 onNodesChange：position / remove 这类变更没有对应的 UI 入口。 */
const flowHandlers: {
  nodesChange?: (changes: Array<{ id: string; type: string; selected?: boolean; position?: { x: number; y: number } }>) => void;
  edgesChange?: (changes: Array<{ id: string; type: 'select'; selected: boolean } | { id: string; type: 'remove' }>) => void;
} = {};

function CanvasContextIdentityProbe() {
  const value = useContext(CanvasNodeContext);
  if (canvasContextIdentities[canvasContextIdentities.length - 1] !== value) {
    canvasContextIdentities.push(value);
  }
  return null;
}

const imageDraft: CanvasGenerationDraft = {
  mode: 'image',
  prompt: '',
  input_policy: 'all_connected',
  model: 'gpt-image-2',
  alias: 'main',
  params: { n: 1, ratio: '1:1', quality: 'low', size: '2048x2048' },
  updated_at: '2026-08-26T00:00:00Z',
};

function textNode(id: string, title: string, versionId: string | null = null): CanvasTextNode {
  return {
    id,
    title,
    type: 'text',
    position: { x: 0, y: 0 },
    z_index: 0,
    data: {
      current_version_id: versionId,
      generation_draft: null,
      active_run_id: null,
      display: { scale: 'sm' },
    },
  };
}

function imageNode(id: string, title: string, draft: CanvasGenerationDraft | null = null): CanvasImageNode {
  return {
    id,
    title,
    type: 'image',
    position: { x: 320, y: 0 },
    z_index: 0,
    data: {
      current_version_id: null,
      generation_draft: draft,
      active_run_id: null,
      display: { fit: 'contain', free_resize: false },
    },
  };
}

const emptyDocument: CanvasDocument = {
  schema_version: 2,
  project_id: 'canvas-one',
  revision: 7,
  viewport: { x: 0, y: 0, zoom: 1 },
  settings: { background: 'none', show_image_info: true, show_minimap: true },
  nodes: [],
  connections: [],
  content_versions: {},
  updated_at: '2026-08-26T00:00:00Z',
};

function documentWith(overrides: Partial<CanvasDocument>): CanvasDocument {
  return { ...emptyDocument, ...overrides };
}

vi.mock('@/api/library', async original => ({ ...await original<typeof import('@/api/library')>(),
  listLibrary: vi.fn(async () => ({ subjects: [], items: {}, folders: [{ id: 'fld-choice', name: '包装终稿', parent_id: null, item_ids: [] }] })),
  libraryWrite: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listCreationAssets).mockResolvedValue({ revision: 0, assets: [] });
  canvasContextIdentities.length = 0;
  flowEdgeIdentities.length = 0;
  flowHandlers.nodesChange = undefined;
  flowHandlers.edgesChange = undefined;
  // jsdom 不实现 elementFromPoint，而连接拖到空白处要用它探测落点节点。
  document.elementFromPoint = () => null;
  // 编辑器只调 listCanvasProjects(true)（轻量分支，返回 CanvasProject[]）；
  // vi.mocked 取的是重载最后一条 CanvasProjectSummary[]，故此处显式转回轻量形状。
  vi.mocked(listCanvasProjects).mockResolvedValue([{
    schema_version: 2,
    project_id: 'canvas-one',
    categories: ['弹窗', '角色', '底图', '按钮', '图标', '字效'],
    category_spec_files: {},
    migrated_from_workshop: null,
    name: '列车短片',
    created_at: '2026-08-23T00:00:00Z',
    updated_at: '2026-08-23T00:00:00Z',
  } satisfies CanvasProject] as unknown as CanvasProjectSummary[]);
  vi.mocked(getCanvasDocument).mockResolvedValue(emptyDocument);
  vi.mocked(listCanvasJobs).mockResolvedValue([]);
  vi.mocked(getCanvasUiPreferences).mockResolvedValue(DEFAULT_CANVAS_UI_PREFERENCES);
  vi.mocked(saveCanvasDocument).mockImplementation(async (_id, payload) => payload);
  vi.mocked(listKeys).mockResolvedValue({
    keys: [{
      alias: 'main', provider: 'openai', base_url: null, access_key: '***', secret_key: null,
      capabilities: [], modalities: ['image'], notes: '', created_at: '2026-08-23T00:00:00Z',
      models: [{ id: 'gpt-image-2', name: 'GPT Image 2', modality: 'image' },
        { id: 'gpt-image-2.5', name: 'GPT Image 2.5', modality: 'image' }],
    }],
  });
});

function lastSavedDocument() {
  return vi.mocked(saveCanvasDocument).mock.calls.at(-1)?.[1];
}

it('resumes MJ editing after saving without blocking its own request', async () => {
  const node = imageNode('result', '局部修改');
  node.data.active_run_id = 'run-edit';
  const initial = documentWith({ nodes: [node] });
  const job = {
    job_id: 'job-edit', character_id: 'main', prompt: '修改选区', model: 'gpt-image-2',
    submitted_at: '2026-10-15T00:00:00Z', status: 'failed', kind: 'image', namespace: 'canvas',
    canvas_project_id: 'canvas-one', alias: 'main', provider: 'openai', output_paths: [], error: '暂停',
    params: { evolink_state: { poll_paused: true } },
    canvas_run: { run_id: 'run-edit', result_node_id: 'result', candidates: [], snapshot: {
      snapshot_version: 1, surface_node_id: 'result', result_node_id: 'result', mode: 'image',
      final_prompt: '修改选区', input_policy: 'all_connected', model: 'gpt-image-2', provider: 'openai',
      alias: 'main', normalized_params: {}, inputs: [], mask_version_id: null,
      submitted_at: '2026-10-15T00:00:00Z', submitted_by: { kind: 'user', actor_id: null }, request_fingerprint: 'f',
    } },
  } as unknown as Job;
  vi.mocked(getCanvasDocument).mockResolvedValue(initial);
  vi.mocked(listCanvasJobs).mockResolvedValue([job]);
  const resume = vi.mocked(resumeCanvasMjEdit);
  let complete: (result: Awaited<ReturnType<typeof resumeCanvasMjEdit>>) => void = () => undefined;
  resume.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByLabelText('simulate node select'));
  const trigger = await screen.findByRole('button', { name: '继续查询 MJ 原任务（不重新下单）' });
  fireEvent.click(trigger);
  await waitFor(() => expect(resume).toHaveBeenCalledWith('canvas-one', 'run-edit', 7));
  fireEvent.click(trigger);
  expect(resume).toHaveBeenCalledTimes(1);
  await act(async () => complete({ document: { ...initial, revision: 8 }, job: { ...job, status: 'pending' } }));
  expect(screen.queryByText('画布命令正在提交，请等待完成后再离开或执行其他操作。')).not.toBeInTheDocument();
});

it('keeps the non-image preview and its content mounted until the dialog exit animation ends', async () => {
  // Radix reads a live CSSStyleDeclaration. jsdom has no stylesheet animation lifecycle.
  const computedStyle = window.getComputedStyle;
  const style = vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
    const result = computedStyle(element, pseudo);
    if (element.matches('.dialog-in, .scrim-fade')) {
      Object.defineProperty(result, 'animationName', { get: () => element.getAttribute('data-state') });
    }
    return result;
  });
  onTestFinished(() => { style.mockRestore(); });
  const version = { version_id: 'text-v', kind: 'text' as const, text: '退场时保留的正文',
    created_at: '2026-08-26T00:00:00Z', sha256: 'a'.repeat(64), origin: { kind: 'user_edit' as const } };
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [textNode('text', '文本预览', version.version_id)], content_versions: { [version.version_id]: version },
  }));
  await renderReadyCanvas();
  fireEvent.click(screen.getByLabelText('simulate node select'));
  fireEvent.click(screen.getByRole('button', { name: '查看 文本预览 详情' }));
  const dialog = screen.getByRole('dialog', { name: '文本预览' });
  const body = within(dialog).getByText(version.text);
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
  expect(dialog).toHaveAttribute('data-state', 'closed');
  expect(body).toBeInTheDocument();
  fireEvent(dialog, Object.assign(new Event('animationend', { bubbles: true }), { animationName: 'closed' }));
  expect(dialog).not.toBeInTheDocument();
});

it('opens layer-stack details and inspects hidden layers without changing the canvas', async () => {
  const base = mockFileUpload(new File(['x'], 'base.png'), 7).version;
  const layer = { ...base, version_id: 'layer-detail', width: 80, height: 40 };
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [{ id: 'stack-detail', title: '拆分图层', type: 'layer_stack', position: { x: 0, y: 0 }, z_index: 0,
      data: { source_version_id: base.version_id, base_version_id: base.version_id, base_visible: true,
        prompt: '拆出头饰，保持原始色彩。', alias: null, model: null, resolution: 'auto', layers: [{ id: 'hidden-layer', name: '金色头饰的完整名称', description: '头饰细节说明',
          version_id: layer.version_id, visible: false, z_index: 1,
          bounding_box: { absolute: [20, 30, 100, 70], normalized: [0, 0, 1000, 1000] } }],
        active_run_id: null, error: null } }],
    content_versions: { [base.version_id]: base, [layer.version_id]: layer },
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByLabelText('simulate node select'));
  fireEvent.click(screen.getByRole('button', { name: /查看 拆分图层/ }));
  const dialog = await screen.findByRole('dialog', { name: '拆分图层' });
  expect(within(dialog).getByLabelText('拆分提示词')).toHaveTextContent('拆出头饰，保持原始色彩。');
  const stage = within(dialog).getByRole('img', { name: '拆分图层 合成预览' });
  expect(stage.querySelector('[data-layer-stack-part="hidden-layer"]')).toBeNull();
  expect(within(dialog).getByText('头饰细节说明')).toBeTruthy();
  // 通过独显（S）在不修改画布可见性的前提下单独检视隐藏图层。
  fireEvent.click(within(dialog).getByRole('button', { name: '独显金色头饰的完整名称' }));
  expect(stage.querySelector('[data-layer-stack-part="hidden-layer"]')).not.toBeNull();
  fireEvent.click(within(dialog).getByRole('button', { name: '退出独显' }));
  expect(stage.querySelector('[data-layer-stack-part="hidden-layer"]')).toBeNull();
  fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(saveCanvasDocument).not.toHaveBeenCalled();
});

function savedEditNode(): CanvasImageEditNode {
  return { id: 'edit', type: 'image_edit', title: '图片编辑', position: { x: 700, y: 0 }, z_index: 1,
    data: { source_node_id: 'original', source_version_id: 'source-v', mask_version_id: 'mask-v',
      reference_node_id: 'reference', reference_version_id: 'reference-v', active_run_id: null,
      generation_draft: { ...imageDraft, model: 'gpt-image-2.5' }, options: { mode: 'outpaint', width: 768, height: 768, x: 128, y: 128 },
      editor_state: { frame_ratio: '', strokes: [], frame: { width: 768, height: 768, x: 128, y: 128 } },
    } };
}
const editSourceVersion = { version_id: 'source-v', kind: 'image' as const, path: 'source.png', mime_type: 'image/png',
  width: 512, height: 512, bytes: 123, created_at: '2026-09-09T00:00:00Z', sha256: 'a'.repeat(64), origin: { kind: 'upload' as const, upload_id: 'source-upload' } };

it('creates a saved edit node before opening it and saves without a run or changing the source draft', async ({ onTestFinished }) => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const original = imageNode('original', '原图', imageDraft);
  original.data.current_version_id = 'source-v';
  const initial = documentWith({ nodes: [original], content_versions: { 'source-v': editSourceVersion } });
  const edit = savedEditNode();
  edit.data.generation_draft = null; edit.data.mask_version_id = null;
  edit.data.reference_node_id = null; edit.data.reference_version_id = null;
  vi.mocked(getCanvasDocument).mockResolvedValue(initial);
  vi.mocked(saveCanvasImageEdit).mockImplementation(async (_project, payload) => ({ node_id: 'edit',
    document: { ...initial, revision: payload.expected_revision + 1,
      nodes: [original, { ...edit, data: { ...edit.data, generation_draft: payload.generation_draft,
        options: payload.options, editor_state: payload.editor_state } }],
      connections: [{ id: 'origin-edit', role: 'material', source_node_id: 'original', target_node_id: 'edit' }],
    } }));
  await renderReadyCanvas();
  act(() => (canvasContextIdentities.at(-1) as CanvasNodeContextValue).openMaskEdit(original));
  await screen.findByRole('dialog', { name: '局部修改' });
  expect(saveCanvasImageEdit).toHaveBeenCalledWith('canvas-one', expect.objectContaining({ source_node_id: 'original',
    source_version_id: 'source-v', generation_draft: null }), null);
  expect(submitCanvasImageEdit).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('编辑提示词'), { target: { value: '保留到下次' } });
  fireEvent.click(screen.getByRole('button', { name: '关闭编辑器' }));
  await waitFor(() => expect(saveCanvasImageEdit).toHaveBeenCalledTimes(2));
  expect(vi.mocked(saveCanvasImageEdit).mock.calls[1][1]).toMatchObject({ node_id: 'edit', generation_draft: { prompt: '保留到下次' } });
  expect(submitCanvasRun).not.toHaveBeenCalled();
  expect(submitCanvasImageEdit).not.toHaveBeenCalled();
  expect(original.data.generation_draft).toEqual(imageDraft);
});

it('preserves fixed versions when copying edit nodes within and across canvases', async () => {
  const edit = savedEditNode();
  const original = imageNode('original', '原图');
  const reference = imageNode('reference', '参考');
  const initial = documentWith({ nodes: [original, reference, edit], content_versions: { 'source-v': editSourceVersion } });
  vi.mocked(getCanvasDocument).mockResolvedValue(initial);
  await renderReadyCanvas();
  const serialized = (projectId: string) => JSON.stringify({ schema_version: 1, source_project_id: projectId,
    nodes: [edit], connections: [] });
  fireEvent.paste(window, { clipboardData: { getData: (type: string) => type === 'application/x-game-atelier-canvas-nodes' ? serialized('canvas-one') : '', items: [] } });
  await waitFor(() => expect(lastSavedDocument()?.nodes).toHaveLength(4));
  const copied = lastSavedDocument()!.nodes.find(node => node.type === 'image_edit' && node.id !== 'edit')!;
  expect(copied.data).toMatchObject({ source_node_id: 'original', reference_node_id: 'reference',
    source_version_id: 'source-v', mask_version_id: 'mask-v', reference_version_id: 'reference-v', active_run_id: null });
  expect(lastSavedDocument()!.connections.filter(edge => edge.target_node_id === copied.id)).toEqual([
    expect.objectContaining({ source_node_id: 'original', role: 'material' }),
  ]);
  vi.mocked(pasteIntoCanvas).mockImplementation(async input => ({ ...lastSavedDocument()!, revision: input.documentRevision + 1,
    nodes: [...lastSavedDocument()!.nodes, ...input.nodes], connections: [...lastSavedDocument()!.connections, ...input.connections] }));
  fireEvent.paste(window, { clipboardData: { getData: (type: string) => type === 'application/x-game-atelier-canvas-nodes' ? serialized('other') : '', items: [] } });
  await waitFor(() => expect(pasteIntoCanvas).toHaveBeenCalledOnce());
  expect(vi.mocked(pasteIntoCanvas).mock.calls[0][0].nodes[0].data).toMatchObject({ source_node_id: null, reference_node_id: null,
    source_version_id: 'source-v', mask_version_id: 'mask-v', reference_version_id: 'reference-v', active_run_id: null });
});

it('copies edit references as fixed data without adding a reference provenance line', async () => {
  const nodes = [imageNode('original', '原图'), imageNode('reference', '参考'), savedEditNode()];
  const connections = ['original', 'reference'].map(id => ({ id: `${id}-edit`, role: 'material' as const,
    source_node_id: id, target_node_id: 'edit' }));
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({ nodes, connections }));
  await renderReadyCanvas();
  const serialized = JSON.stringify({ schema_version: 1, source_project_id: 'canvas-one', nodes, connections });
  fireEvent.paste(window, { clipboardData: { getData: (type: string) => type === 'application/x-game-atelier-canvas-nodes' ? serialized : '', items: [] } });
  await waitFor(() => expect(lastSavedDocument()?.nodes).toHaveLength(6));
  const copied = lastSavedDocument()!.nodes.find(node => node.type === 'image_edit' && node.id !== 'edit')!;
  const source = lastSavedDocument()!.nodes.find(node => node.title === '原图' && node.id !== 'original')!;
  const reference = lastSavedDocument()!.nodes.find(node => node.title === '参考' && node.id !== 'reference')!;
  expect(copied.data).toMatchObject({ source_node_id: source.id, reference_node_id: reference.id, reference_version_id: 'reference-v' });
  expect(lastSavedDocument()!.connections.filter(edge => edge.target_node_id === copied.id)).toEqual([
    expect.objectContaining({ source_node_id: source.id, role: 'material' }),
  ]);
});

it('merges a new edit result without overwriting newer edit settings or old results', async () => {
  const edit = savedEditNode();
  const oldResult = imageNode('old-result', '旧结果');
  const initial = documentWith({ nodes: [edit, oldResult], content_versions: { 'source-v': editSourceVersion } });
  vi.mocked(getCanvasDocument).mockResolvedValue(initial);
  let complete: (value: Awaited<ReturnType<typeof submitCanvasImageEdit>>) => void = () => undefined;
  vi.mocked(submitCanvasImageEdit).mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
  await renderReadyCanvas();
  let request: Promise<boolean> | undefined;
  act(() => { request = (canvasContextIdentities.at(-1) as CanvasNodeContextValue).submitImageEdit?.('edit'); });
  await waitFor(() => expect(submitCanvasImageEdit).toHaveBeenCalledWith('canvas-one', 'edit', 7, 1));
  act(() => (canvasContextIdentities.at(-1) as CanvasNodeContextValue).updateNode('edit', node => node.type === 'image_edit'
    ? { ...node, data: { ...node.data, generation_draft: { ...imageDraft, prompt: '下一轮的新修改' } } } : node));
  const result = imageNode('new-result', '新结果');
  result.data.active_run_id = 'run-edit';
  const job = {
    job_id: 'job-edit', character_id: 'main', prompt: '', model: 'gpt-image-2', params: {},
    submitted_at: '2026-10-15T00:00:00Z', status: 'pending', kind: 'image', namespace: 'canvas',
    canvas_project_id: 'canvas-one', alias: 'main', provider: 'openai', output_paths: [], error: null,
    canvas_run: { run_id: 'run-edit', result_node_id: 'new-result', candidates: [], snapshot: {
      snapshot_version: 1, surface_node_id: 'edit', result_node_id: 'new-result', mode: 'image',
      final_prompt: '', input_policy: 'all_connected', model: 'gpt-image-2', provider: 'openai', alias: 'main',
      normalized_params: { image_edit: { mode: 'inpaint' } }, inputs: [], mask_version_id: 'mask-v', submitted_at: '2026-10-15T00:00:00Z',
      submitted_by: { kind: 'user', actor_id: null }, request_fingerprint: 'f',
    } },
  } as Job;
  await act(async () => {
    complete({ job, document: { ...initial, revision: 8, nodes: [
      { ...edit, data: { ...edit.data, active_run_id: 'run-edit' } }, oldResult, result,
    ], connections: [{ id: 'new-edge', role: 'material', source_node_id: 'edit', target_node_id: 'new-result' }] } });
    await request;
  });
  await waitFor(() => expect(lastSavedDocument()?.nodes).toHaveLength(3));
  expect(lastSavedDocument()!.nodes.find(node => node.id === 'edit')!.data).toMatchObject({
    active_run_id: 'run-edit', generation_draft: { prompt: '下一轮的新修改' },
  });
  expect(lastSavedDocument()!.nodes.find(node => node.id === 'old-result')).toEqual(oldResult);
  expect(lastSavedDocument()!.connections).toContainEqual({ id: 'new-edge', role: 'material', source_node_id: 'edit', target_node_id: 'new-result' });
});

it('undoes and redoes a configuration saved during an edit run without reverting completed results', async ({ onTestFinished }) => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const state = vi.spyOn(connection, 'useConnectionState').mockReturnValue({ phase: 'ready', generation: 1, editing: true, message: null });
  const events = createTestEventStream();
  vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(events.open())));
  onTestFinished(() => { vi.unstubAllGlobals(); state.mockRestore(); });
  const edit = savedEditNode();
  edit.data.active_run_id = 'run-edit';
  const result = imageNode('result', '结果');
  result.data.active_run_id = 'run-edit';
  const pending = {
    job_id: 'job-edit', character_id: 'main', prompt: '', model: 'gpt-image-2', params: {},
    submitted_at: '2026-10-15T00:00:00Z', status: 'pending', kind: 'image', namespace: 'canvas',
    canvas_project_id: 'canvas-one', alias: 'main', provider: 'openai', output_paths: [], error: null,
    canvas_run: { run_id: 'run-edit', result_node_id: 'result',
      candidates: [{ candidate_id: 'candidate', status: 'pending', index: 0, version_id: null, error: null }],
      snapshot: { snapshot_version: 1, surface_node_id: 'edit', result_node_id: 'result', mode: 'image',
        final_prompt: '', input_policy: 'all_connected', model: 'gpt-image-2', provider: 'openai', alias: 'main',
        normalized_params: { image_edit: { mode: 'inpaint' } }, inputs: [], mask_version_id: 'mask-v', submitted_at: '2026-10-15T00:00:00Z',
        submitted_by: { kind: 'user', actor_id: null }, request_fingerprint: 'f',
      } },
  } as Job;
  const initial = documentWith({ nodes: [edit, result], content_versions: { 'source-v': editSourceVersion },
    connections: [{ id: 'edit-result', role: 'material', source_node_id: 'edit', target_node_id: 'result' }] });
  let savedEdit = edit;
  vi.mocked(getCanvasDocument).mockResolvedValue(initial);
  vi.mocked(listCanvasJobs).mockResolvedValue([pending]);
  vi.mocked(saveCanvasImageEdit).mockImplementation(async (_project, payload) => {
    savedEdit = { ...edit, data: { ...edit.data, generation_draft: payload.generation_draft,
      options: payload.options, editor_state: payload.editor_state } };
    return { node_id: 'edit', document: { ...initial, revision: 8, nodes: [savedEdit, result] } };
  });
  await renderReadyCanvas();
  await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith('/events', expect.anything()));
  act(() => (canvasContextIdentities.at(-1) as CanvasNodeContextValue).openImageEdit?.('edit'));
  await screen.findByRole('dialog', { name: '扩图' });
  fireEvent.change(screen.getByLabelText('编辑提示词'), { target: { value: '下一轮配置' } });
  fireEvent.click(screen.getByRole('button', { name: '关闭编辑器' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '扩图' })).not.toBeInTheDocument());
  expect(saveCanvasImageEdit).toHaveBeenCalledOnce();
  const completedVersion = { ...editSourceVersion, version_id: 'completed-v',
    origin: { kind: 'job_output' as const, job_id: 'job-edit', candidate_id: 'candidate' } };
  const completed: Job = { ...pending, status: 'done', output_paths: ['result.png'], canvas_run: { ...pending.canvas_run!,
    candidates: [{ candidate_id: 'candidate', status: 'succeeded', index: 0, version_id: 'completed-v', error: null }] } };
  vi.mocked(listCanvasJobs).mockResolvedValue([completed]);
  vi.mocked(getCanvasDocument).mockResolvedValue({ ...initial, revision: 9,
    nodes: [{ ...savedEdit, data: { ...savedEdit.data, active_run_id: null } },
      { ...result, data: { ...result.data, active_run_id: null, current_version_id: 'completed-v' } }],
    content_versions: { ...initial.content_versions, 'completed-v': completedVersion },
  });
  await act(async () => { events.emit('job-changed', { job_id: 'job-edit', status: 'done' }); });
  await waitFor(() => expect((canvasContextIdentities.at(-1) as CanvasNodeContextValue).resolveVersion('completed-v')).toEqual(completedVersion));
  fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
  await waitFor(() => expect(lastSavedDocument()?.nodes.find(node => node.id === 'edit')?.data).toMatchObject({
    generation_draft: { prompt: '' }, active_run_id: null,
  }));
  expect(lastSavedDocument()!.nodes.find(node => node.id === 'result')!.data).toMatchObject({ active_run_id: null, current_version_id: 'completed-v' });
  expect(lastSavedDocument()!.content_versions['completed-v']).toEqual(completedVersion);
  fireEvent.keyDown(window, { key: 'z', ctrlKey: true, shiftKey: true });
  await waitFor(() => expect(lastSavedDocument()?.nodes.find(node => node.id === 'edit')?.data).toMatchObject({
    generation_draft: { prompt: '下一轮配置' }, active_run_id: null,
  }));
  expect(lastSavedDocument()!.nodes.find(node => node.id === 'result')!.data).toMatchObject({ active_run_id: null, current_version_id: 'completed-v' });
  expect(lastSavedDocument()!.connections).toEqual(initial.connections);
});

it('expands a multi-image result stack whose last image arrived alone with the terminal sync', async ({ onTestFinished }) => {
  // 逐张提交的多图：第 1 张那一轮认领了封面，终态那一轮服务端已清掉封面的 active_run_id，
  // 新版本又不挂在封面上。canvas-document-changed 晚到或丢失时，只有这条同步能把封面收回来。
  const state = vi.spyOn(connection, 'useConnectionState').mockReturnValue({ phase: 'ready', generation: 1, editing: true, message: null });
  const events = createTestEventStream();
  vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(events.open())));
  onTestFinished(() => { vi.unstubAllGlobals(); state.mockRestore(); });
  const version = (id: string, index: number) => ({ ...generatedVersion, version_id: id,
    origin: { kind: 'job_output' as const, job_id: 'job-four', candidate_id: `c-${index}` } });
  const versionIds = ['v-1', 'v-2', 'v-3', 'v-4'];
  const cover = imageNode('cover', '封面');
  cover.data.active_run_id = 'run-four';
  cover.data.current_version_id = 'v-1';
  const pending = {
    job_id: 'job-four', character_id: 'main', prompt: '', model: 'gpt-image-2', params: { n: 4 },
    submitted_at: '2026-11-25T00:00:00Z', status: 'pending', kind: 'image', namespace: 'canvas',
    canvas_project_id: 'canvas-one', alias: 'main', provider: 'openai', output_paths: [], error: null,
    canvas_run: { run_id: 'run-four', result_node_id: 'cover',
      candidates: versionIds.map((id, index) => ({ candidate_id: `c-${index}`, index, error: null,
        status: index === 0 ? 'succeeded' : 'pending', version_id: index === 0 ? id : null })),
      snapshot: { snapshot_version: 1, surface_node_id: 'cover', result_node_id: 'cover', mode: 'image',
        final_prompt: '', input_policy: 'all_connected', model: 'gpt-image-2', provider: 'openai', alias: 'main',
        normalized_params: {}, inputs: [], mask_version_id: null, submitted_at: '2026-11-25T00:00:00Z',
        submitted_by: { kind: 'user', actor_id: null }, request_fingerprint: 'f',
      } },
  } as unknown as Job;
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({ revision: 8, nodes: [cover],
    content_versions: { 'v-1': version('v-1', 0) } }));
  vi.mocked(listCanvasJobs).mockResolvedValue([pending]);
  await renderReadyCanvas();
  await waitFor(() => expect(getCanvasDocument).toHaveBeenCalledTimes(2));

  const done = { ...pending, status: 'done', output_paths: versionIds.map(id => `${id}.png`), canvas_run: {
    ...pending.canvas_run!, candidates: versionIds.map((id, index) => ({
      candidate_id: `c-${index}`, index, status: 'succeeded', version_id: id, error: null })),
  } } as Job;
  vi.mocked(listCanvasJobs).mockResolvedValue([done]);
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({ revision: 11,
    nodes: [{ ...cover, data: { ...cover.data, active_run_id: null } }],
    content_versions: Object.fromEntries(versionIds.map((id, index) => [id, version(id, index)])) }));
  await act(async () => { events.emit('job-changed', { job_id: 'job-four', status: 'done' }); });

  await waitFor(() => expect(lastSavedDocument()?.nodes.find(node => node.id === 'cover')?.data)
    .toMatchObject({ result_stack: { run_id: 'run-four' } }));
  const saved = lastSavedDocument()!.nodes.find(node => node.id === 'cover') as CanvasImageNode;
  expect(saved.data.active_run_id).toBeNull();
  const members = saved.data.result_stack!.member_node_ids;
  expect(members).toHaveLength(3);
  act(() => (canvasContextIdentities.at(-1) as CanvasNodeContextValue).toggleResultStack?.('cover'));
  await waitFor(() => {
    for (const id of members) expect(screen.getByRole('button', { name: `flow-node-${id}` })).not.toHaveAttribute('data-hidden');
  });
});

it.each([
  { completed: false, historySide: 'past' }, { completed: true, historySide: 'past' },
  { completed: false, historySide: 'future' }, { completed: true, historySide: 'future' },
])('retains newly generated edit results across movement history ($historySide, completed=$completed)', async ({ completed, historySide }) => {
  const state = vi.spyOn(connection, 'useConnectionState').mockReturnValue({ phase: 'ready', generation: 1, editing: true, message: null });
  const events = createTestEventStream();
  vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(events.open())));
  onTestFinished(() => { vi.unstubAllGlobals(); state.mockRestore(); });
  const edit = savedEditNode();
  const initial = documentWith({ nodes: [edit], content_versions: { 'source-v': editSourceVersion } });
  vi.mocked(getCanvasDocument).mockResolvedValue(initial);
  await renderReadyCanvas();
  await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith('/events', expect.anything()));
  act(() => (canvasContextIdentities.at(-1) as CanvasNodeContextValue).recordHistory());
  act(() => flowHandlers.nodesChange?.([{ id: 'edit', type: 'position', position: { x: 960, y: 40 } }]));
  await waitFor(() => expect(lastSavedDocument()?.nodes[0].position).toEqual({ x: 960, y: 40 }));
  if (historySide === 'future') {
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    await waitFor(() => expect(lastSavedDocument()?.nodes[0].position).toEqual(edit.position));
  }
  const beforeRun = lastSavedDocument()!;
  const result = imageNode('result', '新结果');
  result.data.active_run_id = 'run-edit';
  const pending = {
    job_id: 'job-edit', character_id: 'main', prompt: '', model: 'gpt-image-2', params: {},
    submitted_at: '2026-10-15T00:00:00Z', status: 'pending', kind: 'image', namespace: 'canvas',
    canvas_project_id: 'canvas-one', alias: 'main', provider: 'openai', output_paths: [], error: null,
    canvas_run: { run_id: 'run-edit', result_node_id: 'result',
      candidates: [{ candidate_id: 'candidate', status: 'pending', index: 0, version_id: null, error: null }],
      snapshot: { snapshot_version: 1, surface_node_id: 'edit', result_node_id: 'result', mode: 'image',
        final_prompt: '', input_policy: 'all_connected', model: 'gpt-image-2', provider: 'openai', alias: 'main',
        normalized_params: { image_edit: { mode: 'inpaint' } }, inputs: [], mask_version_id: 'mask-v', submitted_at: '2026-10-15T00:00:00Z',
        submitted_by: { kind: 'user', actor_id: null }, request_fingerprint: 'f',
      } },
  } as Job;
  const material = { id: 'edit-result', role: 'material' as const, source_node_id: 'edit', target_node_id: 'result' };
  const running = { ...beforeRun, revision: 8, nodes: [
    { ...edit, position: beforeRun.nodes[0].position, data: { ...edit.data, active_run_id: 'run-edit' } }, result,
  ], connections: [material] };
  vi.mocked(listCanvasJobs).mockResolvedValue([pending]);
  vi.mocked(submitCanvasImageEdit).mockResolvedValue({ job: pending, document: running });
  await act(async () => {
    expect(await (canvasContextIdentities.at(-1) as CanvasNodeContextValue).submitImageEdit?.('edit')).toBe(true);
  });
  const completedVersion = { ...editSourceVersion, version_id: 'completed-v',
    origin: { kind: 'job_output' as const, job_id: 'job-edit', candidate_id: 'candidate' } };
  if (completed) {
    vi.mocked(listCanvasJobs).mockResolvedValue([{ ...pending, status: 'done', output_paths: ['result.png'], canvas_run: {
      ...pending.canvas_run!, candidates: [{ candidate_id: 'candidate', status: 'succeeded', index: 0, version_id: 'completed-v', error: null }],
    } }]);
    vi.mocked(getCanvasDocument).mockResolvedValue({ ...running, revision: 9, nodes: [
      { ...edit, position: beforeRun.nodes[0].position, data: { ...edit.data, active_run_id: null } },
      { ...result, data: { ...result.data, active_run_id: null, current_version_id: 'completed-v' } },
    ], content_versions: { ...initial.content_versions, 'completed-v': completedVersion } });
    await act(async () => { events.emit('job-changed', { job_id: 'job-edit', status: 'done' }); });
    await waitFor(() => expect((canvasContextIdentities.at(-1) as CanvasNodeContextValue).resolveVersion('completed-v')).toEqual(completedVersion));
  }
  for (const redo of [historySide === 'future', historySide !== 'future']) {
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true, shiftKey: redo });
    await waitFor(() => expect(lastSavedDocument()?.nodes.find(node => node.id === 'edit')?.position)
      .toEqual(redo ? { x: 960, y: 40 } : edit.position));
    expect(lastSavedDocument()!.nodes.find(node => node.id === 'result')?.data).toMatchObject({
      active_run_id: completed ? null : 'run-edit', current_version_id: completed ? 'completed-v' : null,
    });
    expect(lastSavedDocument()!.connections).toEqual([material]);
    if (completed) expect(lastSavedDocument()!.content_versions['completed-v']).toEqual(completedVersion);
  }
  if (completed) {
    act(() => flowHandlers.nodesChange?.([{ id: 'result', type: 'remove' }]));
    await waitFor(() => expect(lastSavedDocument()?.nodes).toHaveLength(1));
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
    await waitFor(() => expect(lastSavedDocument()?.nodes).toHaveLength(2));
    expect(lastSavedDocument()!.nodes.find(node => node.id === 'result')?.data).toMatchObject({ current_version_id: 'completed-v', active_run_id: null });
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(lastSavedDocument()?.nodes).toHaveLength(1));
    expect(lastSavedDocument()!.connections).toEqual([]);
  }
});

it('renders solid material links without counting upstream originals and preserves their role when copied', async () => {
  const original = imageNode('original', '原图');
  original.data.current_version_id = 'original-version';
  const processed = imageNode('processed', '处理后的素材', imageDraft);
  processed.data.current_version_id = 'processed-version';
  const version = { version_id: 'original-version', kind: 'image' as const, path: 'source.png', mime_type: 'image/png',
    width: 512, height: 512, bytes: 123, created_at: '2026-09-09T00:00:00Z', sha256: 'a'.repeat(64), origin: { kind: 'upload' as const, upload_id: 'source-upload' } };
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [original, processed, imageNode('result', '生成结果', imageDraft)],
    connections: [
      { id: 'material', role: 'material', source_node_id: 'original', target_node_id: 'processed' },
      { id: 'input', role: 'input', source_node_id: 'processed', target_node_id: 'result' },
    ], content_versions: { 'original-version': version, 'processed-version': { ...version, version_id: 'processed-version' } },
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');
  const context = canvasContextIdentities.at(-1) as CanvasNodeContextValue;
  expect(context.mentionReferencesByNodeId.get('processed')).toEqual([]);
  expect(context.mentionReferencesByNodeId.get('result')).toEqual([expect.objectContaining({ nodeId: 'processed', label: '图片1' })]);
  const edges = flowEdgeIdentities.at(-1) as Array<{ id: string; className: string; ariaLabel: string }>;
  expect(edges.find(edge => edge.id === 'material')).toMatchObject({ className: 'canvas-input-edge', ariaLabel: '素材来源：原图 → 处理后的素材' });
  fireEvent.keyDown(window, { key: 'a', metaKey: true });
  const clipboard = new Map<string, string>();
  fireEvent.copy(window, { clipboardData: { setData: (type: string, value: string) => clipboard.set(type, value) } });
  fireEvent.paste(window, { clipboardData: { getData: (type: string) => clipboard.get(type) ?? '', items: [] } });
  await waitFor(() => expect(lastSavedDocument()?.nodes).toHaveLength(6));
  expect(lastSavedDocument()?.connections.map(edge => edge.role)).toEqual(['material', 'input', 'material', 'input']);
});

it('pastes nodes copied from another canvas through the server and adopts the returned document', async () => {
  const existing = imageNode('existing', '已有');
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({ nodes: [existing] }));
  const foreign = { ...imageNode('foreign-node', '别处的卡面'), position: { x: 10, y: 20 } };
  foreign.data.current_version_id = 'foreign-version';
  vi.mocked(pasteIntoCanvas).mockImplementation(async input => documentWith({
    revision: input.documentRevision + 1,
    nodes: [existing, ...input.nodes.map(node => (
      node.type === 'image'
        ? { ...node, data: { ...node.data, current_version_id: 'copied-version' } }
        : node
    ))],
    connections: input.connections,
    content_versions: { 'copied-version': { version_id: 'copied-version', kind: 'image', path: 'uploads/x.png', mime_type: 'image/png',
      width: 64, height: 64, bytes: 10, created_at: '2026-09-24T00:00:00Z', sha256: 'b'.repeat(64), origin: { kind: 'upload', upload_id: 'x' } } },
  }));
  await renderReadyCanvas();

  const serialized = JSON.stringify({ schema_version: 1, source_project_id: 'canvas-two', nodes: [foreign], connections: [] });
  fireEvent.paste(window, { clipboardData: { getData: (type: string) => (type === 'application/x-game-atelier-canvas-nodes' ? serialized : ''), items: [] } });

  await waitFor(() => expect(pasteIntoCanvas).toHaveBeenCalledTimes(1));
  const call = vi.mocked(pasteIntoCanvas).mock.calls[0][0];
  expect(call).toMatchObject({ projectId: 'canvas-one', sourceProjectId: 'canvas-two', documentRevision: 7 });
  expect(call.nodes).toHaveLength(1);
  expect(call.nodes[0].id).not.toBe('foreign-node');
  expect(call.nodes[0].data).toMatchObject({ current_version_id: 'foreign-version' });
  await waitFor(() => expect(lastSavedDocument()?.nodes).toHaveLength(2));
  const saved = lastSavedDocument()!;
  expect(saved.content_versions).toHaveProperty('copied-version');
  expect(saved.nodes.map(node => node.title)).toEqual(['已有', '别处的卡面']);
});

it('keeps an open node dialog mounted on resize without moving a visible node or changing zoom', async ({ onTestFinished }) => {
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({ nodes: [textNode('script', '剧本')] }));
  flowViewport.tracking = true;
  const dialog = document.createElement('div');
  dialog.setAttribute('role', 'dialog');
  dialog.dataset.canvasDialogNode = 'script';
  dialog.dataset.state = 'open';
  onTestFinished(() => {
    dialog.remove();
    Object.assign(flowViewport, { tracking: false, x: 0, y: 0, zoom: 1 });
  });
  await renderReadyCanvas();
  const region = screen.getByLabelText('画布编辑器 列车短片');
  const owner = await screen.findByRole('button', { name: 'flow-node-script' });
  owner.dataset.canvasNodeId = 'script';
  vi.spyOn(region, 'getBoundingClientRect').mockReturnValue(new DOMRect(12, 0, 390, 600));
  vi.spyOn(owner, 'getBoundingClientRect').mockReturnValue(new DOMRect(612, 132, 240, 160));
  fireEvent.resize(window);
  expect(flowViewport.x).toBe(0);
  document.body.append(dialog);
  fireEvent.resize(window);
  await waitFor(() => expect(flowViewport.x).toBe(-525));
  expect(flowViewport).toMatchObject({ y: 0, zoom: 1 });
  vi.mocked(owner.getBoundingClientRect).mockReturnValue(new DOMRect(87, 132, 240, 160));
  fireEvent.resize(window);
  await act(async () => {});
  expect(flowViewport.x).toBe(-525);
});

it('reveals an offscreen same-canvas paste without zooming or calling the paste server', async ({ onTestFinished }) => {
  const node = { ...imageNode('local', '本地'), size: { width: 240, height: 160 } };
  const blocker = { ...textNode('busy', '占位'), position: { x: 0, y: 0 }, size: { width: 800, height: 600 } };
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({ nodes: [node, blocker] }));
  flowViewport.tracking = true;
  onTestFinished(() => { Object.assign(flowViewport, { tracking: false, x: 0, y: 0, zoom: 1 }); });
  await renderReadyCanvas();
  vi.spyOn(screen.getByLabelText('画布编辑器 列车短片'), 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600));
  const serialized = JSON.stringify({ schema_version: 1, source_project_id: 'canvas-one', nodes: [node], connections: [] });
  fireEvent.paste(window, { clipboardData: { getData: (type: string) => (type === 'application/x-game-atelier-canvas-nodes' ? serialized : ''), items: [] } });
  await waitFor(() => expect(lastSavedDocument()?.nodes).toHaveLength(3));
  const pasted = lastSavedDocument()!.nodes[2];
  expect(pasted.title).toBe('本地');
  expect(flowViewport.zoom).toBe(1);
  expect(pasted.position.x + flowViewport.x).toBeGreaterThanOrEqual(24);
  expect(pasted.position.x + flowViewport.x + 240).toBeLessThanOrEqual(776);
  expect(pasted.position.y + flowViewport.y).toBeGreaterThanOrEqual(24);
  expect(pasted.position.y + flowViewport.y + 160).toBeLessThanOrEqual(576);
  expect(pasteIntoCanvas).not.toHaveBeenCalled();
});

it('derives read-only named layer ownership lines and removes them only when the binding is removed', async () => {
  const material = imageNode('material', '活动标题');
  const stack: CanvasNode = { id: 'stack', type: 'layer_stack', title: '拆分图层', position: { x: 0, y: 0 }, z_index: 0,
    data: { source_version_id: 'source', base_version_id: null, base_visible: true, prompt: '', alias: null, model: null,
      resolution: 'auto', active_run_id: null, error: null, layers: [{ id: 'title', version_id: 'version', material_node_id: 'material',
        name: '活动标题', description: '', visible: true, z_index: 1, bounding_box: { absolute: [0, 0, 10, 10], normalized: [0, 0, 1000, 1000] } }] } };
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({ nodes: [stack, material] }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');
  const edges = () => flowEdgeIdentities.at(-1) as Array<{ id: string; selected: boolean; deletable: boolean; label?: string }>;
  expect(edges()).toEqual([expect.objectContaining({ id: 'layer-material:stack:layer:title', ariaLabel: '素材来源：拆分图层 · 活动标题 → 活动标题', deletable: false, selectable: false })]);
  expect(edges()[0].label).toBeUndefined();
  act(() => flowHandlers.edgesChange?.([{ id: edges()[0].id, type: 'select', selected: true }]));
  expect(edges()[0].selected).toBe(false);
  act(() => flowHandlers.edgesChange?.([{ id: edges()[0].id, type: 'remove' }]));
  expect(edges()).toHaveLength(1);
  expect(saveCanvasDocument).not.toHaveBeenCalled();
  act(() => flowHandlers.nodesChange?.([{ id: 'material', type: 'remove' }]));
  await waitFor(() => expect(lastSavedDocument()?.nodes).toHaveLength(1));
  expect(edges()).toEqual([]);
  expect(lastSavedDocument()?.connections).toEqual([]);
  expect(lastSavedDocument()?.nodes[0]).toMatchObject({ data: { layers: [{ material_node_id: null }] } });
});

it.each([false, true])('configures an existing MCP text node with no draft (narrow=%s)', async narrow => {
  const matchMedia = vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
    matches: narrow && query === '(max-width: 767px)', media: query,
    onchange: null, addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  }));
  const original = documentWith({
    nodes: [textNode('mcp-text', 'MCP 正文', 'mcp-version'), textNode('source', '输入', 'source-version')],
    connections: [{ id: 'input', role: 'input', source_node_id: 'source', target_node_id: 'mcp-text' }],
    content_versions: {
      'mcp-version': { version_id: 'mcp-version', kind: 'text', text: '保留已有正文',
        created_at: '2026-08-26T00:00:00Z', sha256: 'a'.repeat(64), origin: { kind: 'user_edit' } },
      'source-version': { version_id: 'source-version', kind: 'text', text: '保留输入连接',
        created_at: '2026-08-26T00:00:00Z', sha256: 'b'.repeat(64), origin: { kind: 'user_edit' } },
    },
  });
  vi.mocked(getCanvasDocument).mockResolvedValue(original);
  vi.mocked(listKeys).mockResolvedValue({ keys: [{
    alias: 'text-key', provider: 'openai', base_url: null, access_key: '***', secret_key: null,
    capabilities: [], notes: '', created_at: '2026-08-26T00:00:00Z',
    models: [{ id: 'gpt-5', name: 'GPT 5', modality: 'text', protocol: 'openai' }],
  }] });
  vi.mocked(getCanvasUiPreferences).mockResolvedValue({
    ...DEFAULT_CANVAS_UI_PREFERENCES,
    generation_defaults: { ...DEFAULT_CANVAS_UI_PREFERENCES.generation_defaults,
      text: { selection: { alias: 'text-key', model: 'gpt-5' }, params: { n: 2, temperature: 0.4 } } },
  });
  vi.mocked(submitCanvasRun).mockRejectedValue(new Error('mock submission reached'));
  try {
    render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'flow-node-mcp-text' }));
    // 有正文的文本节点默认打开「内容」页，生成设置在「生成」页。
    fireEvent.click(await screen.findByRole('radio', { name: '生成' }));
    const panel = await screen.findByRole('region', { name: '文本设置' });
    expect(within(panel).getByRole('button', { name: '选择生成模型' })).toHaveTextContent('GPT 5');
    expect(saveCanvasDocument).not.toHaveBeenCalled();
    expect(submitCanvasRun).not.toHaveBeenCalled();
    const prompt = within(panel).getByRole('combobox', { name: '提示词' });
    fireEvent.input(prompt, { target: { textContent: '扩写这段描述' } });
    await waitFor(() => expect(lastSavedDocument()?.nodes[0]).toMatchObject({
      data: { generation_draft: { mode: 'text', alias: 'text-key', model: 'gpt-5',
        prompt: '扩写这段描述', input_policy: 'all_connected', params: { n: 2, temperature: 0.4 } } },
    }));
    expect(lastSavedDocument()?.content_versions).toEqual(original.content_versions);
    expect(lastSavedDocument()?.connections).toEqual(original.connections);
    expect(lastSavedDocument()?.nodes[0]).toMatchObject({ data: { current_version_id: 'mcp-version' } });
    fireEvent.click(within(panel).getByRole('button', { name: '生成' }));
    await waitFor(() => expect(submitCanvasRun).toHaveBeenCalledWith('canvas-one', 'mcp-text', 7, 2));
  } finally {
    matchMedia.mockRestore();
  }
});

it('does not force a minimum preview height or overlay metadata on a short populated image', async () => {
  const source = { ...imageNode('strip', '说明文字'), size: { width: 280, height: 11.315209404849375 },
    data: { ...imageNode('strip', '说明文字').data, current_version_id: 'strip-version' } };
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({ nodes: [source], content_versions: {
    'strip-version': { version_id: 'strip-version', kind: 'image', path: 'uploads/strip.png',
      mime_type: 'image/png', bytes: 400, width: 1361, height: 55,
      created_at: '2026-09-09T00:00:00Z', sha256: 'a'.repeat(64), origin: { kind: 'upload', upload_id: 'strip' } },
  } }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'flow-node-strip' }));
  const image = await screen.findByRole('img', { name: '说明文字' });
  expect(image).toHaveClass('object-contain', 'block');
  // 图片外面包一层换版本交叉淡化的叠层容器，再往外才是节点内容区。
  const surface = image.parentElement?.parentElement;
  expect(surface).toHaveClass('h-full', 'min-h-0');
  expect(surface).not.toHaveClass('min-h-44');
  expect(within(image.closest('article')!).queryByText(/1361 × 55/)).not.toBeInTheDocument();
});

it('does not silently resubmit after the server rejects an input revision conflict', async () => {
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [imageNode('image-one', '图片', { ...imageDraft, prompt: '画一座建筑' })],
  }));
  vi.mocked(submitCanvasRun).mockRejectedValueOnce(new Error('画布版本已更新，请刷新输入后再生成'));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'flow-node-image-one' }));
  fireEvent.click(await screen.findByRole('button', { name: '生成' }));
  expect(await screen.findByText('画布版本已更新，请刷新输入后再生成')).toBeInTheDocument();
  expect(submitCanvasRun).toHaveBeenCalledOnce();
  expect(submitCanvasRun).toHaveBeenCalledWith('canvas-one', 'image-one', 7, 1);
});

it('creates an editable layer-decomposition node before calling the model', async () => {
  const source = {
    ...imageNode('source-image', '源图'),
    data: { ...imageNode('source-image', '源图').data, current_version_id: 'source-version' },
  };
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [source],
    content_versions: {
      'source-version': {
        version_id: 'source-version', kind: 'image', path: 'uploads/source.png', mime_type: 'image/png',
        bytes: 42, width: 1200, height: 800, duration_ms: null,
        created_at: '2026-09-03T00:00:00Z', sha256: 'a'.repeat(64),
        origin: { kind: 'upload', upload_id: 'source-upload' },
      },
    },
  }));
  vi.mocked(listKeys).mockResolvedValue({
    keys: [{
      alias: 'tokendance', provider: 'tokendance', base_url: 'https://tokendance.space/gateway/v1',
      access_key: '***', secret_key: null, capabilities: [], modalities: ['image'], notes: '',
      created_at: '2026-09-03T00:00:00Z',
      models: [{ name: 'Seedream 5.0 Pro', id: 'seedream-5.0-pro', modality: 'image', protocol: 'ark' }],
    }],
  });

  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);

  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByRole('button', { name: 'flow-node-source-image' }));
  // U2：拆分图层在「更多」里。
  fireEvent.keyDown(await screen.findByRole('button', { name: '源图 的更多工具' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: '拆分 源图 的图层' }));

  expect(await screen.findByLabelText('图层拆分设置')).toBeInTheDocument();
  expect(screen.getByRole('img', { name: '待拆分图片' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '选择生成模型' })).toHaveTextContent('Seedream 5.0 Pro');
  expect(submitCanvasLayerDecomposition).not.toHaveBeenCalled();
  await waitFor(() => {
    const saved = lastSavedDocument();
    const stack = saved?.nodes.find(node => node.type === 'layer_stack');
    expect(stack?.data).toMatchObject({
      source_version_id: 'source-version', alias: 'tokendance', model: 'seedream-5.0-pro',
      resolution: 'auto',
    });
    expect(stack?.size).toEqual({ width: 768, height: 400 });
    expect(saved?.connections).toContainEqual(expect.objectContaining({
      role: 'input', source_node_id: 'source-image', target_node_id: stack?.id,
    }));
  });
});

function savedTextOf(saved: CanvasDocument | undefined, nodeId: string) {
  const node = saved?.nodes.find(candidate => candidate.id === nodeId);
  const versionId = node && node.type === 'text' ? node.data.current_version_id : null;
  const version = versionId ? saved?.content_versions[versionId] : undefined;
  return version?.kind === 'text' ? version.text : undefined;
}

function savedText(saved: CanvasDocument | undefined) {
  const node = saved?.nodes[0];
  const versionId = node && node.type === 'text' ? node.data.current_version_id : null;
  const version = versionId ? saved?.content_versions[versionId] : undefined;
  return version?.kind === 'text' ? version.text : undefined;
}

async function addTextNodeWithBody(body: string) {
  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByRole('button', { name: '添加节点' }));
  fireEvent.click(within(screen.getByRole('menu', { name: '添加节点' })).getByRole('menuitem', { name: /^文本/ }));
  fireEvent.click(screen.getByRole('button', { name: /^flow-node-text-/ }));
  fireEvent.doubleClick(screen.getByText(/^双击输入文本/));
  const editor = await screen.findByLabelText('编辑 文本 正文');
  fireEvent.change(editor, { target: { value: body } });
  return editor;
}

it('loads the immersive editor and stores a manually-authored text node as one content version', async () => {
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);

  const editor = await addTextNodeWithBody('雨夜列车分镜');
  act(() => { editor.blur(); });

  expect(screen.getByTestId('flow-minimap')).toBeInTheDocument();
  // MiniMap 只认节点自身的尺寸，单独设置 CSS 宽高会让它漏掉全部节点。
  const card = screen.getByRole('button', { name: /^flow-node-text-/ });
  expect(Number(card.dataset.width)).toBeGreaterThan(0);
  expect(Number(card.dataset.height)).toBeGreaterThan(0);
  await waitFor(() => expect(saveCanvasDocument).toHaveBeenCalled(), { timeout: 1000 });
  await waitFor(() => expect(savedText(lastSavedDocument())).toBe('雨夜列车分镜'), { timeout: 1000 });
  expect(lastSavedDocument()?.nodes[0]).toMatchObject({ type: 'text', title: '文本' });
});

it('centers the viewport on a newly created node without zooming', async () => {
  // 飙哥 2026-10-09：新建节点后只把它平移到画面中心，保持当前缩放。
  const { fitBounds, setCenter } = useReactFlow();
  vi.mocked(fitBounds).mockClear();
  vi.mocked(setCenter).mockClear();
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await addTextNodeWithBody('新建后对焦');
  await waitFor(() => expect(setCenter).toHaveBeenCalled());
  const [x, y, options] = vi.mocked(setCenter).mock.calls.at(-1)!;
  expect(typeof x).toBe('number');
  expect(typeof y).toBe('number');
  expect(options).toMatchObject({ zoom: 1 });
  expect(fitBounds).not.toHaveBeenCalled();
});

it('centers a new mobile text node beside the tool rail and focuses its body after double click', async ({ onTestFinished }) => {
  const media = vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
    matches: query === '(max-width: 767px)', media: query, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  }));
  onTestFinished(() => { media.mockRestore(); });
  const { setCenter } = useReactFlow();
  vi.mocked(setCenter).mockClear();
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  const surface = await screen.findByLabelText('画布编辑器 列车短片');
  vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue(new DOMRect(12, 0, 320, 568));
  const rail = surface.querySelector('.canvas-mobile-rail')!;
  vi.spyOn(rail, 'getBoundingClientRect').mockReturnValue(new DOMRect(24, 164, 54, 240));
  fireEvent.click(screen.getByRole('button', { name: '文本节点' }));
  fireEvent.click(await screen.findByRole('button', { name: /^flow-node-text-/ }));
  fireEvent.doubleClick(screen.getByText(/^双击输入文本/));
  await waitFor(() => expect(screen.getByLabelText('编辑 文本 正文')).toHaveFocus());
  const [x, , options] = vi.mocked(setCenter).mock.calls.at(-1)!;
  expect(options).toMatchObject({ zoom: 1 });
  expect(x).toBeCloseTo(12 + 320 / 2 - 66 / 2);
  fireEvent.click(screen.getByRole('radio', { name: '生成' }));
  fireEvent.click(screen.getByRole('button', { name: '编辑文本 文本' }));
  expect(await screen.findByLabelText('编辑 文本 正文')).toHaveFocus();
  fireEvent.click(screen.getByRole('radio', { name: '生成' }));
  fireEvent.click(screen.getByText(/^双击输入文本/), { detail: 1 });
  fireEvent.click(screen.getByRole('region', { name: '文本设置' }), { detail: 2 });
  expect(await screen.findByLabelText('编辑 文本 正文')).toHaveFocus();
});

it('does not autosave during text editing and saves exactly once after exit', async () => {
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  const editor = await addTextNodeWithBody('编辑完成后再保存');
  vi.mocked(saveCanvasDocument).mockClear();

  await act(async () => { await new Promise(resolve => setTimeout(resolve, 450)); });
  expect(saveCanvasDocument).not.toHaveBeenCalled();

  act(() => { editor.blur(); });
  await waitFor(() => expect(saveCanvasDocument).toHaveBeenCalledOnce(), { timeout: 1000 });
  expect(savedText(lastSavedDocument())).toBe('编辑完成后再保存');
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 450)); });
  expect(saveCanvasDocument).toHaveBeenCalledOnce();
});

it('keeps the server-owned content hash when typing continues during a save', async () => {
  // 服务端拥有 sha256：它把前端的占位值改写成真实摘要，并把「已存在版本的任何差异」
  // 当致命错误（422 existing canvas content versions are immutable）。保存在途中继续打字
  // 会留下一份带占位值的本地快照，一旦它盖住服务端真值，之后每次保存都被拒绝且无法自愈。
  const serverSha = 'a'.repeat(64);
  let releaseFirstSave = () => undefined as void;
  const firstSaveHeld = new Promise<void>(resolve => { releaseFirstSave = resolve; });
  let saveCount = 0;
  vi.mocked(saveCanvasDocument).mockImplementation(async (_id, payload) => {
    saveCount += 1;
    if (saveCount === 1) await firstSaveHeld;
    return {
      ...payload,
      revision: payload.revision + 1,
      content_versions: Object.fromEntries(
        Object.entries(payload.content_versions).map(([versionId, version]) => [
          versionId,
          version.kind === 'text' ? { ...version, sha256: serverSha } : version,
        ]),
      ),
    };
  });
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);

  const editor = await addTextNodeWithBody('第一笔');
  act(() => { editor.blur(); });
  await waitFor(() => expect(saveCount).toBe(1), { timeout: 1000 });
  const firstPayload = vi.mocked(saveCanvasDocument).mock.calls[0][1];
  const versionId = firstPayload.nodes[0].type === 'text'
    ? firstPayload.nodes[0].data.current_version_id
    : null;
  expect(versionId).toBeTruthy();

  // 第一次保存还在飞，画师又改了一笔：排队的快照就此带着占位 sha256。
  fireEvent.click(screen.getByRole('button', { name: '遮盖 文本 的内容' }));
  releaseFirstSave();

  await waitFor(
    () => expect(vi.mocked(saveCanvasDocument).mock.calls.length).toBeGreaterThan(1),
    { timeout: 1000 },
  );
  const resubmitted = lastSavedDocument()!.content_versions[versionId!];
  expect(resubmitted.sha256).toBe(serverSha);
});

it('flushes the latest edit before returning to the project wall', async () => {
  const onBack = vi.fn();
  render(<CanvasEditor projectId="canvas-one" onBack={onBack} onSwitchProject={vi.fn()} />);
  await addTextNodeWithBody('离开前最后一笔');

  fireEvent.click(screen.getByRole('button', { name: '返回画布项目列表' }));

  await waitFor(() => expect(onBack).toHaveBeenCalled());
  expect(savedText(lastSavedDocument())).toBe('离开前最后一笔');
  expect(vi.mocked(saveCanvasDocument).mock.invocationCallOrder[0])
    .toBeLessThan(onBack.mock.invocationCallOrder[0]);
});

it('stays in the editor when the forced save fails', async () => {
  vi.mocked(saveCanvasDocument).mockRejectedValue(new Error('disk full'));
  const onBack = vi.fn();
  render(<CanvasEditor projectId="canvas-one" onBack={onBack} onSwitchProject={vi.fn()} />);
  await addTextNodeWithBody('保存不了的一笔');

  fireEvent.click(screen.getByRole('button', { name: '返回画布项目列表' }));

  expect(await screen.findByText('自动保存失败，现在离开会丢掉未保存的改动。')).toBeInTheDocument();
  expect(onBack).not.toHaveBeenCalled();
  // 不把人困在画布里：报错条给「仍然离开」。
  fireEvent.click(await screen.findByRole('button', { name: '仍然离开' }));
  expect(onBack).toHaveBeenCalled();
});

it('undoes a text field edit as one session snapshot', async () => {
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  const editor = await addTextNodeWithBody('可以撤销的修改');
  expect(editor).toHaveValue('可以撤销的修改');

  act(() => { editor.blur(); });
  fireEvent.keyDown(window, { key: 'z', ctrlKey: true });

  expect(screen.queryByText('可以撤销的修改')).not.toBeInTheDocument();
  expect(screen.getByTestId('react-flow')).toHaveAttribute('data-node-count', '1');
  await waitFor(() => expect(savedText(lastSavedDocument())).toBe(''));
});

it('undoes adding a node back to the loaded canvas', async () => {
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByRole('button', { name: '添加节点' }));
  fireEvent.click(within(screen.getByRole('menu', { name: '添加节点' })).getByRole('menuitem', { name: /^图片/ }));
  expect(screen.getByTestId('react-flow')).toHaveAttribute('data-node-count', '1');

  fireEvent.keyDown(window, { key: 'z', ctrlKey: true });

  expect(screen.getByTestId('react-flow')).toHaveAttribute('data-node-count', '0');
  await waitFor(() => expect(lastSavedDocument()?.nodes).toEqual([]), { timeout: 1000 });
  fireEvent.keyDown(window, { key: 'z', metaKey: true, shiftKey: true });
  expect(screen.getByTestId('react-flow')).toHaveAttribute('data-node-count', '1');
});

it('submits one canvas run for the selected image node at the current server revision', async () => {
  const draft = { ...imageDraft, prompt: '电影感雨夜列车', params: { ...imageDraft.params, n: 2 } };
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [imageNode('image-one', '图片', draft)],
  }));
  vi.mocked(submitCanvasRun).mockResolvedValue({
    job: {
      job_id: 'job-one', character_id: 'main', prompt: '电影感雨夜列车',
      submitted_at: '2026-08-26T00:00:00Z', model: 'gpt-image-2', params: { n: 2 },
      output_paths: [], status: 'pending', error: null, kind: 'image', namespace: 'canvas',
      canvas_project_id: 'canvas-one', alias: 'main', provider: 'openai',
    },
    document: documentWith({ nodes: [imageNode('image-one', '图片', draft)], revision: 8 }),
  });
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);

  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByRole('button', { name: 'flow-node-image-one' }));
  fireEvent.click(await screen.findByRole('button', { name: '生成' }));

  await waitFor(() => expect(submitCanvasRun).toHaveBeenCalledWith('canvas-one', 'image-one', 7, 2));
});

function submittedRun(resultNodeId: string, document: CanvasDocument) {
  return {
    job: {
      job_id: 'job-one', character_id: 'main', prompt: '新提示词',
      submitted_at: '2026-08-26T00:00:00Z', model: 'gpt-image-2', params: { n: 1 },
      output_paths: [], status: 'pending' as const, error: null, kind: 'image' as const, namespace: 'canvas' as const,
      canvas_project_id: 'canvas-one', alias: 'main', provider: 'openai',
      canvas_run: { run_id: 'run-one', result_node_id: resultNodeId, candidates: [],
        snapshot: { snapshot_version: 1, surface_node_id: 'image-one', result_node_id: resultNodeId, mode: 'image',
          final_prompt: '新提示词', input_policy: 'all_connected', model: 'gpt-image-2', provider: 'openai', alias: 'main',
          normalized_params: { n: 1 }, inputs: [], mask_version_id: null, submitted_at: '2026-08-26T00:00:00Z',
          submitted_by: { kind: 'user', actor_id: null }, request_fingerprint: 'a'.repeat(64) } } as unknown as Job['canvas_run'],
    },
    document,
  };
}

it('takes the server-sized placeholder when a run lands in the empty surface node', async () => {
  // 空节点原位出图：服务端按请求比例改了占位尺寸，本地副本不能把它盖回默认横版。
  const draft = { ...imageDraft, prompt: '竖版人像', params: { ...imageDraft.params, ratio: '3:4' } };
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({ nodes: [imageNode('image-one', '图片', draft)] }));
  const sized = { ...imageNode('image-one', '图片', draft), size: { width: 320, height: 427 } };
  vi.mocked(submitCanvasRun).mockResolvedValue(submittedRun('image-one', documentWith({ nodes: [sized], revision: 8 })));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'flow-node-image-one' }));
  fireEvent.click(await screen.findByRole('button', { name: '生成' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'flow-node-image-one' })).toHaveAttribute('data-height', '427'));
});

it('restores the original node settings from the server when the run gets a new result node', async () => {
  // 改了参数再生成：新参数只跟着新节点走，原节点回到产出它当前内容的设置。
  const edited = { ...imageDraft, prompt: '新提示词' };
  const original = { ...imageDraft, prompt: '旧提示词' };
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({ nodes: [imageNode('image-one', '图片', edited)] }));
  vi.mocked(submitCanvasRun).mockResolvedValue(submittedRun('image-two', documentWith({
    nodes: [imageNode('image-one', '图片', original), imageNode('image-two', '图片', edited)], revision: 8,
  })));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'flow-node-image-one' }));
  fireEvent.click(await screen.findByRole('button', { name: '生成' }));
  await waitFor(() => expect(screen.getByRole('combobox', { name: '提示词' })).toHaveTextContent('旧提示词'));
});

it('creates and persists a directional input connection between canvas nodes', async () => {
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [textNode('source-one', '前置', 'version-one'), imageNode('target-one', '图片', imageDraft)],
    content_versions: {
      'version-one': {
        version_id: 'version-one', kind: 'text', text: '前置文本',
        created_at: '2026-08-26T00:00:00Z', sha256: 'a'.repeat(64), origin: { kind: 'user_edit' },
      },
    },
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);

  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByRole('button', { name: 'simulate node connection' }));

  await waitFor(() => expect(saveCanvasDocument).toHaveBeenCalledWith('canvas-one', expect.objectContaining({
    connections: [expect.objectContaining({
      role: 'input',
      source_node_id: 'source-one',
      target_node_id: 'target-one',
    })],
  })));
});

it('syncs an omni-video text reference in the connection transaction while unselected', async () => {
  const videoTarget: CanvasNode = {
    id: 'video-target',
    title: '全能参考视频',
    type: 'video',
    position: { x: 320, y: 0 },
    z_index: 0,
    data: {
      current_version_id: null,
      generation_draft: {
        mode: 'video',
        prompt: '镜头向前推进',
        input_policy: 'all_connected',
        model: 'seedance-2.0',
        alias: 'main',
        params: { frame_mode: 'auto', duration: 5, ratio: '16:9', resolution: '720p' },
        updated_at: '2026-08-28T00:00:00Z',
      },
      active_run_id: null,
      display: { fit: 'contain', free_resize: false },
    },
  };
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [textNode('source-one', '前置', 'version-one'), videoTarget],
    content_versions: {
      'version-one': {
        version_id: 'version-one', kind: 'text', text: '前置文本',
        created_at: '2026-08-26T00:00:00Z', sha256: 'a'.repeat(64), origin: { kind: 'user_edit' },
      },
    },
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);

  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByRole('button', { name: 'simulate node connection' }));

  await waitFor(() => {
    const saved = lastSavedDocument();
    const target = saved?.nodes.find(node => node.id === videoTarget.id);
    expect(target?.type === 'video' ? target.data.generation_draft?.prompt : null)
      .toBe('镜头向前推进 @[node:source-one]');
  }, { timeout: 1000 });

  fireEvent.click(screen.getByRole('button', { name: 'simulate edge selection' }));
  fireEvent.keyDown(window, { key: 'Delete' });
  await waitFor(() => {
    const saved = lastSavedDocument();
    const target = saved?.nodes.find(node => node.id === videoTarget.id);
    expect(saved?.connections).toEqual([]);
    expect(target?.type === 'video' ? target.data.generation_draft?.prompt : null)
      .toBe('镜头向前推进 ');
  }, { timeout: 1000 });
});

it('creates a node and input connection when a source handle is dragged to blank canvas', async () => {
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [textNode('source-one', '前置', 'version-one')],
    content_versions: {
      'version-one': {
        version_id: 'version-one', kind: 'text', text: '前置文本',
        created_at: '2026-08-26T00:00:00Z', sha256: 'a'.repeat(64), origin: { kind: 'user_edit' },
      },
    },
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);

  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByRole('button', { name: 'simulate blank connection' }));
  const menu = screen.getByRole('menu', { name: '连接创建节点' });
  expect(within(menu).getByText('添加下游节点')).toBeVisible();
  expect(within(menu).queryByRole('menuitem', { name: /上传素材/ })).not.toBeInTheDocument();
  fireEvent.click(within(menu).getByRole('menuitem', { name: /^图片/ }));

  await waitFor(() => expect(saveCanvasDocument).toHaveBeenCalledWith('canvas-one', expect.objectContaining({
    nodes: expect.arrayContaining([
      expect.objectContaining({ id: 'source-one' }),
      expect.objectContaining({ type: 'image', position: { x: 480, y: 232 } }),
    ]),
    connections: [expect.objectContaining({
      role: 'input',
      source_node_id: 'source-one',
      target_node_id: expect.stringMatching(/^image-/),
    })],
  })));
  const created = lastSavedDocument()?.nodes.find(node => node.type === 'image');
  expect(document.querySelector(`[data-canvas-node-panel-anchor="${created?.id}"]`)).toBeInTheDocument();
});

it('offers only content sources when a target handle is dragged to blank canvas', async () => {
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [imageNode('target-one', '图片', imageDraft)],
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);

  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByRole('button', { name: 'simulate blank target connection' }));

  const menu = screen.getByRole('menu', { name: '连接创建节点' });
  expect(within(menu).getByText('添加上游节点')).toBeVisible();
  expect(within(menu).getAllByRole('menuitem').map(item => item.textContent)).toEqual([
    expect.stringContaining('文本'), expect.stringContaining('图片'),
  ]);
});

it.each([
  ['simulate blank connection', 'right', 480, 320],
  ['simulate blank target connection', 'left', 520, 360],
] as const)('keeps only the initiating side hidden while %s has its menu', async (action, side, x, y) => {
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({ nodes: [imageNode('origin', '图片')] }));
  await renderReadyCanvas();
  fireEvent.click(screen.getByLabelText('simulate node select'));
  fireEvent.click(screen.getByLabelText(action));
  expect(screen.getByRole('menu', { name: '连接创建节点' })).toBeVisible();
  const origin = document.querySelector('.react-flow__node[data-id="origin"]')!;
  expect(origin).toHaveClass('canvas-pending-' + side);
  expect(origin).not.toHaveClass(side === 'left' ? 'canvas-pending-right' : 'canvas-pending-left');
  expect(origin.querySelectorAll('[data-magnetic-side]')).toHaveLength(2);
  expect(document.querySelector('.canvas-handle-add-ghost')).toBeNull();
  expect(document.querySelector('.react-flow__connection-path')).toHaveAttribute('d', `M0 0 L${x} ${y}`);
  fireEvent.click(screen.getByLabelText('关闭连接创建菜单'));
  expect(origin).not.toHaveClass('canvas-pending-' + side);
});

it('explains a full plugin input without opening an empty upstream menu', async () => {
  const plugin = spriteLock as unknown as PluginPackageLock;
  const contribution = plugin.contributes.nodes[0];
  setPluginsSnapshot([{ id: plugin.id, availability: 'ok', reason: null, enabled: true, manifest: plugin }]);
  onTestFinished(() => setPluginsSnapshot([]));
  const info = vi.spyOn(notify, 'info').mockReturnValue('notice');
  onTestFinished(() => info.mockRestore());
  const target: CanvasNode = {
    id: 'sheet', title: '精灵表', type: 'plugin', z_index: 0, position: { x: 0, y: 0 },
    data: { plugin_id: plugin.id, node_type: contribution.type, plugin_version: plugin.version,
      data_schema_version: contribution.payload_schema_version, payload: {}, generation_draft: null },
  };
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [target, imageNode('source', '图片', imageDraft)],
    connections: [{ id: 'input', source_node_id: 'source', target_node_id: target.id, role: 'input' }],
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'simulate blank target connection' }));
  expect(screen.queryByRole('menu', { name: '连接创建节点' })).toBeNull();
  expect(info).toHaveBeenCalledWith('这个节点的输入已满。');
  expect(saveCanvasDocument).not.toHaveBeenCalled();
});

it('persists resized node dimensions from the Atelier resize chrome', async () => {
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [textNode('resizable-one', '可缩放', 'version-one')],
    content_versions: {
      'version-one': {
        version_id: 'version-one', kind: 'text', text: '可缩放文本',
        created_at: '2026-08-26T00:00:00Z', sha256: 'b'.repeat(64), origin: { kind: 'user_edit' },
      },
    },
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);

  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByRole('button', { name: 'flow-node-resizable-one' }));
  fireEvent.click(await screen.findByRole('button', { name: 'simulate node resize' }));

  await waitFor(() => expect(saveCanvasDocument).toHaveBeenCalledWith('canvas-one', expect.objectContaining({
    nodes: [expect.objectContaining({ size: { width: 420, height: 260 } })],
  })));
});

it('renders the persisted canvas background setting and nothing for a blank canvas', async () => {
  const { unmount } = render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');
  expect(screen.queryByTestId('flow-background')).not.toBeInTheDocument();
  unmount();

  for (const [background, variant] of [['dots', 'dots'], ['lines', 'lines']] as const) {
    vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
      settings: { ...emptyDocument.settings, background },
    }));
    const view = render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
    await screen.findByLabelText('画布编辑器 列车短片');
    expect(screen.getByTestId('flow-background')).toHaveAttribute('data-variant', variant);
    view.unmount();
  }
});

it('selects and deletes a persisted connection without deleting its nodes', async () => {
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [textNode('source-one', '前置', 'version-one'), imageNode('target-one', '图片', imageDraft)],
    connections: [{
      id: 'connection-one', role: 'input', source_node_id: 'source-one', target_node_id: 'target-one',
    }],
    content_versions: {
      'version-one': {
        version_id: 'version-one', kind: 'text', text: '前置文本',
        created_at: '2026-08-26T00:00:00Z', sha256: 'c'.repeat(64), origin: { kind: 'user_edit' },
      },
    },
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);

  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByRole('button', { name: 'simulate edge selection' }));
  expect(screen.getByRole('button', { name: 'simulate edge selection' })).toHaveAttribute('data-edge-selected', 'true');
  fireEvent.keyDown(window, { key: 'Delete' });

  await waitFor(() => expect(saveCanvasDocument).toHaveBeenCalledWith('canvas-one', expect.objectContaining({
    nodes: expect.arrayContaining([
      expect.objectContaining({ id: 'source-one' }),
      expect.objectContaining({ id: 'target-one' }),
    ]),
    connections: [],
  })));
});

it('hands 150 media nodes to visible-area rendering and persists the viewport', async () => {
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: Array.from({ length: 150 }, (_, index) => ({
      ...imageNode(`image-${index}`, `${index}.png`),
      position: { x: (index % 15) * 280, y: Math.floor(index / 15) * 200 },
    })),
  }));

  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);

  expect(await screen.findByTestId('react-flow')).toHaveAttribute('data-node-count', '150');
  expect(screen.getByTestId('react-flow')).toHaveAttribute('data-visible-only', 'true');
  fireEvent.click(screen.getByRole('button', { name: 'simulate viewport change' }));
  await waitFor(() => expect(saveCanvasDocument).toHaveBeenCalledWith('canvas-one', expect.objectContaining({
    viewport: { x: 120, y: -40, zoom: 0.7 },
  })));
});

it('refuses to delete a node while its generation is still running', async () => {
  const running: CanvasImageNode = {
    ...imageNode('image-1', '雨夜列车', imageDraft),
    data: { ...imageNode('image-1', '雨夜列车').data, active_run_id: 'run-1' },
  };
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({ nodes: [running] }));
  // 拦不拦看 job 是否还在跑；active_run_id 生成完成后仍会残留在节点上。
  vi.mocked(listCanvasJobs).mockResolvedValue([{
    job_id: 'job-run-1', character_id: 'main', prompt: '雨夜', submitted_at: '2026-08-26T00:00:00Z',
    model: 'gpt-image-2', params: { n: 1 }, output_paths: [], status: 'pending', error: null,
    kind: 'image', namespace: 'canvas', canvas_project_id: 'canvas-one', alias: 'default',
    provider: 'openai',
    canvas_run: {
      run_id: 'run-1', result_node_id: 'image-1',
      candidates: [{ candidate_id: 'run-1-0', index: 0, status: 'pending', version_id: null, error: null }],
      snapshot: {
        snapshot_version: 1, surface_node_id: 'image-1', result_node_id: 'image-1',
        mode: 'image', final_prompt: '雨夜', input_policy: 'mentions_only',
        model: 'gpt-image-2', provider: 'openai', alias: 'default', normalized_params: {},
        inputs: [], mask_version_id: null, submitted_at: '2026-08-26T00:00:00Z',
        submitted_by: { kind: 'user', actor_id: null }, request_fingerprint: 'f',
      },
    },
  } as unknown as Job]);

  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');
  await waitFor(() => expect(listCanvasJobs).toHaveBeenCalled());
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'simulate node select' }));
  fireEvent.keyDown(window, { key: 'Delete' });

  expect(await screen.findByText('「雨夜列车」正在生成，结束后才能删除。')).toBeTruthy();
  // 节点还在：厂商调用已计费，删掉它会让产物永远挂不回画布。
  expect(screen.getByTestId('react-flow').getAttribute('data-node-count')).toBe('1');
});

it('flushes the queued save when the editor unmounts before the debounce fires', async () => {
  const { unmount } = render(
    <CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />,
  );
  await addTextNodeWithBody('卸载前还没落盘的分镜');
  vi.mocked(saveCanvasDocument).mockClear();

  // 350ms 防抖还没到，卸载会 clearTimeout —— 没有冲刷的话这次编辑就消失了。
  unmount();

  await waitFor(() => expect(saveCanvasDocument).toHaveBeenCalled(), { timeout: 1000 });
  expect(savedText(lastSavedDocument())).toBe('卸载前还没落盘的分镜');
});

it('keeps a dropped file inside the app and uploads it to the canvas', async () => {
  vi.mocked(uploadCanvasMedia).mockResolvedValue({
    version: {
      version_id: 'version-upload',
      kind: 'image',
      created_at: '2026-08-26T00:00:00Z',
      sha256: 'b'.repeat(64),
      origin: { kind: 'upload', upload_id: 'upload-1' },
      path: 'uploads/shot.png',
      mime_type: 'image/png',
      bytes: 1,
      width: 8,
      height: 8,
    },
    document: { ...emptyDocument, revision: 8 },
    filename: 'shot.png',
  });

  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');
  const drop = screen.getByRole('button', { name: 'simulate file drop' });
  fireEvent.click(drop);

  // 两个 preventDefault 都必须发生：dragover 不拦 drop 就不派发，浏览器直接导航到那个文件。
  expect(drop.dataset.overPrevented).toBe('true');
  expect(drop.dataset.dropPrevented).toBe('true');
  await waitFor(() => expect(uploadCanvasMedia).toHaveBeenCalled());
});

it('adopts a team asset dropped on the canvas and inserts it', async () => {
  vi.mocked(adoptTeamAsset).mockResolvedValue({
    asset: { asset_id: 'ca1' } as never,
    created: true,
  });
  vi.mocked(insertCreationAssetIntoCanvas).mockResolvedValue({ ...emptyDocument, revision: 8 });

  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');
  const drop = screen.getByRole('button', { name: 'simulate team asset drop' });
  fireEvent.click(drop);

  expect(drop.dataset.dropPrevented).toBe('true');
  expect(drop.dataset.dropEffect).toBe('copy');
  await waitFor(() => expect(adoptTeamAsset).toHaveBeenCalledWith('lib_0123456789abcdef', 'ta-entry', 'canvas-one'));
  await waitFor(() => expect(vi.mocked(insertCreationAssetIntoCanvas).mock.calls.at(-1)?.[0].assetId).toBe('ca1'));
});

it('opens the shared section in the new asset library', async () => {
  await renderReadyCanvas();
  fireEvent.click(screen.getByRole('button', { name: '资产' }));
  fireEvent.mouseDown(await screen.findByRole('tab', { name: '素材库' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '团队共享' })).toBeVisible());
});

function mockFileUpload(file: File, revision: number) {
  const version = { version_id: `version-${file.name}`, kind: 'image' as const,
    created_at: '2026-09-10T00:00:00Z', sha256: 'b'.repeat(64),
    origin: { kind: 'upload' as const, upload_id: file.name }, path: `uploads/${file.name}`,
    mime_type: 'image/png', bytes: file.size, width: 300, height: 180 };
  return { version, filename: file.name, document: { ...emptyDocument, revision: revision + 1,
    content_versions: { [version.version_id]: version } } };
}

it('imports every chosen file as separate non-overlapping material nodes', async () => {
  vi.mocked(uploadCanvasMedia).mockImplementation(async (_project, file, revision) => mockFileUpload(file, revision));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  const input = await screen.findByLabelText('选择上传素材');
  expect(input).toHaveAttribute('multiple');
  const files = ['one.png', 'two.png', 'three.png'].map(name => new File(['x'], name, { type: 'image/png' }));
  fireEvent.change(input, { target: { files } });
  await waitFor(() => expect(lastSavedDocument()?.nodes).toHaveLength(3));
  expect(vi.mocked(uploadCanvasMedia).mock.calls.map(call => call[1].name)).toEqual(files.map(file => file.name));
  expect(new Set(lastSavedDocument()!.nodes.map(node => JSON.stringify(node.position))).size).toBe(3);
  expect(Object.keys(lastSavedDocument()!.content_versions)).toHaveLength(3);
  expect(input).toHaveValue('');
});

it('keeps the newest shared edit when document reads arrive out of order', async () => {
  const state = vi.spyOn(connection, 'useConnectionState').mockReturnValue({ phase: 'ready', generation: 1, editing: true, message: null });
  const events = createTestEventStream();
  vi.stubGlobal('fetch', vi.fn(async () => events.open()));
  try {
    render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
    await screen.findByLabelText('画布编辑器 列车短片');
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith('/events', expect.anything()));
    let finishFirst!: (doc: CanvasDocument) => void;
    vi.mocked(getCanvasDocument)
      .mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }))
      .mockResolvedValueOnce(documentWith({ revision: 9, nodes: [imageNode('newer', '房主与访客均已保存')] }));
    await act(async () => events.emit('canvas-document-changed', { project_id: 'canvas-one', revision: 8 }));
    await act(async () => events.emit('canvas-document-changed', { project_id: 'canvas-one', revision: 9 }));
    await screen.findByRole('button', { name: 'flow-node-newer' });
    await act(async () => finishFirst(documentWith({ revision: 8, nodes: [imageNode('older', '访客保存前')] })));
    expect(screen.queryByRole('button', { name: 'flow-node-older' })).toBeNull();
    expect(screen.getByRole('button', { name: 'flow-node-newer' })).toBeVisible();
  } finally {
    state.mockRestore();
  }
});

it('keeps the uploaded node when the server broadcast lands before the upload response', async () => {
  // Windows 实测：上传落盘触发的 canvas-document-changed 比 HTTP 201 先到浏览器。
  // 此时 serverRevision 还是旧值，若把这条事件当成别人的改动去重载，服务端文档
  // （只登记了版本、没有节点）会盖掉刚加的节点——「提示已添加 1 个素材，画布上却没有」。
  const state = vi.spyOn(connection, 'useConnectionState').mockReturnValue({ phase: 'ready', generation: 1, editing: true, message: null });
  const events = createTestEventStream();
  vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(events.open())));
  vi.mocked(uploadCanvasMedia).mockImplementation(async (_project, file, revision) => {
    const uploaded = mockFileUpload(file, revision);
    // 服务端已写盘：之后的 GET 返回带版本、无节点的新文档，watcher 广播先于响应到达。
    vi.mocked(getCanvasDocument).mockResolvedValue(uploaded.document);
    await act(async () => {
      events.emit('canvas-document-changed', { project_id: 'canvas-one', revision: uploaded.document.revision });
    });
    return uploaded;
  });

  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');
  await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith('/events', expect.anything()));
  vi.mocked(getCanvasDocument).mockClear();

  const input = screen.getByLabelText('选择上传素材');
  fireEvent.change(input, { target: { files: [new File(['x'], 'late-event.png', { type: 'image/png' })] } });
  await waitFor(() => expect(lastSavedDocument()?.nodes).toHaveLength(1));
  expect(lastSavedDocument()!.nodes[0]).toMatchObject({ type: 'image', title: 'late-event.png' });
  // 本页自己的命令落地后 revision 已对齐，这条广播不该再触发重载。
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); });
  expect(getCanvasDocument).not.toHaveBeenCalled();
  expect(screen.queryByText(/已被其他来源/)).toBeNull();

  vi.unstubAllGlobals();
  state.mockRestore();
});

it('continues a multi-file drop after a bad file and retains its error', async () => {
  vi.mocked(uploadCanvasMedia).mockImplementation(async (_project, file, revision) => {
    if (file.name === 'bad.png') throw new Error('图片损坏');
    return mockFileUpload(file, revision);
  });
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.drop(screen.getByLabelText('simulate file drop'), { dataTransfer: { files:
    ['one.png', 'bad.png', 'three.png'].map(name => new File(['x'], name, { type: 'image/png' })) }, clientX: 200, clientY: 160 });
  await waitFor(() => expect(lastSavedDocument()?.nodes).toHaveLength(2));
  expect(await screen.findByText(/bad.png.*图片损坏/)).toBeTruthy();
  expect(Object.keys(lastSavedDocument()!.content_versions)).toHaveLength(2);
});

it('fills an empty attachment node once and adds the remaining selections without overwriting it', async () => {
  const empty = imageNode('empty-image', '图片', imageDraft);
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({ nodes: [empty] }));
  vi.mocked(replaceCanvasNodeMedia).mockImplementation(async (_project, _node, file, revision) => {
    const uploaded = mockFileUpload(file, revision);
    return { ...uploaded, document: { ...uploaded.document, nodes: [{ ...empty,
      data: { ...empty.data, current_version_id: uploaded.version.version_id } }] } };
  });
  vi.mocked(uploadCanvasMedia).mockImplementation(async (_project, file, revision) => mockFileUpload(file, revision));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByLabelText('simulate node select'));
  fireEvent.click(await screen.findByRole('button', { name: '上传图片' }));
  const input = await screen.findByLabelText('选择上传媒体');
  expect(input).toHaveAttribute('multiple');
  fireEvent.change(input, { target: { files: ['first.png', 'second.png'].map(name => new File(['x'], name, { type: 'image/png' })) } });
  await waitFor(() => expect(lastSavedDocument()?.nodes).toHaveLength(2));
  expect(replaceCanvasNodeMedia).toHaveBeenCalledTimes(1);
  expect(lastSavedDocument()!.nodes[0]).toMatchObject({ id: 'empty-image', data: { current_version_id: 'version-first.png' } });
  expect(lastSavedDocument()!.nodes[1]).toMatchObject({ data: { current_version_id: 'version-second.png' } });
});

it('queues consecutive drops and saves concurrent edits after the whole batch', async () => {
  const existing = imageNode('existing', '已有节点');
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({ nodes: [existing] }));
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(uploadCanvasMedia).mockImplementation(async (_project, file, revision) => {
    if (file.name === 'first.png') await pending;
    return mockFileUpload(file, revision);
  });
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');
  const drop = (names: string[]) => fireEvent.drop(screen.getByLabelText('simulate file drop'), {
    dataTransfer: { files: names.map(name => new File(['x'], name, { type: 'image/png' })) },
    clientX: 200, clientY: 160,
  });
  drop(['first.png', 'second.png']);
  await waitFor(() => expect(uploadCanvasMedia).toHaveBeenCalledTimes(1));
  drop(['third.png']);
  act(() => flowHandlers.nodesChange?.([{ id: 'existing', type: 'position', position: { x: 700, y: 400 } }]));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
  expect(uploadCanvasMedia).toHaveBeenCalledTimes(1);
  expect(saveCanvasDocument).not.toHaveBeenCalled();
  await act(async () => { release(); });
  await waitFor(() => expect(lastSavedDocument()?.nodes).toHaveLength(4));
  expect(vi.mocked(uploadCanvasMedia).mock.calls.map(call => call[1].name)).toEqual(['first.png', 'second.png', 'third.png']);
  expect(vi.mocked(uploadCanvasMedia).mock.calls.map(call => call[2])).toEqual([7, 8, 9]);
  expect(lastSavedDocument()!.nodes[0].position).toEqual({ x: 700, y: 400 });
  expect(Object.keys(lastSavedDocument()!.content_versions)).toHaveLength(3);
});

it('uses authoritative text hashes before starting the next queued upload batch', async () => {
  const canonical = new Map<string, string>();
  vi.mocked(saveCanvasDocument).mockImplementation(async (_id, payload) => {
    const versions = Object.fromEntries(Object.entries(payload.content_versions).map(([id, version]) => {
      if (canonical.has(id) && version.sha256 !== canonical.get(id)) throw new Error('existing canvas content versions are immutable');
      const hash = version.kind === 'text' ? 'c'.repeat(64) : version.sha256;
      canonical.set(id, hash);
      return [id, { ...version, sha256: hash }];
    }));
    return { ...payload, revision: payload.revision + 1, content_versions: versions };
  });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(uploadCanvasMedia).mockImplementation(async (_project, file, revision) => {
    if (file.name === 'first.png') await pending;
    return mockFileUpload(file, revision);
  });
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');
  const input = screen.getByLabelText('选择上传素材');
  fireEvent.change(input, { target: { files: [new File(['x'], 'first.png', { type: 'image/png' })] } });
  await waitFor(() => expect(uploadCanvasMedia).toHaveBeenCalledTimes(1));
  fireEvent.change(input, { target: { files: [new File(['x'], 'second.png', { type: 'image/png' })] } });
  const editor = await addTextNodeWithBody('上传期间输入的文字');
  act(() => { editor.blur(); });
  await act(async () => { release(); });
  await waitFor(() => expect(uploadCanvasMedia).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(lastSavedDocument()?.nodes).toHaveLength(3));
  expect(savedText(lastSavedDocument())).toBe('上传期间输入的文字');
  expect(screen.queryByText(/immutable/)).not.toBeInTheDocument();
});

it('clamps an oversized node resize instead of letting every later save 422', async () => {
  // 后端 CanvasSize 是 le=4000。拖过界的那一次保存返回 422，失败快照被重新入队，
  // 之后每一次编辑都不落盘 —— 而界面只说「保存冲突，内容已保留」。
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [imageNode('image-one', '图片')],
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByRole('button', { name: 'simulate node select' }));

  const resizer = await screen.findByRole('button', { name: 'simulate node resize' });
  expect(resizer).toHaveAttribute('data-max-width', '4000');
  expect(resizer).toHaveAttribute('data-max-height', '4000');
  fireEvent.click(screen.getByRole('button', { name: 'simulate oversize node resize' }));

  await waitFor(
    () => expect(lastSavedDocument()?.nodes[0].size).toEqual({ width: 4000, height: 260 }),
    { timeout: 1000 },
  );
});

it('retries a pending save immediately after reconnecting with editing rights', async ({ onTestFinished }) => {
  const ready = { phase: 'ready', generation: 1, editing: true, message: null } as const;
  const state = vi.spyOn(connection, 'useConnectionState').mockReturnValue(ready);
  onTestFinished(() => { state.mockRestore(); });
  vi.mocked(saveCanvasDocument).mockRejectedValueOnce(new TypeError('offline'));
  const canvas = () => <CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />;
  const { rerender } = render(canvas());
  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByRole('button', { name: 'simulate viewport change' }));
  state.mockReturnValue({ ...ready, phase: 'interrupted' });
  rerender(canvas());
  await waitFor(() => expect(saveCanvasDocument).toHaveBeenCalledTimes(1));
  state.mockReturnValue({ ...ready, editing: false });
  rerender(canvas());
  expect(saveCanvasDocument).toHaveBeenCalledTimes(1);
  state.mockReturnValue(ready);
  rerender(canvas());
  expect(saveCanvasDocument).toHaveBeenCalledTimes(2);
  expect(lastSavedDocument()?.viewport).toEqual({ x: 120, y: -40, zoom: 0.7 });
});

it('surfaces the server detail when an automatic save fails instead of claiming the content is safe', async () => {
  vi.mocked(saveCanvasDocument).mockRejectedValue(
    new Error('existing canvas content versions are immutable（HTTP 422）'),
  );
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  const editor = await addTextNodeWithBody('会保存失败的内容');
  act(() => { editor.blur(); });

  // 规格 2.4：先静默退避重试，1.5s 后顶栏胶囊显示「保存重试中…」（原因在胶囊的 Hint 里）。
  expect(await screen.findByText('保存重试中…', {}, { timeout: 3000 })).toBeTruthy();
  expect(screen.queryByText('保存冲突，内容已保留')).toBeNull();
});

it('keeps panning out of the undo stack so Ctrl+Z still undoes the last edit', async () => {
  // 平移以前每次都 push 一条历史：撤销撤的是镜头，而且平移够多次时真正想撤的那次编辑
  // 已经被 50 条上限挤出去了。
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');
  expect(screen.queryByRole('button', { name: '撤销' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '重做' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '添加生成配置节点' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '添加节点' }));
  expect(within(screen.getByRole('menu', { name: '添加节点' })).queryByRole('menuitem', { name: /^生成配置/ })).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'simulate viewport change' }));
  await waitFor(() => expect(saveCanvasDocument).toHaveBeenCalledWith('canvas-one', expect.objectContaining({
    viewport: { x: 120, y: -40, zoom: 0.7 },
  })), { timeout: 1000 });

  fireEvent.keyDown(window, { key: 'z', ctrlKey: true });
  expect(screen.getByTestId('react-flow')).toHaveAttribute('data-node-count', '0');
  expect(lastSavedDocument()?.viewport).toEqual({ x: 120, y: -40, zoom: 0.7 });
});

it('blocks generation by name when a connected input has no content yet', async () => {
  // 「先连线，后逐个生成」是最自然的用法，而服务端在 all_connected 下把空输入整单拒绝。
  // 用空图片节点当来源：空文本节点在加载时会被 materializeEmptyTextContent 补上一个空版本，
  // 本来就不缺内容。
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [
      imageNode('empty-one', '待生成的分镜'),
      imageNode('image-one', '图片', { ...imageDraft, prompt: '继续生成后续分镜' }),
    ],
    connections: [{
      id: 'connection-one',
      role: 'input',
      source_node_id: 'empty-one',
      target_node_id: 'image-one',
    }],
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);

  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByRole('button', { name: 'flow-node-image-one' }));

  const generate = await screen.findByRole('button', { name: '生成' });
  expect(generate).toBeEnabled();
  fireEvent.click(generate);
  expect(
    await screen.findByText('「待生成的分镜」还没有内容，先把它生成出来，或断开这条连接。'),
  ).toBeTruthy();
});

it('accepts a first-frame pick on a config node whose draft is a video generation', async () => {
  // 面板按 draft.mode 决定要不要给首尾帧控件，处理函数以前按 node.type 收窄：配置节点的
  const videoDraft: CanvasGenerationDraft = {
    mode: 'video',
    prompt: '列车穿过隧道',
    input_policy: 'all_connected',
    model: 'seedance-2.0',
    alias: 'video',
    params: { frame_mode: 'firstlast', duration: 5, resolution: '720p', ratio: '16:9' },
    updated_at: '2026-08-27T00:00:00Z',
  };
  vi.mocked(listKeys).mockResolvedValue({
    keys: [{
      alias: 'video', provider: 'volces', base_url: null, access_key: '***', secret_key: null,
      capabilities: [], modalities: ['video'], notes: '', created_at: '2026-08-23T00:00:00Z',
      models: [{ id: 'seedance-2.0', name: 'Seedance 2.0', modality: 'video', protocol: 'seedance' }],
    }],
  });
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [
      {
        id: 'config-one',
        title: '视频设置',
        type: 'video',
        position: { x: 0, y: 0 },
        z_index: 0,
        data: { current_version_id: null, active_run_id: null, display: { fit: 'contain', free_resize: false }, generation_draft: videoDraft },
      },
      { ...imageNode('frame-one', '起始帧'), data: { ...imageNode('frame-one', '起始帧').data, current_version_id: 'version-frame' } },
    ],
    content_versions: {
      'version-frame': {
        version_id: 'version-frame', kind: 'image', path: 'canvas-one/media/frame.png',
        mime_type: 'image/png', bytes: 2048, width: 1024, height: 1024,
        created_at: '2026-08-26T00:00:00Z', sha256: 'c'.repeat(64), origin: { kind: 'upload', upload_id: 'upload-1' },
      },
    },
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);

  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByRole('button', { name: 'flow-node-config-one' }));
  fireEvent.click(await screen.findByRole('button', { name: '在画布选择首帧' }));
  fireEvent.click(screen.getByRole('button', { name: 'flow-node-frame-one' }));

  expect(screen.queryByText('只有视频生成节点可以设置首尾帧。')).toBeNull();
  await waitFor(() => expect(lastSavedDocument()?.connections).toEqual([
    expect.objectContaining({
      role: 'input',
      source_node_id: 'frame-one',
      target_node_id: 'config-one',
      slot: 'first_frame',
    }),
  ]), { timeout: 1000 });
});

it('keeps a just-submitted job that an in-flight poll response predates', async () => {
  // 轮询以前整体赋值。请求发出到响应落地之间还夹着一次 getCanvasDocument，窗口足够跨过一次提交：
  // 刚提交的 pending job 被抹掉 → hasRunningJobs 为假 → 轮询自己卸载 → 节点永远停在旧状态。
  function canvasJob(jobId: string, runId: string, resultNodeId: string): Job {
    return {
      job_id: jobId, character_id: 'main', prompt: '电影感雨夜列车',
      submitted_at: '2026-08-26T00:00:00Z', model: 'gpt-image-2', params: { n: 1 },
      output_paths: [], status: 'pending', error: null, kind: 'image', namespace: 'canvas',
      canvas_project_id: 'canvas-one', alias: 'main', provider: 'openai',
      canvas_run: {
        run_id: runId,
        result_node_id: resultNodeId,
        candidates: [{ candidate_id: `${runId}-0`, index: 0, status: 'pending', version_id: null, error: null }],
        snapshot: {
          snapshot_version: 1, surface_node_id: resultNodeId, result_node_id: resultNodeId,
          mode: 'image', final_prompt: '电影感雨夜列车', input_policy: 'all_connected',
          model: 'gpt-image-2', provider: 'openai', alias: 'main', normalized_params: {},
          inputs: [], mask_version_id: null, submitted_at: '2026-08-26T00:00:00Z',
          submitted_by: { kind: 'user', actor_id: null }, request_fingerprint: 'f',
        },
      },
    } as unknown as Job;
  }
  const other = canvasJob('job-other', 'run-other', 'other-one');
  const submitted = canvasJob('job-new', 'run-new', 'image-one');
  const draft = { ...imageDraft, prompt: '电影感雨夜列车' };
  const running: CanvasImageNode = {
    ...imageNode('image-one', '图片', draft),
    data: { ...imageNode('image-one', '图片', draft).data, active_run_id: 'run-new' },
  };
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [imageNode('image-one', '图片', draft)],
  }));

  let releasePoll = () => undefined as void;
  const pollHeld = new Promise<void>(resolve => { releasePoll = resolve; });
  let listCalls = 0;
  vi.mocked(listCanvasJobs).mockImplementation(async () => {
    listCalls += 1;
    if (listCalls === 1) return [other];
    // 第二次是轮询，它在提交之前发出：响应里既没有新 job，原来那条也已经结束了。
    // 整体赋值会让 jobs 变空 → hasRunningJobs 为假 → 轮询 effect 卸载 → 不会再有第三次。
    if (listCalls === 2) {
      await pollHeld;
      return [];
    }
    return [submitted];
  });
  vi.mocked(submitCanvasRun).mockResolvedValue({
    job: submitted,
    document: documentWith({ nodes: [running], revision: 8 }),
  });

  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByRole('button', { name: 'flow-node-image-one' }));
  fireEvent.click(await screen.findByRole('button', { name: '生成' }));
  await waitFor(() => expect(submitCanvasRun).toHaveBeenCalled());

  releasePoll();

  // 第三次轮询本身就是断言：只有新提交的 job 活了下来，轮询才会继续。
  // 兜底轮询间隔是 4s（SSE 接管了「出图完成」的通知，见下面那条用例），所以这里要等满一轮。
  await waitFor(() => expect(listCanvasJobs).toHaveBeenCalledTimes(3), { timeout: 6000 });
  await waitFor(() => expect(
    document.querySelector('[data-canvas-node-status-label="loading"]'),
  ).not.toBeNull(), { timeout: 1000 });
});

it('appends to the selection on a modifier click instead of collapsing it to one node', async () => {
  // 快捷键面板一直写着「Shift / ⌘ 点击追加选择节点」，但 onNodeClick 无条件调 selectOnlyNode，
  // 把 xyflow 刚并进来的那一次点击立刻打平成单选。
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [textNode('text-one', '开场白'), imageNode('image-one', '图片')],
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);

  await screen.findByLabelText('画布编辑器 列车短片');
  expect(screen.getByTestId('react-flow').dataset.multiSelectKeys).toBe('Shift,Meta,Control');
  // Shift 必须同时从 selectionKeyCode 上摘掉：xyflow 的 Pane 在按住 selectionKey 时会用
  // onPointerDownCapture 吞掉落在节点上的 pointerdown 去起框选，节点永远收不到这次点击。
  expect(screen.getByTestId('react-flow').dataset.selectionKey).toBe('none');

  fireEvent.click(screen.getByRole('button', { name: 'flow-node-text-one' }));
  fireEvent.click(screen.getByRole('button', { name: 'flow-node-image-one' }), { shiftKey: true });

  expect(await screen.findByRole('toolbar', { name: '已选择 2 个节点' })).toBeTruthy();
});

it('leaves a reverse-prompt config node deleted instead of recreating it on the next load', async () => {
  // 自动创建的判据原来是「这个结果节点上还没挂配置」。删掉配置节点后一刷新判据又成立，
  // 节点自己长回来；打开一个有历史反推记录的项目同样会凭空长出配置节点。
  const reverseJob = {
    job_id: 'job-reverse', character_id: 'main', prompt: '反推',
    submitted_at: '2026-08-26T00:00:00Z', model: 'gpt-5', params: { n: 1 },
    output_paths: [], status: 'done', error: null, kind: 'text', namespace: 'canvas',
    canvas_project_id: 'canvas-one', alias: 'main', provider: 'openai',
    canvas_run: {
      run_id: 'run-reverse',
      result_node_id: 'text-reverse',
      candidates: [{
        candidate_id: 'run-reverse-0', index: 0, status: 'succeeded',
        version_id: 'version-reverse', error: null,
      }],
      snapshot: {
        snapshot_version: 1, surface_node_id: 'image-one', result_node_id: 'text-reverse',
        mode: 'text', final_prompt: '反推', input_policy: 'mentions_only',
        model: 'gpt-5', provider: 'openai', alias: 'main',
        normalized_params: { preset_id: 'canvas.reverse_prompt', preset_version: 1 },
        inputs: [], mask_version_id: null, submitted_at: '2026-08-26T00:00:00Z',
        submitted_by: { kind: 'user', actor_id: null }, request_fingerprint: 'f',
      },
    },
  } as unknown as Job;
  vi.mocked(listCanvasJobs).mockResolvedValue([reverseJob]);
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [textNode('text-reverse', '反推提示词', 'version-reverse')],
    content_versions: {
      'version-reverse': {
        version_id: 'version-reverse', kind: 'text', text: '雨夜列车',
        created_at: '2026-08-26T00:00:00Z', sha256: 'd'.repeat(64),
        origin: { kind: 'job_output', job_id: 'job-reverse', candidate_id: 'run-reverse-0' },
      },
    },
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);

  await screen.findByLabelText('画布编辑器 列车短片');
  // 给自动创建 effect 留出跑完的时间；它命中时会调 createCanvasReversePromptConfig。
  await waitFor(() => expect(listCanvasJobs).toHaveBeenCalled());
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(createCanvasReversePromptConfig).not.toHaveBeenCalled();
});

it('explains the missing-key block after the user tries to generate', async () => {
  vi.mocked(listKeys).mockResolvedValue({ keys: [] });
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [imageNode('image-one', '图片', { ...imageDraft, alias: '', model: '' })],
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);

  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByRole('button', { name: 'flow-node-image-one' }));

  const generate = screen.getByRole('button', { name: /^生成$/ });
  expect(generate).toBeEnabled();
  fireEvent.click(generate);
  expect(await screen.findByText('还没有配置任何模型密钥。')).toBeTruthy();
});

it('offers a way in on an empty canvas and a settings entry the immersive chrome otherwise hides', async () => {
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);

  await screen.findByLabelText('画布编辑器 列车短片');
  expect(screen.getByText('画布还是空的')).toBeTruthy();
  fireEvent.keyDown(screen.getByRole('button', { name: '画布菜单' }), { key: 'Enter' });
  expect((await screen.findByRole('menuitem', { name: '设置' })).getAttribute('href')).toBe('/settings/providers');
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

  fireEvent.click(screen.getByRole('button', { name: '文本节点' }));
  expect(screen.queryByText('画布还是空的')).toBeNull();
});

it('keeps the node context stable while typing and while zooming', async () => {
  // contextValue 原来把整张 content_versions 和 viewportZoom 都算进依赖：每一次按键、每一帧缩放
  // 都换一次 context 引用，而 context 变化会绕过节点卡的 memo，把所有卡一起重渲染。
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [textNode('text-one', '开场白', 'version-one'), imageNode('image-one', '图片')],
    content_versions: {
      'version-one': {
        version_id: 'version-one', kind: 'text', text: '雨夜',
        created_at: '2026-08-26T00:00:00Z', sha256: 'e'.repeat(64),
        origin: { kind: 'user_edit' },
      },
    },
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);

  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByRole('button', { name: 'flow-node-text-one' }));
  fireEvent.doubleClick(await screen.findByText('雨夜', { selector: 'p' }));
  const editor = await screen.findByLabelText('编辑 开场白 正文');
  // 第一次输入会给这个节点建一条本地版本，current_version_id 变了 —— 那是真的结构变化，
  // 图签名跟着失效是对的。从第二次输入开始才是纯内容变化，下面量的是这一段。
  fireEvent.change(editor, { target: { value: '雨夜列' } });

  const before = canvasContextIdentities.length;
  fireEvent.change(editor, { target: { value: '雨夜列车' } });
  fireEvent.change(editor, { target: { value: '雨夜列车进站' } });
  fireEvent.click(screen.getByRole('button', { name: 'simulate live zoom' }));

  // 文本确实写进去了，说明上面三次输入不是空转。
  act(() => { editor.blur(); });
  await waitFor(() => expect(savedText(lastSavedDocument())).toBe('雨夜列车进站'), { timeout: 1500 });
  // 而且节点卡确实跟着重渲染了：resolveVersion 是常量引用，卡片的失效完全靠节点对象换引用，
  // 这条断言就是那条不变式的守卫。
  expect(await screen.findByText('雨夜列车进站', { selector: 'p' })).toBeTruthy();
  expect(canvasContextIdentities.length).toBe(before);
});

it('keeps connection objects stable while typing and while hovering an unrelated node', async () => {
  // flowEdges 的依赖里有 document.nodes（连线的无障碍名称要用节点标题）和 activeNodeId（hover），
  // 所以以前每打一个字、每挪一次鼠标，全部连线都会换成新对象——xyflow 的 EdgeWrapper 是
  // useStore(s => s.edgeLookup.get(id))，默认 Object.is 比较，换对象就重画。
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [
      textNode('source-one', '前置', 'version-one'),
      imageNode('target-one', '图片', imageDraft),
      textNode('loner', '旁白', 'version-two'),
    ],
    connections: [{
      id: 'connection-one', role: 'input', source_node_id: 'source-one', target_node_id: 'target-one',
    }],
    content_versions: {
      'version-one': {
        version_id: 'version-one', kind: 'text', text: '前置文本',
        created_at: '2026-08-26T00:00:00Z', sha256: 'c'.repeat(64), origin: { kind: 'user_edit' },
      },
      'version-two': {
        version_id: 'version-two', kind: 'text', text: '旁白初稿',
        created_at: '2026-08-26T00:00:00Z', sha256: 'd'.repeat(64), origin: { kind: 'user_edit' },
      },
    },
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);

  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByRole('button', { name: 'flow-node-loner' }));
  fireEvent.doubleClick(await screen.findByText('旁白初稿', { selector: 'p' }));
  const editor = await screen.findByLabelText('编辑 旁白 正文');
  // 第一次输入会给这个节点建本地版本，是真的结构变化；从第二次起才是纯内容变化。
  fireEvent.change(editor, { target: { value: '旁白一' } });

  const before = flowEdgeIdentities.length;
  fireEvent.change(editor, { target: { value: '旁白一二' } });
  fireEvent.change(editor, { target: { value: '旁白一二三' } });
  // 悬停一个不在任何连线上的节点：没有一条连线的 active 会变。
  fireEvent.click(screen.getByRole('button', { name: 'simulate hover loner' }));

  act(() => { editor.blur(); });
  await waitFor(
    () => expect(savedTextOf(lastSavedDocument(), 'loner')).toBe('旁白一二三'),
    { timeout: 1500 },
  );
  expect(flowEdgeIdentities.length).toBe(before);

  // 而缓存不是冻住的：悬停到连线端点上，那条连线该换对象还是要换。
  fireEvent.click(screen.getByRole('button', { name: 'simulate hover source-one' }));
  expect(flowEdgeIdentities.length).toBe(before + 1);
});

it('applies a multi-node drag and a simultaneous delete in one pass over the document', async () => {
  // C5 把「每条 change 各扫一遍全部节点」换成先收查找表再扫一遍。复杂度本身测不出来，
  // 这条钉的是改写后的语义：多节点位移一次落定，同一批里的删除照样生效。
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [
      textNode('a', '甲'),
      textNode('b', '乙'),
      textNode('c', '丙'),
    ],
    connections: [{ id: 'edge-bc', role: 'input', source_node_id: 'b', target_node_id: 'c' }],
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');

  act(() => {
    flowHandlers.nodesChange?.([
      { id: 'a', type: 'position', position: { x: 40, y: 60 } },
      { id: 'b', type: 'position', position: { x: 90, y: 10 } },
      { id: 'c', type: 'remove' },
    ]);
  });

  await waitFor(() => expect(lastSavedDocument()).toBeTruthy(), { timeout: 1500 });
  const saved = lastSavedDocument()!;
  expect(saved.nodes.map(node => [node.id, node.position])).toEqual([
    ['a', { x: 40, y: 60 }],
    ['b', { x: 90, y: 10 }],
  ]);
  // 被删节点的连线要跟着走，不能留下悬空连接。
  expect(saved.connections).toEqual([]);
});

it('re-places the generation panel when the node it is anchored to moves', async () => {
  // 画师报的：点开生成面板后拖节点，面板留在原地不跟随。面板只订阅了画布 transform，
  // 而拖节点改的是节点自己的位置，定位 effect 不会重跑。
  //
  // 钉的是「节点位置变了会不会重新量锚点矩形」，不是量出来的数值：jsdom 里
  // getBoundingClientRect 恒为全 0，位置算不出真值，断言数值等于什么都测不到。
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [imageNode('image-one', '图片', imageDraft)],
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');
  fireEvent.click(screen.getByRole('button', { name: 'flow-node-image-one' }));
  await waitFor(() => {
    expect(document.querySelector('[data-canvas-node-panel-anchor="image-one"]')).toBeTruthy();
  });

  const shell = document.querySelector('.react-flow__node[data-id="image-one"]') as HTMLElement;
  expect(shell).toBeTruthy();
  const measure = vi.spyOn(shell, 'getBoundingClientRect');

  act(() => {
    flowHandlers.nodesChange?.([
      { id: 'image-one', type: 'position', position: { x: 620, y: 480 } },
    ]);
  });

  expect(measure).toHaveBeenCalled();
});

it('pulls canvas jobs as soon as SSE says one changed, without waiting for the next poll', async () => {
  // 画布 job 和角色 / Studio 的 job 在同一个 .runtime/jobs 目录下，watcher 早就在广播
  // job-changed，画布只是一直没订阅：以前最坏要等一整轮兜底轮询才看见出图完成。
  const state = vi.spyOn(connection, 'useConnectionState').mockReturnValue({ phase: 'ready', generation: 1, editing: true, message: null });
  const events = createTestEventStream();
  // 画布里有多个 useSSE 订阅者，Response body 只能读一次，每次 fetch 发一份新流。
  vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(events.open())));

  const draft: CanvasGenerationDraft = {
    mode: 'image', prompt: '雨夜', input_policy: 'all_connected',
    model: 'gpt-image-2', alias: 'default', params: {}, updated_at: '2026-08-26T00:00:00Z',
  };
  const pending = {
    job_id: 'job-canvas-1', character_id: 'main', prompt: '雨夜',
    submitted_at: '2026-08-26T00:00:00Z', model: 'gpt-image-2', params: { n: 1 },
    output_paths: [], status: 'pending', error: null, kind: 'image', namespace: 'canvas',
    canvas_project_id: 'canvas-one', alias: 'default', provider: 'openai',
    canvas_run: {
      run_id: 'run-1',
      result_node_id: 'image-one',
      candidates: [{ candidate_id: 'run-1-0', index: 0, status: 'pending', version_id: null, error: null }],
      snapshot: {
        snapshot_version: 1, surface_node_id: 'image-one', result_node_id: 'image-one',
        mode: 'image', final_prompt: '雨夜', input_policy: 'mentions_only',
        model: 'gpt-image-2', provider: 'openai', alias: 'default', normalized_params: {},
        inputs: [], mask_version_id: null, submitted_at: '2026-08-26T00:00:00Z',
        submitted_by: { kind: 'user', actor_id: null }, request_fingerprint: 'f',
      },
    },
  } as unknown as Job;
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [imageNode('image-one', '图片', draft)],
  }));
  vi.mocked(listCanvasJobs).mockResolvedValue([pending]);

  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');
  await waitFor(() => expect(listCanvasJobs).toHaveBeenCalled());
  await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith('/events', expect.anything()));

  const before = vi.mocked(listCanvasJobs).mock.calls.length;
  await act(async () => {
    events.emit('job-changed', { job_id: 'job-canvas-1', status: 'done' });
  });
  expect(vi.mocked(listCanvasJobs).mock.calls.length).toBe(before + 1);

  // 别的命名空间的 job（角色 / Studio 出图）也走同一条广播，画布不该跟着拉。
  await act(async () => {
    events.emit('job-changed', { job_id: 'job-character-9', status: 'done' });
  });
  expect(vi.mocked(listCanvasJobs).mock.calls.length).toBe(before + 1);

  vi.unstubAllGlobals();
  state.mockRestore();
});

it('groups the selection with ⌘G / Ctrl+G', async () => {
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [textNode('text-one', '甲'), textNode('text-two', '乙')],
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');

  // 只选一个时不打组，但仍拦掉浏览器的「查找下一个」。
  fireEvent.click(screen.getByRole('button', { name: 'simulate node select' }));
  fireEvent.keyDown(window, { key: 'g', metaKey: true });
  fireEvent.keyDown(window, { key: 'a', metaKey: true });
  fireEvent.keyDown(window, { key: 'g', ctrlKey: true });

  await waitFor(() => expect(saveCanvasDocument).toHaveBeenCalledWith('canvas-one', expect.objectContaining({
    nodes: expect.arrayContaining([
      expect.objectContaining({ type: 'group', data: expect.objectContaining({ member_node_ids: ['text-one', 'text-two'] }) }),
    ]),
  })));
  const saved = vi.mocked(saveCanvasDocument).mock.calls.at(-1)![1] as CanvasDocument;
  expect(saved.nodes.filter(node => node.type === 'group')).toHaveLength(1);
});

it.each([
  { changeProject: false, lateResult: 'failure' },
  { changeProject: true, lateResult: 'conflict' },
  { changeProject: true, lateResult: 'success' },
])('keeps a late $lateResult from an editor that left (switch project: $changeProject)', async ({ changeProject, lateResult }) => {
  const oldId = 'canvas-one';
  const nextId = changeProject ? 'canvas-two' : oldId;
  const store = new Map([oldId, nextId].map(id => [id, documentWith({
    project_id: id, revision: id === 'canvas-one' ? 17 : 3,
    nodes: [textNode('first', '甲'), textNode('second', '乙')],
  })]));
  vi.mocked(getCanvasDocument).mockImplementation(async id => structuredClone(store.get(id)!));
  let finishOldSave!: () => void;
  const save = vi.mocked(saveCanvasDocument);
  save.mockImplementationOnce((id, payload) => new Promise((resolve, reject) => {
    const accepted = { ...payload, revision: payload.revision + 1 };
    if (lateResult === 'success') store.set(id, structuredClone(accepted));
    finishOldSave = () => {
      if (lateResult === 'success') resolve(accepted);
      else reject(lateResult === 'conflict' ? new ApiError('conflict', { status: 409 }) : new Error('offline'));
    };
  }));
  save.mockImplementation(async (id, payload) => {
    const current = store.get(id)!;
    if (id !== payload.project_id || current.revision !== payload.revision) throw new ApiError('conflict', { status: 409 });
    const saved = structuredClone({ ...payload, revision: current.revision + 1 });
    store.set(id, saved);
    return saved;
  });

  const view = (id: string) => <CanvasEditor projectId={id} onBack={vi.fn()} onSwitchProject={vi.fn()} />;
  const first = render(view(oldId));
  await screen.findByRole('button', { name: 'flow-node-first' });
  // 首屏为无版本的文本补内容。离开时这一笔仍要立即发出。
  if (changeProject) first.rerender(view(nextId));
  else { first.unmount(); render(view(nextId)); }
  expect(save).toHaveBeenCalledOnce();
  expect(save.mock.calls[0][0]).toBe(oldId);
  await screen.findByRole('button', { name: 'flow-node-first' });
  fireEvent.keyDown(window, { key: 'a', metaKey: true });
  fireEvent.keyDown(window, { key: 'g', ctrlKey: true });
  const groups = () => store.get(nextId)!.nodes.filter(node => node.type === 'group');
  await waitFor(() => expect(groups()).toHaveLength(1));
  const reads = vi.mocked(getCanvasDocument).mock.calls.length;
  const writes = save.mock.calls.length;
  await act(async () => {
    finishOldSave();
    // 跨过第一次自动重试的 1 秒，确保旧回调没有再次写盘。
    await new Promise(resolve => setTimeout(resolve, 1150));
  });
  expect(getCanvasDocument).toHaveBeenCalledTimes(reads);
  expect(save).toHaveBeenCalledTimes(writes);
  fireEvent.click(screen.getByRole('button', { name: 'simulate viewport change' }));
  await waitFor(() => expect(store.get(nextId)!.viewport).toEqual({ x: 120, y: -40, zoom: 0.7 }));
  expect(groups()).toHaveLength(1);
});

it('connects every selected source when a connection is dragged out of a multi-selection', async () => {
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [textNode('source-one', '甲', 'version-one'), textNode('source-two', '乙', 'version-two')],
    content_versions: {
      'version-one': { version_id: 'version-one', kind: 'text', text: '甲', created_at: '2026-08-26T00:00:00Z', sha256: 'a'.repeat(64), origin: { kind: 'user_edit' } },
      'version-two': { version_id: 'version-two', kind: 'text', text: '乙', created_at: '2026-08-26T00:00:00Z', sha256: 'b'.repeat(64), origin: { kind: 'user_edit' } },
    },
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');

  fireEvent.keyDown(window, { key: 'a', metaKey: true });
  fireEvent.click(screen.getByRole('button', { name: 'simulate blank connection' }));
  const menu = screen.getByRole('menu', { name: '连接创建节点' });
  fireEvent.click(within(menu).getByRole('menuitem', { name: /^图片/ }));

  await waitFor(() => expect(saveCanvasDocument).toHaveBeenCalledWith('canvas-one', expect.objectContaining({
    connections: [
      expect.objectContaining({ role: 'input', source_node_id: 'source-one', target_node_id: expect.stringMatching(/^image-/) }),
      expect.objectContaining({ role: 'input', source_node_id: 'source-two', target_node_id: expect.stringMatching(/^image-/) }),
    ],
  })));
});

it('connects every selected source into an existing node dropped on', async () => {
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [textNode('source-one', '甲'), textNode('source-two', '乙'), imageNode('target-one', '图片', imageDraft)],
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');

  fireEvent.keyDown(window, { key: 'a', metaKey: true });
  fireEvent.click(screen.getByRole('button', { name: 'simulate drop connection on last node' }));

  await waitFor(() => expect(saveCanvasDocument).toHaveBeenCalledWith('canvas-one', expect.objectContaining({
    connections: [
      expect.objectContaining({ role: 'input', source_node_id: 'source-one', target_node_id: 'target-one' }),
      expect.objectContaining({ role: 'input', source_node_id: 'source-two', target_node_id: 'target-one' }),
    ],
  })));
});

it('keeps a single source when the dragged node is outside the selection', async () => {
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [textNode('source-one', '甲'), textNode('source-two', '乙'), imageNode('target-one', '图片', imageDraft)],
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');

  // 选区里只有 nodes[0]（起点自己）——单选不算多源，连线只连它。
  fireEvent.click(screen.getByRole('button', { name: 'simulate node select' }));
  fireEvent.click(screen.getByRole('button', { name: 'simulate drop connection on last node' }));

  await waitFor(() => expect(saveCanvasDocument).toHaveBeenCalledWith('canvas-one', expect.objectContaining({
    connections: [
      expect.objectContaining({ role: 'input', source_node_id: 'source-one', target_node_id: 'target-one' }),
    ],
  })));
});

it('does not select edges swept by a box selection, only by click', async () => {
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [textNode('source-one', '甲', 'version-one'), imageNode('target-one', '图片', imageDraft)],
    connections: [{ id: 'connection-one', role: 'input', source_node_id: 'source-one', target_node_id: 'target-one' }],
    content_versions: {
      'version-one': { version_id: 'version-one', kind: 'text', text: '甲', created_at: '2026-08-26T00:00:00Z', sha256: 'a'.repeat(64), origin: { kind: 'user_edit' } },
    },
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');

  fireEvent.click(screen.getByRole('button', { name: 'simulate box selection over edge' }));
  expect(screen.getByRole('toolbar', { name: '已选择 2 个节点' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'simulate edge selection' })).toHaveAttribute('data-edge-selected', 'false');

  fireEvent.click(screen.getByRole('button', { name: 'simulate edge selection' }));
  expect(screen.getByRole('button', { name: 'simulate edge selection' })).toHaveAttribute('data-edge-selected', 'true');
});

it('分组成员变化会改变引用图签名，参考位不用硬刷新', () => {
  const base = {
    schema_version: 2 as const, project_id: 'canvas-signature', revision: 1,
    viewport: { x: 0, y: 0, zoom: 1 },
    settings: { background: 'dots' as const, show_image_info: true, show_minimap: false },
    updated_at: '2026-09-17T00:00:00Z', connections: [], content_versions: {},
  };
  const image = {
    id: 'image', title: 'image', type: 'image' as const, position: { x: 0, y: 0 }, z_index: 0,
    data: {
      current_version_id: null, generation_draft: null, active_run_id: null,
      display: { fit: 'contain' as const, free_resize: false },
    },
  };
  const group = (memberIds: string[]) => ({
    id: 'group', title: '执行分组', type: 'group' as const,
    position: { x: 0, y: 0 }, size: { width: 400, height: 400 }, z_index: 0,
    data: { member_node_ids: memberIds },
  });

  const before = canvasMentionGraphSignature({ ...base, nodes: [image, group([])] });
  const after = canvasMentionGraphSignature({ ...base, nodes: [image, group(['image'])] });

  expect(after).not.toEqual(before);
});

const generatedVersion = {
  version_id: 'v-generated', kind: 'image' as const, path: 'runs/gen.png', mime_type: 'image/png', bytes: 20,
  width: 100, height: 100, created_at: '2026-09-24T00:00:00Z', sha256: 'a'.repeat(64),
  origin: { kind: 'job_output' as const, job_id: 'job-1', candidate_id: 'c-1' },
};

function canvasWithImage(version: CanvasDocument['content_versions'][string]) {
  const node = imageNode('result-image', '成图');
  return documentWith({
    nodes: [{ ...node, data: { ...node.data, current_version_id: version.version_id } }],
    content_versions: { [version.version_id]: version },
  });
}

const generationAsset: CreationAsset = {
  asset_id: 'ca-gen', kind: 'generation', title: '雪山白犬', tags: [], created_at: '2026-09-24T00:00:00Z',
  updated_at: '2026-09-24T00:00:00Z', last_used_at: null, project_ids: [], category: null,
  content: {
    kind: 'generation',
    media: { kind: 'media', path: 'creation-assets/blobs/dog.png', mime_type: 'image/png', bytes: 3, sha256: 'b'.repeat(64), filename: 'dog.png' },
    snapshot: {
      mode: 'image', model: 'gpt-image-2', provider: 'openai', alias: 'main', final_prompt: '白犬', draft_prompt: null,
      params: {}, inputs: [{ order: 0, role: 'reference', kind: 'image', sha256: 'c'.repeat(64), mime_type: 'image/png' }],
      cost_cny: null, cost_basis: null, submitted_at: '2026-09-24T00:00:00Z',
    },
  },
};

/** 按服务端真实布局（canvas_reproduce.py）造复刻响应：参考一列在左、按渲染高度 + 48 纵排，
 *  配置节点在右（列距 96）、与首个参考顶对齐。 */
function reproducedDocument({ warnings = [] as string[], width = 100, height = 100, references = 1 } = {}) {
  const renderedHeight = 320 * height / width;
  const refs = Array.from({ length: references }, (_, index) => {
    const node = imageNode(`ref-${index + 1}`, `参考 ${index + 1}`);
    return { ...node, position: { x: 40, y: 40 + index * (renderedHeight + 48) },
      data: { ...node.data, current_version_id: `v-ref-${index + 1}` } };
  });
  return {
    ...emptyDocument,
    revision: 8,
    nodes: [
      ...refs,
      { id: 'config-1', title: '图片生成', type: 'image' as const, position: { x: 40 + 320 + 96, y: 40 }, z_index: 0,
        data: { current_version_id: null, active_run_id: null, display: { fit: 'contain' as const, free_resize: false },
          generation_draft: { ...imageDraft, prompt: '白犬' } } },
    ],
    connections: refs.map(ref => ({ id: `connection-${ref.id}`, role: 'input' as const, source_node_id: ref.id, target_node_id: 'config-1' })),
    content_versions: Object.fromEntries(refs.map(ref => [ref.data.current_version_id, {
      ...generatedVersion, version_id: ref.data.current_version_id, width, height,
      origin: { kind: 'creation_asset_snapshot' as const, title: '雪山白犬' },
    }])),
    warnings,
  };
}

/** 新建节点彼此的相对位置（以 config-1 为原点）。 */
function relativeLayout(nodes: CanvasNode[], ids: string[]) {
  const origin = nodes.find(node => node.id === 'config-1')!.position;
  return ids.map(id => {
    const position = nodes.find(node => node.id === id)!.position;
    return { id, x: position.x - origin.x, y: position.y - origin.y };
  });
}

/** 画布上预先占住复刻落点的空节点：逼得新节点必须整体挪开。 */
function blockedCanvas() {
  const blocker = imageNode('blocker', '占位');
  return documentWith({ nodes: [{ ...blocker, position: { x: 40, y: 40 } }] });
}

function dispatchReproduce() {
  let claimed = false;
  act(() => {
    claimed = dispatchTeamAssetAction({ library_id: 'lib_0123456789abcdef', asset_id: 'ta-gen', action: 'reproduce' });
  });
  return claimed;
}

async function renderReadyCanvas() {
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');
}

it('adds the same template twice into free space beside the open asset panel', async () => {
  const size = { width: 160, height: 100 };
  const blocker = { ...textNode('blocker', '占位'), position: { x: 320, y: 250 }, size };
  const initial = documentWith({ nodes: [blocker] });
  vi.mocked(getCanvasDocument).mockResolvedValue(initial);
  const list = vi.spyOn(templateApi, 'listTemplates').mockResolvedValue({
    items: [{ id: 'tpl', name: '分镜', cover: null, node_count: 1 }],
  });
  let count = 0;
  const paste = vi.spyOn(templateApi, 'pasteTemplate').mockImplementation(async (_project, _template, center, revision) => {
    const id = `group-${++count}`;
    const member = { ...textNode(`text-${count}`, '文本'), size, position: blocker.position };
    const group: CanvasNode = { id, title: '分镜', type: 'group', position: blocker.position, size,
      z_index: 0, data: { member_node_ids: [member.id] } };
    expect(center).toEqual({ x: 400, y: 300 });
    const before = lastSavedDocument() ?? initial;
    return { group_id: id, document: { ...before, revision: revision + 1, nodes: [...before.nodes, group, member] } };
  });
  onTestFinished(() => { list.mockRestore(); paste.mockRestore(); });
  await renderReadyCanvas();
  const region = screen.getByLabelText('画布编辑器 列车短片');
  vi.spyOn(region, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1200, 600));
  fireEvent.click(screen.getByRole('button', { name: '资产' }));
  fireEvent.mouseDown(await screen.findByRole('tab', { name: '模板' }));
  vi.spyOn(screen.getByLabelText('创作资产'), 'getBoundingClientRect').mockReturnValue(new DOMRect(800, 0, 400, 600));
  const button = await screen.findByRole('button', { name: '添加到画布' });
  const occupied = [blocker.position];
  for (let i = 1; i <= 2; i++) {
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(lastSavedDocument()?.nodes).toHaveLength(1 + i * 2));
    const { x, y } = lastSavedDocument()!.nodes.find(node => node.id === `group-${i}`)!.position;
    expect(x >= 24 && x + size.width <= 776 && y >= 24 && y + size.height <= 576).toBe(true);
    for (const previous of occupied) {
      expect(x >= previous.x + size.width || previous.x >= x + size.width
        || y >= previous.y + size.height || previous.y >= y + size.height).toBe(true);
    }
    occupied.push({ x, y });
  }
});

/** 可用区：画布 1200 × 600，资产面板占右侧 400，四周各留 24；组标题和工具条在框上方 40。 */
const TEMPLATE_AREA = { left: 24, right: 776, top: 24, bottom: 576 };

it('pans to the placed recipe when existing nodes fill the space beside the asset panel', async ({ onTestFinished }) => {
  const recipes = await import('@/api/recipes');
  const initial = documentWith({ nodes: [{ ...textNode('busy', '占位'), position: { x: 0, y: 0 },
    size: { width: 800, height: 600 } }] });
  vi.mocked(getCanvasDocument).mockResolvedValue(initial);
  const templates = vi.spyOn(templateApi, 'listTemplates').mockResolvedValue({ items: [] });
  const list = vi.spyOn(recipes, 'listRecipes').mockResolvedValue({ items: [{
    id: 'r', name: '双镜头', schema_version: 1, description: '', created_at: '', updated_at: '',
    node_count: 2, connection_count: 0, stripped_count: 0, params: [], ops: [],
  }] });
  const pair = [0, 1].map(i => ({ ...textNode('shot-' + i, '镜头'), position: { x: 80 + i * 320, y: 100 },
    size: { width: 240, height: 160 } }));
  const apply = vi.spyOn(recipes, 'applyRecipe').mockResolvedValue({
    project_id: initial.project_id, recipe_id: 'r', revision: initial.revision + 1,
    node_ids: pair.map(n => n.id), connection_ids: [], aliases: {},
    document: { ...initial, revision: initial.revision + 1, nodes: [...initial.nodes, ...pair] } });
  flowViewport.tracking = true;
  onTestFinished(() => {
    templates.mockRestore(); list.mockRestore(); apply.mockRestore();
    Object.assign(flowViewport, { tracking: false, x: 0, y: 0, zoom: 1 });
  });
  await renderReadyCanvas();
  vi.spyOn(screen.getByLabelText('画布编辑器 列车短片'), 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1200, 600));
  fireEvent.click(screen.getByRole('button', { name: '资产' }));
  fireEvent.mouseDown(await screen.findByRole('tab', { name: '模板' }));
  vi.spyOn(screen.getByLabelText('创作资产'), 'getBoundingClientRect').mockReturnValue(new DOMRect(800, 0, 400, 600));
  fireEvent.click(await screen.findByRole('button', { name: '双镜头' }));
  fireEvent.click(await screen.findByRole('button', { name: '添加到当前画布' }));
  await waitFor(() => {
    const placed = lastSavedDocument()?.nodes.filter(n => n.id.startsWith('shot-'));
    expect(placed).toHaveLength(2);
    for (const node of placed!) {
      const x = node.position.x + flowViewport.x;
      const y = node.position.y + flowViewport.y;
      expect(x >= TEMPLATE_AREA.left && x + 240 <= TEMPLATE_AREA.right).toBe(true);
      expect(y >= TEMPLATE_AREA.top && y + 160 <= TEMPLATE_AREA.bottom).toBe(true);
    }
  });
  expect(flowViewport.zoom).toBe(1);
});

async function addTemplateThreeTimes(initial: CanvasDocument, size: { width: number; height: number }) {
  flowViewport.tracking = true;
  onTestFinished(() => { Object.assign(flowViewport, { tracking: false, x: 0, y: 0, zoom: 1 }); });
  vi.mocked(getCanvasDocument).mockResolvedValue(initial);
  const list = vi.spyOn(templateApi, 'listTemplates').mockResolvedValue({
    items: [{ id: 'tpl', name: '分镜', cover: null, node_count: 1 }],
  });
  let count = 0;
  const paste = vi.spyOn(templateApi, 'pasteTemplate').mockImplementation(async (_project, _template, center, revision) => {
    const id = `group-${++count}`;
    const position = { x: center.x - size.width / 2, y: center.y - size.height / 2 };
    const member = { ...textNode(`text-${count}`, '文本'), size, position };
    const group: CanvasNode = { id, title: '分镜', type: 'group', position, size,
      z_index: 0, data: { member_node_ids: [member.id] } };
    const before = lastSavedDocument() ?? initial;
    return { group_id: id, document: { ...before, revision: revision + 1, nodes: [...before.nodes, group, member] } };
  });
  onTestFinished(() => { list.mockRestore(); paste.mockRestore(); });
  await renderReadyCanvas();
  const region = screen.getByLabelText('画布编辑器 列车短片');
  vi.spyOn(region, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1200, 600));
  fireEvent.click(screen.getByRole('button', { name: '资产' }));
  fireEvent.mouseDown(await screen.findByRole('tab', { name: '模板' }));
  vi.spyOn(screen.getByLabelText('创作资产'), 'getBoundingClientRect').mockReturnValue(new DOMRect(800, 0, 400, 600));
  const button = await screen.findByRole('button', { name: '添加到画布' });
  const placed: CanvasPoint[] = [];
  for (let i = 1; i <= 3; i++) {
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(lastSavedDocument()?.nodes).toHaveLength(initial.nodes.length + i * 2));
    const position = lastSavedDocument()!.nodes.find(node => node.id === `group-${i}`)!.position;
    // 组左上角和组工具条进入可用区：放得下就整组在里面，放不下只要求左上角在里面。
    await waitFor(() => {
      const left = position.x * flowViewport.zoom + flowViewport.x;
      const top = (position.y - CANVAS_GROUP_HEADER_SPACE) * flowViewport.zoom + flowViewport.y;
      expect(left).toBeGreaterThanOrEqual(TEMPLATE_AREA.left - 1);
      expect(top).toBeGreaterThanOrEqual(TEMPLATE_AREA.top - 1);
      expect(left).toBeLessThan(TEMPLATE_AREA.right);
      expect(top).toBeLessThan(TEMPLATE_AREA.bottom);
      if (size.width <= 752) expect(left + size.width * flowViewport.zoom).toBeLessThanOrEqual(TEMPLATE_AREA.right + 1);
    });
    expect(flowViewport.zoom).toBe(1);
    placed.push(position);
  }
  const boxes = [
    ...initial.nodes.map(node => ({ ...node.position, ...(node.size ?? size) })),
    ...placed.map(position => ({ ...position, ...size })),
  ];
  boxes.forEach((box, index) => boxes.slice(index + 1).forEach(other => {
    expect(box.x >= other.x + other.width || other.x >= box.x + box.width
      || box.y >= other.y + other.height || other.y >= box.y + box.height).toBe(true);
  }));
}

it('pans to each added template when the visible area is already full', async () => {
  const blocker = { ...textNode('blocker', '占满可见区'), position: { x: 0, y: 0 }, size: { width: 800, height: 600 } };
  await addTemplateThreeTimes(documentWith({ nodes: [blocker] }), { width: 160, height: 100 });
  expect(flowViewport.x !== 0 || flowViewport.y !== 0).toBe(true);
});

it('pans to each added template that is larger than the visible area', async () => {
  await addTemplateThreeTimes(documentWith({ nodes: [] }), { width: 1000, height: 700 });
  expect(flowViewport.x !== 0 || flowViewport.y !== 0).toBe(true);
});

it('uses the history kind to add an octet-stream Markdown output as a text node', async () => {
  const list = vi.spyOn(historyApi, 'listHistory').mockResolvedValue({ next_cursor: null, items: [{
    job_id: 'job-md', output_index: 0, kind: 'text', filename: 'v1.md', url: '/v1.md',
    thumbnail_url: '/v1.md', text_preview: '片段', prompt: '分镜', submitted_at: '2026-11-27',
    width: null, height: null, duration: null,
  }] });
  onTestFinished(() => list.mockRestore());
  const file = Object.assign(new File(['剧本全文'], 'v1.md', { type: 'application/octet-stream' }), {
    text: async () => '剧本全文',
  });
  vi.mocked(readTeamMedia).mockResolvedValueOnce(file);
  await renderReadyCanvas();
  fireEvent.click(screen.getByRole('button', { name: '资产' }));
  // 资产面板记住本次运行里上次的页签（前面的用例切过素材库）。
  fireEvent.mouseDown(await screen.findByRole('tab', { name: '生成历史' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: '选择 v1.md' }));
  fireEvent.click(screen.getByRole('button', { name: '用作参考' }));
  await waitFor(() => expect(Object.values(lastSavedDocument()?.content_versions ?? {})).toContainEqual(
    expect.objectContaining({ kind: 'text', text: '剧本全文' })));
  expect(lastSavedDocument()?.nodes).toContainEqual(expect.objectContaining({ type: 'text', title: 'v1.md' }));
  expect(uploadCanvasMedia).not.toHaveBeenCalled();
});

it('saves a generated canvas result as a generation asset', async () => {
  vi.mocked(getCanvasDocument).mockResolvedValue(canvasWithImage(generatedVersion));
  vi.mocked(listCreationAssets).mockResolvedValue({ revision: 1, assets: [] });
  await renderReadyCanvas();
  fireEvent.click(screen.getByRole('button', { name: 'flow-node-result-image' }));
  // U2：「保存到资产」外露在工具条上。
  fireEvent.click(await screen.findByRole('button', { name: '保存 成图' }));
  fireEvent.click(await screen.findByRole('button', { name: '包装终稿' }));
  await waitFor(() => expect(libraryApi.libraryWrite).toHaveBeenCalledWith('fld-choice/canvas', {
    project_id: 'canvas-one', version_id: 'v-generated',
  }));
});

it('saves an uploaded canvas image as a plain media asset', async () => {
  vi.mocked(getCanvasDocument).mockResolvedValue(canvasWithImage({
    ...generatedVersion, version_id: 'v-upload', origin: { kind: 'upload', upload_id: 'u-1' },
  }));
  vi.mocked(listCreationAssets).mockResolvedValue({ revision: 1, assets: [] });
  await renderReadyCanvas();
  fireEvent.click(screen.getByRole('button', { name: 'flow-node-result-image' }));
  expect(screen.queryByRole('button', { name: '分享 成图' })).not.toBeInTheDocument();
  // U2：「保存到资产」外露在工具条上。
  fireEvent.click(await screen.findByRole('button', { name: '保存 成图' }));
  fireEvent.click(await screen.findByRole('button', { name: '包装终稿' }));
  await waitFor(() => expect(libraryApi.libraryWrite).toHaveBeenCalledWith('fld-choice/canvas', {
    project_id: 'canvas-one', version_id: 'v-upload',
  }));
});

it('opens the team share dialog for a generated canvas result', async () => {
  vi.mocked(getCanvasDocument).mockResolvedValue(canvasWithImage(generatedVersion));
  vi.mocked(listTeamLibraries).mockResolvedValue([]);
  await renderReadyCanvas();
  fireEvent.click(screen.getByRole('button', { name: 'flow-node-result-image' }));
  fireEvent.keyDown(await screen.findByRole('button', { name: '成图 的更多工具' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: '分享 成图' }));
  const dialog = await screen.findByRole('dialog', { name: '分享到团队库' });
  expect(dialog.querySelector('img')).toHaveAttribute('src', '/media');
});

it('reproduces a team asset from a reminder action, moves the group as one and reports warnings', async () => {
  vi.mocked(getCanvasDocument).mockResolvedValue(blockedCanvas());
  vi.mocked(adoptTeamAsset).mockResolvedValue({ asset: generationAsset, created: true });
  const remote = reproducedDocument({ warnings: ['没有带上遮罩（1 份）'] });
  vi.mocked(reproduceIntoCanvas).mockResolvedValue(remote);
  await renderReadyCanvas();
  expect(dispatchReproduce()).toBe(true);
  await waitFor(() => expect(reproduceIntoCanvas).toHaveBeenCalledWith(expect.objectContaining({
    projectId: 'canvas-one', assetId: 'ca-gen', alias: 'main', model: 'gpt-image-2', documentRevision: 7,
  })));
  expect(adoptTeamAsset).toHaveBeenCalledWith('lib_0123456789abcdef', 'ta-gen', 'canvas-one');
  expect(await screen.findByText('没有带上遮罩（1 份）')).toBeInTheDocument();
  await waitFor(() => expect(lastSavedDocument()?.nodes).toHaveLength(3));
  const saved = lastSavedDocument()!;
  expect(saved.connections).toHaveLength(1);
  expect(saved.content_versions).toHaveProperty('v-ref-1');
  expect(saved.nodes.find(node => node.id === 'blocker')!.position).toEqual({ x: 40, y: 40 });
  expect(saved.nodes.find(node => node.id === 'config-1')!.position).not.toEqual({ x: 456, y: 40 });
  expect(relativeLayout(saved.nodes, ['ref-1'])).toEqual(relativeLayout(remote.nodes, ['ref-1']));
});

it('keeps two 9:16 references stacked in the left column when the group has to move', async () => {
  vi.mocked(getCanvasDocument).mockResolvedValue(blockedCanvas());
  vi.mocked(adoptTeamAsset).mockResolvedValue({ asset: generationAsset, created: true });
  const remote = reproducedDocument({ width: 900, height: 1600, references: 2 });
  vi.mocked(reproduceIntoCanvas).mockResolvedValue(remote);
  await renderReadyCanvas();
  dispatchReproduce();
  await waitFor(() => expect(lastSavedDocument()?.nodes).toHaveLength(4));
  const saved = lastSavedDocument()!;
  expect(relativeLayout(saved.nodes, ['ref-1', 'ref-2'])).toEqual(relativeLayout(remote.nodes, ['ref-1', 'ref-2']));
  const [first, second] = ['ref-1', 'ref-2'].map(id => saved.nodes.find(node => node.id === id)!.position);
  expect(second.x).toBe(first.x);
});

it('reproduces from the asset panel and names a model this machine lacks', async () => {
  const missingModel: CreationAsset = {
    ...generationAsset,
    content: { ...generationAsset.content, snapshot: {
      ...(generationAsset.content as Extract<CreationAsset['content'], { kind: 'generation' }>).snapshot,
      model: 'flux-pro', provider: 'bfl', alias: 'bfl',
    } } as CreationAsset['content'],
  };
  vi.mocked(adoptTeamAsset).mockResolvedValue({ asset: missingModel, created: false });
  vi.mocked(reproduceIntoCanvas).mockResolvedValue(reproducedDocument());
  await renderReadyCanvas();
  dispatchReproduce();
  await waitFor(() => expect(reproduceIntoCanvas).toHaveBeenCalledWith(expect.objectContaining({
    assetId: 'ca-gen', alias: null, model: null,
  })));
  expect(await screen.findByText('本机没有 flux-pro')).toBeInTheDocument();
});

it('reloads the canvas and offers a retry when reproduce hits a revision conflict', async () => {
  vi.mocked(adoptTeamAsset).mockResolvedValue({ asset: generationAsset, created: false });
  vi.mocked(reproduceIntoCanvas)
    .mockRejectedValueOnce(new ApiError('复刻到画布失败', { status: 409, code: 'revision_conflict' }))
    .mockResolvedValueOnce(reproducedDocument());
  await renderReadyCanvas();
  vi.mocked(getCanvasDocument).mockResolvedValue({ ...emptyDocument, revision: 9 });
  dispatchReproduce();
  fireEvent.click(await screen.findByRole('button', { name: '重试' }));
  await waitFor(() => expect(reproduceIntoCanvas).toHaveBeenCalledTimes(2));
  expect(getCanvasDocument).toHaveBeenCalledTimes(2);
  expect(vi.mocked(reproduceIntoCanvas).mock.calls[1][0].documentRevision).toBe(9);
});

it.each([
  ['a 409 without the revision_conflict code', new ApiError('复刻到画布失败：冲突', { status: 409, code: null })],
  ['a broken asset', new ApiError('复刻到画布失败：资产已损坏', { status: 500, code: 'asset_state_broken' })],
])('reports %s without reloading or offering a retry', async (_label, failure) => {
  vi.mocked(adoptTeamAsset).mockResolvedValue({ asset: generationAsset, created: false });
  vi.mocked(reproduceIntoCanvas).mockRejectedValueOnce(failure);
  await renderReadyCanvas();
  dispatchReproduce();
  expect(await screen.findByText(failure.message)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '重试' })).not.toBeInTheDocument();
  expect(getCanvasDocument).toHaveBeenCalledTimes(1);
});

it('holds a reminder «reproduce» until the canvas has loaded', async () => {
  let loadCanvas: (document: CanvasDocument) => void = () => undefined;
  vi.mocked(getCanvasDocument).mockReturnValueOnce(new Promise(resolve => { loadCanvas = resolve; }));
  vi.mocked(adoptTeamAsset).mockResolvedValue({ asset: generationAsset, created: true });
  vi.mocked(reproduceIntoCanvas).mockResolvedValue(reproducedDocument());
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  expect(dispatchReproduce()).toBe(true);
  await act(async () => undefined);
  expect(adoptTeamAsset).not.toHaveBeenCalled();
  await act(async () => loadCanvas(emptyDocument));
  await waitFor(() => expect(reproduceIntoCanvas).toHaveBeenCalledWith(expect.objectContaining({ documentRevision: 7 })));
  expect(adoptTeamAsset).toHaveBeenCalledOnce();
});

it('opens the team tab for a reminder «look» action', async () => {
  vi.mocked(listCreationAssets).mockResolvedValue({ revision: 1, assets: [] });
  vi.mocked(listTeamLibraries).mockResolvedValue([]);
  await renderReadyCanvas();
  act(() => {
    dispatchTeamAssetAction({ library_id: 'lib_0123456789abcdef', asset_id: 'ta-raw', action: 'open' });
  });
  expect(await screen.findByRole('tab', { name: '素材库' })).toHaveAttribute('aria-selected', 'true');
  fireEvent.mouseDown(screen.getByRole('tab', { name: '生成历史' }));
  expect(screen.getByRole('tab', { name: '素材库' })).toHaveAttribute('aria-selected', 'false');
  act(() => {
    dispatchTeamAssetAction({ library_id: 'lib_0123456789abcdef', asset_id: 'ta-raw', action: 'open' });
  });
  await waitFor(() => expect(screen.getByRole('tab', { name: '素材库' })).toHaveAttribute('aria-selected', 'true'));
});

it('does not look up related recipes when inserting the dropped asset fails', async () => {
  vi.mocked(adoptTeamAsset).mockResolvedValue({
    asset: {
      asset_id: 'ca-raw', kind: 'media', title: 'castle', tags: [], created_at: '', updated_at: '', last_used_at: null,
      project_ids: [], category: null, content: { kind: 'media', path: 'x.png', mime_type: 'image/png', bytes: 1, sha256: 'f'.repeat(64), filename: 'x.png' },
    },
    created: true,
  });
  vi.mocked(insertCreationAssetIntoCanvas).mockRejectedValueOnce(new Error('插入失败'));
  await renderReadyCanvas();
  fireEvent.click(screen.getByRole('button', { name: 'simulate team asset drop' }));
  expect(await screen.findByText('插入失败')).toBeInTheDocument();
  expect(listRelatedTeamAssets).not.toHaveBeenCalled();
});

it.each([false, true])('keeps an open Agent mounted while toggling canvas assets (wide=%s)', async wide => {
  const media = vi.spyOn(window, 'matchMedia').mockImplementation(query => ({
    matches: wide && query === '(min-width: 80rem)', media: query,
    onchange: null, addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  }));
  onTestFinished(() => media.mockRestore());
  await renderReadyCanvas();
  const toggle = screen.getByRole('button', { name: 'Agent' });
  fireEvent.click(toggle);
  const message = await screen.findByLabelText('给 Agent 的消息');
  fireEvent.change(message, { target: { value: '给这封信找一张参考图' } });
  fireEvent.click(screen.getByRole('button', { name: '资产' }));
  const assets = await screen.findByLabelText('创作资产');
  expect(assets.classList.contains('canvas-library-panel-left')).toBe(wide);
  expect(toggle).toHaveAttribute('aria-expanded', String(wide));
  expect(message).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '关闭创作资产' }));
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByLabelText('给 Agent 的消息')).toHaveValue('给这封信找一张参考图');
});

it('opens the team tab from «look» even after the prompt panel it was suggested under is closed', async () => {
  const sha = 'f'.repeat(64);
  vi.mocked(adoptTeamAsset).mockResolvedValue({
    asset: {
      asset_id: 'ca-raw', kind: 'media', title: 'castle', tags: [], created_at: '', updated_at: '', last_used_at: null,
      project_ids: [], category: null, content: { kind: 'media', path: 'x.png', mime_type: 'image/png', bytes: 1, sha256: sha, filename: 'x.png' },
    },
    created: true,
  });
  vi.mocked(insertCreationAssetIntoCanvas).mockResolvedValue({ ...emptyDocument, revision: 8 });
  const related = { library_id: 'lib_0123456789abcdef', library_name: '角色参考', entry: {} as never };
  vi.mocked(listRelatedTeamAssets).mockResolvedValue([related]);
  vi.mocked(listCreationAssets).mockResolvedValue({ revision: 1, assets: [] });
  vi.mocked(listTeamLibraries).mockResolvedValue([]);
  await renderReadyCanvas();
  fireEvent.click(screen.getByRole('button', { name: '资产' }));
  fireEvent.mouseDown(await screen.findByRole('tab', { name: '素材库' }));
  expect(await screen.findByRole('complementary', { name: '创作资产' })).toBeInTheDocument();
  await waitFor(() => expect(screen.getByText('我的文件夹')).toBeVisible());
  fireEvent.click(screen.getByRole('button', { name: 'simulate team asset drop' }));
  expect(await screen.findByText('有 1 条相关配方')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '关闭创作资产' }));
  await waitFor(() => expect(screen.queryByRole('complementary', { name: '创作资产' })).not.toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: '看看' }));
  expect(await screen.findByRole('tab', { name: '素材库' })).toHaveAttribute('aria-selected', 'true');
});

it('suggests related recipes after dropping a raw team asset and opens them', async () => {
  const sha = 'f'.repeat(64);
  vi.mocked(adoptTeamAsset).mockResolvedValue({
    asset: {
      asset_id: 'ca-raw', kind: 'media', title: 'castle', tags: [], created_at: '', updated_at: '', last_used_at: null,
      project_ids: [], category: null, content: { kind: 'media', path: 'x.png', mime_type: 'image/png', bytes: 1, sha256: sha, filename: 'x.png' },
    },
    created: true,
  });
  vi.mocked(insertCreationAssetIntoCanvas).mockResolvedValue({ ...emptyDocument, revision: 8 });
  const related = { library_id: 'lib_0123456789abcdef', library_name: '角色参考', entry: {} as never };
  vi.mocked(listRelatedTeamAssets).mockResolvedValue([related, related]);
  vi.mocked(listCreationAssets).mockResolvedValue({ revision: 1, assets: [] });
  vi.mocked(listTeamLibraries).mockResolvedValue([]);
  await renderReadyCanvas();
  fireEvent.click(screen.getByRole('button', { name: 'simulate team asset drop' }));
  expect(await screen.findByText('有 2 条相关配方')).toBeInTheDocument();
  expect(listRelatedTeamAssets).toHaveBeenCalledWith('canvas-one', sha);
  vi.mocked(listRelatedTeamAssets).mockClear();
  fireEvent.click(screen.getByRole('button', { name: '看看' }));
  expect(await screen.findByRole('tab', { name: '素材库' })).toHaveAttribute('aria-selected', 'true');
  await waitFor(() => expect(screen.getByRole('button', { name: '团队共享' })).toBeVisible());
});

it('edits annotations in place, creates an annotated input and refreshes its composite before submitting', async ({ onTestFinished }) => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const source = imageNode('annotation-source', '标注原图'); source.data.current_version_id = 'source-v';
  const initial = documentWith({ nodes: [source], content_versions: { 'source-v': editSourceVersion } });
  vi.mocked(getCanvasDocument).mockResolvedValue(initial);
  vi.mocked(composeAnnotatedImage).mockResolvedValue(new File(['png'], 'annotation.png', { type: 'image/png' }));
  let uploads = 0;
  vi.mocked(uploadCanvasMedia).mockImplementation(async (_project, _file, revision) => {
    const version = { ...editSourceVersion, version_id: `annotation-rendered-${++uploads}` };
    return { version, document: { ...initial, revision: revision + 1, content_versions: { ...initial.content_versions, [version.version_id]: version } } } as Awaited<ReturnType<typeof uploadCanvasMedia>>;
  });
  await renderReadyCanvas();
  const context = () => canvasContextIdentities.at(-1) as CanvasNodeContextValue;
  act(() => { context().selectNode(source.id); context().annotationController!.start(source); });
  expect(await screen.findByRole('toolbar', { name: '标注工具' })).toBeInTheDocument();
  const elements = [{ id: 'rect', type: 'rect' as const, color: '#F04438' as const, x: 10, y: 20, width: 100, height: 100, stroke_width: 4 }];
  act(() => context().annotationController!.write(source.id, elements));
  await act(async () => context().editWithAnnotation!(source.id));
  expect(uploadCanvasMedia).toHaveBeenCalledTimes(1);
  expect(submitCanvasRun).not.toHaveBeenCalled();
  const saved = vi.mocked(saveCanvasDocument).mock.lastCall![1];
  expect(saved.nodes).toHaveLength(2);
  const edge = saved.connections.find(edge => edge.role === 'input')!;
  expect(edge).toMatchObject({ source_node_id: source.id, annotated: true });
  expect((saved.nodes.find(node => node.id === edge.target_node_id) as CanvasImageNode).data.generation_draft?.prompt).toBe('按图中标注修改，输出不保留标注。');
  act(() => context().annotationController!.write(source.id, [{ ...elements[0], color: '#3B82F6' }]));
  vi.mocked(submitCanvasRun).mockRejectedValue(new Error('测试拦截提交'));
  await act(async () => context().submitRun(edge.target_node_id));
  expect(uploadCanvasMedia).toHaveBeenCalledTimes(2);
  expect(submitCanvasRun).toHaveBeenCalledTimes(1);
  expect(vi.mocked(uploadCanvasMedia).mock.invocationCallOrder.at(-1)).toBeLessThan(vi.mocked(submitCanvasRun).mock.invocationCallOrder[0]);
});

it('hides the generation composer throughout annotation and restores the draft afterwards', async ({ onTestFinished }) => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const source = imageNode('annotation-result', '生成图片', { ...imageDraft, prompt: '保留我的提示词' });
  source.data.current_version_id = 'source-v';
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({ nodes: [source], content_versions: { 'source-v': { ...editSourceVersion, origin: { kind: 'job_output', job_id: 'job-source', candidate_id: 'candidate' } } } }));
  await renderReadyCanvas();
  fireEvent.click(screen.getByRole('button', { name: 'flow-node-annotation-result' }));
  expect(await screen.findByRole('button', { name: '生成' })).toBeInTheDocument();
  const context = () => canvasContextIdentities.at(-1) as CanvasNodeContextValue;
  act(() => context().annotationController!.start(source));
  expect(screen.queryByRole('button', { name: '生成' })).not.toBeInTheDocument();
  expect(screen.getByRole('toolbar', { name: '标注工具' })).toBeInTheDocument();
  act(() => context().annotationController!.exit());
  expect(await screen.findByRole('button', { name: '生成' })).toBeInTheDocument();
  expect(screen.getByRole('combobox', { name: '提示词' })).toHaveTextContent('保留我的提示词');
});

it('停用供应商退出画布模型列表，刷新后仍不可选', async () => {
  const { keys } = await listKeys();
  const disabled = { ...keys[0], alias: 'disabled', enabled: false, is_default: true,
    models: [{ id: 'gpt-image-2.5', name: 'Disabled model', modality: 'image' as const }] };
  vi.mocked(listKeys).mockResolvedValue({ keys: [disabled, ...keys] });
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [imageNode('image-one', '图片', imageDraft)],
  }));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'flow-node-image-one' }));
  fireEvent.click(screen.getByRole('button', { name: '选择生成模型' }));
  expect(await screen.findByRole('option', { name: 'GPT Image 2' })).toBeInTheDocument();
  expect(screen.queryByRole('option', { name: 'Disabled model' })).not.toBeInTheDocument();
  const before = vi.mocked(listKeys).mock.calls.length;
  act(() => window.dispatchEvent(new Event('atelier:keys-changed')));
  await waitFor(() => expect(listKeys).toHaveBeenCalledTimes(before + 1));
  expect(screen.queryByRole('option', { name: 'Disabled model' })).not.toBeInTheDocument();
});

it('edits an inserted prompt text node without creating a generation draft', async () => {
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({
    nodes: [textNode('prompt-source', '资产正文', 'prompt-version')],
    content_versions: { 'prompt-version': {
      version_id: 'prompt-version', kind: 'text', text: '原始提示词',
      created_at: '2026-11-03T00:00:00Z', sha256: 'e'.repeat(64),
      origin: { kind: 'creation_asset_snapshot', title: '角色提示词', asset_id: 'ca-prompt' },
    } },
  }));
  await renderReadyCanvas();
  fireEvent.click(screen.getByRole('button', { name: 'flow-node-prompt-source' }));
  fireEvent.doubleClick(await screen.findByText('原始提示词', { selector: 'p' }));
  const editor = await screen.findByLabelText('编辑 资产正文 正文');
  fireEvent.change(editor, { target: { value: '修改后的提示词' } });
  fireEvent.change(editor, { target: { value: '再次修改提示词' } });
  act(() => { editor.blur(); });
  await waitFor(() => expect(savedText(lastSavedDocument())).toBe('再次修改提示词'));
  expect(lastSavedDocument()?.nodes[0].data).toMatchObject({ generation_draft: null });
});

it('lists a plugin node in the add menu only while the plugin is enabled', async () => {
  const plugin = spriteLock as unknown as PluginPackageLock;
  setPluginsSnapshot([{ id: plugin.id, availability: 'ok', reason: null, enabled: false, manifest: null }]);
  onTestFinished(() => setPluginsSnapshot([]));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByLabelText('画布编辑器 列车短片');
  expect(screen.queryByRole('button', { name: '添加分镜节点' })).toBeNull();
  expect(screen.queryByRole('button', { name: '添加批量素材节点' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '添加节点' }));
  expect(within(screen.getByRole('menu', { name: '添加节点' })).queryByRole('menuitem', { name: /^精灵表/ })).toBeNull();
  expect(within(screen.getByRole('menu', { name: '添加节点' })).queryByRole('menuitem', { name: /^分镜/ })).toBeNull();

  act(() => setPluginsSnapshot([{ id: plugin.id, availability: 'ok', reason: null, enabled: true, manifest: plugin }]));
  const item = within(screen.getByRole('menu', { name: '添加节点' })).getByRole('menuitem', { name: /^精灵表/ });
  // 副标题是插件清单的一句话说明，与内建项一样；不重复标题或插件名。
  expect(within(item).getByText(plugin.description)).toBeInTheDocument();
});

it('official plugin descriptions read like the built-in add-menu subtitles', () => {
  const manifests = Object.values(import.meta.glob('../../../plugins/*/manifest.json', { eager: true, import: 'default' })) as PluginPackageLock[];
  expect(manifests.map(manifest => manifest.id).sort()).toEqual(expect.arrayContaining(['frames', 'pixel', 'sprite-sheet', 'storyboard']));
  for (const manifest of manifests) {
    const titles = [manifest.name, ...manifest.contributes.nodes.map(node => node.title)];
    expect(titles, manifest.id).not.toContain(manifest.description);
    expect([...manifest.description].length, manifest.id).toBeLessThanOrEqual(10);
  }
});

it.for([true, false])('merges group runs silently and offers external edit undo only with a lease (editing=%s)', async (editing, { onTestFinished }) => {
  const state = vi.spyOn(connection, 'useConnectionState').mockReturnValue({ phase: 'ready', generation: 1, editing, message: null });
  const events = createTestEventStream();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/events' ? events.open() : Response.json([])));
  const undo = vi.spyOn(notify, 'undo');
  onTestFinished(() => { undo.mockRestore(); state.mockRestore(); vi.unstubAllGlobals(); });
  const source = imageNode('a', '镜头');
  const group: CanvasNode = { id: 'group', type: 'group', title: '镜头组', position: {x: 0, y: -50},
    size: {width: 1200, height: 800}, z_index: 0, data: { member_node_ids: ['a'] } };
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({nodes: [source, group]}));
  await renderReadyCanvas();
  await waitFor(() => expect(fetch).toHaveBeenCalledWith('/events', expect.anything()));

  const done = { job_id: 'job-group', submitted_at: '', status: 'done', params: {}, namespace: 'canvas', kind: 'image',
    canvas_run: { result_node_id: 'a', run_id: 'run-group-a', snapshot: {normalized_params: {group_run: {id: 'grun_1'}}},
      candidates: [{index: 0, candidate_id: 'c-1', status: 'succeeded', version_id: 'v-generated'}] } } as Job;
  vi.mocked(listCanvasJobs).mockResolvedValue([done]);
  const result = { ...source, data: {...source.data, current_version_id: 'v-generated'} };
  const landed = documentWith({revision: 8, nodes: [result, group], content_versions: {'v-generated': generatedVersion}});
  vi.mocked(getCanvasDocument).mockResolvedValue(landed);
  await act(async () => events.emit('canvas-document-changed', {project_id: 'canvas-one', revision: 8}));
  expect(undo).not.toHaveBeenCalled();
  vi.mocked(getCanvasDocument).mockResolvedValue({...landed, revision: 9, nodes: [result, group, imageNode('extra', '外部编辑')]});
  await act(async () => events.emit('canvas-document-changed', {project_id: 'canvas-one', revision: 9}));
  await screen.findByRole('button', {name: 'flow-node-extra'});
  expect(undo).toHaveBeenCalledTimes(editing ? 1 : 0);
});

it.each([false, true])('即梦画布确认后提交当前节点报价 group=%s', async group => {
  const cli = await import('@/api/jimengCli');
  const groups = await import('@/api/canvasGroupRuns');
  const quote = vi.spyOn(cli, 'quoteGeneration').mockImplementation(async body => ({
    quote_id: 'quote-' + (body as { surface_node_id: string }).surface_node_id,
    credits: 4, balance: 20, quoted_at: Date.now() / 1000,
  }));
  const order = ['first', 'second'];
  const plan = { quote_id: 'group-plan', order, steps: order.map(node_id => ({
    node_id, name: node_id, jimeng_cli: true, count: 1, estimate_cny: null, model: 'img',
  })), total_cny: 0, cycle: false, blocked: [], unpriced: 0, needs_confirmation: false, revision: 7 };
  const readPlan = vi.spyOn(groups, 'planGroupRun').mockResolvedValue(plan);
  const start = vi.spyOn(groups, 'startGroupRun').mockResolvedValue({ group_id: 'group', run_id: 'run', steps: [], status: 'running' });
  onTestFinished(() => { quote.mockRestore(); readPlan.mockRestore(); start.mockRestore(); });
  vi.mocked(listKeys).mockResolvedValue({ keys: [{ alias: 'local', provider: 'jimeng_cli', access_key: '',
    secret_key: null, capabilities: [], base_url: null, notes: '', created_at: '',
    models: [{ id: 'img', name: 'Seedream 5.5', protocol: 'jimeng_cli', modality: 'image' }] }] });
  const members = order.map(id => imageNode(id, id, { ...imageDraft, prompt: '猫', alias: 'local', model: 'img' }));
  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({ nodes: [...members, {
    id: 'group', type: 'group', title: '分组', position: { x: 0, y: 0 }, size: { width: 700, height: 500 },
    z_index: 0, data: { member_node_ids: order },
  }] }));
  vi.mocked(submitCanvasRun).mockRejectedValueOnce(new Error('已收到测试提交'));
  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'flow-node-' + (group ? 'group' : 'first') }));
  if (group) {
    fireEvent.click(await screen.findByRole('button', { name: '整体执行' }));
    fireEvent.click(await screen.findByRole('button', { name: '开始执行' }));
  } else fireEvent.click(await screen.findByRole('button', { name: '生成' }));
  const modal = await screen.findByRole('alertdialog');
  expect(await within(modal).findByText(group ? '2 个节点，共 8 积分' : '将消耗 4 积分')).toBeVisible();
  expect(start).not.toHaveBeenCalled();
  expect(submitCanvasRun).not.toHaveBeenCalled();
  fireEvent.click(within(modal).getByRole('button', { name: '生成' }));
  if (group) await waitFor(() => expect(start).toHaveBeenCalledWith('canvas-one', 'group', plan,
    { jimeng_quotes: { first: 'quote-first', second: 'quote-second' } }));
  else await waitFor(() => expect(submitCanvasRun).toHaveBeenCalledWith('canvas-one', 'first', 7, 1, 'quote-first'));
});

it('failed layer_stack edit dismisses failure back to editable state and retry resubmits layer decomposition', async () => {
  const stack: CanvasNode = {
    id: 'stack-failed',
    type: 'layer_stack',
    title: '拆分图层',
    position: { x: 0, y: 0 },
    z_index: 0,
    data: {
      source_version_id: 'v-src',
      base_version_id: null,
      base_visible: true,
      prompt: '分离主体',
      alias: 'tuzi',
      model: 'gemini-nano-banana-3',
      resolution: '2K',
      active_run_id: null,
      error: '提示词或参考图未通过安全审核',
      layers: [],
    },
  };
  const failedJob = {
    job_id: 'job-stack-failed',
    character_id: 'tuzi',
    prompt: '分离主体',
    submitted_at: '2026-12-10T08:00:00Z',
    model: 'gemini-nano-banana-3',
    params: { layer_decomposition: true },
    output_paths: [],
    status: 'failed',
    error: '提示词或参考图未通过安全审核',
    error_code: 'content_rejected',
    kind: 'image',
    namespace: 'canvas',
    canvas_project_id: 'canvas-one',
    canvas_run: {
      run_id: 'run-stack-failed',
      result_node_id: stack.id,
      snapshot: {
        snapshot_version: 1,
        surface_node_id: stack.id,
        result_node_id: stack.id,
        mode: 'image',
        final_prompt: '分离主体',
        input_policy: 'all_connected',
        model: 'gemini-nano-banana-3',
        provider: 'custom',
        alias: 'tuzi',
        normalized_params: { layer_decomposition: true },
        inputs: [],
        mask_version_id: null,
        submitted_at: '2026-12-10T08:00:00Z',
        submitted_by: { kind: 'user', actor_id: null },
        request_fingerprint: 'fp',
      },
      candidates: [{ candidate_id: 'c-1', index: 0, status: 'failed', version_id: null, error: 'rejected' }],
    },
  } as Job;

  vi.mocked(getCanvasDocument).mockResolvedValue(documentWith({ nodes: [stack] }));
  vi.mocked(listCanvasJobs).mockResolvedValue([failedJob]);
  vi.mocked(submitCanvasLayerDecomposition).mockRejectedValueOnce(new Error('retry reached'));

  render(<CanvasEditor projectId="canvas-one" onBack={vi.fn()} onSwitchProject={vi.fn()} />);
  await screen.findByRole('button', { name: 'flow-node-stack-failed' });

  act(() => {
    (canvasContextIdentities.at(-1) as CanvasNodeContextValue).runFailureAction?.(
      failedJob,
      { label: '修改提示词', kind: 'edit_prompt' },
      stack.id,
    );
  });
  await waitFor(() => {
    const ctx = canvasContextIdentities.at(-1) as CanvasNodeContextValue;
    expect(ctx.dismissedFailureJobIds?.has(failedJob.job_id)).toBe(true);
    expect(ctx.findNode?.(stack.id)).toMatchObject({ data: { error: null } });
  });

  act(() => {
    (canvasContextIdentities.at(-1) as CanvasNodeContextValue).runFailureAction?.(
      failedJob,
      { label: '重试', kind: 'retry' },
      stack.id,
    );
  });
  await waitFor(() => {
    expect(lastSavedDocument()?.nodes.find(n => n.id === stack.id)).toMatchObject({ data: { error: null } });
    expect(submitCanvasLayerDecomposition).toHaveBeenCalledWith(
      'canvas-one',
      stack.id,
      expect.any(Number),
      { alias: 'tuzi', model: 'gemini-nano-banana-3' },
    );
  });
});
