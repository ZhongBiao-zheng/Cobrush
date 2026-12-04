import { describe, expect, it } from 'vitest';
import framesLock from '../../../plugins/frames/package/manifest.lock.json';
import { getPluginsSnapshot, setPluginsSnapshot } from '@/plugin-host/registry';
import type { PluginPackageLock } from '@/schema/plugins';

import type { CanvasDocument, CanvasNode } from '@/schema/canvas';

import {
  canvasConnectionCreationCapabilities,
  canvasUpstreamNodeTypesForTarget,
  placeCanvasConnectedNode,
  isCanvasHandleTap,
  canCreateCanvasInputConnection,
  canvasNodeAcceptsInput,
  canvasNodeHasCurrentContent,
  canvasNodeProvidesOutput,
  canvasNodeProvidesContent,
  canvasPendingInputNodes,
  closestCanvasConnectionEndpoint,
  expandCanvasInputSource,
} from './canvasEditorModel';

const contentData = {
  current_version_id: null,
  generation_draft: null,
  active_run_id: null,
};

function node(
  id: string,
  type: 'text' | 'image' | 'video' | 'audio' | 'group' | 'plugin',
  currentVersionId: string | null = null,
): CanvasNode {
  const common = { id, title: id, position: { x: 0, y: 0 }, z_index: 0 };
  const nodeContentData = { ...contentData, current_version_id: currentVersionId };
  if (type === 'text') {
    return { ...common, type, data: { ...nodeContentData, display: { scale: 'sm' } } };
  }
  if (type === 'image' || type === 'video') {
    return { ...common, type, data: { ...nodeContentData, display: { fit: 'contain', free_resize: false } } };
  }
  if (type === 'audio') return { ...common, type, data: nodeContentData };
  if (type === 'group') return { ...common, type, data: { member_node_ids: [] } };
  return {
    ...common,
    type,
    data: {
      plugin_id: 'plugin',
      node_type: 'node',
      plugin_version: '1.0.0',
      data_schema_version: 1,
      payload: {},
      generation_draft: null,
    },
  };
}

function document(nodes: CanvasNode[]): CanvasDocument {
  return {
    schema_version: 2,
    project_id: 'canvas-policy-test',
    revision: 0,
    viewport: { x: 0, y: 0, zoom: 1 },
    settings: { background: 'none', show_image_info: true, show_minimap: true },
    nodes,
    connections: [],
    content_versions: {},
    updated_at: '2026-08-25T00:00:00Z',
  };
}

describe('canvas connection policy', () => {
  it('does not treat a material association as an existing generation input', () => {
    const current = document([node('source', 'image'), node('target', 'image')]);
    current.connections = [{ id: 'material', role: 'material', source_node_id: 'source', target_node_id: 'target' }];
    expect(canCreateCanvasInputConnection(current, { source: 'source', target: 'target' })).toBe(true);
  });
  it('shares endpoint capabilities between rendering and validation', () => {
    expect(canvasNodeProvidesContent(node('text', 'text'))).toBe(true);
    expect(canvasNodeAcceptsInput(node('group', 'group'))).toBe(false);
    // 分组只出不进：它能当素材包连给生成节点，但永远不接收内容。
    expect(canvasNodeProvidesOutput(node('group', 'group'))).toBe(true);
    expect(canvasNodeAcceptsInput(node('plugin', 'plugin'))).toBe(false);
    expect(canvasNodeHasCurrentContent(node('empty', 'text'), {})).toBe(false);
    expect(canvasNodeHasCurrentContent(node('missing', 'text', 'version-missing'), {})).toBe(false);
    // 四类内容节点都无条件算内容源：先连线、后逐个生成是正常画布工作流。空输入不是在这里拦，
    // 而是由 canvasPendingInputNodes 在生成按钮上指名拦住。
    expect(canvasNodeProvidesOutput(node('empty-image', 'image'))).toBe(true);
    expect(canvasNodeProvidesOutput(node('empty-video', 'video'))).toBe(true);
    expect(canvasNodeProvidesOutput(node('empty-text', 'text'))).toBe(true);
    expect(canvasNodeProvidesOutput(node('empty-audio', 'audio'))).toBe(true);
  });

  it('allows directional cycles while rejecting self, duplicate, and invalid endpoints', () => {
    const current = document([
      node('source', 'text', 'version-source'),
      node('target', 'text', 'version-target'),
      node('empty', 'text'),
      node('empty-image', 'image'),
      node('empty-video', 'video'),
      node('group', 'group'),
      node('plugin', 'plugin'),
    ]);
    current.content_versions = {
      'version-source': {
        version_id: 'version-source',
        kind: 'text',
        text: 'source',
        created_at: '2026-08-25T00:00:00Z',
        sha256: '0'.repeat(64),
        origin: { kind: 'user_edit' },
      },
      'version-target': {
        version_id: 'version-target',
        kind: 'text',
        text: 'target',
        created_at: '2026-08-25T00:00:00Z',
        sha256: '1'.repeat(64),
        origin: { kind: 'user_edit' },
      },
    };
    expect(canCreateCanvasInputConnection(current, { source: 'source', target: 'target' })).toBe(true);
    expect(canCreateCanvasInputConnection(current, { source: 'target', target: 'source' })).toBe(true);
    expect(canCreateCanvasInputConnection(current, { source: 'source', target: 'source' })).toBe(false);
    expect(canCreateCanvasInputConnection(current, { source: 'empty', target: 'target' })).toBe(true);
    expect(canCreateCanvasInputConnection(current, { source: 'empty-image', target: 'target' })).toBe(true);
    expect(canCreateCanvasInputConnection(current, { source: 'empty-video', target: 'target' })).toBe(true);
    expect(canCreateCanvasInputConnection(current, { source: 'source', target: 'group' })).toBe(false);
    expect(canCreateCanvasInputConnection(current, { source: 'group', target: 'target' })).toBe(true);
    expect(canCreateCanvasInputConnection(current, { source: 'source', target: 'plugin' })).toBe(false);

    current.connections.push({
      id: 'connection-1',
      role: 'input',
      source_node_id: 'source',
      target_node_id: 'target',
    });
    expect(canCreateCanvasInputConnection(current, { source: 'source', target: 'target' })).toBe(false);
  });

  it('snaps only beside a node handle and leaves vertical blank canvas untouched', () => {
    const nodes = [{ id: 'node', left: 100, right: 300, top: 100, bottom: 220 }];

    expect(closestCanvasConnectionEndpoint({ x: 80, y: 160 }, nodes, 'left')).toBe('node');
    expect(closestCanvasConnectionEndpoint({ x: 320, y: 160 }, nodes, 'right')).toBe('node');
    expect(closestCanvasConnectionEndpoint({ x: 320, y: 160 }, nodes, 'left')).toBeNull();
    expect(closestCanvasConnectionEndpoint({ x: 80, y: 160 }, nodes, 'right')).toBeNull();
    expect(closestCanvasConnectionEndpoint({ x: 200, y: 80 }, nodes, 'left')).toBeNull();
    expect(closestCanvasConnectionEndpoint({ x: 200, y: 240 }, nodes, 'right')).toBeNull();
    expect(closestCanvasConnectionEndpoint({ x: 60, y: 160 }, nodes, 'left')).toBeNull();
  });

  it('filters upstream creation by the actual target modality', () => {
    const doc = document([node('t', 'text'), node('i', 'image'), node('v', 'video'), node('a', 'audio'),
      node('p', 'plugin'), { ...node('c', 'image'), type: 'compare', data: {} }]);
    expect([...canvasUpstreamNodeTypesForTarget(doc, 'i')]).toEqual(['text', 'image']);
    expect([...canvasUpstreamNodeTypesForTarget(doc, 'a')]).toEqual(['text', 'image', 'video', 'audio']);
    for (const id of ['v', 't']) expect([...canvasUpstreamNodeTypesForTarget(doc, id)]).toEqual(['text', 'image', 'video', 'audio']);
    expect([...canvasUpstreamNodeTypesForTarget(doc, 'c')]).toEqual(['image']);
    expect(canvasUpstreamNodeTypesForTarget(doc, 'p').size).toBe(0);
  });

  it('honors an enabled plugin’s input modalities and capacity', () => {
    const snapshot = getPluginsSnapshot();
    const manifest = framesLock as unknown as PluginPackageLock;
    const contribution = manifest.contributes.nodes[0];
    const target = node('target', 'plugin');
    if (target.type !== 'plugin') throw new Error('Expected a plugin fixture');
    target.data.plugin_id = manifest.id;
    target.data.node_type = contribution.type;
    const doc = document([target, node('source', 'video')]);
    try {
      setPluginsSnapshot([{ id: manifest.id, enabled: true, availability: 'ok', manifest, reason: null }]);
      expect([...canvasUpstreamNodeTypesForTarget(doc, target.id)]).toEqual(['video']);
      doc.connections.push({ id: 'edge', role: 'input', source_node_id: 'source', target_node_id: target.id });
      expect(canvasUpstreamNodeTypesForTarget(doc, target.id).size).toBe(0);
    } finally {
      setPluginsSnapshot(snapshot);
    }
  });

  it('uses screen distance for handle taps and preserves unobstructed flow anchors', () => {
    const start = { x: 0, y: 0 };
    expect(isCanvasHandleTap(start, { x: 4, y: 4 })).toBe(true);
    expect(isCanvasHandleTap(start, { x: 0, y: 6 })).toBe(false);
    const size = { width: 100, height: 80 };
    expect(placeCanvasConnectedNode(start, size, false, document([]))).toEqual({ x: 0, y: -40 });
    expect(placeCanvasConnectedNode(start, size, true, document([]))).toEqual({ x: -100, y: -40 });
    const blocked = placeCanvasConnectedNode(start, size, false, document([node('taken', 'image')]));
    expect(blocked.x).toBe(0);
    expect(blocked.y + size.height).toBeLessThanOrEqual(0);
  });

  it('keeps the drop anchor inside a group while avoiding its member cards', () => {
    const group = { ...groupNode('group', ['member']), size: { width: 900, height: 600 } };
    const member = { ...node('member', 'image'), position: { x: 450, y: 260 }, size: { width: 120, height: 100 } };
    const doc = document([group, member]);
    const size = { width: 100, height: 80 };
    expect(placeCanvasConnectedNode({ x: 200, y: 200 }, size, false, doc)).toEqual({ x: 200, y: 160 });
    const blocked = placeCanvasConnectedNode({ x: 450, y: 300 }, size, false, doc);
    expect(blocked.x).toBe(450);
    expect(blocked.y + size.height <= 260 || blocked.y >= 360).toBe(true);
    expect(blocked.y).toBeGreaterThan(0);
    expect(blocked.y + size.height).toBeLessThan(group.size.height);
  });

  it('offers only immediately valid sources when creating backward from a target handle', () => {
    expect(canvasConnectionCreationCapabilities('target')).toEqual({
      allowEmptyNodes: true,
      allowUpload: false,
    });
    expect(canvasConnectionCreationCapabilities('source')).toEqual({
      allowEmptyNodes: true,
      allowUpload: false,
    });
  });
});

function groupNode(id: string, memberIds: string[]): CanvasNode {
  return { id, title: id, position: { x: 0, y: 0 }, z_index: 0, type: 'group', data: { member_node_ids: memberIds } };
}

function textVersion(versionId: string, text: string) {
  return {
    version_id: versionId, kind: 'text' as const, text,
    created_at: '2026-09-17T00:00:00Z', sha256: '3'.repeat(64),
    origin: { kind: 'user_edit' as const },
  };
}

describe('分组作为素材包', () => {
  it('把分组展开成它的内容成员，顺序照 member_node_ids 走', () => {
    const current = document([
      node('text-a', 'text', 'v-a'),
      node('text-b', 'text', 'v-b'),
      node('plugin', 'plugin'),
      groupNode('group', ['text-b', 'text-a', 'plugin']),
    ]);
    // 插件节点不提供内容，展开时丢掉；顺序就是 member_node_ids 的顺序，不重排。
    expect(expandCanvasInputSource(current, 'group')).toEqual(['text-b', 'text-a']);
    expect(expandCanvasInputSource(current, 'text-a')).toEqual(['text-a']);
    expect(expandCanvasInputSource(current, 'missing')).toEqual([]);
  });

  it('组里的空成员会被点名拦在生成按钮上，而不是等提交时整单被拒', () => {
    const current = document([
      node('text-a', 'text', 'v-a'),
      node('empty-text', 'text'),
      node('target', 'image'),
      groupNode('group', ['text-a', 'empty-text']),
    ]);
    current.content_versions = { 'v-a': textVersion('v-a', 'a') };
    current.connections.push({
      id: 'c-group', role: 'input', source_node_id: 'group', target_node_id: 'target',
    });
    const pending = canvasPendingInputNodes(current).get('target') ?? [];
    expect(pending.map(item => item.nodeId)).toEqual(['empty-text']);
  });
});
