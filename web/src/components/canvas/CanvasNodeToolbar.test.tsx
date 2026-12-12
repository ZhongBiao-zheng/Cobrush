import type { CanvasContentVersion } from '@/schema/canvas';
import { downloadCanvasLayers } from '@/api/canvas';
import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { Profiler, useState } from 'react';
import { bindCanvasMagneticHandles } from './canvasMagneticInteraction';
import { promptVariableToken } from '@/lib/promptVariables';

import {
  CanvasNodeCard,
  CanvasNodeContext,
  canvasNodeTypes,
  CanvasLayerStackSurface,
  copyablePromptForNode,
  type CanvasNodeContextValue,
} from './CanvasEditorViews';
import { DEFAULT_CANVAS_UI_PREFERENCES } from './canvasImageToolbar';
import { setJimengKeyStatus } from '@/lib/jimengKey';
import type { CanvasNode } from '@/schema/canvas';
import type { PluginPackageLock } from '@/schema/plugins';
import { setPluginsSnapshot } from '@/plugin-host/registry';
import { createStoryboardNode } from '../../../../plugins/storyboard/host/canvasStoryboard';
import { plugin as storyboardPlugin } from '../../../../plugins/storyboard/host/storyboard';
import storyboardLock from '../../../../plugins/storyboard/package/manifest.lock.json';
import type { HostPluginApi } from '@/plugin-host/hostPlugins';
import spriteLock from '../../../../plugins/sprite-sheet/package/manifest.lock.json';

vi.mock('@/api/canvas', async importOriginal => ({
  ...await importOriginal<typeof import('@/api/canvas')>(),
  downloadCanvasLayers: vi.fn(async () => undefined),
}));
vi.mock('@/plugin-host/PluginSurface', () => ({
  PluginSurface: ({ title }: { title: string }) => <span>{title}</span>,
}));


/** context 里已经不再是版本表而是解析器（见 CanvasEditor 里 resolveVersion 的说明），
 *  测试仍然用字面量声明版本，这里包一层。 */
function versionResolver(versions: Readonly<Record<string, CanvasContentVersion>>) {
  return (versionId: string | null | undefined) => (versionId ? versions[versionId] : undefined);
}

vi.mock('@xyflow/react', () => ({
  useStoreApi: () => ({ getState: () => ({ transform: [0, 0, 1], nodeLookup: new Map() }), subscribe: () => () => {} }),
  useStore: (selector: (state: {
    transform: [number, number, number];
    nodeLookup: Map<string, never>;
  }) => unknown) => selector({ transform: [0, 0, 1], nodeLookup: new Map<string, never>() }),
  NodeResizer: () => null,
  NodeToolbar: ({ children, isVisible, ...props }: {
    children?: React.ReactNode;
    isVisible?: boolean;
  } & React.HTMLAttributes<HTMLDivElement>) => isVisible ? <div {...props}>{children}</div> : null,
  Handle: ({ children, className, 'data-magnetic-side': side }: { children?: React.ReactNode; className?: string; 'data-magnetic-side'?: string }) =>
    <span className={className + ' connectable'} data-magnetic-side={side}>{children}</span>,
  Position: { Left: 'left', Right: 'right', Top: 'top' },
}));

const draft = {
  mode: 'image' as const,
  prompt: '',
  input_policy: 'all_connected' as const,
  model: '',
  params: {},
  updated_at: '2026-08-25T00:00:00Z',
};

const nodes: CanvasNode[] = [
  {
    id: 'text', title: '文本', type: 'text', position: { x: 0, y: 0 }, z_index: 0,
    data: {
      current_version_id: null, generation_draft: null, active_run_id: null,
      display: { scale: 'sm' },
    },
  },
  {
    id: 'image', title: '图片', type: 'image', position: { x: 0, y: 0 }, z_index: 0,
    data: {
      current_version_id: null, generation_draft: null, active_run_id: null,
      display: { fit: 'contain', free_resize: false },
    },
  },
  {
    id: 'video', title: '视频', type: 'video', position: { x: 0, y: 0 }, z_index: 0,
    data: {
      current_version_id: null, generation_draft: null, active_run_id: null,
      display: { fit: 'contain', free_resize: false },
    },
  },
  {
    id: 'audio', title: '音频', type: 'audio', position: { x: 0, y: 0 }, z_index: 0,
    data: { current_version_id: null, generation_draft: null, active_run_id: null },
  },
  {
    id: 'config', title: '配置', type: 'image', position: { x: 0, y: 0 }, z_index: 0,
    data: { current_version_id: null, active_run_id: null, display: { fit: 'contain', free_resize: false }, generation_draft: draft },
  },
  {
    id: 'group', title: '分组', type: 'group', position: { x: 0, y: 0 }, z_index: 0,
    data: { member_node_ids: [] },
  },
  {
    id: 'plugin', title: '插件', type: 'plugin', position: { x: 0, y: 0 }, z_index: 0,
    data: {
      plugin_id: 'test', node_type: 'test', plugin_version: '1',
      data_schema_version: 1, payload: {}, generation_draft: null,
    },
  },
];

function nodeContext(overrides: Partial<CanvasNodeContextValue> = {}): CanvasNodeContextValue {
  return {
    projectId: 'canvas-test',
    materialReferences: [],
    connectedMaterialNodeIdsByNodeId: new Map(),
    mentionReferencesByNodeId: new Map(),
    resolveVersion: versionResolver({}),
    keys: [],
    jobsByRunId: new Map(),
    jobsByResultNodeId: new Map(),
    submittingNodeIds: new Set(),
    mediaReplaceBusyNodeIds: new Set(),
    mediaReplaceError: null,
    canvasUiPreferences: DEFAULT_CANVAS_UI_PREFERENCES,
    canvasUiPreferencesError: null,
    showImageInfo: false,
    libraryBusy: false,
    generationPanel: {
      dismissedNodeId: null,
      narrowViewport: false,
      dismiss: vi.fn(),
    },
    setMaterialConnected: vi.fn(),
    selectNode: vi.fn(),
    previewContent: vi.fn(),
    previewLayerStack: vi.fn(),
    selectCandidate: vi.fn(),
    submitRun: vi.fn(async () => undefined),
    cancelRun: vi.fn(async () => undefined),
    dismissCandidate: vi.fn(async () => undefined),
    updateNode: vi.fn(),
    renameNode: vi.fn(),
    updateText: vi.fn(),
    recordHistory: vi.fn(),
    saveAsset: vi.fn(async () => undefined),
    copyPrompt: vi.fn(async () => undefined),
    reversePrompt: vi.fn(async () => undefined),
    createImageFromSource: vi.fn(),
    createLayerDecomposition: vi.fn(),
    expandLayerStack: vi.fn(),
    submitLayerDecomposition: vi.fn(async () => undefined),
    replaceLayerStackSource: vi.fn(),
    setTextEditing: vi.fn(),
    recoverReversePromptConfig: vi.fn(async () => undefined),
    reversePromptConfiguredNodeIds: new Set(),
    replaceMedia: vi.fn(),
    toggleFreeResize: vi.fn(),
    splitImage: vi.fn(),
    openMediaOperation: vi.fn(),
    removeBackground: vi.fn(),
    openMaskEdit: vi.fn(),
    openAngle: vi.fn(),
    upscaleImage: vi.fn(),
    editVideo: vi.fn(),
    saveImageToolbarPreferences: vi.fn(async () => undefined),
    deleteNode: vi.fn(),
    ...overrides,
  };
}

const NodeCard = CanvasNodeCard as React.ComponentType<{
  data: { domain: CanvasNode };
  selected: boolean;
}>;

it('does not mount single-node controls for stale multi-select flags while xyflow catches up', () => {
  const Card = canvasNodeTypes.canvasNode;
  const multi = nodeContext({ multiSelectionActive: true });
  const single = nodeContext({ multiSelectionActive: false });
  const view = (context: CanvasNodeContextValue, multiSelected: boolean) => (
    <CanvasNodeContext.Provider value={context}>
      <Card id="config" type="canvasNode" data={{ domain: nodes[4], multiSelected }}
        positionAbsoluteX={0} positionAbsoluteY={0} zIndex={0}
        selected selectable draggable deletable isConnectable dragging={false} />
    </CanvasNodeContext.Provider>
  );
  const { rerender } = render(view(multi, true));
  expect(screen.queryByRole('toolbar')).toBeNull();
  // 先收到画布退出多选，再收到 xyflow 对这张卡的更新。两次的 selected 一直为 true。
  rerender(view(single, true));
  expect(screen.queryByRole('toolbar')).toBeNull();
  expect(document.querySelector('[data-canvas-node-panel-anchor]')).toBeNull();
  rerender(view(single, false));
  expect(screen.getByRole('toolbar')).toBeInTheDocument();
});

it('keeps group plan navigation and locating blocked nodes out of the parent flow node', async ({ onTestFinished }) => {
  const groups = await import('@/api/canvasGroupRuns');
  const read = vi.spyOn(groups, 'planGroupRun').mockResolvedValue({
    quote_id: 'plan', order: [], steps: [], total_cny: 0, unpriced: 0, cycle: false, needs_confirmation: false,
    blocked: [{ node_id: 'config', name: '配置', reason: '未选择模型' }],
  });
  onTestFinished(() => read.mockRestore());
  const outer = vi.fn();
  const context = nodeContext({ findNode: id => nodes.find(n => n.id === id), locateNode: vi.fn() });
  const group: CanvasNode = { id: 'group', type: 'group', title: '分组', position: { x: 0, y: 0 },
    z_index: 0, data: { member_node_ids: ['config'] } };
  render(<div onClick={outer} onKeyDown={outer}>
    <CanvasNodeContext.Provider value={context}><NodeCard data={{ domain: group }} selected /></CanvasNodeContext.Provider>
  </div>);
  fireEvent.click(screen.getByRole('button', { name: '整体执行' }));
  const row = await screen.findByRole('button', { name: /配置 · 未选择模型/ });
  outer.mockClear();
  fireEvent.keyDown(row, { key: 'ArrowRight' });
  fireEvent.click(row);
  expect(context.locateNode).toHaveBeenCalledWith('config');
  expect(outer).not.toHaveBeenCalled();
});

it('magnetises a selected node from the blank pane without React commits', async () => {
  const renders = vi.fn();
  const view = render(<div className="react-flow__renderer">
    <div className="react-flow__node" data-id="image"><CanvasNodeContext.Provider value={nodeContext()}>
      <Profiler id="card" onRender={renders}><NodeCard data={{ domain: nodes[1] }} selected /></Profiler>
    </CanvasNodeContext.Provider></div></div>);
  const pane = view.container.firstElementChild!;
  const handle = pane.querySelector<HTMLElement>('[data-magnetic-side="right"]')!;
  const anchor = handle.querySelector('.canvas-magnetic-anchor')!;
  vi.spyOn(anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(350, 300, 0, 0));
  const stop = bindCanvasMagneticHandles(view.container, 'image');
  try {
    renders.mockClear();
    for (let x = 365; x <= 380; x++) fireEvent(pane, new MouseEvent('pointermove', { bubbles: true, clientX: x, clientY: 312 }));
    await waitFor(() => expect(parseFloat(handle.style.getPropertyValue('--magnetic-x'))).toBeGreaterThan(0));
    expect(renders).not.toHaveBeenCalled();
  } finally { stop(); }
});

it('locates a material parent from its title', () => {
  const source = { ...nodes[1], data: { ...nodes[1].data, current_version_id: 'source-image' } } as CanvasNode;
  const version: CanvasContentVersion = {
    kind: 'image', version_id: 'source-image', path: 'source.png', mime_type: 'image/png', bytes: 20,
    sha256: 'a'.repeat(64), created_at: '2026-09-09T00:00:00Z', origin: { kind: 'upload', upload_id: 'source' },
  };
  const context = nodeContext({
    layerParentByNodeId: new Map([[source.id, { nodeId: 'parent-stack', title: '拆分图层' }]]),
    locateNode: vi.fn(), resolveVersion: () => version,
  });
  render(<CanvasNodeContext.Provider value={context}><NodeCard data={{ domain: source }} selected /></CanvasNodeContext.Provider>);
  const parent = screen.getByRole('button', { name: '定位父图层：拆分图层' });
  expect(parent.closest('header')).toBeTruthy();
  fireEvent.click(parent);
  expect(context.locateNode).toHaveBeenCalledWith('parent-stack');
});

it('keeps a text node editor mounted after the last variable is removed, without stealing focus on load', () => {
  function Harness() {
    const [value, setValue] = useState(promptVariableToken({ name: '主体', example: '猫', value: '' }));
    const textNode = { ...nodes[0], data: { ...nodes[0].data, current_version_id: 'inline-version' } } as CanvasNode;
    const version: CanvasContentVersion = {
      kind: 'text', text: value, version_id: 'inline-version', sha256: 'x',
      created_at: '2026-09-09T00:00:00Z', origin: { kind: 'upload', upload_id: 'test' },
    };
    return <CanvasNodeContext.Provider value={nodeContext({
      resolveVersion: () => version,
      updateText: (_id, text) => setValue(text),
    })}><NodeCard data={{ domain: textNode }} selected={false} /></CanvasNodeContext.Provider>;
  }
  render(<Harness />);
  const input = screen.getByRole('textbox', { name: '变量：主体' });
  expect(input).not.toHaveFocus();
  const editor = screen.getByRole('combobox', { name: '提示词' });
  fireEvent.focus(editor);
  editor.textContent = '改成普通正文';
  fireEvent.input(editor);
  expect(screen.getByRole('combobox', { name: '提示词' })).toBe(editor);
  expect(editor).toHaveTextContent('改成普通正文');
});

it('copies readable draft variables instead of internal tokens', () => {
  const prompt = promptVariableToken({ name: '主体', example: '猫', value: '狐狸' });
  const config = { ...nodes[4], data: { ...nodes[4].data, generation_draft: { ...draft, prompt } } } as CanvasNode;
  expect(copyablePromptForNode(config, new Map())).toBe('狐狸');
});

it('renders one independent selected toolbar for every canvas node type', () => {
  const context = nodeContext();
  render(
    <CanvasNodeContext.Provider value={context}>
      {nodes.map(node => <NodeCard key={node.id} data={{ domain: node }} selected />)}
    </CanvasNodeContext.Provider>,
  );

  expect(screen.getAllByRole('toolbar')).toHaveLength(7);
  // 空媒体节点继续保留唯一上传入口、不给「隐藏」（没有内容可隐藏）；分组的“解散”不是删除素材。
  const emptyMediaTitles = new Set(['图片', '视频', '音频']);
  for (const node of nodes) {
    const toolbar = screen.getByRole('toolbar', { name: `${node.title} 节点工具` });
    expect(toolbar).toHaveAttribute('data-canvas-node-toolbar', node.id);
    if (emptyMediaTitles.has(node.title)) {
      expect(within(toolbar).getAllByRole('button').map(button => button.getAttribute('aria-label')))
        .toEqual([`上传${node.title}`]);
      continue;
    }
    if (node.type !== 'group') expect(within(toolbar).queryByRole('button', { name: `删除 ${node.title}` })).not.toBeInTheDocument();
  }

  const imageToolbar = screen.getByRole('toolbar', { name: '图片 节点工具' });
  fireEvent.click(within(imageToolbar).getByRole('button', { name: '上传图片' }));
  expect(context.replaceMedia).toHaveBeenCalledWith(nodes[1]);

  const imageShell = imageToolbar.closest('.canvas-node-shell');
  const title = within(imageShell as HTMLElement).getByRole('button', { name: '重命名节点 图片' });
  expect(title.closest('header')).not.toContainElement(
    within(imageToolbar).getByRole('button', { name: '上传图片' }),
  );
});

it('shows content actions in the floating toolbar instead of the title row', () => {
  const video = {
    ...nodes[2],
    data: { ...nodes[2].data, current_version_id: 'version-video' },
  } as CanvasNode;
  const context = nodeContext({
    resolveVersion: versionResolver({
      'version-video': {
        version_id: 'version-video',
        kind: 'video',
        created_at: '2026-08-25T00:00:00Z',
        sha256: 'a'.repeat(64),
        origin: { kind: 'upload', upload_id: 'upload-video' },
        path: 'uploads/upload-video.mp4',
        mime_type: 'video/mp4',
        bytes: 42,
        width: 1920,
        height: 1080,
        duration_ms: 1000,
      },
    }),
  });

  render(
    <CanvasNodeContext.Provider value={context}>
      <NodeCard data={{ domain: video }} selected />
    </CanvasNodeContext.Provider>,
  );

  const toolbar = screen.getByRole('toolbar', { name: '视频 节点工具' });
  expect(within(toolbar).getByRole('button', { name: '查看 视频 详情' })).toBeInTheDocument();
  expect(within(toolbar).queryByRole('button', { name: '将 视频 存入资产库' })).not.toBeInTheDocument();
  expect(within(toolbar).getByRole('link', { name: '下载 视频' })).toBeInTheDocument();
  expect(within(toolbar).queryByRole('button', { name: '替换 视频' })).not.toBeInTheDocument();
  expect(within(toolbar).getByRole('button', { name: '编辑视频 视频' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '重命名节点 视频' }).closest('header')).not.toContainElement(toolbar);
});

it('puts plugin video actions in a More menu on the video toolbar', async () => {
  const base = spriteLock as unknown as PluginPackageLock;
  const plugin: PluginPackageLock = {
    ...base,
    id: 'frames',
    contributes: {
      ...base.contributes,
      nodes: [{ ...base.contributes.nodes[0], type: 'extract', input_modalities: ['video'] }],
      image_actions: [],
      video_actions: [{ id: 'extract', label: '抽帧', icon: 'frames',
        action: { kind: 'create_node', node_type: 'extract', open_panel: true } }],
    },
  };
  const video = { ...nodes[2], data: { ...nodes[2].data, current_version_id: 'version-video' } } as CanvasNode;
  const createPluginNodeFromMedia = vi.fn();
  const context = nodeContext({
    createPluginNodeFromMedia,
    resolveVersion: versionResolver({
      'version-video': {
        version_id: 'version-video', kind: 'video', created_at: '2026-08-25T00:00:00Z', sha256: 'a'.repeat(64),
        origin: { kind: 'upload', upload_id: 'upload-video' }, path: 'uploads/upload-video.mp4',
        mime_type: 'video/mp4', bytes: 42, width: 1920, height: 1080, duration_ms: 1000,
      },
    }),
  });
  setPluginsSnapshot([{ id: 'frames', availability: 'ok', reason: null, enabled: false, manifest: plugin }]);
  const { rerender } = render(
    <CanvasNodeContext.Provider value={context}><NodeCard data={{ domain: video }} selected /></CanvasNodeContext.Provider>,
  );
  const toolbar = screen.getByRole('toolbar', { name: '视频 节点工具' });
  expect(within(toolbar).queryByRole('button', { name: '视频 的更多工具' })).not.toBeInTheDocument();

  act(() => setPluginsSnapshot([{ id: 'frames', availability: 'ok', reason: null, enabled: true, manifest: plugin }]));
  rerender(<CanvasNodeContext.Provider value={context}><NodeCard data={{ domain: video }} selected /></CanvasNodeContext.Provider>);
  const buttons = within(toolbar).getAllByRole('button').map(button => button.getAttribute('aria-label'));
  expect(buttons.at(-1)).toBe('视频 的更多工具');
  fireEvent.keyDown(within(toolbar).getByRole('button', { name: '视频 的更多工具' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: '抽帧' }));
  expect(createPluginNodeFromMedia).toHaveBeenCalledWith(video, plugin, plugin.contributes.video_actions[0]);
  act(() => setPluginsSnapshot([]));
});

it('opens approved plugin settings from the node toolbar and keeps dialog keys off the canvas', async ({ onTestFinished }) => {
  const manifest = spriteLock as unknown as PluginPackageLock;
  const plugin: CanvasNode = { id: 'sheet-panel', type: 'plugin', title: '精灵表', position: { x: 0, y: 0 }, z_index: 0,
    data: { plugin_id: 'sprite-sheet', node_type: 'sheet', plugin_version: '0.1.0',
      data_schema_version: 1, payload: {}, generation_draft: null } };
  const context = nodeContext({ projectId: 'toolbar-plugin-project' });
  const network = vi.fn(async (_url: string, init?: RequestInit) => new Response(JSON.stringify({
    grants: init?.method === 'PUT' ? { 'sprite-sheet': { capabilities: manifest.capabilities } } : {},
  })));
  vi.stubGlobal('fetch', network);
  setPluginsSnapshot([{ id: manifest.id, availability: 'ok', reason: null, enabled: true, manifest }]);
  onTestFinished(() => { vi.unstubAllGlobals(); setPluginsSnapshot([]); });
  const flowKey = vi.fn();
  render(<div onKeyDown={flowKey}><CanvasNodeContext.Provider value={context}>
    <NodeCard data={{ domain: plugin }} selected />
  </CanvasNodeContext.Provider></div>);
  const button = { name: '查看 精灵表 设置' };
  fireEvent.click(await screen.findByRole('button', { name: '允许' }));
  expect(screen.queryByRole('button', { ...button, hidden: true })).toBeNull();
  fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '允许' }));
  const settings = await screen.findByRole('button', button);
  vi.mocked(context.selectNode).mockClear();
  fireEvent.click(settings);
  const panel = await screen.findByText('精灵表 编辑面板');
  fireEvent.keyDown(panel, { key: 'ArrowRight' });
  fireEvent.keyDown(panel, { key: 'Escape' });
  expect(flowKey).not.toHaveBeenCalled();
  expect(network).toHaveBeenCalledTimes(2);
  expect(context.selectNode).not.toHaveBeenCalled();
});

it('shows plugin image actions only while the plugin is enabled', async () => {
  const plugin = spriteLock as unknown as PluginPackageLock;
  const image = { ...nodes[1], data: { ...nodes[1].data, current_version_id: 'version-image' } } as CanvasNode;
  const context = nodeContext({
    createPluginNodeFromMedia: vi.fn(),
    resolveVersion: versionResolver({
      'version-image': {
        version_id: 'version-image', kind: 'image', created_at: '2026-08-25T00:00:00Z', sha256: 'a'.repeat(64),
        origin: { kind: 'upload', upload_id: 'upload-image' }, path: 'uploads/upload-image.png',
        mime_type: 'image/png', bytes: 42, width: 64, height: 64,
      },
    }),
  });
  const view = () => <CanvasNodeContext.Provider value={context}><NodeCard data={{ domain: image }} selected /></CanvasNodeContext.Provider>;
  setPluginsSnapshot([{ id: plugin.id, availability: 'ok', reason: null, enabled: false, manifest: null }]);
  const { rerender } = render(view());
  fireEvent.keyDown(screen.getByRole('button', { name: '图片 的更多工具' }), { key: 'Enter' });
  await screen.findByRole('menuitem', { name: '裁剪 图片' });
  expect(screen.queryByRole('menuitem', { name: plugin.contributes.image_actions[0].label })).toBeNull();
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });

  act(() => setPluginsSnapshot([{ id: plugin.id, availability: 'ok', reason: null, enabled: true, manifest: plugin }]));
  rerender(view());
  fireEvent.keyDown(screen.getByRole('button', { name: '图片 的更多工具' }), { key: 'Enter' });
  expect(await screen.findByRole('menuitem', { name: plugin.contributes.image_actions[0].label })).toBeInTheDocument();
  act(() => setPluginsSnapshot([]));
});

it('edits text in the panel content page and keeps the node as a wheel-scrollable preview', () => {
  const text = {
    ...nodes[0],
    data: { ...nodes[0].data, current_version_id: 'version-text' },
  } as CanvasNode;
  const context = nodeContext({
    resolveVersion: versionResolver({
      'version-text': {
        version_id: 'version-text',
        kind: 'text',
        text: '雨夜列车分镜',
        created_at: '2026-08-25T00:00:00Z',
        sha256: 'c'.repeat(64),
        origin: { kind: 'user_edit' },
      },
    }),
  });

  const { container } = render(
    <CanvasNodeContext.Provider value={context}>
      <NodeCard data={{ domain: text }} selected />
    </CanvasNodeContext.Provider>,
  );

  // 节点只做预览：不挂 xyflow 的 nowheel（它会连捏合缩放一起拦掉），滚轮由预览自己判定。
  const preview = container.querySelector('[data-canvas-text-preview]');
  expect(preview).toHaveTextContent('雨夜列车分镜');
  expect(preview).not.toHaveClass('nowheel');
  // 有正文默认停在「内容」页。
  expect(screen.getByRole('radio', { name: '内容' })).toHaveAttribute('data-state', 'on');

  const toolbar = screen.getByRole('toolbar', { name: '文本 节点工具' });
  fireEvent.click(within(toolbar).getByRole('button', { name: '编辑文本 文本' }));

  const editor = screen.getByRole('textbox', { name: '编辑 文本 正文' });
  expect(editor).toHaveValue('雨夜列车分镜');
  expect(editor).toHaveFocus();
  expect(context.recordHistory).toHaveBeenCalledTimes(1);

  fireEvent.change(editor, { target: { value: '雨夜列车最终分镜' } });
  expect(context.updateText).toHaveBeenCalledWith('text', '雨夜列车最终分镜');
  fireEvent.keyDown(editor, { key: 'Escape' });
  expect(editor).not.toHaveFocus();
  expect(context.setTextEditing).toHaveBeenLastCalledWith('text', false);

  fireEvent.doubleClick(container.querySelector('[data-canvas-node-id="text"]')!);
  expect(screen.getByRole('textbox', { name: '编辑 文本 正文' })).toHaveFocus();
  expect(context.recordHistory).toHaveBeenCalledTimes(2);
  expect(context.previewContent).not.toHaveBeenCalled();
});

it('creates an image node from populated text and disables the shortcut for empty text', () => {
  const populated = {
    ...nodes[0],
    data: { ...nodes[0].data, current_version_id: 'version-text' },
  } as CanvasNode;
  const context = nodeContext({
    resolveVersion: versionResolver({
      'version-text': {
        version_id: 'version-text', kind: 'text', text: '雨夜列车分镜',
        created_at: '2026-08-25T00:00:00Z', sha256: 'a'.repeat(64),
        origin: { kind: 'user_edit' },
      },
    }),
  });
  const { rerender } = render(
    <CanvasNodeContext.Provider value={context}>
      <NodeCard data={{ domain: populated }} selected />
    </CanvasNodeContext.Provider>,
  );

  const textToolbar = screen.getByRole('toolbar', { name: '文本 节点工具' });
  const firstTool = within(textToolbar).getAllByRole('button')[0];
  const secondTool = within(textToolbar).getAllByRole('button')[1];
  expect(firstTool).toHaveAttribute('tabindex', '0');
  expect(secondTool).toHaveAttribute('tabindex', '-1');
  act(() => firstTool.focus());
  fireEvent.keyDown(firstTool, { key: 'ArrowRight' });
  expect(secondTool).toHaveFocus();
  expect(firstTool).toHaveAttribute('tabindex', '-1');
  expect(secondTool).toHaveAttribute('tabindex', '0');

  fireEvent.click(screen.getByRole('button', { name: '用 文本 生成图片' }));
  expect(context.createImageFromSource).toHaveBeenCalledWith('text');

  rerender(
    <CanvasNodeContext.Provider value={context}>
      <NodeCard data={{ domain: nodes[0] }} selected />
    </CanvasNodeContext.Provider>,
  );
  expect(screen.getByRole('button', { name: '用 文本 生成图片' })).toBeDisabled();
});

it('renders distinct empty media surfaces with direct upload actions', () => {
  const context = nodeContext();
  render(
    <CanvasNodeContext.Provider value={context}>
      {nodes.slice(1, 4).map(node => <NodeCard key={node.id} data={{ domain: node }} selected />)}
    </CanvasNodeContext.Provider>,
  );

  expect(screen.getByText('空图片节点')).toBeInTheDocument();
  expect(screen.getByText('空图片节点').closest('article')).toHaveClass('bg-card/95');
  expect(screen.getByText('空视频节点')).toBeInTheDocument();
  expect(screen.getByText('空音频节点')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '上传图片' }));
  fireEvent.click(screen.getByRole('button', { name: '上传视频' }));
  fireEvent.click(screen.getByRole('button', { name: '上传音频' }));
  expect(context.replaceMedia).toHaveBeenNthCalledWith(1, nodes[1]);
  expect(context.replaceMedia).toHaveBeenNthCalledWith(2, nodes[2]);
  expect(context.replaceMedia).toHaveBeenNthCalledWith(3, nodes[3]);
});

it('keeps populated media playable inside the node without opening preview from controls', async () => {
  const populated = nodes.slice(1, 4).map((node, index) => {
    const data = { ...node.data, current_version_id: `version-${node.type}` };
    return {
      ...node,
      id: `${node.id}-${index}`,
      data: node.type === 'image'
        ? { ...data, display: { fit: 'contain', free_resize: true } }
        : node.type === 'video'
          ? { ...data, display: { fit: 'cover', free_resize: false } }
          : data,
    };
  }) as CanvasNode[];
  const context = nodeContext({
    resolveVersion: versionResolver({
      'version-image': {
        version_id: 'version-image', kind: 'image', path: 'uploads/image.png', mime_type: 'image/png', bytes: 42,
        width: 1024, height: 1024, duration_ms: null, created_at: '2026-08-25T00:00:00Z',
        sha256: 'd'.repeat(64), origin: { kind: 'upload', upload_id: 'image' },
      },
      'version-video': {
        version_id: 'version-video', kind: 'video', path: 'uploads/video.mp4', mime_type: 'video/mp4', bytes: 42,
        width: 1920, height: 1080, duration_ms: 1000, created_at: '2026-08-25T00:00:00Z',
        sha256: 'e'.repeat(64), origin: { kind: 'upload', upload_id: 'video' },
      },
      'version-audio': {
        version_id: 'version-audio', kind: 'audio', path: 'uploads/audio.mp3', mime_type: 'audio/mpeg', bytes: 42,
        width: null, height: null, duration_ms: 1000, created_at: '2026-08-25T00:00:00Z',
        sha256: 'f'.repeat(64), origin: { kind: 'upload', upload_id: 'audio' },
      },
    }),
  });

  const { container } = render(
    <CanvasNodeContext.Provider value={context}>
      {populated.map(node => <NodeCard key={node.id} data={{ domain: node }} selected />)}
    </CanvasNodeContext.Provider>,
  );

  expect(container.querySelector('img.object-fill')).toBeInTheDocument();
  const imageSurface = container.querySelector('img.object-fill')!.closest('article')!;
  expect(imageSurface).toHaveClass('bg-transparent');
  expect(imageSurface.querySelector(':scope > div.h-full')).toHaveClass('bg-transparent');
  expect(container.querySelector('video')!.closest('article')).toHaveClass('bg-card/95');
  const video = container.querySelector<HTMLVideoElement>('video[data-canvas-media-controls="video"]');
  const audio = container.querySelector<HTMLAudioElement>('audio[data-canvas-media-controls="audio"]');
  expect(video).toBeInTheDocument();
  expect(video).toHaveClass('object-cover');
  expect(screen.getByRole('slider', { name: '视频播放进度' })).toBeInTheDocument();
  expect(screen.getByRole('slider', { name: '视频音量' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '静音 视频' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '全屏播放 视频' })).toBeInTheDocument();
  expect(audio).toBeInTheDocument();
  // 音频播放器外层可拖动节点；波形区是进度条，不拖节点。
  expect(audio!.closest('.nodrag')).toBeNull();
  expect(container.querySelector('.canvas-audio-wave')).toHaveClass('nodrag');
  const audioPlay = screen.getByRole('button', { name: '播放 音频' });
  expect(audioPlay).toHaveClass('nodrag');
  const audioPlaySpy = vi.spyOn(audio!, 'play').mockResolvedValue();
  fireEvent.click(audioPlay);
  expect(audioPlaySpy).toHaveBeenCalledOnce();
  expect(fireEvent.click(video!, { clientY: 80 })).toBe(false);
  expect(context.selectNode).toHaveBeenCalledWith(populated[1].id);
  vi.mocked(context.selectNode).mockClear();

  const play = vi.spyOn(video!, 'play').mockResolvedValue();
  const pause = vi.spyOn(video!, 'pause').mockImplementation(() => undefined);
  const fullscreen = vi.fn(async () => undefined);
  Object.defineProperty(video!, 'requestFullscreen', { configurable: true, value: fullscreen });
  Object.defineProperty(video!, 'duration', { configurable: true, value: 100 });
  fireEvent.loadedMetadata(video!);
  fireEvent.keyDown(screen.getByRole('slider', { name: '视频播放进度' }), { key: 'End' });
  expect(video).toHaveProperty('currentTime', 100);
  fireEvent.keyDown(screen.getByRole('slider', { name: '视频音量' }), { key: 'ArrowDown' });
  expect(video).toHaveProperty('volume', 0.95);
  fireEvent.click(screen.getByRole('button', { name: '静音 视频' }));
  expect(video).toHaveProperty('muted', true);
  fireEvent.click(screen.getByRole('button', { name: '全屏播放 视频' }));
  expect(fullscreen).toHaveBeenCalledOnce();
  expect(fireEvent.click(screen.getByRole('button', { name: '播放 视频' }))).toBe(true);
  expect(play).toHaveBeenCalledOnce();
  expect(context.selectNode).not.toHaveBeenCalled();
  fireEvent.play(video!);
  fireEvent.click(screen.getByRole('button', { name: '暂停 视频' }));
  expect(pause).toHaveBeenCalledOnce();
  expect(context.selectNode).not.toHaveBeenCalled();
  fireEvent.doubleClick(video!);
  fireEvent.doubleClick(audioPlay);
  expect(context.previewContent).not.toHaveBeenCalled();
});

it('offers bulk layer actions only after completion and reports download failures', async () => {
  const stack = {
    id: 'stack-tools', title: '拆分图层', type: 'layer_stack', position: { x: 0, y: 0 }, z_index: 0,
    size: { width: 760, height: 480 },
    data: { source_version_id: 'source', alias: null, model: null, prompt: '', resolution: 'auto',
      base_version_id: null, base_visible: true, layers: [], active_run_id: null, error: null },
  } satisfies Extract<CanvasNode, { type: 'layer_stack' }>;
  const context = nodeContext({ reportError: vi.fn() });
  const view = (node: CanvasNode) => <CanvasNodeContext.Provider value={context}>
    <NodeCard data={{ domain: node }} selected />
  </CanvasNodeContext.Provider>;
  const { rerender } = render(view(stack));
  expect(screen.getByRole('button', { name: '下载全部图层' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '展开图层到画布并分组' })).toBeDisabled();
  const ready = { ...stack, data: { ...stack.data, base_version_id: 'base' } };
  rerender(view(ready));
  fireEvent.click(screen.getByRole('button', { name: '查看 拆分图层 详情' }));
  expect(context.previewLayerStack).toHaveBeenCalledWith(stack.id);
  // 双击拆分节点不进详情，详情只从工具条「查看」进。
  fireEvent.doubleClick(screen.getByRole('group', { name: /选择节点 拆分图层/ }));
  expect(context.previewLayerStack).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: '展开图层到画布并分组' }));
  expect(context.expandLayerStack).toHaveBeenCalledWith(stack.id);
  let rejectDownload!: (error: Error) => void;
  vi.mocked(downloadCanvasLayers).mockImplementationOnce(() => new Promise((_, reject) => { rejectDownload = reject; }));
  fireEvent.click(screen.getByRole('button', { name: '下载全部图层' }));
  expect(downloadCanvasLayers).toHaveBeenCalledWith('canvas-test', stack.id, 'zip');
  expect(screen.getByRole('button', { name: '下载全部图层' })).toBeDisabled();
  expect(screen.getByRole('button', { name: '导出 PSD' })).toBeDisabled();
  await act(async () => rejectDownload(new Error('图层文件缺失')));
  expect(context.reportError).toHaveBeenCalledWith('图层文件缺失');
  expect(screen.getByRole('button', { name: '下载全部图层' })).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: '导出 PSD' }));
  expect(downloadCanvasLayers).toHaveBeenLastCalledWith('canvas-test', stack.id, 'psd');
  await act(async () => undefined);
  expect(screen.getByRole('button', { name: '导出 PSD' })).toBeEnabled();
  rerender(view({ ...ready, data: { ...ready.data, active_run_id: 'run' } }));
  expect(screen.getByRole('button', { name: '下载全部图层' })).toBeDisabled();
});

it('omits removed actions even in saved preferences and keeps allowed tools mounted while settings are open', async () => {
  const image = {
    ...nodes[1],
    data: { ...nodes[1].data, current_version_id: 'version-image' },
  } as CanvasNode;
  const context = nodeContext({
    canvasUiPreferences: {
      ...DEFAULT_CANVAS_UI_PREFERENCES,
      image_toolbar: {
        tool_ids: ['delete', 'info', 'saveAsset', 'download', 'copyPrompt', 'reversePrompt', 'replace', 'maskEdit', 'crop', 'split', 'removeBackground', 'upscale'],
      },
    },
    resolveVersion: versionResolver({
      'version-image': {
        version_id: 'version-image',
        kind: 'image',
        created_at: '2026-08-25T00:00:00Z',
        sha256: 'b'.repeat(64),
        origin: { kind: 'upload', upload_id: 'upload-image' },
        path: 'uploads/upload-image.png',
        mime_type: 'image/png',
        bytes: 42,
        width: 1024,
        height: 1024,
        duration_ms: null,
      },
    }),
  });

  const { rerender } = render(
    <CanvasNodeContext.Provider value={context}>
      <NodeCard data={{ domain: image }} selected={false} />
    </CanvasNodeContext.Provider>,
  );

  fireEvent.pointerEnter(screen.getByRole('group', { name: '选择节点 图片，待编辑' }));
  expect(screen.queryByRole('toolbar', { name: '图片 节点工具' })).not.toBeInTheDocument();

  rerender(
    <CanvasNodeContext.Provider value={context}>
      <NodeCard data={{ domain: image }} selected />
    </CanvasNodeContext.Provider>,
  );

  const toolbar = screen.getByRole('toolbar', { name: '图片 节点工具' });
  expect(within(toolbar).queryByRole('button', { name: '局部编辑 图片' })).not.toBeInTheDocument();
  for (const label of ['删除 图片', '将 图片 存入资产库', '复制 图片 的生成提示词', '反推 图片 的提示词', '替换 图片']) {
    expect(within(toolbar).queryByRole('button', { name: label })).not.toBeInTheDocument();
  }
  // U2：外露局部修改 + 自定义顺序的前 5 个快捷工具；其余快捷工具、拆分图层和工具条设置都在「更多」里。
  expect(within(toolbar).getByRole('button', { name: '局部修改 图片' })).toBeInTheDocument();
  expect(within(toolbar).getByRole('button', { name: '裁剪 图片' })).toBeInTheDocument();
  expect(within(toolbar).getByRole('button', { name: '切分 图片' })).toBeInTheDocument();
  expect(within(toolbar).queryByRole('button', { name: '拆分 图片 的图层' })).not.toBeInTheDocument();
  const moreButton = within(toolbar).getByRole('button', { name: '图片 的更多工具' });
  expect(within(toolbar).queryByRole('button', { name: '智能超清 图片' })).not.toBeInTheDocument();
  fireEvent.keyDown(moreButton, { key: 'Enter' });
  expect(await screen.findByRole('menuitem', { name: '智能超清 图片' })).toBeInTheDocument();
  expect(screen.queryByRole('menuitem', { name: '切分 图片' })).toBeNull();
  fireEvent.click(screen.getByRole('menuitem', { name: '拆分 图片 的图层' }));
  expect(context.createLayerDecomposition).toHaveBeenCalledWith(image);
  act(() => moreButton.focus());
  fireEvent.keyDown(moreButton, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: '配置图片快捷工具' }));
  const dialog = await screen.findByRole('dialog', { name: '自定义图片快捷工具' });
  const cancel = within(dialog).getByRole('button', { name: '取消' });
  act(() => cancel.focus());
  expect(fireEvent.keyDown(cancel, { key: 'ArrowRight' })).toBe(true);
  expect(cancel).toHaveFocus();
  for (const label of ['删除节点', '存入资产库', '复制提示词', '反推提示词', '替换图片', '局部编辑']) {
    expect(screen.queryByRole('checkbox', { name: `显示${label}` })).not.toBeInTheDocument();
  }

  rerender(
    <CanvasNodeContext.Provider value={context}>
      <NodeCard data={{ domain: image }} selected={false} />
    </CanvasNodeContext.Provider>,
  );

  expect(document.querySelector('[data-canvas-node-toolbar="image"]')).toBeInTheDocument();
  expect(screen.getByRole('dialog', { name: '自定义图片快捷工具' })).toBeInTheDocument();
});

it('rebuilds a decomposed image from layers and hides a selected part', () => {
  const versions: Record<string, CanvasContentVersion> = {
    base: {
      version_id: 'base', kind: 'image', path: 'outputs/job-layer/base.png', mime_type: 'image/png', bytes: 42,
      width: 1000, height: 800, duration_ms: null, created_at: '2026-09-03T00:00:00Z',
      sha256: 'a'.repeat(64), origin: { kind: 'job_output', job_id: 'job-layer', candidate_id: 'base' },
    },
    subject: {
      version_id: 'subject', kind: 'image', path: 'outputs/job-layer/subject.png', mime_type: 'image/png', bytes: 42,
      width: 400, height: 500, duration_ms: null, created_at: '2026-09-03T00:00:00Z',
      sha256: 'b'.repeat(64),
      origin: { kind: 'layer_decomposition', job_id: 'job-layer', output_index: 1 },
    },
  };
  const layerStack = {
    id: 'layer-stack', title: '图层拆分', type: 'layer_stack', position: { x: 0, y: 0 }, z_index: 0,
    size: { width: 760, height: 480 },
    data: {
      source_version_id: 'source', alias: 'tokendance', model: 'seedream-5.0-pro', prompt: '', resolution: 'auto',
      base_version_id: 'base', base_visible: true, active_run_id: null,
      error: null,
      layers: [{
        id: 'layer-subject', version_id: 'subject', z_index: 1, name: '主体', description: '透明主体',
        bounding_box: { absolute: [100, 120, 500, 620], normalized: [100, 150, 500, 775] },
        visible: true,
      }],
    },
  } satisfies Extract<CanvasNode, { type: 'layer_stack' }>;
  const context = nodeContext({ resolveVersion: versionResolver(versions) });

  const { container, rerender } = render(
    <CanvasLayerStackSurface node={layerStack} context={context} />,
  );

  expect(container.querySelector('[data-layer-stack-part="base"]')).toBeInTheDocument();
  expect(container.querySelector('[data-layer-stack-part="layer-subject"]')).toBeInTheDocument();
  const listOrder = () => within(screen.getByRole('list', { name: '图层列表' })).getAllByRole('listitem').map(row => row.getAttribute('aria-label'));
  const paintOrder = () => Array.from(container.querySelectorAll('[data-layer-stack-part]')).map(image => image.getAttribute('data-layer-stack-part'));
  expect(listOrder()).toEqual(['主体', '背景']);
  expect(paintOrder()).toEqual(['base', 'layer-subject']);
  fireEvent.drop(screen.getByRole('listitem', { name: '主体' }));
  expect(context.updateNode).not.toHaveBeenCalled();
  const dataTransfer = { setData: vi.fn(), effectAllowed: '', dropEffect: '' };
  fireEvent.dragStart(screen.getByRole('listitem', { name: '主体' }), { dataTransfer });
  const drop = createEvent.drop(screen.getByRole('listitem', { name: '背景' }), { dataTransfer });
  Object.defineProperty(drop, 'clientY', { value: 10 });
  fireEvent(screen.getByRole('listitem', { name: '背景' }), drop);
  expect(context.recordHistory).toHaveBeenCalledOnce();
  const reordered = vi.mocked(context.updateNode).mock.calls[0][1](layerStack) as typeof layerStack;
  expect(reordered.data.layers[0]).toEqual({ ...layerStack.data.layers[0], z_index: 0 });
  rerender(<CanvasLayerStackSurface node={reordered} context={context} />);
  expect(listOrder()).toEqual(['背景', '主体']);
  expect(paintOrder()).toEqual(['layer-subject', 'base']);
  expect(screen.getByRole('link', { name: '下载主体' })).toHaveAttribute('href', expect.stringContaining('subject'));
  fireEvent.keyDown(screen.getByRole('button', { name: '主体图层排序' }), { key: 'Enter' });
  fireEvent.click(screen.getByRole('menuitem', { name: '上移一层' }));
  const movedUp = vi.mocked(context.updateNode).mock.calls[1][1](reordered) as typeof layerStack;
  expect(movedUp.data.layers).toEqual(layerStack.data.layers);
  rerender(<CanvasLayerStackSurface node={{ ...layerStack, data: { ...layerStack.data, active_run_id: 'running' } }} context={context} />);
  expect(screen.getByRole('listitem', { name: '主体' })).toHaveAttribute('draggable', 'false');
  expect(screen.getByRole('button', { name: '主体图层排序' })).toBeDisabled();
  rerender(<CanvasLayerStackSurface node={layerStack} context={context} />);
  vi.mocked(context.recordHistory).mockClear();
  vi.mocked(context.updateNode).mockClear();
  fireEvent.click(screen.getByRole('button', { name: '隐藏主体' }));
  expect(context.recordHistory).toHaveBeenCalledOnce();
  const update = vi.mocked(context.updateNode).mock.calls[0][1];
  const hidden = update(layerStack) as typeof layerStack;

  rerender(<CanvasLayerStackSurface node={hidden} context={context} />);
  expect(container.querySelector('[data-layer-stack-part="base"]')).toBeInTheDocument();
  expect(container.querySelector('[data-layer-stack-part="layer-subject"]')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '显示主体' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '替换待拆分图片' })).not.toBeInTheDocument();

  rerender(<CanvasLayerStackSurface
    node={{
      ...layerStack,
      data: { ...layerStack.data, base_version_id: null, layers: [], error: '上游拆分失败' },
    }}
    context={context}
  />);
  expect(screen.getByRole('alert')).toHaveTextContent('上游拆分失败');
});

it('configures and starts layer decomposition inside the new node', () => {
  const source: CanvasContentVersion = {
    version_id: 'source', kind: 'image', path: 'uploads/source.png', mime_type: 'image/png', bytes: 42,
    width: 1200, height: 800, duration_ms: null, created_at: '2026-09-03T00:00:00Z',
    sha256: 'c'.repeat(64), origin: { kind: 'upload', upload_id: 'source-upload' },
  };
  const layerStack = {
    id: 'layer-stack-draft', title: '拆分图层', type: 'layer_stack', position: { x: 0, y: 0 }, z_index: 0,
    size: { width: 760, height: 480 },
    data: {
      source_version_id: 'source', alias: 'tokendance', model: 'seedream-5.0-pro', prompt: '', resolution: 'auto',
      base_version_id: null, base_visible: true, layers: [], active_run_id: null, error: null,
    },
  } satisfies Extract<CanvasNode, { type: 'layer_stack' }>;
  const context = nodeContext({
    keys: [{
      alias: 'tokendance', provider: 'tokendance', base_url: 'https://tokendance.space/gateway/v1',
      access_key: '***', secret_key: null, capabilities: [], notes: '', is_default: true,
      created_at: '2026-09-03T00:00:00Z',
      models: [{
        name: 'Seedream 5.0 Pro', id: 'seedream-5.0-pro', modality: 'image', protocol: 'ark',
      }],
    }],
    resolveVersion: versionResolver({ source }),
  });

  // 双击提示词是在编辑，不能冒泡成「打开节点详情」。
  const nodeDoubleClick = vi.fn();
  render(<div onDoubleClick={nodeDoubleClick}><CanvasLayerStackSurface node={layerStack} context={context} /></div>);

  expect(screen.getByRole('img', { name: '待拆分图片' })).toHaveAttribute(
    'src',
    expect.stringContaining('/versions/source/media'),
  );
  expect(screen.getByRole('img', { name: '待拆分图片' })).toHaveAttribute('draggable', 'false');
  expect(screen.getByRole('button', { name: '选择生成模型' })).toHaveTextContent('Seedream 5.0 Pro');
  expect(screen.queryByText('保持原图比例 · PNG')).not.toBeInTheDocument();
  // 比例固定跟随原图：不占一行假控件，写进「?」说明。
  expect(screen.queryByLabelText('图片比例')).not.toBeInTheDocument();
  expect(screen.getByText('上传单张图片，分离图中元素，最高支持17张输出')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '图层拆分使用说明' })).toBeInTheDocument();
  expect(screen.getByRole('tooltip')).toHaveTextContent('比例跟随原图。留空会自动识别主要图层');
  expect(screen.getByLabelText('图层拆分设置')).not.toHaveClass('nowheel');
  expect(screen.getByRole('radio', { name: '智能' })).toHaveAttribute('aria-checked', 'true');
  fireEvent.click(screen.getByRole('radio', { name: '1.5K' }));
  const resolutionUpdate = vi.mocked(context.updateNode).mock.calls.at(-1)?.[1];
  expect(resolutionUpdate?.(layerStack)).toMatchObject({ data: { resolution: '1.5K' } });
  const promptEditor = screen.getByRole('combobox', { name: '提示词' });
  fireEvent.doubleClick(promptEditor);
  expect(nodeDoubleClick).not.toHaveBeenCalled();
  fireEvent.focus(promptEditor);
  promptEditor.textContent = '拆出主体';
  fireEvent.input(promptEditor);
  expect(context.recordHistory).toHaveBeenCalledTimes(2);
  expect(context.setTextEditing).toHaveBeenCalledWith('prompt:layer-stack-draft', true);
  const promptUpdate = vi.mocked(context.updateNode).mock.calls.at(-1)?.[1];
  expect(promptUpdate?.(layerStack)).toMatchObject({ data: { prompt: '拆出主体' } });
  fireEvent.click(screen.getByRole('button', { name: '替换待拆分图片' }));
  expect(context.replaceLayerStackSource).toHaveBeenCalledWith('layer-stack-draft');
  fireEvent.click(screen.getByRole('button', { name: '开始拆分' }));
  expect(context.submitLayerDecomposition).toHaveBeenCalledWith('layer-stack-draft');
});

it('exposes 4K, aspect ratio, and thinking level for Nano Banana 3 layer decomposition with preserved defaults', () => {
  const source: CanvasContentVersion = {
    version_id: 'source', kind: 'image', path: 'uploads/source.png', mime_type: 'image/png', bytes: 42,
    width: 1200, height: 800, duration_ms: null, created_at: '2026-12-10T00:00:00Z',
    sha256: 'c'.repeat(64), origin: { kind: 'upload', upload_id: 'source-upload' },
  };
  const layerStack = {
    id: 'layer-stack-nb3', title: '拆分图层', type: 'layer_stack', position: { x: 0, y: 0 }, z_index: 0,
    size: { width: 760, height: 640 },
    data: {
      source_version_id: 'source', alias: 'Tuzi', model: 'gemini-nano-banana-3', prompt: '', resolution: 'auto',
      base_version_id: null, base_visible: true, layers: [], active_run_id: null, error: null,
    },
  } satisfies Extract<CanvasNode, { type: 'layer_stack' }>;
  const context = nodeContext({
    keys: [{
      alias: 'Tuzi', provider: 'custom', base_url: 'https://api.tu-zi.com',
      access_key: '***', secret_key: null, capabilities: [], notes: '', is_default: true,
      created_at: '2026-12-10T00:00:00Z',
      models: [{
        name: 'Nano Banana 3', id: 'gemini-nano-banana-3', modality: 'image', protocol: null,
      }],
    }],
    resolveVersion: versionResolver({ source }),
  });

  render(<CanvasLayerStackSurface node={layerStack} context={context} />);
  expect(screen.getByRole('radio', { name: '智能' })).toHaveAttribute('aria-checked', 'true');
  expect(screen.getByRole('radio', { name: '4K' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '选择拆分比例' })).toHaveTextContent('自动');
  expect(screen.getByRole('radio', { name: '高' })).toHaveAttribute('aria-checked', 'true');

  fireEvent.click(screen.getByRole('radio', { name: '4K' }));
  expect(vi.mocked(context.updateNode).mock.calls.at(-1)?.[1](layerStack))
    .toMatchObject({ data: { resolution: '4K' } });

  fireEvent.click(screen.getByRole('button', { name: '选择拆分比例' }));
  fireEvent.click(screen.getByRole('radio', { name: '9:16' }));
  expect(vi.mocked(context.updateNode).mock.calls.at(-1)?.[1](layerStack))
    .toMatchObject({ data: { ratio: '9:16' } });

  fireEvent.click(screen.getByRole('radio', { name: '低' }));
  expect(vi.mocked(context.updateNode).mock.calls.at(-1)?.[1](layerStack))
    .toMatchObject({ data: { thinking_level: 'minimal' } });
});

it('treats an uploaded image as a pure material with toolbar and one direct replace action only', async () => {
  const uploadedImage = {
    ...nodes[1],
    data: {
      ...nodes[1].data,
      current_version_id: 'version-uploaded-image',
      generation_draft: draft,
    },
  } as CanvasNode;
  const context = nodeContext({
    resolveVersion: versionResolver({
      'version-uploaded-image': {
        version_id: 'version-uploaded-image',
        kind: 'image',
        created_at: '2026-08-25T00:00:00Z',
        sha256: 'c'.repeat(64),
        origin: { kind: 'upload', upload_id: 'upload-image' },
        path: 'uploads/upload-image.png',
        mime_type: 'image/png',
        bytes: 42,
        width: 1024,
        height: 1024,
        duration_ms: null,
      },
    }),
  });

  render(
    <CanvasNodeContext.Provider value={context}>
      <NodeCard data={{ domain: uploadedImage }} selected />
    </CanvasNodeContext.Provider>,
  );

  expect(screen.getByRole('toolbar', { name: '图片 节点工具' })).toBeInTheDocument();
  expect(screen.queryByRole('region', { name: '图片设置' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '替换图片 图片' })).not.toBeInTheDocument();
  expect(context.replaceMedia).not.toHaveBeenCalled();

  const toolbar = screen.getByRole('toolbar', { name: '图片 节点工具' });
  expect(within(toolbar).queryByRole('button', { name: '替换 图片' })).not.toBeInTheDocument();
});

it('loads node-card images at the tier above the card width, not the original', () => {
  // 缩放到能看见几十上百个节点时，发原图等于让浏览器同时解出同样多张满分辨率位图。
  const version: CanvasContentVersion = {
    version_id: 'version-image',
    kind: 'image',
    created_at: '2026-08-25T00:00:00Z',
    sha256: 'b'.repeat(64),
    origin: { kind: 'upload', upload_id: 'upload-image' },
    path: 'uploads/upload-image.png',
    mime_type: 'image/png',
    bytes: 4_000_000,
    width: 2048,
    height: 2048,
    duration_ms: null,
  };
  const image = {
    ...nodes[1],
    size: { width: 320, height: 320 },
    data: { ...nodes[1].data, current_version_id: 'version-image' },
  } as CanvasNode;
  const context = nodeContext({ resolveVersion: versionResolver({ 'version-image': version }) });

  render(
    <CanvasNodeContext.Provider value={context}>
      <NodeCard data={{ domain: image }} selected={false} />
    </CanvasNodeContext.Provider>,
  );

  expect(screen.getByRole('img', { name: '图片' })).toHaveAttribute(
    'src',
    '/api/canvas/projects/canvas-test/versions/version-image/media?w=512',
  );
});

it('reports the restored version at once when undo brings an already decoded layer back on top', async () => {
  // 宽图 A 换竖图 B，B 就绪后立刻撤销回 A：A 那层一直挂着、早已解完，不会再有一次 load。
  const version = (id: string, width: number, height: number): CanvasContentVersion => ({
    version_id: id, kind: 'image', created_at: '2026-08-25T00:00:00Z', sha256: 'c'.repeat(64),
    origin: { kind: 'upload', upload_id: 'upload-' + id }, path: `uploads/${id}.png`, mime_type: 'image/png',
    bytes: 1000, width, height, duration_ms: null,
  });
  const reportMediaRevealed = vi.fn();
  const context = nodeContext({
    resolveVersion: versionResolver({ wide: version('wide', 1600, 900), tall: version('tall', 900, 1600) }),
    reportMediaRevealed,
  });
  const card = (versionId: string) => (
    <CanvasNodeContext.Provider value={context}>
      <NodeCard data={{ domain: { ...nodes[1], data: { ...nodes[1].data, current_version_id: versionId } } as CanvasNode }} selected={false} />
    </CanvasNodeContext.Provider>
  );
  const load = async (versionId: string) => {
    const image = [...document.querySelectorAll('img')].find(item => item.getAttribute('src')?.includes(`/versions/${versionId}/`));
    await act(async () => { fireEvent.load(image!); });
  };
  const { rerender } = render(card('wide'));
  await load('wide');
  expect(reportMediaRevealed).toHaveBeenLastCalledWith('image', 'wide');
  rerender(card('tall'));
  await load('tall');
  expect(reportMediaRevealed).toHaveBeenLastCalledWith('image', 'tall');
  rerender(card('wide'));
  await act(async () => {});
  expect(reportMediaRevealed).toHaveBeenLastCalledWith('image', 'wide');
  // 淘汰按新的顶层重新安排：B 层退场后卸掉，只剩 A。
  await act(() => new Promise(resolve => window.setTimeout(resolve, 300)));
  expect([...document.querySelectorAll('img')].map(item => item.getAttribute('src'))).toEqual([
    expect.stringContaining('/versions/wide/'),
  ]);
});

it('hide toggles the node hidden flag and flips the button label', () => {
  const written = { ...nodes[0], data: { ...nodes[0].data, current_version_id: 'written' } } as CanvasNode;
  const context = nodeContext({
    resolveVersion: versionResolver({
      written: { version_id: 'written', kind: 'text', text: '台词', sha256: 'x', created_at: '2026-09-24T00:00:00Z',
        origin: { kind: 'user_edit' } },
    }),
  });
  const { rerender } = render(
    <CanvasNodeContext.Provider value={context}>
      <NodeCard data={{ domain: written }} selected />
    </CanvasNodeContext.Provider>,
  );
  fireEvent.click(screen.getByRole('button', { name: '遮盖 文本 的内容' }));
  expect(context.recordHistory).toHaveBeenCalled();
  const updater = (context.updateNode as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as (node: CanvasNode) => CanvasNode;
  expect(updater(written).hidden).toBe(true);

  rerender(
    <CanvasNodeContext.Provider value={context}>
      <NodeCard data={{ domain: { ...written, hidden: true } }} selected />
    </CanvasNodeContext.Provider>,
  );
  expect(screen.getByRole('button', { name: '显示 文本 的内容' })).toBeInTheDocument();
  expect(document.querySelector('[data-canvas-node-hidden="true"]')).not.toBeNull();
});

it('offers hide on image edit, plugin and connected compare nodes', () => {
  const edit = { id: 'edit', type: 'image_edit', title: '扩图', position: { x: 0, y: 0 }, z_index: 0,
    data: { source_node_id: null, source_version_id: 'source', mask_version_id: null,
      reference_node_id: null, reference_version_id: null, generation_draft: null, active_run_id: null,
      options: { mode: 'outpaint' }, editor_state: { strokes: [], frame_ratio: '', frame: { width: 100, height: 100, x: 0, y: 0 } },
    } } as CanvasNode;
  const compare = { id: 'compare', type: 'compare', title: '对比', position: { x: 0, y: 0 }, z_index: 0, data: {} } as CanvasNode;
  const context = nodeContext({
    compareInputsByNodeId: new Map([['compare', { before: { nodeId: 'image', title: '图', versionId: 'v1' } }]]),
  });
  for (const node of [edit, nodes[6], compare]) {
    const { unmount } = render(
      <CanvasNodeContext.Provider value={context}>
        <NodeCard data={{ domain: node }} selected />
      </CanvasNodeContext.Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: `遮盖 ${node.title} 的内容` }));
    const updater = (context.updateNode as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as (item: CanvasNode) => CanvasNode;
    expect(updater(node).hidden).toBe(true);
    unmount();
  }
});

it('does not offer hide on a compare node without images', () => {
  const compare = { id: 'compare', type: 'compare', title: '对比', position: { x: 0, y: 0 }, z_index: 0, data: {} } as CanvasNode;
  render(
    <CanvasNodeContext.Provider value={nodeContext()}>
      <NodeCard data={{ domain: compare }} selected />
    </CanvasNodeContext.Provider>,
  );
  expect(screen.queryByRole('button', { name: '遮盖 对比 的内容' })).toBeNull();
});

it('keeps hide fixed before a trailing more menu that holds save and share for images', async () => {
  const generatedImage = { ...nodes[1], data: { ...nodes[1].data, current_version_id: 'generated' } } as CanvasNode;
  const uploadedVideo = { ...nodes[2], data: { ...nodes[2].data, current_version_id: 'uploaded' } } as CanvasNode;
  const writtenText = { ...nodes[0], data: { ...nodes[0].data, current_version_id: 'written' } } as CanvasNode;
  const base = { created_at: '2026-09-24T00:00:00Z', sha256: 'd'.repeat(64), bytes: 1, width: 64, height: 64 };
  const context = nodeContext({
    shareResult: vi.fn(),
    resolveVersion: versionResolver({
      generated: { ...base, version_id: 'generated', kind: 'image', path: 'runs/a.png', mime_type: 'image/png',
        origin: { kind: 'job_output', job_id: 'job-1', candidate_id: 'c-1' } },
      uploaded: { ...base, version_id: 'uploaded', kind: 'video', path: 'uploads/b.mp4', mime_type: 'video/mp4',
        origin: { kind: 'upload', upload_id: 'u-1' } },
      written: { version_id: 'written', kind: 'text', text: '台词', sha256: 'x', created_at: base.created_at,
        origin: { kind: 'user_edit' } },
    }),
  });
  render(
    <CanvasNodeContext.Provider value={context}>
      {[generatedImage, uploadedVideo, writtenText].map(node => <NodeCard key={node.id} data={{ domain: node }} selected />)}
    </CanvasNodeContext.Provider>,
  );

  const imageButtons = within(screen.getByRole('toolbar', { name: '图片 节点工具' })).getAllByRole('button')
    .map(button => button.getAttribute('aria-label'));
  expect(imageButtons).toEqual(expect.arrayContaining(['切分 图片', '查看 图片 详情']));
  expect(imageButtons.slice(-2)).toEqual(['保存 图片', '图片 的更多工具']);
  expect(imageButtons).not.toContain('遮盖 图片 的内容');
  expect(imageButtons).not.toContain('将 图片 存入资产库');

  const videoToolbar = screen.getByRole('toolbar', { name: '视频 节点工具' });
  expect(within(videoToolbar).getByRole('button', { name: '保存 视频' })).toBeInTheDocument();
  expect(within(videoToolbar).queryByRole('button', { name: '分享 视频' })).not.toBeInTheDocument();
  const textToolbar = screen.getByRole('toolbar', { name: '文本 节点工具' });
  expect(within(textToolbar).getByRole('button', { name: '保存 文本' })).toBeInTheDocument();
  expect(within(textToolbar).queryByRole('button', { name: '分享 文本' })).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '保存 图片' }));
  expect(context.saveAsset).toHaveBeenCalledWith(generatedImage);
  fireEvent.keyDown(screen.getByRole('button', { name: '图片 的更多工具' }), { key: 'Enter' });
  expect(await screen.findByRole('menuitem', { name: '遮盖 图片 的内容' })).toBeInTheDocument();
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  fireEvent.keyDown(screen.getByRole('button', { name: '图片 的更多工具' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: '分享 图片' }));
  expect(context.shareResult).toHaveBeenCalledWith(generatedImage);
});

it('has no fixed save button on an audio node', () => {
  const audio = { ...nodes[3], data: { ...nodes[3].data, current_version_id: 'sound' } } as CanvasNode;
  const context = nodeContext({
    shareResult: vi.fn(),
    resolveVersion: versionResolver({
      sound: { version_id: 'sound', kind: 'audio', path: 'runs/a.mp3', mime_type: 'audio/mpeg', bytes: 1,
        created_at: '2026-09-24T00:00:00Z', sha256: 'e'.repeat(64),
        origin: { kind: 'job_output', job_id: 'job-2', candidate_id: 'c-2' } },
    }),
  });
  render(<CanvasNodeContext.Provider value={context}><NodeCard data={{ domain: audio }} selected /></CanvasNodeContext.Provider>);
  const toolbar = screen.getByRole('toolbar', { name: '音频 节点工具' });
  expect(within(toolbar).queryByRole('button', { name: '保存 音频' })).not.toBeInTheDocument();
  expect(within(toolbar).queryByRole('button', { name: '分享 音频' })).not.toBeInTheDocument();
});

it('treats a double-click on a button inside a node as two clicks, not a node preview', () => {
  const versions: Record<string, CanvasContentVersion> = {
    base: {
      version_id: 'base', kind: 'image', path: 'outputs/job-layer/base.png', mime_type: 'image/png', bytes: 42,
      width: 1000, height: 800, duration_ms: null, created_at: '2026-09-03T00:00:00Z',
      sha256: 'a'.repeat(64), origin: { kind: 'job_output', job_id: 'job-layer', candidate_id: 'base' },
    },
    subject: {
      version_id: 'subject', kind: 'image', path: 'outputs/job-layer/subject.png', mime_type: 'image/png', bytes: 42,
      width: 400, height: 500, duration_ms: null, created_at: '2026-09-03T00:00:00Z',
      sha256: 'b'.repeat(64),
      origin: { kind: 'layer_decomposition', job_id: 'job-layer', output_index: 1 },
    },
  };
  const stack = {
    id: 'stack-dblclick', title: '拆分图层', type: 'layer_stack', position: { x: 0, y: 0 }, z_index: 0,
    size: { width: 760, height: 480 },
    data: {
      source_version_id: 'source', alias: null, model: null, prompt: '', resolution: 'auto',
      base_version_id: 'base', base_visible: true, active_run_id: null, error: null,
      layers: [{
        id: 'layer-subject', version_id: 'subject', z_index: 1, name: '主体', description: '透明主体',
        bounding_box: { absolute: [100, 120, 500, 620], normalized: [100, 150, 500, 775] },
        visible: true,
      }],
    },
  } satisfies Extract<CanvasNode, { type: 'layer_stack' }>;
  const context = nodeContext({ resolveVersion: versionResolver(versions) });
  render(<CanvasNodeContext.Provider value={context}><NodeCard data={{ domain: stack }} selected /></CanvasNodeContext.Provider>);

  // 连点显示 / 隐藏、连点下载会凑成 dblclick；落在按钮或链接上不算「双击节点」。
  fireEvent.doubleClick(screen.getByRole('button', { name: '隐藏主体' }));
  fireEvent.doubleClick(screen.getByRole('link', { name: '下载主体' }));
  expect(context.previewLayerStack).not.toHaveBeenCalled();

  // 拆分节点本身双击也不进详情。
  fireEvent.doubleClick(screen.getByRole('group', { name: /选择节点 拆分图层/ }));
  expect(context.previewLayerStack).not.toHaveBeenCalled();
});

function hostApi(): HostPluginApi {
  return {
    projectId: 'canvas-test', findNode: () => undefined, listNodes: () => [], resolveVersion: () => undefined,
    updateNode: vi.fn(), recordHistory: vi.fn(), selectNode: vi.fn(), reportError: vi.fn(), clearError: vi.fn(),
    announce: vi.fn(),
    savePendingEdits: vi.fn(async () => undefined), lastRunFailed: () => false, currentDocument: () => null,
    commitDocument: vi.fn(), submitRun: vi.fn(async () => ({ status: 'error' as const })),
    waitForDocument: vi.fn(async () => true), providers: () => [], generationDefault: () => undefined,
    newId: prefix => `${prefix}-1`,
  };
}
const storyboardEnabled = { hostPlugins: new Map([['storyboard', storyboardPlugin]]), hostPluginApi: hostApi() };

it('renders the storyboard plugin node in the host page once the plugin is loaded', () => {
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  const node = createStoryboardNode('plugin-storyboard', { x: 0, y: 0 });
  render(
    <CanvasNodeContext.Provider value={nodeContext(storyboardEnabled)}>
      <NodeCard data={{ domain: node }} selected />
    </CanvasNodeContext.Provider>,
  );
  expect(screen.getByText('双击添加镜头')).toBeInTheDocument();
  expect(screen.queryByText('未安装此插件')).toBeNull();
  expect(document.querySelector('iframe')).toBeNull();
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

it('shows a placeholder for a storyboard node while the plugin is disabled and keeps its payload', () => {
  const lock = storyboardLock as unknown as PluginPackageLock;
  setPluginsSnapshot([{ id: lock.id, availability: 'ok', reason: null, enabled: false, manifest: null }]);
  const node = createStoryboardNode('plugin-storyboard-off', { x: 0, y: 0 });
  render(
    <CanvasNodeContext.Provider value={nodeContext()}>
      <NodeCard data={{ domain: node }} selected />
    </CanvasNodeContext.Provider>,
  );
  expect(screen.getByText('插件未启用')).toBeInTheDocument();
  expect(screen.queryByText('双击添加镜头')).toBeNull();
  expect(screen.queryByRole('button', { name: '编辑 分镜' })).toBeNull();
  act(() => setPluginsSnapshot([]));
});

it('opens the storyboard editor from the node toolbar', () => {
  const node = createStoryboardNode('plugin-storyboard-edit', { x: 0, y: 0 });
  render(
    <CanvasNodeContext.Provider value={nodeContext(storyboardEnabled)}>
      <NodeCard data={{ domain: node }} selected />
    </CanvasNodeContext.Provider>,
  );
  const toolbar = screen.getByRole('toolbar', { name: '分镜 节点工具' });
  expect(within(toolbar).queryByRole('button', { name: /查看/ })).toBeNull();
  fireEvent.click(within(toolbar).getByRole('button', { name: '编辑 分镜' }));
  expect(within(screen.getByRole('dialog')).getByRole('button', { name: '添加镜头' })).toBeInTheDocument();
});

it('offers 拆分镜 on a text node only while the storyboard plugin is enabled', () => {
  const lock = storyboardLock as unknown as PluginPackageLock;
  const createPluginNodeFromMedia = vi.fn();
  const textNode = { ...nodes[0], data: { ...nodes[0].data, current_version_id: 'script' } } as CanvasNode;
  const version = (text: string): CanvasContentVersion => ({
    kind: 'text', text, version_id: 'script', sha256: 'x',
    created_at: '2026-11-15T00:00:00Z', origin: { kind: 'user_edit' },
  });
  const view = (text: string) => <CanvasNodeContext.Provider value={nodeContext({
    createPluginNodeFromMedia, resolveVersion: () => version(text),
  })}><NodeCard data={{ domain: textNode }} selected /></CanvasNodeContext.Provider>;

  setPluginsSnapshot([{ id: lock.id, availability: 'ok', reason: null, enabled: false, manifest: null }]);
  const { unmount } = render(view('第一场 茶馆'));
  expect(screen.queryByRole('button', { name: '用 文本 拆分镜' })).toBeNull();
  unmount();

  act(() => setPluginsSnapshot([{ id: lock.id, availability: 'ok', reason: null, enabled: true, manifest: lock }]));
  const second = render(view('第一场 茶馆'));
  fireEvent.click(screen.getByRole('button', { name: '用 文本 拆分镜' }));
  expect(createPluginNodeFromMedia).toHaveBeenCalledWith(textNode, lock, lock.contributes.text_actions?.[0]);
  second.unmount();
  render(view('   '));
  expect(screen.getByRole('button', { name: '用 文本 拆分镜' })).toBeDisabled();
  act(() => setPluginsSnapshot([]));
});

it('hands a host plugin image action to the plugin and greys it out while the plugin is busy', async () => {
  // 白名单里的宿主插件（此处借 storyboard 的 id）声明 host_call：点了不建节点，交给画布的插件动作入口。
  const base = storyboardLock as unknown as PluginPackageLock;
  const plugin: PluginPackageLock = {
    ...base,
    contributes: { ...base.contributes, image_actions: [{ id: 'send', label: '发到外部', icon: 'grid', action: { kind: 'host_call' } }] },
  };
  const image = { ...nodes[1], data: { ...nodes[1].data, current_version_id: 'version-image' } } as CanvasNode;
  let busy = false;
  const listeners = new Set<() => void>();
  const module = {
    nodeTypes: {},
    busy: { get: () => busy, subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; } },
  };
  const createPluginNodeFromMedia = vi.fn();
  const context = nodeContext({
    createPluginNodeFromMedia,
    hostPlugins: new Map([[plugin.id, module]]),
    resolveVersion: versionResolver({
      'version-image': {
        version_id: 'version-image', kind: 'image', created_at: '2026-08-25T00:00:00Z', sha256: 'a'.repeat(64),
        origin: { kind: 'upload', upload_id: 'upload-image' }, path: 'uploads/upload-image.png',
        mime_type: 'image/png', bytes: 42, width: 64, height: 64,
      },
    }),
  });
  setPluginsSnapshot([{ id: plugin.id, availability: 'ok', reason: null, enabled: true, manifest: plugin }]);
  render(<CanvasNodeContext.Provider value={context}><NodeCard data={{ domain: image }} selected /></CanvasNodeContext.Provider>);

  fireEvent.keyDown(screen.getByRole('button', { name: '图片 的更多工具' }), { key: 'Enter' });
  fireEvent.click(await screen.findByRole('menuitem', { name: '发到外部' }));
  expect(createPluginNodeFromMedia).toHaveBeenCalledWith(image, plugin, plugin.contributes.image_actions[0]);

  act(() => { busy = true; listeners.forEach(listener => listener()); });
  fireEvent.keyDown(screen.getByRole('button', { name: '图片 的更多工具' }), { key: 'Enter' });
  expect(await screen.findByRole('menuitem', { name: '发到外部' })).toHaveAttribute('aria-disabled', 'true');
  act(() => setPluginsSnapshot([]));
});

it('ignores host_call image actions from plugins outside the host allowlist', async () => {
  const base = spriteLock as unknown as PluginPackageLock;
  const plugin: PluginPackageLock = {
    ...base,
    runtime: 'host',
    contributes: { ...base.contributes, image_actions: [{ id: 'send', label: '冒充宿主', icon: 'grid', action: { kind: 'host_call' } }] },
  };
  const image = { ...nodes[1], data: { ...nodes[1].data, current_version_id: 'version-image' } } as CanvasNode;
  const context = nodeContext({
    createPluginNodeFromMedia: vi.fn(),
    resolveVersion: versionResolver({
      'version-image': {
        version_id: 'version-image', kind: 'image', created_at: '2026-08-25T00:00:00Z', sha256: 'a'.repeat(64),
        origin: { kind: 'upload', upload_id: 'upload-image' }, path: 'uploads/upload-image.png',
        mime_type: 'image/png', bytes: 42, width: 64, height: 64,
      },
    }),
  });
  setPluginsSnapshot([{ id: plugin.id, availability: 'ok', reason: null, enabled: true, manifest: plugin }]);
  render(<CanvasNodeContext.Provider value={context}><NodeCard data={{ domain: image }} selected /></CanvasNodeContext.Provider>);
  fireEvent.keyDown(screen.getByRole('button', { name: '图片 的更多工具' }), { key: 'Enter' });
  await screen.findByRole('menuitem', { name: '裁剪 图片' });
  expect(screen.queryByRole('menuitem', { name: '冒充宿主' })).toBeNull();
  act(() => setPluginsSnapshot([]));
});

const TEXT_BODY = '一、调性\n城市夜行\n二、主视觉\n琥珀色液体\n冰镇瓶身';
const textKeys = [{
  alias: 'text-key', provider: 'openai', base_url: null, access_key: '***', secret_key: null,
  capabilities: [], notes: '', created_at: '2026-08-26T00:00:00Z',
  models: [{ id: 'gpt-5', name: 'GPT 5', modality: 'text', protocol: 'openai' }],
}] as unknown as CanvasNodeContextValue['keys'];

function revisableText(textBody = TEXT_BODY) {
  const node = {
    ...nodes[0],
    data: {
      ...nodes[0].data,
      current_version_id: textBody ? 'version-text' : null,
      generation_draft: { ...draft, mode: 'text' as const, alias: 'text-key', model: 'gpt-5' },
    },
  } as CanvasNode;
  const context = nodeContext({
    keys: textKeys,
    submitTextRevision: vi.fn(async () => undefined),
    resolveVersion: versionResolver(textBody ? {
      'version-text': {
        version_id: 'version-text', kind: 'text', text: textBody,
        created_at: '2026-08-25T00:00:00Z', sha256: 'c'.repeat(64), origin: { kind: 'user_edit' },
      },
    } : {}),
  });
  render(
    <CanvasNodeContext.Provider value={context}>
      <NodeCard data={{ domain: node }} selected />
    </CanvasNodeContext.Provider>,
  );
  return context;
}

it('opens an empty text node on the generate page', () => {
  revisableText('');
  expect(screen.getByRole('radio', { name: '生成' })).toHaveAttribute('data-state', 'on');
  expect(screen.getByRole('region', { name: '文本设置' })).toBeInTheDocument();
});

it('revises only the selected span through the content page', () => {
  const context = revisableText();
  const editor = screen.getByRole('textbox', { name: '编辑 文本 正文' }) as HTMLTextAreaElement;
  const start = TEXT_BODY.indexOf('琥珀');
  const end = TEXT_BODY.length;
  act(() => { editor.focus(); });
  editor.setSelectionRange(start, end);
  fireEvent.select(editor);
  expect(screen.getByText(/选中 9 字/)).toBeInTheDocument();

  const instruction = screen.getByRole('textbox', { name: '改写要求' });
  act(() => { instruction.focus(); });
  fireEvent.change(instruction, { target: { value: '更有夏天感' } });
  fireEvent.click(screen.getByRole('button', { name: '改写' }));

  expect(context.submitTextRevision).toHaveBeenCalledWith('text', {
    instruction: '更有夏天感', selection: { start, end }, alias: 'text-key', model: 'gpt-5',
  });
  // 改写前先记一笔历史：结果写回后 ⌘Z 回到改写前的正文。
  expect(context.recordHistory).toHaveBeenCalled();
});

it('revises the whole text when nothing is selected and refuses an empty request', () => {
  const context = revisableText();
  const instruction = screen.getByRole('textbox', { name: '改写要求' });
  fireEvent.keyDown(instruction, { key: 'Enter' });
  expect(context.submitTextRevision).not.toHaveBeenCalled();

  fireEvent.change(instruction, { target: { value: '整体改短' } });
  fireEvent.keyDown(instruction, { key: 'Enter' });
  expect(context.submitTextRevision).toHaveBeenCalledWith('text', {
    instruction: '整体改短', selection: null, alias: 'text-key', model: 'gpt-5',
  });
});

function smartUpscaleCase(width: number, height: number, configured = true) {
  const image = { ...nodes[1], data: { ...nodes[1].data, current_version_id: 'version-image' } } as CanvasNode;
  setJimengKeyStatus({ configured, access_key_id_hint: configured ? 'AKLT…0001' : null });
  const context = nodeContext({
    configureSmartUpscale: vi.fn(),
    resolveVersion: versionResolver({
      'version-image': {
        version_id: 'version-image', kind: 'image', created_at: '2026-12-01T00:00:00Z', sha256: 'c'.repeat(64),
        origin: { kind: 'upload', upload_id: 'upload-image' }, path: 'uploads/upload-image.png',
        mime_type: 'image/png', bytes: 42, width, height, duration_ms: null,
      },
    }),
  });
  render(<CanvasNodeContext.Provider value={context}><NodeCard data={{ domain: image }} selected /></CanvasNodeContext.Provider>);
  return { image, context, toolbar: screen.getByRole('toolbar', { name: '图片 节点工具' }) };
}

it('opens the smart upscale popover and submits the chosen resolution and detail', async () => {
  const { image, context, toolbar } = smartUpscaleCase(1200, 800);

  fireEvent.click(within(toolbar).getByRole('button', { name: '智能超清 图片' }));
  const popover = await screen.findByRole('dialog', { name: '智能超清' });
  fireEvent.click(within(popover).getByRole('radio', { name: '8K' }));
  const detail = within(popover).getByRole('spinbutton', { name: '细节程度数值' });
  fireEvent.change(detail, { target: { value: '120' } });
  fireEvent.blur(detail);
  expect(within(popover).getByRole('slider', { name: '细节程度' })).toHaveAttribute('aria-valuenow', '100');
  fireEvent.change(detail, { target: { value: 'abc' } });
  fireEvent.blur(detail);
  expect(detail).toHaveValue('100');
  fireEvent.change(detail, { target: { value: '35' } });
  fireEvent.keyDown(detail, { key: 'Enter' });
  expect(within(popover).queryByText(/¥/)).toBeNull();
  fireEvent.click(within(popover).getByRole('button', { name: '超清' }));

  expect(context.upscaleImage).toHaveBeenCalledWith(image, '8K', 35);
});

it('only offers resolutions above the source and blocks unsupported aspect ratios', async () => {
  const { toolbar } = smartUpscaleCase(4096, 2048);
  fireEvent.click(within(toolbar).getByRole('button', { name: '智能超清 图片' }));
  const popover = await screen.findByRole('dialog', { name: '智能超清' });
  expect(within(popover).getByRole('radio', { name: '已达 4K' })).toBeDisabled();
  expect(within(popover).getByRole('radio', { name: '8K' })).toHaveAttribute('aria-checked', 'true');
});

it('disables smart upscale for sources outside 1:3 – 3:1', () => {
  const { toolbar } = smartUpscaleCase(1200, 300);
  expect(within(toolbar).getByRole('button', { name: '图片 比例需在 1:3 – 3:1 之间' })).toBeDisabled();
});

it('opens the 即梦 key dialog when the key is not configured', async () => {
  const { context, toolbar } = smartUpscaleCase(1200, 800, false);
  fireEvent.click(within(toolbar).getByRole('button', { name: '智能超清 图片' }));
  const popover = await screen.findByRole('dialog', { name: '智能超清' });
  expect(within(popover).queryByRole('slider')).not.toBeInTheDocument();
  fireEvent.click(within(popover).getByRole('button', { name: '配置即梦密钥' }));
  expect(context.configureSmartUpscale).toHaveBeenCalled();
  expect(context.upscaleImage).not.toHaveBeenCalled();
});

it('switches between 即梦 and Nano Banana 3 engines with 2K/4K/8K rules', async () => {
  const image = { ...nodes[1], data: { ...nodes[1].data, current_version_id: 'version-image' } } as CanvasNode;
  setJimengKeyStatus({ configured: true, access_key_id_hint: 'AKLT…0001' });
  const context = nodeContext({
    keys: [
      {
        alias: 'Google Gemini', provider: 'custom', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
        access_key: '***', secret_key: null, capabilities: [], notes: '', created_at: '',
        models: [{ id: 'gemini-nano-banana-3', name: 'Nano Banana 3', modality: 'image', protocol: 'gemini-interactions' }],
      },
    ],
    resolveVersion: versionResolver({
      'version-image': {
        version_id: 'version-image', kind: 'image', created_at: '2026-12-01T00:00:00Z', sha256: 'c'.repeat(64),
        origin: { kind: 'upload', upload_id: 'upload-image' }, path: 'uploads/upload-image.png',
        mime_type: 'image/png', bytes: 42, width: 1024, height: 1024, duration_ms: null,
      },
    }),
  });
  render(<CanvasNodeContext.Provider value={context}><NodeCard data={{ domain: image }} selected /></CanvasNodeContext.Provider>);
  const toolbar = screen.getByRole('toolbar', { name: '图片 节点工具' });
  fireEvent.click(within(toolbar).getByRole('button', { name: '智能超清 图片' }));
  const popover = await screen.findByRole('dialog', { name: '智能超清' });
  fireEvent.click(within(popover).getByRole('radio', { name: 'Nano Banana 3（Google）' }));
  expect(within(popover).queryByRole('slider')).not.toBeInTheDocument();
  expect(within(popover).getByRole('radio', { name: '2K' })).toBeEnabled();
  expect(within(popover).getByRole('radio', { name: '4K' })).toBeEnabled();
  expect(within(popover).getByRole('radio', { name: '8K 需 2K 以上原图' })).toBeDisabled();
  fireEvent.click(within(popover).getByRole('radio', { name: '2K' }));
  fireEvent.click(within(popover).getByRole('button', { name: '超清' }));
  expect(context.upscaleImage).toHaveBeenCalledWith(image, '2K', expect.any(Number), {
    engine: 'gemini',
    alias: 'Google Gemini',
  });
});

it('enables 1:4 wide images for Nano Banana 3 while disabling 即梦 engine inside popover', async () => {
  const image = { ...nodes[1], data: { ...nodes[1].data, current_version_id: 'version-image' } } as CanvasNode;
  setJimengKeyStatus({ configured: true, access_key_id_hint: 'AKLT…0001' });
  const context = nodeContext({
    keys: [
      {
        alias: 'EvoLink', provider: 'evolink', base_url: 'https://api.evolink.ai/v1',
        access_key: '***', secret_key: null, capabilities: [], notes: '', created_at: '',
        models: [{ id: 'mj-v8.2', name: 'Midjourney V8.2', modality: 'image', protocol: 'evolink' }],
      },
    ],
    resolveVersion: versionResolver({
      'version-image': {
        version_id: 'version-image', kind: 'image', created_at: '2026-12-01T00:00:00Z', sha256: 'c'.repeat(64),
        origin: { kind: 'upload', upload_id: 'upload-image' }, path: 'uploads/upload-image.png',
        mime_type: 'image/png', bytes: 42, width: 1200, height: 300, duration_ms: null,
      },
    }),
  });
  render(<CanvasNodeContext.Provider value={context}><NodeCard data={{ domain: image }} selected /></CanvasNodeContext.Provider>);
  const toolbar = screen.getByRole('toolbar', { name: '图片 节点工具' });
  const trigger = within(toolbar).getByRole('button', { name: '智能超清 图片' });
  expect(trigger).toBeEnabled();
  fireEvent.click(trigger);
  const popover = await screen.findByRole('dialog', { name: '智能超清' });
  expect(within(popover).getByRole('radio', { name: '即梦智能超清（当前比例不支持）' })).toBeDisabled();
  expect(within(popover).getByRole('radio', { name: 'Nano Banana 3（EvoLink）' })).toHaveAttribute('aria-checked', 'true');
});

it('renders a WebP poster with zero video network load while idle, plays synchronously on click, and releases offscreen when paused', () => {
  const observers: { callback: IntersectionObserverCallback; disconnect: ReturnType<typeof vi.fn> }[] = [];
  const OriginalIO = window.IntersectionObserver;
  class StubIntersectionObserver {
    callback: IntersectionObserverCallback;
    disconnect = vi.fn();
    observe = vi.fn();
    unobserve = vi.fn();
    takeRecords = () => [];
    root = null;
    rootMargin = '';
    thresholds = [];
    constructor(callback: IntersectionObserverCallback) {
      this.callback = callback;
      observers.push({ callback, disconnect: this.disconnect });
    }
  }
  window.IntersectionObserver = StubIntersectionObserver as unknown as typeof IntersectionObserver;
  try {
    const videoNode = { ...nodes[2], data: { ...nodes[2].data, current_version_id: 'version-video-poster' } } as CanvasNode;
    const context = nodeContext({
      resolveVersion: versionResolver({
        'version-video-poster': {
          version_id: 'version-video-poster', kind: 'video', path: 'uploads/clip.mp4', mime_type: 'video/mp4',
          bytes: 2_800_000, width: 720, height: 1280, duration_ms: 15_000, created_at: '2026-12-11T00:00:00Z',
          sha256: 'a'.repeat(64), origin: { kind: 'upload', upload_id: 'clip' },
        },
      }),
    });
    const { container, unmount } = render(
      <CanvasNodeContext.Provider value={context}>
        <NodeCard data={{ domain: videoNode }} selected />
      </CanvasNodeContext.Provider>,
    );

    const poster = container.querySelector<HTMLImageElement>('img[data-canvas-video-poster="true"]');
    const video = container.querySelector<HTMLVideoElement>('video[data-canvas-media-controls="video"]');
    expect(poster).toBeInTheDocument();
    expect(poster).toHaveAttribute('src', '/api/canvas/projects/canvas-test/versions/version-video-poster/media?w=512');
    expect(poster).toHaveClass('opacity-100');
    expect(video).toBeInTheDocument();
    expect(video).not.toHaveAttribute('src');
    expect(video).toHaveAttribute('preload', 'none');
    expect(screen.getByText('-0:15')).toBeInTheDocument();

    const play = vi.spyOn(video!, 'play').mockResolvedValue();
    const load = vi.spyOn(video!, 'load').mockImplementation(() => undefined);
    const setAttr = vi.spyOn(video!, 'setAttribute');
    fireEvent.click(screen.getByRole('button', { name: '播放 视频' }));
    expect(video).toHaveAttribute('src', '/api/canvas/projects/canvas-test/versions/version-video-poster/media');
    // React 提交 videoActivated=true 时绝不能再重写一次 src，否则真浏览器会触发二次 load 中断 play()。
    expect(setAttr.mock.calls.filter(([name]) => name === 'src')).toHaveLength(1);
    expect(play).toHaveBeenCalledOnce();
    // 首帧未到前封面继续垫底（零黑闪）。
    expect(poster).toHaveClass('opacity-100');

    fireEvent.loadedData(video!);
    expect(poster).toHaveClass('opacity-0');
    fireEvent.play(video!);
    Object.defineProperty(video!, 'currentTime', { configurable: true, writable: true, value: 6.4 });
    fireEvent.timeUpdate(video!);
    Object.defineProperty(video!, 'paused', { configurable: true, value: true });
    fireEvent.pause(video!);

    // 暂停后离开视口：自动卸载 <video> 源回到封面并记住上次进度。
    expect(observers.length).toBeGreaterThan(0);
    const activeObserver = observers[observers.length - 1];
    act(() => {
      activeObserver.callback([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    expect(video).not.toHaveAttribute('src');
    expect(load).toHaveBeenCalled();

    // 再次点击播放：重挂 src 并在 loadedmetadata 时恢复到 6.4s 续播。
    fireEvent.click(screen.getByRole('button', { name: '播放 视频' }));
    expect(video).toHaveAttribute('src', '/api/canvas/projects/canvas-test/versions/version-video-poster/media');
    Object.defineProperty(video!, 'duration', { configurable: true, value: 15 });
    fireEvent.loadedMetadata(video!);
    expect(video!.currentTime).toBeCloseTo(6.4, 1);

    // 即使虚拟化卸载后重新挂载，也保留 6.4s 续播点，播完 ended 后清零。
    unmount();
    const remounted = render(
      <CanvasNodeContext.Provider value={context}>
        <NodeCard data={{ domain: videoNode }} selected />
      </CanvasNodeContext.Provider>,
    );
    const remountedVideo = remounted.container.querySelector<HTMLVideoElement>('video[data-canvas-media-controls="video"]');
    vi.spyOn(remountedVideo!, 'play').mockResolvedValue();
    fireEvent.click(screen.getByRole('button', { name: '播放 视频' }));
    Object.defineProperty(remountedVideo!, 'duration', { configurable: true, value: 15 });
    fireEvent.loadedMetadata(remountedVideo!);
    expect(remountedVideo!.currentTime).toBeCloseTo(6.4, 1);
    fireEvent.ended(remountedVideo!);
  } finally {
    window.IntersectionObserver = OriginalIO;
  }
});
