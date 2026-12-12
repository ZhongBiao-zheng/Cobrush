import { expect, it, test } from 'vitest';
import splitCases from '../../../tests/fixtures/canvas_split_layout.json';

import {
  acceptCanvasJobs,
  canvasDeletionBlockedMessage,
  canvasGenerateBlock,
  canvasCompareHasInput,
  canvasNodeHasHideableContent,
  canvasMediaOperationPlaceholder,
  predictSplitGridPlaceholders,
  sizeLockedToCanvasVersion,
  canvasNodeRenderZIndex,
  canvasNodeRenderedSize,
  canvasGenerationPreferenceForModel,
  canvasPendingInputNodes,
  clampCanvasNodeSize,
  expandCanvasLayerStack,
  layerMaterialDisplaySize,
  normalizeCanvasGroups,
  layerStackSizeForCanvasVersion,
  normalizeCanvasImageParams,
  placeCanvasNodeWithoutOverlap,
  syncDraftLayerStackSources,
  syncLayerMaterials,
  canvasNodeAcceptsInput,
  canvasNodeProvidesOutput,
  detachMissingImageEditNodes,
  resolveCanvasGenerationDraft,
  restoreImageEditRunState,
  retainNewImageEditResults,
} from './canvasEditorModel';
import type { CanvasDocument, CanvasNode } from '@/schema/canvas';
import type { Job } from '@/schema/jobs';
import type { KeyView } from '@/api/keys';

it('preserves the selected quality for a direct Tuzi key', () => {
  const model = { id: 'gpt-image-2.5-flare', name: 'Flare', modality: 'image' as const };
  const key: KeyView = { alias: 'Tuzi', provider: 'custom', base_url: 'https://api.tu-zi.com',
    billing_group: 'default', models: [model], access_key: '', secret_key: null,
    capabilities: [], notes: '', created_at: '' };
  const preference = canvasGenerationPreferenceForModel(key, model, 'image', {
    size_mode: 'ratio', ratio: '1:1', resolution: '4K', quality: 'max',
  });
  expect(preference?.params.resolution).toBeUndefined();
  expect(preference?.params.quality).toBe('max');
});

it('keeps image edit settings out of normal generation and retains fixed versions after source deletion', () => {
  const node: CanvasNode = { id: 'edit', type: 'image_edit', title: '编辑', position: { x: 0, y: 0 }, z_index: 0,
    data: { source_node_id: 'source', source_version_id: 'source-v', mask_version_id: 'mask-v',
      reference_node_id: 'reference', reference_version_id: 'reference-v', active_run_id: null,
      generation_draft: { mode: 'image', model: 'mj-v8.2', alias: 'evo', prompt: 'flower', params: { n: 4 },
        input_policy: 'all_connected', updated_at: '' }, options: { mode: 'inpaint' },
      editor_state: { strokes: [], frame_ratio: '', frame: { width: 1024, height: 1024, x: 0, y: 0 } },
    } };
  expect(canvasNodeAcceptsInput(node)).toBe(false);
  expect(canvasNodeProvidesOutput(node)).toBe(false);
  expect(resolveCanvasGenerationDraft(node, [])).toBeNull();
  const detached = detachMissingImageEditNodes(documentWithNodes([node], []));
  expect(detached.nodes[0].data).toMatchObject({ source_node_id: null, reference_node_id: null,
    source_version_id: 'source-v', mask_version_id: 'mask-v', reference_version_id: 'reference-v' });
  expect(node.data.source_node_id).toBe('source');
});

it('retains results created after a configuration snapshot without blocking result deletion or candidate undo', () => {
  const edit: CanvasNode = { id: 'edit', type: 'image_edit', title: '编辑', position: { x: 0, y: 0 }, z_index: 0,
    data: { source_node_id: null, source_version_id: 'source', mask_version_id: null,
      reference_node_id: null, reference_version_id: null, active_run_id: null,
      generation_draft: { mode: 'image', model: 'model', prompt: 'new', params: {}, input_policy: 'all_connected', updated_at: '' },
      options: { mode: 'inpaint' }, editor_state: { strokes: [], frame_ratio: '', frame: { width: 10, height: 10, x: 0, y: 0 } },
    } };
  const result: CanvasNode = { id: 'result', type: 'image', title: '结果', position: { x: 100, y: 0 }, z_index: 1,
    data: { current_version_id: 'completed', active_run_id: null, generation_draft: null, display: { fit: 'contain', free_resize: false } } };
  const current = documentWithNodes([edit, result], []);
  current.connections = [{ id: 'provenance', source_node_id: 'edit', target_node_id: 'result', role: 'material' }];
  const oldEdit = { ...edit, data: { ...edit.data, generation_draft: { ...edit.data.generation_draft!, prompt: 'old' } } };
  const jobs = new Map([['run', { canvas_run: { result_node_id: 'result', snapshot: {
    surface_node_id: 'edit', normalized_params: { image_edit: { mode: 'inpaint' } },
  } } } as unknown as Job]]);
  const beforeGeneration = retainNewImageEditResults(documentWithNodes([oldEdit], []), current, new Set(['result']));
  const restored = restoreImageEditRunState(beforeGeneration, current, jobs);
  expect(restored.nodes).toEqual([oldEdit, result]);
  expect(restored.connections).toEqual(current.connections);
  const deleted = restoreImageEditRunState(documentWithNodes([edit], []), current, jobs);
  expect(deleted.nodes).toEqual([edit]);
  const priorCandidate = { ...result, data: { ...result.data, current_version_id: 'other-candidate' } };
  expect(restoreImageEditRunState(documentWithNodes([edit, priorCandidate], []), current, jobs).nodes[1]).toEqual(priorCandidate);
});

it('retains completed results when consecutive undo and redo snapshots no longer contain the edit node', () => {
  const source: CanvasNode = { id: 'source', type: 'image', title: '原图', position: { x: 0, y: 0 }, z_index: 0,
    data: { current_version_id: 'source-v', active_run_id: null, generation_draft: null, display: { fit: 'contain', free_resize: false } } };
  const moved = { ...source, position: { x: 100, y: 0 } };
  const edit: CanvasNode = { id: 'edit', type: 'image_edit', title: '编辑', position: { x: 200, y: 0 }, z_index: 1,
    data: { source_node_id: 'source', source_version_id: 'source-v', mask_version_id: 'mask',
      reference_node_id: null, reference_version_id: null, active_run_id: 'run', generation_draft: null,
      options: { mode: 'inpaint' }, editor_state: { strokes: [], frame_ratio: '', frame: { width: 10, height: 10, x: 0, y: 0 } },
    } };
  const result: CanvasNode = { ...source, id: 'result', title: '结果', position: { x: 300, y: 0 },
    data: { ...source.data, current_version_id: null, active_run_id: 'run' } };
  const running = documentWithNodes([moved, edit, result], []);
  running.connections = [{ id: 'edit-result', role: 'material', source_node_id: 'edit', target_node_id: 'result' }];
  const beforeMove = retainNewImageEditResults(documentWithNodes([source], []), running, new Set(['result']));
  const beforeCreate = retainNewImageEditResults(documentWithNodes([moved], []), running, new Set(['result']));
  const completedResult = { ...result, data: { ...result.data, active_run_id: null, current_version_id: 'completed' } };
  const completed = documentWithNodes([moved, { ...edit, data: { ...edit.data, active_run_id: null } }, completedResult], []);
  const jobs = new Map([['run', { canvas_run: { result_node_id: 'result', snapshot: {
    surface_node_id: 'edit', normalized_params: { image_edit: { mode: 'inpaint' } },
  } } } as unknown as Job]]);
  const undoCreate = restoreImageEditRunState(beforeCreate, completed, jobs);
  const undoMove = restoreImageEditRunState(beforeMove, undoCreate, jobs);
  expect(undoCreate.nodes).toEqual([moved, completedResult]);
  expect(undoMove.nodes).toEqual([source, completedResult]);
  expect(restoreImageEditRunState(beforeCreate, undoMove, jobs).nodes).toEqual([moved, completedResult]);
});

it('expands every layer into compact owned material views and reuses the existing group', () => {
  const stack = {
    id: 'stack', title: '拆分图层', type: 'layer_stack', position: { x: 0, y: 0 },
    size: { width: 760, height: 480 }, z_index: 0,
    data: { source_version_id: 'base', alias: null, model: null, prompt: '', resolution: 'auto',
      base_version_id: 'base', base_visible: false, active_run_id: null, error: null,
      layers: [{ id: 'layer', version_id: 'layer-image', name: '标题', description: '', z_index: 1,
        visible: false, bounding_box: { absolute: [0, 0, 10, 10], normalized: [0, 0, 1000, 1000] } }],
    },
  } satisfies Extract<CanvasNode, { type: 'layer_stack' }>;
  const occupied = { ...stack, id: 'occupied', position: { x: 832, y: 0 } };
  const current = documentWithNodes([stack, occupied], []);
  const version = {
    version_id: 'base', kind: 'image', path: 'uploads/base.png', mime_type: 'image/png', bytes: 42,
    width: 100, height: 200, created_at: '2026-09-09T00:00:00Z', sha256: 'a'.repeat(64),
    origin: { kind: 'upload', upload_id: 'base' },
  } as const;
  current.content_versions = { base: version, 'layer-image': { ...version, version_id: 'layer-image', width: 200, height: 100 } };
  const before = structuredClone(current);
  let sequence = 0;
  const result = expandCanvasLayerStack(current, stack.id, prefix => `${prefix}-${++sequence}`);
  const normalized = normalizeCanvasGroups({ ...current, nodes: [result.stack, occupied, ...result.nodes] });
  const images = result.nodes.filter(node => node.type === 'image');
  expect(images.map(node => node.title)).toEqual(['背景', '标题']);
  expect(images.map(node => node.data.current_version_id)).toEqual(['base', 'layer-image']);
  expect(images.every(node => node.data.generation_draft === null && node.data.active_run_id === null)).toBe(true);
  expect(images[0].size!.width / images[0].size!.height).toBe(0.5);
  expect(images[1].size!.width / images[1].size!.height).toBe(2);
  const group = normalized.nodes.find(node => node.id === result.groupId)!;
  expect(group.position.x).toBeGreaterThan(occupied.position.x + occupied.size.width);
  expect(group).toMatchObject({ data: { member_node_ids: images.map(node => node.id) } });
  expect(current).toEqual(before);
  expect(result.stack.data.base_material_node_id).toBe(images[0].id);
  expect(result.stack.data.layers[0].material_node_id).toBe(images[1].id);
  expect(images.every(image => Math.max(image.size!.width, image.size!.height) <= 280)).toBe(true);
  const repeated = expandCanvasLayerStack(normalized, stack.id, prefix => `${prefix}-${++sequence}`);
  expect(repeated.nodes).toEqual([]);
  expect(repeated.groupId).toBe(group.id);
  const stale = { ...normalized, nodes: normalized.nodes.map(node => node.id === images[0].id
    ? { ...node, size: { width: 280, height: 560 } } : node) };
  const reflowed = expandCanvasLayerStack(stale, stack.id, () => { throw new Error('must reuse IDs'); });
  expect(reflowed.groupId).toBe(group.id);
  expect(reflowed.nodes.filter(node => node.type === 'image').map(node => node.id)).toEqual(images.map(node => node.id));
  const edited = { ...normalized, content_versions: { ...normalized.content_versions,
    edited: { ...version, version_id: 'edited', width: 2800, height: 28 } },
  nodes: normalized.nodes.map(node => node.id === images[1].id && node.type === 'image'
    ? { ...node, title: '新标题', data: { ...node.data, current_version_id: 'edited' } } : node) };
  const synced = syncLayerMaterials(edited);
  expect(synced.nodes.find(node => node.id === stack.id)).toMatchObject({ data: { layers: [{
    version_id: 'edited', name: '新标题', visible: false, bounding_box: stack.data.layers[0].bounding_box,
  }] } });
  expect(synced.nodes.find(node => node.id === images[1].id)?.size?.width).toBe(images[1].size!.width);
  expect(synced.nodes.find(node => node.id === images[1].id)?.size?.height).toBeCloseTo(Math.max(1, images[1].size!.width / 100));
  expect(syncLayerMaterials(synced)).toBe(synced);
  const wide = expandCanvasLayerStack(synced, stack.id, () => { throw new Error('must reuse IDs'); });
  const wideImages = wide.nodes.filter(node => node.type === 'image');
  expect(wideImages[1].size!.width).toBeCloseTo(920);
  for (const [index, image] of wideImages.entries()) {
    for (const other of wideImages.slice(index + 1)) {
      expect(image.position.x + image.size!.width + 40 <= other.position.x
        || other.position.x + other.size!.width + 40 <= image.position.x
        || image.position.y + image.size!.height + 48 <= other.position.y
        || other.position.y + other.size!.height + 48 <= image.position.y).toBe(true);
    }
  }
  const wideDocument = normalizeCanvasGroups({ ...synced, nodes: [wide.stack, occupied, ...wide.nodes] });
  expect(expandCanvasLayerStack(wideDocument, stack.id, () => 'unused').nodes).toEqual([]);
  expect(wideImages[1].data.current_version_id).toBe('edited');
  const removed = syncLayerMaterials({ ...synced, nodes: synced.nodes.filter(node => node.id !== images[1].id) });
  expect(removed.nodes.find(node => node.id === stack.id)).toMatchObject({ data: { layers: [{
    material_node_id: null, version_id: 'edited', name: '新标题',
  }] } });
  delete current.content_versions['layer-image'];
  expect(() => expandCanvasLayerStack(current, stack.id, () => 'unused')).toThrow('图层图片不可用');
  current.nodes[0] = { ...stack, data: { ...stack.data, base_version_id: null } };
  expect(() => expandCanvasLayerStack(current, stack.id, () => 'unused')).toThrow('尚未拆分完成');
});

it('raises selected nodes above every persisted canvas layer without changing other nodes', () => {
  expect(canvasNodeRenderZIndex(3, false, 12)).toBe(3);
  expect(canvasNodeRenderZIndex(3, true, 12)).toBe(13);
});

it('keeps icons smaller than characters and gives wide text a readable multi-column size', () => {
  const icon = layerMaterialDisplaySize({ width: 565, height: 562 });
  const character = layerMaterialDisplaySize({ width: 806, height: 766 });
  expect(icon.width).toBeLessThan(character.width);
  expect(layerMaterialDisplaySize({ width: 32, height: 32 })).toEqual({ width: 32, height: 32 });
  for (const [width, height] of [[822, 244], [811, 207], [947, 345], [1021, 315], [1261, 137], [1361, 55]]) {
    const size = layerMaterialDisplaySize({ width, height });
    expect(size.width / size.height).toBeCloseTo(width / height);
    expect(size.width).toBeLessThanOrEqual(920);
    expect(size.height).toBeGreaterThanOrEqual(37);
  }
});

it('normalizes model-specific image parameters when switching models', () => {
  const params = normalizeCanvasImageParams(
    'gpt-image-2',
    'openai',
    { n: 2, ratio: '21:9', resolution: '4K', quality: 'invalid' },
  );

  expect(params).toEqual({ n: 2, ratio: '21:9', size_mode: 'ratio', quality: 'low', size: '2048x880' });
});

it('locks Midjourney jobs to the four paid outputs from one task', () => {
  const params = normalizeCanvasImageParams(
    'midjourney-v7',
    'custom',
    { n: 1, ratio: '16:9', resolution: '4K', quality: 'high' },
  );

  expect(params).toEqual({ n: 4, ratio: '16:9', size_mode: 'ratio' });
});

it('locks EvoLink to four outputs and clears unsupported inherited MJ settings', () => {
  expect(normalizeCanvasImageParams('mj-v8.2', 'evolink', {
    n: 1, ratio: '16:9', quality: 'high', mode: 'TURBO', bot_type: 'NIJI_JOURNEY',
    mj_version: '6', mj_profile: 'abc123', mj_cref: ['cref.png'], mj_cw: 100,
    mj_oref: ['oref.png'], mj_ow: 250, mj_sref_code: '12345',
  })).toEqual({ n: 4, ratio: '16:9', size_mode: 'ratio', mj_sref_code: '12345' });
});

it('offers only the implemented EvoLink generation model in Canvas', async () => {
  const { canvasGenerationModelSupportsMode, createCanvasGenerationDraft } = await import('./canvasEditorModel');
  const key: KeyView = { alias: 'evolink', provider: 'evolink', base_url: 'https://api.evolink.ai/v1',
    access_key: '', secret_key: null, capabilities: [], notes: '', created_at: '',
    models: [{ id: 'mj-v8.2', name: 'Midjourney V8.2', modality: 'image', protocol: 'evolink' }],
  };
  const supported = key.models[0];
  expect(canvasGenerationModelSupportsMode(key, supported, 'image')).toBe(true);
  expect(canvasGenerationModelSupportsMode(key, { ...supported, id: 'mj-v8.2-upload-paint' }, 'image')).toBe(false);
  expect(canvasGenerationModelSupportsMode(key, { ...supported, protocol: 'mj' }, 'image')).toBe(false);
  expect(createCanvasGenerationDraft([key], 'image').params.n).toBe(4);
});


it('clamps node sizes to the server bound instead of letting the save 422 forever', () => {
  // 后端 CanvasSize 是 le=4000。超界那次保存返回 422，而失败的快照会被重新入队，
  // 于是之后每一次编辑都不落盘 —— 一次拖动换来一个不可恢复的状态。
  expect(clampCanvasNodeSize({ width: 9000, height: 120 })).toEqual({ width: 4000, height: 120 });
  expect(clampCanvasNodeSize({ width: 0, height: -5 })).toEqual({ width: 1, height: 1 });
  const inBounds = { width: 420, height: 260 };
  expect(clampCanvasNodeSize(inBounds)).toBe(inBounds);
});

it('sizes a layer stack from the source image aspect ratio while preserving room for settings', () => {
  const version = {
    version_id: 'portrait', kind: 'image', path: 'uploads/portrait.png', mime_type: 'image/png',
    bytes: 42, width: 900, height: 1600, duration_ms: null, created_at: '2026-09-03T00:00:00Z',
    sha256: 'a'.repeat(64), origin: { kind: 'upload', upload_id: 'upload-portrait' },
  } as const;

  expect(layerStackSizeForCanvasVersion(version)).toEqual({ width: 648, height: 640 });
  const imported = {
    id: 'psd', title: '图层', type: 'layer_stack', position: { x: 0, y: 0 }, z_index: 0,
    data: {
      source_version_id: version.version_id, base_version_id: 'base', layers: [], base_visible: true,
      alias: null, model: null, prompt: '', resolution: 'auto', active_run_id: null, error: null,
    },
  } satisfies CanvasNode;
  expect(canvasNodeRenderedSize(imported, { portrait: version })).toEqual({ width: 648, height: 640 });
  expect(canvasNodeRenderedSize(imported, {})).toEqual({ width: 760, height: 480 });
  const custom = { width: 830, height: 560 };
  expect(canvasNodeRenderedSize({ ...imported, size: custom }, { portrait: version })).toEqual(custom);
  expect(layerStackSizeForCanvasVersion({ ...version, width: 1600, height: 900 })).toEqual({
    width: 768,
    height: 400,
  });
});

it('follows an upstream image only while a layer stack is an idle draft', () => {
  const source = {
    id: 'source', title: '源图', type: 'image', position: { x: 0, y: 0 }, z_index: 0,
    data: {
      current_version_id: 'source-new', generation_draft: null, active_run_id: null,
      display: { fit: 'contain', free_resize: false },
    },
  } satisfies CanvasNode;
  const stack = {
    id: 'stack', title: '拆分图层', type: 'layer_stack', position: { x: 400, y: 0 }, z_index: 0,
    size: { width: 760, height: 480 },
    data: {
      source_version_id: 'source-old', alias: 'tokendance', model: 'seedream-5.0-pro', prompt: '',
      resolution: 'auto', base_version_id: null, base_visible: true, layers: [], active_run_id: null,
      error: null,
    },
  } satisfies CanvasNode;
  const version = {
    version_id: 'source-new', kind: 'image', path: 'uploads/new.png', mime_type: 'image/png',
    bytes: 42, width: 900, height: 1600, duration_ms: null, created_at: '2026-09-03T00:00:00Z',
    sha256: 'b'.repeat(64), origin: { kind: 'upload', upload_id: 'upload-new' },
  } as const;
  const current = documentWithNodes([source, stack], [
    { id: 'source-stack', role: 'input', source_node_id: source.id, target_node_id: stack.id },
  ] as CanvasDocument['connections']);
  current.content_versions[version.version_id] = version;

  const synced = syncDraftLayerStackSources(current);
  expect(synced.nodes.find(node => node.id === stack.id)).toMatchObject({
    size: { width: 648, height: 640 },
    data: { source_version_id: 'source-new' },
  });

  const running = {
    ...current,
    nodes: current.nodes.map(node => node.id === stack.id && node.type === 'layer_stack'
      ? { ...node, data: { ...node.data, active_run_id: 'run-one' } }
      : node),
  };
  const completed = {
    ...current,
    nodes: current.nodes.map(node => node.id === stack.id && node.type === 'layer_stack'
      ? { ...node, data: { ...node.data, base_version_id: 'base' } }
      : node),
  };
  expect(syncDraftLayerStackSources(running)).toBe(running);
  expect(syncDraftLayerStackSources(completed)).toBe(completed);
});

test('canvasDeletionBlockedMessage 只拦 job 仍在跑的节点，生成完成后 active_run_id 残留不拦', () => {
  const base = placementNode('image-a', 0, 0);
  const node = { ...base, data: { ...base.data, active_run_id: 'run-a' } } as CanvasNode;
  const ids = new Set([node.id]);
  const jobFor = (status: Job['status']) => new Map([['run-a', { status } as Job]]);

  expect(canvasDeletionBlockedMessage([node], ids, jobFor('done'))).toBeNull();
  expect(canvasDeletionBlockedMessage([node], ids, jobFor('failed'))).toBeNull();
  expect(canvasDeletionBlockedMessage([node], ids, new Map())).toBeNull();
  expect(canvasDeletionBlockedMessage([node], ids, jobFor('pending'))).toContain('正在生成');
  expect(canvasDeletionBlockedMessage([node], ids, jobFor('pending_confirm'))).toContain('正在生成');
});

test('canvasMediaOperationPlaceholder 镜像服务端落点：源节点右侧 96px、垂直居中、尺寸同源节点', () => {
  const source = placementNode('image-a', 100, 200);
  const sourceSize = { width: 320, height: 425 };
  const matting = canvasMediaOperationPlaceholder(source, sourceSize, { kind: 'remove_background' });
  expect(matting).toEqual({
    id: 'placeholder-remove_background',
    sourceNodeId: 'image-a',
    position: { x: 516, y: 200 },
    size: sourceSize,
    label: '抠图中…',
  });

});

function placementNode(id: string, x: number, y: number): CanvasNode {
  return {
    id,
    title: id,
    type: 'image',
    position: { x, y },
    size: { width: 320, height: 176 },
    z_index: 0,
    data: {
      current_version_id: null,
      generation_draft: null,
      active_run_id: null,
      display: { fit: 'contain', free_resize: false },
    },
  };
}

it.each(splitCases)('predicts the server’s exact row-major split geometry: $name', fixture => {
  const [width, height] = fixture.pixels;
  const source = { ...placementNode('source', 32.25, 43.5), size: { width: fixture.sourceSize[0], height: fixture.sourceSize[1] } };
  const nodes = [source, ...fixture.blockers.map(([x, y, w, h], i) => ({
    ...placementNode(`blocker-${i}`, x, y), size: { width: w, height: h },
  }))];
  const pieces = predictSplitGridPlaceholders(source, sizeLockedToCanvasVersion(source.size, { width, height }),
    { width, height }, { kind: 'split', horizontal_lines: fixture.horizontal, vertical_lines: fixture.vertical }, nodes, 'test.png');
  expect(pieces.map(p => [p.position.x, p.position.y, p.size.width, p.size.height,
    Math.round(p.preview!.width * width), Math.round(p.preview!.height * height)])).toEqual(fixture.pieces);
});

it('keeps the preferred position when it is free', () => {
  expect(placeCanvasNodeWithoutOverlap(
    { x: 120, y: 80 },
    [placementNode('far', 900, 600)],
    { width: 320, height: 176 },
  )).toEqual({ x: 120, y: 80 });
});

it('moves a colliding node to the nearest ranked free position', () => {
  expect(placeCanvasNodeWithoutOverlap(
    { x: 0, y: 0 },
    [placementNode('occupied', 0, 0)],
    { width: 320, height: 176 },
  )).toEqual({ x: 368, y: 0 });
});

it('falls outside a full viewport instead of overlapping an existing node', () => {
  expect(placeCanvasNodeWithoutOverlap(
    { x: 0, y: 0 },
    [placementNode('occupied', 0, 0)],
    { width: 320, height: 176 },
    { left: 0, top: 0, right: 320, bottom: 176 },
  )).toEqual({ x: 368, y: 0 });
});

it('places successive nodes in distinct nearby slots', () => {
  const nodes = [placementNode('first', 0, 0), placementNode('second', 368, 0)];
  const third = placeCanvasNodeWithoutOverlap(
    { x: 0, y: 0 },
    nodes,
    { width: 320, height: 176 },
  );
  nodes.push(placementNode('third', third.x, third.y));
  const fourth = placeCanvasNodeWithoutOverlap(
    { x: 0, y: 0 },
    nodes,
    { width: 320, height: 176 },
  );

  expect(third).toEqual({ x: 0, y: 224 });
  expect(fourth).toEqual({ x: -368, y: 0 });
});

function job(id: string, status: Job['status']): Job {
  return {
    job_id: id,
    character_id: null,
    namespace: 'canvas',
    kind: 'image',
    status,
    prompt: '',
    model: 'gpt-image-2',
    alias: 'main',
    params: {},
    seed: null,
    output_paths: [],
    submitted_at: '2026-08-27T00:00:00Z',
    error: null,
  } as unknown as Job;
}

it('keeps a locally submitted job that the in-flight poll response predates', () => {
  // 轮询以前整体赋值。请求发出到响应落地之间还夹着一次 getCanvasDocument，窗口足够跨过一次提交：
  // 刚提交的 pending job 被抹掉 → hasRunningJobs 为假 → 轮询 effect 自己卸载 → 界面永远停在旧状态。
  const local = [job('old', 'done'), job('fresh', 'pending')];
  const remote = [job('old', 'done')];

  expect(acceptCanvasJobs(local, remote).map(item => item.job_id)).toEqual(['old', 'fresh']);
  // 服务端返回的同一条永远赢：状态推进不能被本地旧值盖回去。
  expect(acceptCanvasJobs([job('old', 'pending')], [job('old', 'done')])[0].status).toBe('done');
});

function documentWithNodes(nodes: CanvasNode[], connections: CanvasDocument['connections']): CanvasDocument {
  return {
    schema_version: 2,
    project_id: 'canvas-one',
    revision: 1,
    viewport: { x: 0, y: 0, zoom: 1 },
    settings: { background: 'none', show_image_info: true, show_minimap: true },
    nodes,
    connections,
    content_versions: {
      'version-filled': {
        version_id: 'version-filled',
        kind: 'text',
        text: '已有内容',
        sha256: 'b'.repeat(64),
        created_at: '2026-08-27T00:00:00Z',
      },
    },
    updated_at: '2026-08-27T00:00:00Z',
  } as unknown as CanvasDocument;
}

function textNode(id: string, title: string, versionId: string | null): CanvasNode {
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

it('lists connected-but-empty inputs per target so the button can name them before the 422', () => {
  const current = documentWithNodes(
    [
      textNode('filled', '已完成的分镜', 'version-filled'),
      textNode('empty', '待生成的分镜', null),
      textNode('target', '合成', null),
    ],
    [
      { id: 'c1', role: 'input', source_node_id: 'filled', target_node_id: 'target' },
      { id: 'c2', role: 'input', source_node_id: 'empty', target_node_id: 'target' },
      // 带 slot 的连线由 missingVideoFrame 单独把关，服务端在非首尾帧模式下会整体丢掉它们。
      { id: 'c3', role: 'input', source_node_id: 'empty', target_node_id: 'target', slot: 'first_frame' },
    ] as CanvasDocument['connections'],
  );

  expect(canvasPendingInputNodes(current).get('target')).toEqual([
    { nodeId: 'empty', title: '待生成的分镜' },
  ]);
  expect(canvasPendingInputNodes(null).size).toBe(0);
});

// —— 分组成员关系按空间包含决定（飙哥 2026-09-17）——
function groupDoc(
  groupFrame: { x: number; y: number; width: number; height: number },
  members: string[],
  placements: Record<string, { x: number; y: number }>,
): CanvasDocument {
  const nodes: CanvasNode[] = Object.entries(placements).map(([id, position]) => ({
    id, title: id, type: 'text', position, size: { width: 100, height: 100 }, z_index: 0,
    data: { current_version_id: null, generation_draft: null, active_run_id: null, display: { scale: 'sm' } },
  } as CanvasNode));
  nodes.push({
    id: 'group', title: '执行分组', type: 'group',
    position: { x: groupFrame.x, y: groupFrame.y },
    size: { width: groupFrame.width, height: groupFrame.height },
    z_index: 0, data: { member_node_ids: members },
  } as CanvasNode);
  return {
    schema_version: 2, project_id: 'canvas-group', revision: 1,
    viewport: { x: 0, y: 0, zoom: 1 },
    settings: { background: 'dots', show_image_info: true, show_minimap: false },
    updated_at: '2026-09-17T00:00:00Z',
    nodes, connections: [], content_versions: {},
  };
}

const frame = { x: 0, y: 0, width: 400, height: 400 };

function members(document: CanvasDocument): string[] {
  const group = document.nodes.find(node => node.type === 'group');
  return group?.type === 'group' ? group.data.member_node_ids : [];
}

it('把节点拖进框里就入组，拖出去就移出', () => {
  const before = groupDoc(frame, ['inside'], { inside: { x: 10, y: 10 }, outside: { x: 900, y: 10 } });
  const moved = groupDoc(frame, ['inside'], { inside: { x: 10, y: 10 }, outside: { x: 200, y: 10 } });
  expect(members(normalizeCanvasGroups(moved, before))).toEqual(['inside', 'outside']);

  const left = groupDoc(frame, ['inside'], { inside: { x: 900, y: 10 }, outside: { x: 900, y: 200 } });
  expect(members(normalizeCanvasGroups(left, before))).toEqual([]);
});

it('拖动分组本身不会把路过的节点吞进来', () => {
  const before = groupDoc({ ...frame, x: 0 }, [], { bystander: { x: 500, y: 10 } });
  // 只有分组自己动了，旁观者一动没动 —— 即使现在它完整落在框里也不入组。
  const swept = groupDoc({ ...frame, x: 450 }, [], { bystander: { x: 500, y: 10 } });
  expect(members(normalizeCanvasGroups(swept, before))).toEqual([]);
});

it('把框改小、成员被挤到框外时照样移出', () => {
  const before = groupDoc(frame, ['far'], { far: { x: 250, y: 250 } });
  const shrunk = groupDoc({ ...frame, width: 200, height: 200 }, ['far'], { far: { x: 250, y: 250 } });
  expect(members(normalizeCanvasGroups(shrunk, before))).toEqual([]);
});

it('成员顺序按画布阅读顺序：先上下行，行内从左到右', () => {
  const before = groupDoc(frame, ['a', 'b', 'c'], {
    a: { x: 200, y: 0 }, b: { x: 0, y: 0 }, c: { x: 0, y: 200 },
  });
  expect(members(normalizeCanvasGroups(before, before))).toEqual(['b', 'a', 'c']);
});

test('「自动」：新节点默认选它，草稿存 alias=null 和路由 id；偏好照样记住', async () => {
  const { createCanvasGenerationDraft, canvasGenerationDefaultFromDraft, canvasGenerationModelSupportsMode } = await import('./canvasEditorModel');
  const { withAutoProvider } = await import('@/lib/modelRoutes');
  const key = (alias: string, provider: string, baseUrl: string | null, id: string) => ({
    alias, provider, base_url: baseUrl, access_key: '', secret_key: null, capabilities: [], notes: '',
    created_at: '', models: [{ id, name: id, modality: 'image' as const }],
  });
  const keys = [
    key('Tuzi', 'custom', 'https://api.tu-zi.com/v1', 'gpt-image-2'),
    key('OpenRouter', 'openrouter', null, 'openai/gpt-image-2'),
  ];
  const member = (item: typeof keys[number]) => ({
    alias: item.alias, provider: item.provider, base_url: item.base_url,
    model_id: item.models[0].id, name: item.models[0].name, protocol: null,
  });
  const providers = withAutoProvider(keys, [
    { id: 'gpt-image-2', name: 'gpt-image-2', modality: 'image', mode: 'order', candidate_alias: 'Tuzi', members: keys.map(member) },
  ]);

  const draft = createCanvasGenerationDraft(providers, 'image');
  expect(draft.alias).toBeNull();
  expect(draft.model).toBe('gpt-image-2');
  expect(canvasGenerationDefaultFromDraft(draft, { selection: null, params: {} })?.selection)
    .toEqual({ alias: null, model: 'gpt-image-2' });
  expect(createCanvasGenerationDraft(providers, 'image', {
    preference: { selection: { alias: 'OpenRouter', model: 'openai/gpt-image-2' }, params: {} },
  }).alias).toBe('OpenRouter');

  // 组里有一个成员不能跑画布图片生成，整组都不出现在「自动」里。
  const unroutable = withAutoProvider([...keys, key('NB', 'nano_banana', null, 'gpt-image-2')], [{ id: 'gpt-image-2', name: 'gpt-image-2', modality: 'image', mode: 'order', candidate_alias: 'Tuzi', members: [
    member(keys[0]), { ...member(keys[0]), alias: 'NB', provider: 'nano_banana' },
  ] }]);
  expect(canvasGenerationModelSupportsMode(unroutable[0], unroutable[0].models[0], 'image')).toBe(false);
});

test('hideable content covers edit, plugin and compare nodes', () => {
  const base = { position: { x: 0, y: 0 }, z_index: 0 };
  const image = { ...base, id: 'image', title: '图', type: 'image',
    data: { current_version_id: null, generation_draft: null, active_run_id: null, display: { fit: 'contain', free_resize: false } } } as CanvasNode;
  const compare = { ...base, id: 'compare', title: '对比', type: 'compare', data: {} } as CanvasNode;
  const edit = { ...base, id: 'edit', title: '扩图', type: 'image_edit', data: {} } as unknown as CanvasNode;
  const plugin = { ...base, id: 'plugin', title: '插件', type: 'plugin', data: {} } as unknown as CanvasNode;
  expect(canvasNodeHasHideableContent(edit, undefined)).toBe(true);
  expect(canvasNodeHasHideableContent(plugin, undefined)).toBe(true);
  expect(canvasNodeHasHideableContent(compare, undefined)).toBe(false);
  expect(canvasNodeHasHideableContent(compare, undefined, true)).toBe(true);
  expect(canvasNodeHasHideableContent(image, undefined)).toBe(false);
  const empty = documentWithNodes([image, compare], []);
  expect(canvasCompareHasInput(empty, 'compare')).toBe(false);
  const linked = documentWithNodes([image, compare],
    [{ id: 'c', role: 'input', source_node_id: 'image', target_node_id: 'compare' }]);
  expect(canvasCompareHasInput(linked, 'compare')).toBe(true);
});

test('connected inputs let an empty prompt through; without them the prompt is required', () => {
  const base = { mode: 'text' as const, modelChoiceCount: 1, keyCount: 1, alias: 'chat', modelSelected: true, prompt: ' ' };
  expect(canvasGenerateBlock({ ...base, connectedInputCount: 1 })).toBeNull();
  expect(canvasGenerateBlock({ ...base, mode: 'image', connectedInputCount: 2 })).toBeNull();
  expect(canvasGenerateBlock({ ...base, connectedInputCount: 0 })?.kind).toBe('no_prompt');
  expect(canvasGenerateBlock(base)?.kind).toBe('no_prompt');
  // 模型没选好时仍先报模型问题，连线不能绕过它。
  expect(canvasGenerateBlock({ ...base, modelSelected: false, connectedInputCount: 1 })?.kind).toBe('no_model_selected');
});
