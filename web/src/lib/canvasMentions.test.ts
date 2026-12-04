import { describe, expect, it } from 'vitest';

import type {
  CanvasConnection,
  CanvasContentVersion,
  CanvasNode,
} from '@/schema/canvas';
import {
  buildCanvasMaterialReferences,
  buildCanvasMentionReferences,
  canvasMentionToken,
  canvasModeAcceptsNodeType,
  canvasTargetAcceptsSource,
  missingCanvasMentionIds,
} from './canvasMentions';

const now = '2026-08-25T00:00:00Z';
const draft = {
  mode: 'image' as const,
  prompt: '',
  input_policy: 'all_connected' as const,
  model: 'gpt-image-2',
  alias: 'openai',
  params: {},
  updated_at: now,
};

function contentNode(id: string, type: 'text' | 'image' | 'video' | 'audio', versionId: string | null): CanvasNode {
  const base = {
    id,
    title: `${type}-${id}`,
    type,
    position: { x: 0, y: 0 },
    z_index: 0,
    data: { current_version_id: versionId, generation_draft: null, active_run_id: null },
  };
  return type === 'image' || type === 'video'
    ? { ...base, data: { ...base.data, display: { fit: 'contain' as const, free_resize: false } } } as CanvasNode
    : base as CanvasNode;
}

const config: CanvasNode = {
  id: 'config', title: '生成', type: 'image', position: { x: 0, y: 0 }, z_index: 0,
  data: { current_version_id: null, active_run_id: null, display: { fit: 'contain', free_resize: false }, generation_draft: draft },
};

const versions: Record<string, CanvasContentVersion> = {
  'version-image-a': {
    version_id: 'version-image-a', kind: 'image', path: 'uploads/image-a.png', mime_type: 'image/png',
    bytes: 12, created_at: now, sha256: 'a'.repeat(64), origin: { kind: 'upload', upload_id: 'image-a' },
  },
  'version-text': {
    version_id: 'version-text', kind: 'text', text: '雨夜列车文案', created_at: now,
    sha256: 'b'.repeat(64), origin: { kind: 'user_edit' },
  },
  'version-image-b': {
    version_id: 'version-image-b', kind: 'image', path: 'uploads/image-b.png', mime_type: 'image/png',
    bytes: 12, created_at: now, sha256: 'c'.repeat(64), origin: { kind: 'upload', upload_id: 'image-b' },
  },
};

describe('Canvas connected mentions', () => {
  it('uses only direct input material and never traces a material association back to the original', () => {
    const original = contentNode('original', 'image', 'version-image-a');
    const processed = contentNode('processed', 'image', 'version-image-b');
    const connections: CanvasConnection[] = [
      { id: 'material', role: 'material', source_node_id: original.id, target_node_id: processed.id },
      { id: 'input', role: 'input', source_node_id: processed.id, target_node_id: config.id },
    ];
    expect(buildCanvasMentionReferences('canvas-test', processed, [original, processed, config], connections, versions)).toEqual([]);
    expect(buildCanvasMentionReferences('canvas-test', config, [original, processed, config], connections, versions)).toEqual([
      expect.objectContaining({ nodeId: processed.id, versionId: 'version-image-b', label: '图片1' }),
    ]);
  });
  it('把分组展开成成员再编号：连的是包，卡片上要看到包里的图', () => {
    const imageA = contentNode('image-a', 'image', 'version-image-a');
    const imageB = contentNode('image-b', 'image', 'version-image-b');
    const group: CanvasNode = {
      id: 'group', title: '执行分组', type: 'group', position: { x: 0, y: 0 }, z_index: 0,
      data: { member_node_ids: ['image-b', 'image-a'] },
    };
    const nodes = [imageA, imageB, group, config];
    const connections: CanvasConnection[] = [
      { id: 'bundle', role: 'input', source_node_id: 'group', target_node_id: config.id },
    ];

    // 编号顺序照 member_node_ids，与后端 canvas_input_sources 的展开一致：
    // 提示词里的「图片1」必须就是画师在卡片上看到的第一张。
    expect(buildCanvasMentionReferences('canvas-test', config, nodes, connections, versions)).toEqual([
      expect.objectContaining({ nodeId: 'image-b', label: '图片1' }),
      expect.objectContaining({ nodeId: 'image-a', label: '图片2' }),
    ]);
  });

  it('同一张图既直连又在组里时只编一次号', () => {
    const imageA = contentNode('image-a', 'image', 'version-image-a');
    const imageB = contentNode('image-b', 'image', 'version-image-b');
    const group: CanvasNode = {
      id: 'group', title: '执行分组', type: 'group', position: { x: 0, y: 0 }, z_index: 0,
      data: { member_node_ids: ['image-a', 'image-b'] },
    };
    const nodes = [imageA, imageB, group, config];
    const connections: CanvasConnection[] = [
      { id: 'direct', role: 'input', source_node_id: 'image-b', target_node_id: config.id },
      { id: 'bundle', role: 'input', source_node_id: 'group', target_node_id: config.id },
    ];

    expect(buildCanvasMentionReferences('canvas-test', config, nodes, connections, versions)).toEqual([
      expect.objectContaining({ nodeId: 'image-b', label: '图片1' }),
      expect.objectContaining({ nodeId: 'image-a', label: '图片2' }),
    ]);
  });

  it('lists every canvas material with a valid current content version', () => {
    const nodes = [
      contentNode('image-a', 'image', 'version-image-a'),
      contentNode('empty-video', 'video', null),
      contentNode('text-a', 'text', 'version-text'),
      config,
    ];

    expect(buildCanvasMaterialReferences('canvas-test', nodes, versions)).toEqual([
      expect.objectContaining({
        nodeId: 'image-a',
        versionId: 'version-image-a',
        kind: 'image',
        title: 'image-image-a',
      }),
      expect.objectContaining({
        nodeId: 'text-a',
        versionId: 'version-text',
        kind: 'text',
        title: 'text-text-a',
        text: '雨夜列车文案',
      }),
    ]);
  });

  it('labels only incoming content with a valid current version, preserving connection order per kind', () => {
    const nodes = [
      contentNode('image-a', 'image', 'version-image-a'),
      contentNode('empty-video', 'video', null),
      contentNode('text-a', 'text', 'version-text'),
      contentNode('image-b', 'image', 'version-image-b'),
      config,
    ];
    const connections: CanvasConnection[] = [
      { id: 'e1', role: 'input', source_node_id: 'image-a', target_node_id: 'config' },
      { id: 'e2', role: 'input', source_node_id: 'empty-video', target_node_id: 'config' },
      { id: 'e3', role: 'input', source_node_id: 'text-a', target_node_id: 'config' },
      { id: 'e4', role: 'input', source_node_id: 'image-b', target_node_id: 'config' },
    ];

    expect(buildCanvasMentionReferences('canvas-test', config, nodes, connections, versions)).toEqual([
      expect.objectContaining({ nodeId: 'image-a', versionId: 'version-image-a', kind: 'image', label: '图片1' }),
      expect.objectContaining({ nodeId: 'text-a', versionId: 'version-text', kind: 'text', label: '文本1', text: '雨夜列车文案' }),
      expect.objectContaining({ nodeId: 'image-b', versionId: 'version-image-b', kind: 'image', label: '图片2' }),
    ]);
  });

  it('keeps stable node tokens and reports disconnected references', () => {
    const prompt = `${canvasMentionToken('image-a')} 对照 ${canvasMentionToken('missing')} 再看 ${canvasMentionToken('missing')}`;
    expect(prompt).toContain('@[node:image-a]');
    expect(missingCanvasMentionIds(prompt, [{
      nodeId: 'image-a', versionId: 'version-image-a', kind: 'image', label: '图片1', title: '图片 A',
    }])).toEqual(['missing']);
  });

  it('never counts existing output as input and labels explicit references from one', () => {
    const existingImage = contentNode('surface-image', 'image', 'version-image-a');
    if (existingImage.type !== 'image') throw new Error('expected image node');
    existingImage.data.generation_draft = draft;
    const imageSource = contentNode('image-b', 'image', 'version-image-b');
    const imageConnections: CanvasConnection[] = [{
      id: 'image-input', role: 'input', source_node_id: imageSource.id, target_node_id: existingImage.id,
    }];
    expect(buildCanvasMentionReferences(
      'canvas-test', existingImage, [existingImage, imageSource], imageConnections, versions,
    )[0]).toEqual(expect.objectContaining({ nodeId: imageSource.id, label: '图片1' }));

    const existingVideo = contentNode('surface-video', 'video', 'version-video');
    if (existingVideo.type !== 'video') throw new Error('expected video node');
    existingVideo.data.generation_draft = { ...draft, mode: 'video' };
    const videoVersions = {
      ...versions,
      'version-video': {
        version_id: 'version-video', kind: 'video' as const, path: 'uploads/source.mp4',
        mime_type: 'video/mp4', bytes: 12, created_at: now, sha256: 'd'.repeat(64),
        origin: { kind: 'upload' as const, upload_id: 'video' },
      },
    };
    expect(buildCanvasMentionReferences(
      'canvas-test', existingVideo, [existingVideo, imageSource], [{
        id: 'video-input', role: 'input', source_node_id: imageSource.id, target_node_id: existingVideo.id,
      }], videoVersions,
    )).toEqual([
      expect.objectContaining({ nodeId: imageSource.id, label: '图片1' }),
    ]);
  });

  it('音频节点可以连入视频节点（参考与翻配）', () => {
    expect(canvasModeAcceptsNodeType('audio', 'video')).toBe(true);
    const audioSurface = contentNode('surface-audio', 'audio', null);
    if (audioSurface.type !== 'audio') throw new Error('expected audio node');
    audioSurface.data.generation_draft = { ...draft, mode: 'audio', model: 'doubao-seed-audio-1-5' };
    const videoSource = contentNode('source-video', 'video', 'version-video');
    expect(canvasTargetAcceptsSource(audioSurface, videoSource)).toBe(true);
    const videoVersions = {
      ...versions,
      'version-video': {
        version_id: 'version-video', kind: 'video' as const, path: 'uploads/clip.mp4',
        mime_type: 'video/mp4', bytes: 12, created_at: now, sha256: 'e'.repeat(64),
        origin: { kind: 'upload' as const, upload_id: 'clip' },
      },
    };
    expect(buildCanvasMentionReferences(
      'canvas-test', audioSurface, [audioSurface, videoSource], [{
        id: 'video-to-audio', role: 'input', source_node_id: videoSource.id, target_node_id: audioSurface.id,
      }], videoVersions,
    )).toEqual([
      expect.objectContaining({ nodeId: videoSource.id, kind: 'video', label: '视频1' }),
    ]);
  });
});
