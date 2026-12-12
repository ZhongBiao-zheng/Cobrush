import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import type { KeyView } from '@/api/keys';
import type { CanvasAudioNode, CanvasGenerationDraft } from '@/schema/canvas';
import { CanvasGenerationComposer, type CanvasNodeContextValue } from './CanvasEditorViews';

const arkKey: KeyView = {
  alias: 'volc',
  provider: 'volces',
  base_url: 'https://ark.cn-beijing.volces.com/api/v3',
  access_key: 'ak...key',
  secret_key: null,
  capabilities: [],
  models: [
    {
      id: 'doubao-seed-audio-1-5',
      name: 'Seed Audio 1.5',
      modality: 'audio',
      protocol: 'ark-audio',
    },
  ],
  notes: '',
  created_at: '2026-12-01T00:00:00Z',
};

function makeAudioNode(draft: CanvasGenerationDraft): CanvasAudioNode {
  return {
    id: 'audio-1',
    type: 'audio',
    title: '语音 1',
    position: { x: 0, y: 0 },
    z_index: 0,
    data: {
      current_version_id: null,
      active_run_id: null,
      generation_draft: draft,
    },
  };
}

function makeContext(overrides: Partial<CanvasNodeContextValue> = {}): CanvasNodeContextValue {
  return {
    projectId: 'proj-1',
    materialReferences: [],
    connectedMaterialNodeIdsByNodeId: new Map(),
    mentionReferencesByNodeId: new Map(),
    resolveVersion: () => undefined,
    keys: [arkKey],
    generationProviders: [arkKey],
    jobsByRunId: new Map(),
    jobsByResultNodeId: new Map(),
    submittingNodeIds: new Set(),
    mediaReplaceBusyNodeIds: new Set(),
    mediaReplaceError: null,
    canvasUiPreferences: {
      schema_version: 2,
      revision: 1,
      image_toolbar: { tool_ids: [] },
      generation_defaults: {
        text: { selection: null, params: {} },
        image: { selection: null, params: {} },
        video: { selection: null, params: {} },
        audio: { selection: null, params: {} },
        music: { selection: null, params: {} },
      },
      updated_at: null,
    },
    canvasUiPreferencesError: null,
    showImageInfo: false,
    libraryBusy: false,
    generationPanel: {
      dismissedNodeId: null,
      narrowViewport: false,
      dismiss: vi.fn(),
    },
    updateNode: vi.fn(),
    recordHistory: vi.fn(),
    submitRun: vi.fn(async () => ({ status: 'submitted' })),
    cancelRun: vi.fn(async () => undefined),
    reportError: vi.fn(),
    setMaterialConnected: vi.fn(),
    previewContent: vi.fn(),
    ...overrides,
  } as unknown as CanvasNodeContextValue;
}

describe('CanvasGenerationComposer 音频任务', () => {
  it('翻配时空提示词可以提交，占位为「翻配不需要提示词」，单价显示 4¥/分钟', () => {
    const draft: CanvasGenerationDraft = {
      mode: 'audio',
      prompt: '',
      input_policy: 'all_connected',
      alias: 'volc',
      model: 'doubao-seed-audio-1-5',
      params: { audio_task: 'dub', response_format: 'mp3', dub_language: 'en' },
      updated_at: '2026-12-01T00:00:00Z',
    };
    const submitRun = vi.fn(async () => ({ status: 'submitted' }));
    const reportError = vi.fn();
    render(
      <CanvasGenerationComposer
        node={makeAudioNode(draft)}
        draft={draft}
        context={makeContext({ submitRun, reportError })}
      />,
    );

    expect(screen.getByText('翻配不需要提示词')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '生成' })).toHaveAttribute('data-estimate', '4¥/分钟');

    fireEvent.click(screen.getByRole('button', { name: '生成' }));
    expect(reportError).not.toHaveBeenCalled();
    expect(submitRun).toHaveBeenCalledWith('audio-1');
  });

  it('生成任务连入视频时单价显示 6¥/分钟', () => {
    const draft: CanvasGenerationDraft = {
      mode: 'audio',
      prompt: '配一段海浪环境音',
      input_policy: 'all_connected',
      alias: 'volc',
      model: 'doubao-seed-audio-1-5',
      params: { response_format: 'mp3' },
      updated_at: '2026-12-01T00:00:00Z',
    };
    const mentionReferencesByNodeId = new Map([
      [
        'audio-1',
        [
          {
            nodeId: 'video-1',
            versionId: 'ver-vid-1',
            kind: 'video' as const,
            title: '视频 1',
            label: '视频1',
          },
        ],
      ],
    ]);
    render(
      <CanvasGenerationComposer
        node={makeAudioNode(draft)}
        draft={draft}
        context={makeContext({ mentionReferencesByNodeId })}
      />,
    );

    expect(screen.getByRole('button', { name: '生成' })).toHaveAttribute('data-estimate', '6¥/分钟');
  });
});
