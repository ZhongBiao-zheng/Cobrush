import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { hoverHint } from '@/test/hint';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';

import * as canvasApi from '@/api/canvas';
import { notify } from '@/lib/notify';
import type { StudioAgentSession } from '@/schema/canvas';
import { DEFAULT_STUDIO_SESSION_ID } from './studioDraft';
const sessionJobsPath = '/api/studio/agent/sessions/' + DEFAULT_STUDIO_SESSION_ID + '/jobs';

import { AssetPanelProvider, useGlobalAssetPanel } from '@/components/assets/AssetPanelContext';
import { clearStudioDraft, readStudioDraft, updateStudioView, writeStudioDraft, type StudioDraft } from './studioDraft';
import type { CreationAsset, GenerationRecipe } from '@/schema/creationAssets';
import { dispatchTeamAssetAction } from '@/lib/teamAssetActions';

// 保留真实素材面板，记录页面传入的文件夹保存与参考接口。
const assetPanelProps = vi.hoisted(() => ({ current: null as null | Record<string, any> }));
vi.mock('@/components/assets/AssetPanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/assets/AssetPanel')>();
  const { createElement } = await import('react');
  function Recording(props: React.ComponentProps<typeof actual.AssetPanel>) {
    assetPanelProps.current = props;
    return createElement(actual.AssetPanel, props);
  }
  return { ...actual, AssetPanel: Recording };
});
import * as connection from '@/api/connection';
import { createTestEventStream } from '@/test/eventStream';
import { promptVariableToken, resolvePromptVariables } from '@/lib/promptVariables';

/** contentEditable prompt 编辑器没有 .value：落 textContent + input 事件等效键入。 */
function typePrompt(editor: Element, value: string) {
  editor.textContent = value;
  fireEvent.input(editor);
}

beforeEach(() => {
  clearStudioDraft();
  localStorage.clear();
  sessionStorage.clear();
  // 这些用例覆盖手动生成；新用户默认 Agent 另有用例。
  updateStudioView({ inputMode: 'image' });
  const session = { session_id: DEFAULT_STUDIO_SESSION_ID, title: '默认会话', revision: 1, status: 'idle', turns: [], messages: [] } as unknown as StudioAgentSession;
  vi.spyOn(canvasApi, 'listCanvasAgentSessions').mockResolvedValue({ sessions: [session] });
  vi.spyOn(canvasApi, 'getCanvasAgentSession').mockResolvedValue(session);
  (globalThis.URL as any).createObjectURL ??= vi.fn(() => 'blob:test');
  (globalThis.URL as any).revokeObjectURL ??= vi.fn();
  globalThis.fetch = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
    if (String(url).endsWith('/models')) return Promise.resolve({ ok: true, json: async () => ({ models: [], errors: [] }) } as any);
    if (url === '/api/studio/jobs') {
      const body = JSON.parse(String(init?.body));
      return Promise.resolve({ ok: true, json: async () => ({
        ...body, namespace: 'studio', status: 'pending', job_id: 'job-test-submit', submitted_at: new Date().toISOString(), output_paths: [],
      }) } as any);
    }
    if (url === '/api/keys') {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          default_alias: 'volc',
          keys: [
            {
              alias: 'volc',
              provider: 'seedream',
              access_key: 'ark...key',
              secret_key: null,
              capabilities: ['portrait'],
              models: [
                { name: '图片 5.0 Lite', id: 'doubao-seedream-5-0-260128' },
                { name: '图片 4.7', id: 'doubao-seedream-4-5-251128' },
              ],
              notes: '',
              created_at: '2026-05-25T00:00:00Z',
              is_default: true,
            },
            {
              alias: 'oa',
              provider: 'openai',
              access_key: 'sk...key',
              secret_key: null,
              capabilities: ['portrait'],
              models: [{ name: 'GPT Image 2', id: 'gpt-image-2' }],
              notes: '',
              created_at: '2026-05-25T00:00:00Z',
              is_default: false,
            },
          ],
        }),
      } as any);
    }
    if (url === sessionJobsPath) {
      return Promise.resolve({
        ok: true,
        json: async () => ({ jobs: [] }),
      } as any);
    }
    return Promise.resolve({ ok: true, json: async () => ({}) } as any);
  }) as any;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

import { Studio } from './Studio';

function TopBarAssetToggle() {
  const panel = useGlobalAssetPanel();
  if (!panel) return null;
  return (
    <button
      type="button"
      aria-label="打开创作资产"
      aria-expanded={panel.open}
      onClick={panel.toggle}
    >
      资产库
    </button>
  );
}

function renderStudio() {
  const { hook } = memoryLocation({ path: '/studio', static: true });
  return render(
    <AssetPanelProvider>
      <TopBarAssetToggle />
      <Router hook={hook}>
        <Studio />
      </Router>
    </AssetPanelProvider>,
  );
}

describe('Studio 变量冻结边界', () => {
  it.each([false, true])('普通正文和模板分开提交，compact=%s', async (compact) => {
    const { hook } = memoryLocation({ path: compact ? '/' : '/studio', static: true });
    render(<Router hook={hook}><Studio compact={compact} /></Router>);
    await screen.findByRole('button', { name: '选择比例和分辨率' });
    const template = `绘制${promptVariableToken({ name: '内容', example: '', value: '城堡' })}`;
    typePrompt(screen.getByLabelText('图片提示词'), template);
    await waitFor(() => expect(screen.getByLabelText('生成')).not.toBeDisabled());
    fireEvent.click(screen.getByLabelText('生成'));
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/api/studio/jobs')).toBe(true));
    const payload = JSON.parse(String(fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs')![1].body));
    expect(payload.prompt).toBe('绘制城堡');
    expect(payload.prompt_template).toBe(template);
    expect(resolvePromptVariables(payload.prompt_template)).toBe(payload.prompt);
    if (!compact) expect(await screen.findByText('绘制城堡')).toBeInTheDocument();
  });

  it('历史 Job 的 token 字面量保持原文显示和重试，不作为新模板提交', async () => {
    const fetchMock = mockCompletedBatchAndKeys();
    const originalFetch = fetchMock.getMockImplementation()!;
    const literal = `保留${promptVariableToken({ name: '字面量', example: '', value: '不可展开' })}`;
    fetchMock.mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
      const response = await originalFetch(url, init);
      if (url !== sessionJobsPath) return response;
      const { jobs } = await response.json();
      jobs[0].prompt = literal;
      return { ...response, json: async () => ({ jobs }) };
    });
    renderStudio();
    expect(await screen.findByText(literal)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '再次生成' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/api/studio/jobs')).toBe(true));
    const payload = JSON.parse(String(fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs')![1]!.body));
    expect(payload.prompt).toBe(literal);
    expect(payload).not.toHaveProperty('prompt_template');
  });
});

function mockCompletedBatchAndKeys(input?: { prompt: string; images: string[] }) {
  const fetchMock = vi.fn((url: RequestInfo | URL, _init?: RequestInit) => {
    if (url === '/api/keys') {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          default_alias: 'volc',
          keys: [{
            alias: 'volc',
            provider: 'seedream',
            access_key: 'ark...key',
            secret_key: null,
            capabilities: ['portrait'],
            models: [{ name: '图片 4.7', id: 'doubao-seedream-4-5-251128' }],
            notes: '',
            created_at: '2026-05-25T00:00:00Z',
            is_default: true,
          }],
        }),
      } as any);
    }
    if (url === sessionJobsPath) {
      return Promise.resolve({
        ok: true,
        json: async () => ({ jobs: [{
          job_id: 'job-studio-1',
          character_id: 'volc',
          prompt: input?.prompt ?? '一个身披白床单的幽灵般的身影在上海某城市公园的儿童游乐场玩耍，她戴着太阳镜，没有眼。背景是万圣节夜森。',
          submitted_at: '2026-05-27T01:00:00Z',
          model: 'doubao-seedream-4-5-251128',
          params: {
            ratio: '4:3',
            resolution: '2K',
            size: '2304x1728',
            n: 2,
            estimated_cost_cny: 0.5,
            actual_cost_cny: 0.63,
            creation_asset_source_title: '雨夜电影感',
            reference_images: input?.images ?? ['/tmp/ref.png'],
          },
          output_paths: ['/tmp/studio/job-studio-1/v1.png', '/tmp/studio/job-studio-1/v2.png'],
          status: 'done',
          error: null,
          kind: 'image',
          namespace: 'studio',
          alias: 'volc',
          provider: 'seedream',
        }] }),
      } as any);
    }
    if (String(url).startsWith('/api/studio/jobs/job-studio-1')) {
      return Promise.resolve({ ok: true, json: async () => ({ trash_id: 'trash-20261125000000-0000abcd' }) } as any);
    }
    if (String(url).startsWith('/api/raw')) {
      return Promise.resolve({
        ok: true,
        blob: async () => new Blob(['reference'], { type: 'image/png' }),
      } as any);
    }
    if (url === '/api/studio/jobs') {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          job_id: 'job-studio-2',
          status: 'pending',
          submitted_at: '2026-05-27T02:00:00Z',
        }),
      } as any);
    }
    if (url === '/api/jobs/job-studio-2') {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          job_id: 'job-studio-2',
          status: 'failed',
          submitted_at: '2026-05-27T02:00:00Z',
          output_paths: [],
          error: 'test stop',
        }),
      } as any);
    }
    return Promise.resolve({ ok: true, json: async () => ({}) } as any);
  });
  globalThis.fetch = fetchMock as any;
  return fetchMock;
}

function renderStudioWithCompletedBatch() {
  mockCompletedBatchAndKeys();
  return renderStudio();
}

describe('Studio', () => {
  it('renders prompt input on studio page', () => {
    renderStudio();
    expect(screen.getByLabelText('图片提示词')).toBeInTheDocument();
  });

  it('uses the responsive prompt shell on the studio page', () => {
    renderStudio();

    const shell = screen.getByTestId('studio-prompt-shell');
    expect(shell).toHaveAttribute('data-state', 'expanded');
    expect(shell).toHaveClass('h-auto', 'px-4', 'py-2');
  });

  it('素材库的音频不进入图片参考，图片能接着加入', async () => {
    renderStudio();
    await screen.findByText('Volcengine Ark');
    fireEvent.click(screen.getByLabelText('打开创作资产'));
    await waitFor(() => expect(assetPanelProps.current).not.toBeNull());
    const audio = vi.fn();
    const image = vi.fn(async () => new File(['png'], 'castle.png', { type: 'image/png' }));
    await act(async () => { await assetPanelProps.current!.onHistoryReference([{ kind: 'audio', read: audio }, { kind: 'image', read: image }]); });
    expect(audio).not.toHaveBeenCalled();
    expect(image).toHaveBeenCalledOnce();
    expect(await screen.findByText('只加入了 1 项')).toBeInTheDocument();
  });

  it('资产入口已移出输入壳，由全局顶栏触发打开侧边栏', () => {
    renderStudio();

    const trigger = screen.getByLabelText('打开创作资产');
    expect(screen.getByTestId('studio-prompt-shell')).not.toContainElement(trigger);
    expect(screen.getByLabelText('生成')).toHaveClass('size-10');
  });

  it('shows no example prompt chips when no rounds', () => {
    renderStudio();
    expect(screen.queryByText(/试试/)).not.toBeInTheDocument();
    expect(screen.queryByText(/soft cotton low-angle/)).not.toBeInTheDocument();
  });

  it('disables submit when prompt empty', () => {
    renderStudio();
    const submit = screen.getByLabelText('生成');
    expect(submit).toBeDisabled();
  });

  it('Cmd+Enter submits the prompt', async () => {
    renderStudio();
    await screen.findByText('Volcengine Ark');
    const textarea = screen.getByLabelText('图片提示词');
    typePrompt(textarea, 'test prompt');
    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });
    await waitFor(() => {
      expect(globalThis.fetch as unknown as ReturnType<typeof vi.fn>).toHaveBeenCalledWith(
        '/api/studio/jobs',
        expect.objectContaining({ method: 'POST' }),
      );
    });
  });

  it('submits selected provider alias, model, ratio, and resolution options', async () => {
    const fetchMock = vi.fn((url: RequestInfo | URL, _init?: RequestInit) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'volc',
            keys: [
              {
                alias: 'volc',
                provider: 'seedream',
                access_key: 'ark...key',
                secret_key: null,
                capabilities: ['portrait'],
                models: [
                  { name: '图片 5.0 Lite', id: 'doubao-seedream-5-0-260128' },
                  { name: '图片 4.7', id: 'doubao-seedream-4-5-251128' },
                ],
                notes: '',
                created_at: '2026-05-25T00:00:00Z',
                is_default: true,
              },
              {
                alias: 'oa',
                provider: 'openai',
                access_key: 'sk...key',
                secret_key: null,
                capabilities: ['portrait'],
                models: [{ name: 'GPT Image 2', id: 'gpt-image-2' }],
                notes: '',
                created_at: '2026-05-25T00:00:00Z',
                is_default: false,
              },
            ],
          }),
        } as any);
      }
      if (url === sessionJobsPath) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ jobs: [] }),
        } as any);
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ job_id: 'j1', status: 'pending', submitted_at: '2026-05-25T00:00:00Z' }),
      } as any);
    });
    globalThis.fetch = fetchMock as any;

    renderStudio();

    // 默认即 seedream(volc)——standard 族，保留比例 + 2K/4K 分辨率控件。
    await screen.findByRole('button', { name: /选择比例和分辨率/ });
    fireEvent.click(screen.getByRole('button', { name: /选择比例和分辨率/ }));
    fireEvent.click(screen.getByRole('radio', { name: '16:9' }));
    fireEvent.click(screen.getByRole('radio', { name: /^4K$/ }));
    fireEvent.click(screen.getByRole('button', { name: /选择出图数量/ }));
    fireEvent.click(screen.getByRole('radio', { name: '3' }));

    const textarea = screen.getByLabelText('图片提示词');
    typePrompt(textarea, '广西南宁城市海报');
    fireEvent.click(screen.getByLabelText('生成'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/studio/jobs', expect.any(Object)));
    const studioCall = fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs');
    expect(studioCall?.[1]).toBeDefined();
    const body = JSON.parse(String(studioCall![1]!.body));
    expect(body).toMatchObject({
      prompt: '广西南宁城市海报',
      alias: 'volc',
      model: 'doubao-seedream-5-0-260128',
      params: {
        ratio: '16:9',
        resolution: '4K',
        size: '4096x2304',
        n: 3,
        estimated_cost_cny: 0.66,
      },
    });
  });

  // 隐藏的控件不能写进 params：后端 openrouter_image 会把 params.resolution 原样当 API 参数发出去，
  // 在别的 key 上选过 4K 就会被带过来按 4K 计费。同理 quality —— 只有真有该档位的族才发。
  it('openrouter 图片只发比例 size，不带 resolution / quality', async () => {
    const fetchMock = vi.fn((url: RequestInfo | URL, _init?: RequestInit) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'or',
            keys: [
              {
                alias: 'or',
                provider: 'openrouter',
                access_key: 'sk-or...key',
                secret_key: null,
                capabilities: ['portrait'],
                models: [{ name: 'Gemini 3 Pro Image', id: 'google/gemini-3-pro-image' }],
                notes: '',
                created_at: '2026-05-25T00:00:00Z',
                is_default: true,
              },
            ],
          }),
        } as any);
      }
      if (url === sessionJobsPath) {
        return Promise.resolve({ ok: true, json: async () => ({ jobs: [] }) } as any);
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ job_id: 'j-or', status: 'pending', submitted_at: '2026-05-25T00:00:00Z' }),
      } as any);
    });
    globalThis.fetch = fetchMock as any;

    renderStudio();
    typePrompt(await screen.findByLabelText('图片提示词'), '一张风景');
    fireEvent.click(screen.getByLabelText('生成'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/studio/jobs', expect.any(Object)));
    const studioCall = fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs');
    const body = JSON.parse(String(studioCall![1]!.body));
    expect(body.params.size).toBe('1:1'); // OpenRouter 收 aspect_ratio 比例串，不是像素
    expect(body.params).not.toHaveProperty('resolution');
    expect(body.params).not.toHaveProperty('quality');
  });

  it('Tuzi 固定 4K Nano Banana 只发比例，不让默认 low 覆盖型号档位', async () => {
    const fetchMock = vi.fn((url: RequestInfo | URL, _init?: RequestInit) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'tuzi',
            keys: [{
              alias: 'tuzi',
              provider: 'custom',
              base_url: 'https://api.tu-zi.com',
              billing_group: 'default',
              access_key: 'sk-tuzi...key',
              secret_key: null,
              capabilities: ['portrait'],
              models: [{ name: 'Nano Banana Pro 4K', id: 'nano-banana-pro-4k' }],
              notes: '',
              created_at: '2026-08-29T00:00:00Z',
              is_default: true,
            }],
          }),
        } as any);
      }
      if (url === sessionJobsPath) {
        return Promise.resolve({ ok: true, json: async () => ({ jobs: [] }) } as any);
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ job_id: 'j-4k', status: 'pending', submitted_at: '2026-08-29T00:00:00Z' }),
      } as any);
    });
    globalThis.fetch = fetchMock as any;

    renderStudio();
    typePrompt(await screen.findByLabelText('图片提示词'), '一张竖版角色海报');
    fireEvent.click(screen.getByLabelText('生成'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/studio/jobs', expect.any(Object)));
    const studioCall = fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs');
    const body = JSON.parse(String(studioCall![1]!.body));
    expect(body.model).toBe('nano-banana-pro-4k');
    expect(body.params).not.toHaveProperty('estimated_cost_cny');
    expect(body.params.size).toBe('1:1');
    expect(body.params).not.toHaveProperty('resolution');
    expect(body.params).not.toHaveProperty('quality');
  });

  it('renders image count control beside size and submits the selected count', async () => {
    renderStudio();

    const sizeButton = await screen.findByRole('button', { name: /选择比例和分辨率/ });
    const countButton = screen.getByRole('button', { name: /选择出图数量/ });
    expect(sizeButton.parentElement?.nextElementSibling).toBe(countButton.parentElement);

    fireEvent.click(countButton);
    expect(screen.getByRole('dialog', { name: '选择出图数量列表' })).toHaveAttribute('data-toolbar-popover');
    fireEvent.click(screen.getByRole('radio', { name: '4' }));
    expect(countButton).toHaveTextContent('4 张');

    typePrompt(screen.getByLabelText('图片提示词'), '四张草图');
    fireEvent.click(screen.getByLabelText('生成'));

    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/studio/jobs', expect.any(Object)));
    const studioCall = fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs');
    const body = JSON.parse(String(studioCall![1]!.body));
    expect(body.params.n).toBe(4);
  });

  it('restores saved provider/model, count and quality but not legacy top-level ratio on mount', async () => {
    localStorage.setItem(
      'studio:selection',
      JSON.stringify({
        providerAlias: 'oa',
        model: 'gpt-image-2',
        ratio: '16:9',
        resolution: '2K',
        count: 3,
        quality: 'medium',
      }),
    );
    renderStudio();

    // 不做任何下拉操作，直接提交 —— provider/model 从 localStorage 恢复；
    // 张数与质量也记住（D7，与视频参数一致）。旧版顶层 ratio 不参与尺寸选择。
    const textarea = await screen.findByLabelText('图片提示词');
    typePrompt(textarea, '恢复测试');
    fireEvent.click(screen.getByLabelText('生成'));

    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/studio/jobs', expect.any(Object)));
    const studioCall = fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs');
    const body = JSON.parse(String(studioCall![1]!.body));
    expect(body.alias).toBe('oa');
    expect(body.model).toBe('gpt-image-2');
    // 旧版顶层 ratio 不参与尺寸选择，新草稿默认 AUTO；张数恢复成上次的 3 张。
    expect(body.params.size_mode).toBe('auto');
    expect(body.params.size).toBe('auto');
    expect(body.params).not.toHaveProperty('ratio');
    expect(body.params.n).toBe(3);
  });

  it('persists selection changes to localStorage', async () => {
    renderStudio();

    fireEvent.click(await screen.findByRole('button', { name: /选择出图数量/ }));
    fireEvent.click(screen.getByRole('radio', { name: '4' }));

    await waitFor(() => {
      const saved = JSON.parse(localStorage.getItem('studio:selection') ?? '{}');
      expect(saved.count).toBe(4);
      expect(saved.providerAlias).toBe('volc');
    });
  });

  it('submits the same pixel size shown in the size panel', async () => {
    const fetchMock = vi.fn((url: RequestInfo | URL, _init?: RequestInit) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'volc',
            keys: [
              {
                alias: 'volc',
                provider: 'seedream',
                access_key: 'ark...key',
                secret_key: null,
                capabilities: ['portrait'],
                models: [{ name: '图片 5.0 Lite', id: 'doubao-seedream-5-0-260128' }],
                notes: '',
                created_at: '2026-05-25T00:00:00Z',
                is_default: true,
              },
              {
                alias: 'oa',
                provider: 'openai',
                access_key: 'sk...key',
                secret_key: null,
                capabilities: ['portrait'],
                models: [{ name: 'GPT Image 2', id: 'gpt-image-2' }],
                notes: '',
                created_at: '2026-05-25T00:00:00Z',
                is_default: false,
              },
            ],
          }),
        } as any);
      }
      if (url === sessionJobsPath) {
        return Promise.resolve({ ok: true, json: async () => ({ jobs: [] }) } as any);
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ job_id: 'j1', status: 'pending', submitted_at: '2026-05-25T00:00:00Z' }),
      } as any);
    });
    globalThis.fetch = fetchMock as any;

    renderStudio();

    await screen.findByRole('button', { name: /选择供应商/ });
    fireEvent.click(screen.getByRole('button', { name: /选择供应商/ }));
    fireEvent.click(screen.getByRole('option', { name: /oa/ }));
    await screen.findByRole('button', { name: /选择比例和分辨率/ });
    fireEvent.click(screen.getByRole('button', { name: /选择比例和分辨率/ }));
    fireEvent.click(screen.getByRole('radio', { name: '16:9' }));
    expect(screen.getByLabelText('输出宽度')).toHaveValue(2048);
    expect(screen.getByLabelText('输出高度')).toHaveValue(1152);

    typePrompt(screen.getByLabelText('图片提示词'), '宽幅海报');
    fireEvent.click(screen.getByLabelText('生成'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/studio/jobs', expect.any(Object)));
    const studioCall = fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs');
    const body = JSON.parse(String(studioCall![1]!.body));
    expect(body.params.size).toBe('2048x1152');
  });

  // 2026-08-14 画师侧现象：打开工作室，模型是 seedream-5.0-pro，尺寸面板显示 2048×2048，
  // 点一下比例才跳回正确的 2150×2150 —— 期间出的图真按 2048² 出，白丢约 10% 像素。
  // 根因不是渲染时机，是「用值反推意图」：旧代码拿存档尺寸和**当前**标准尺寸比，不等就当
  // 用户手动改过。PR #40 把 pro 的 2K 从 2048² 撑到上限 2150² 之后，历史存档里那个曾经
  // 标准的 2048² 就被追认成手动选择。改成存 customSizeManual 标记，只认用户亲手改的。
  function mockProKeys() {
    const fetchMock = vi.fn((url: RequestInfo | URL, _init?: RequestInit) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'td',
            keys: [
              {
                alias: 'td',
                provider: 'tokendance',
                access_key: 'sk...key',
                secret_key: null,
                capabilities: ['portrait'],
                models: [{ name: 'Seedream 5.0 Pro', id: 'seedream-5.0-pro' }],
                notes: '',
                created_at: '2026-08-14T00:00:00Z',
                is_default: true,
              },
            ],
          }),
        } as any);
      }
      if (url === sessionJobsPath) return Promise.resolve({ ok: true, json: async () => ({ jobs: [] }) } as any);
      return Promise.resolve({
        ok: true,
        json: async () => ({ job_id: 'j1', status: 'pending', submitted_at: '2026-08-14T00:00:00Z' }),
      } as any);
    });
    globalThis.fetch = fetchMock as any;
    return fetchMock;
  }

  function saveProSelection(extra: Record<string, unknown>) {
    localStorage.setItem(
      'studio:selection',
      JSON.stringify({
        providerAlias: 'td',
        model: 'seedream-5.0-pro',
        ratio: '1:1',
        resolution: '2K',
        customSize: '2048x2048',
        ...extra,
      }),
    );
  }

  it('ignores a stale auto-computed size in storage and shows the model standard on mount', async () => {
    mockProKeys();
    saveProSelection({}); // 无 customSizeManual：旧版本存档 / 自动算出来的尺寸

    renderStudio();

    // 关键：**不做任何点击改动**，只打开面板读数。修之前这里是 2048。
    await screen.findByRole('button', { name: /选择比例和分辨率/ });
    fireEvent.click(screen.getByRole('button', { name: /选择比例和分辨率/ }));
    await waitFor(() => expect(screen.getByLabelText('输出宽度')).toHaveValue(2150));
    expect(screen.getByLabelText('输出高度')).toHaveValue(2150);
  });

  it('submits the model standard size, not the stale stored one, without any interaction', async () => {
    const fetchMock = mockProKeys();
    saveProSelection({});

    renderStudio();

    typePrompt(await screen.findByLabelText('图片提示词'), '开箱即用');
    fireEvent.click(screen.getByLabelText('生成'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/studio/jobs', expect.any(Object)));
    const call = fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs');
    const body = JSON.parse(String(call![1]!.body));
    expect(body.params.size).toBe('2150x2150');
  });

  it('still restores a size the user actually typed', async () => {
    mockProKeys();
    saveProSelection({ sizeParams: { size_mode: 'custom', size: '2048x2048', custom_size: '2048x2048', ratio: '1:1', resolution: '2K' } });

    renderStudio();

    await screen.findByRole('button', { name: /选择比例和分辨率/ });
    fireEvent.click(screen.getByRole('button', { name: /选择比例和分辨率/ }));
    await waitFor(() => expect(screen.getByLabelText('输出宽度')).toHaveValue(2048));
    expect(screen.getByLabelText('输出高度')).toHaveValue(2048);
  });

  it('clamps a manually stored size that exceeds the current model cap', async () => {
    mockProKeys();
    // 4096x2304 = 9437184 像素，是 pro 上限 4624220 的两倍：换模型后原样套用必被上游拒。
    saveProSelection({ sizeParams: { size_mode: 'custom', size: '4096x2304', custom_size: '4096x2304', ratio: '1:1', resolution: '2K' } });

    renderStudio();

    await screen.findByRole('button', { name: /选择比例和分辨率/ });
    fireEvent.click(screen.getByRole('button', { name: /选择比例和分辨率/ }));
    await waitFor(() => {
      const w = (screen.getByLabelText('输出宽度') as HTMLInputElement).valueAsNumber;
      const h = (screen.getByLabelText('输出高度') as HTMLInputElement).valueAsNumber;
      expect(w * h).toBeLessThanOrEqual(4624220);
      expect(w).toBeGreaterThan(h); // 仍是横构图，只是等比缩到上限内
    });
  });

  it('submits the valid Seedream 2K 3:4 size instead of the too-small 1536x2048 request', async () => {
    const fetchMock = vi.fn((url: RequestInfo | URL, _init?: RequestInit) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'volc',
            keys: [
              {
                alias: 'volc',
                provider: 'seedream',
                access_key: 'ark...key',
                secret_key: null,
                capabilities: ['portrait'],
                models: [{ name: '图片 5.0 Lite', id: 'doubao-seedream-5-0-260128' }],
                notes: '',
                created_at: '2026-05-25T00:00:00Z',
                is_default: true,
              },
            ],
          }),
        } as any);
      }
      if (url === sessionJobsPath) {
        return Promise.resolve({ ok: true, json: async () => ({ jobs: [] }) } as any);
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ job_id: 'j1', status: 'pending', submitted_at: '2026-05-25T00:00:00Z' }),
      } as any);
    });
    globalThis.fetch = fetchMock as any;

    renderStudio();

    await screen.findByRole('button', { name: /选择比例和分辨率/ });
    fireEvent.click(screen.getByRole('button', { name: /选择比例和分辨率/ }));
    fireEvent.click(screen.getByRole('radio', { name: '3:4' }));
    expect(screen.getByLabelText('输出宽度')).toHaveValue(1728);
    expect(screen.getByLabelText('输出高度')).toHaveValue(2304);

    typePrompt(screen.getByLabelText('图片提示词'), '竖版角色海报');
    fireEvent.click(screen.getByLabelText('生成'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/studio/jobs', expect.any(Object)));
    const studioCall = fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs');
    const body = JSON.parse(String(studioCall![1]!.body));
    expect(body.params.size).toBe('1728x2304');
    expect(1728 * 2304).toBeGreaterThanOrEqual(3686400);
  });

  it('normalizes a custom Seedream 1296x1296 request to the minimum valid area', async () => {
    const fetchMock = vi.fn((url: RequestInfo | URL, _init?: RequestInit) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'volc',
            keys: [{
              alias: 'volc',
              provider: 'seedream',
              access_key: 'ark...key',
              secret_key: null,
              capabilities: ['portrait'],
              models: [{ name: '图片 5.0 Lite', id: 'doubao-seedream-5-0-260128' }],
              notes: '',
              created_at: '2026-05-25T00:00:00Z',
              is_default: true,
            }],
          }),
        } as any);
      }
      if (url === sessionJobsPath) {
        return Promise.resolve({ ok: true, json: async () => ({ jobs: [] }) } as any);
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ job_id: 'j1', status: 'pending', submitted_at: '2026-05-25T00:00:00Z' }),
      } as any);
    });
    globalThis.fetch = fetchMock as any;

    renderStudio();

    await screen.findByRole('button', { name: /选择比例和分辨率/ });
    fireEvent.click(screen.getByRole('button', { name: /选择比例和分辨率/ }));
    fireEvent.change(screen.getByLabelText('输出宽度'), { target: { value: '1296' } });
    fireEvent.change(screen.getByLabelText('输出高度'), { target: { value: '1296' } });
    expect(screen.getByLabelText('输出宽度')).toHaveValue(1296);
    fireEvent.blur(screen.getByLabelText('输出高度'));
    expect(screen.getByLabelText('输出宽度')).toHaveValue(1920);
    expect(screen.getByLabelText('输出高度')).toHaveValue(1920);

    typePrompt(screen.getByLabelText('图片提示词'), '方形角色头像');
    fireEvent.click(screen.getByLabelText('生成'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/studio/jobs', expect.any(Object)));
    const studioCall = fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs');
    const body = JSON.parse(String(studioCall![1]!.body));
    expect(body.params.size).toBe('1920x1920');
  });

  it('opens prompt menus upward on the studio page', async () => {
    renderStudio();
    fireEvent.click(await screen.findByRole('button', { name: /选择供应商/ }));
    const panel = screen.getByRole('listbox', { name: '选择供应商列表' });
    expect(panel).toHaveAttribute('data-toolbar-popover');
    expect(panel).toHaveAttribute('data-side', 'top');
  });

  it('anchors prompt popovers to their selected trigger on the studio page', async () => {
    renderStudio();

    fireEvent.click(await screen.findByRole('button', { name: /选择供应商/ }));
    expect(screen.getByTestId('provider-control-wrap')).toHaveClass('relative');
    const providerPanel = screen.getByRole('listbox', { name: '选择供应商列表' });
    expect(providerPanel).toHaveAttribute('data-toolbar-popover');
    expect(providerPanel).toHaveAttribute('data-side', 'top');

    fireEvent.click(screen.getByRole('button', { name: /选择模型/ }));
    expect(screen.getByTestId('model-control-wrap')).toHaveClass('relative');
    const modelPanel = screen.getByRole('listbox', { name: '选择模型列表' }).closest<HTMLElement>('[data-toolbar-popover]')!;
    expect(modelPanel).toHaveAttribute('data-toolbar-popover');
    expect(modelPanel).toHaveAttribute('data-side', 'top');

    fireEvent.click(screen.getByRole('button', { name: /选择比例和分辨率/ }));
    expect(screen.getByTestId('size-control-wrap')).toHaveClass('relative');
    expect(screen.getByTestId('size-popover')).toHaveAttribute('data-toolbar-popover');
    expect(screen.getByTestId('size-popover')).toHaveAttribute('data-side', 'top');
  });

  it('renders a single sizing selector with a custom option', async () => {
    renderStudio();
    fireEvent.click(await screen.findByRole('button', { name: /选择比例和分辨率/ }));
    expect(screen.getByTestId('size-popover')).toHaveClass('w-[320px]', 'p-3', 'border', 'bg-card');
    expect(screen.getByRole('radiogroup', { name: '选择图片尺寸' })).toHaveClass('grid', 'grid-cols-4');
    expect(screen.getByRole('radio', { name: '1:1' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: '自定义' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByRole('radio', { name: 'AUTO' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('输出宽度')).toHaveClass('tabular-nums');
  });

  it('highlights prompt control buttons while their popovers are open', async () => {
    renderStudio();

    const providerButton = await screen.findByRole('button', { name: /选择供应商/ });
    fireEvent.click(providerButton);
    expect(providerButton).toHaveClass('bg-secondary');

    const modelButton = screen.getByRole('button', { name: /选择模型/ });
    fireEvent.click(modelButton);
    expect(modelButton).toHaveClass('bg-secondary');

    const sizeButton = screen.getByRole('button', { name: /选择比例和分辨率/ });
    fireEvent.click(sizeButton);
    expect(sizeButton).toHaveClass('bg-secondary');
  });

  it('uses fixed width and row height for provider and model menus', async () => {
    renderStudio();

    fireEvent.click(await screen.findByRole('button', { name: /选择供应商/ }));
    expect(screen.getByRole('listbox', { name: '选择供应商列表' })).toHaveClass('w-[280px]', 'max-h-[400px]');
    expect(screen.getByRole('option', { name: /volc/ })).toHaveClass('h-[58px]', 'text-sm');

    fireEvent.click(screen.getByRole('button', { name: /选择模型/ }));
    expect(screen.getByRole('listbox', { name: '选择模型列表' }).closest('[data-toolbar-popover]')).toHaveClass('w-80');
    expect(screen.getByRole('option', { name: /图片 5.0 Lite/ })).toHaveClass('py-2.5', 'rounded-lg');
  });

  it('Enter without Cmd inserts newline (not submit)', () => {
    renderStudio();
    const textarea = screen.getByLabelText('图片提示词');
    typePrompt(textarea, 'line1');
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(globalThis.fetch as unknown as ReturnType<typeof vi.fn>).not.toHaveBeenCalledWith(
      '/api/studio/jobs',
      expect.any(Object),
    );
  });

  it('restores completed studio images from persisted jobs and exposes download links', async () => {
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'volc',
            keys: [{
              alias: 'volc',
              provider: 'seedream',
              access_key: 'ark...key',
              secret_key: null,
              capabilities: ['portrait'],
              models: [{ name: '图片 4.7', id: 'doubao-seedream-4-5-251128' }],
              notes: '',
              created_at: '2026-05-25T00:00:00Z',
              is_default: true,
            }],
          }),
        } as any);
      }
      if (url === sessionJobsPath) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ jobs: [{
            job_id: 'job-studio-1',
            character_id: 'volc',
            prompt: '城市海报',
            submitted_at: '2026-05-27T01:00:00Z',
            model: 'doubao-seedream-4-5-251128',
            params: {},
            output_paths: ['/Users/me/project/studio/job-studio-1/v1.png'],
            status: 'done',
            error: null,
            kind: 'image',
            namespace: 'studio',
            alias: 'volc',
            provider: 'seedream',
          }] }),
        } as any);
      }
      return Promise.resolve({ ok: true, json: async () => ({}) } as any);
    }) as any;

    renderStudio();

    const image = await screen.findByRole('img', { name: '生成结果 1' });
    expect(image).toHaveAttribute(
      'src',
      '/api/gallery/image?path=%2FUsers%2Fme%2Fproject%2Fstudio%2Fjob-studio-1%2Fv1.png&w=1024',
    );
    expect(screen.getByRole('link', { name: '下载生成结果 1' })).toHaveAttribute(
      'href',
      '/api/gallery/image?path=%2FUsers%2Fme%2Fproject%2Fstudio%2Fjob-studio-1%2Fv1.png',
    );
    // 没有价格快照也不留空：写明「未计价」。
    expect(screen.getByTestId('round-generation-cost')).toHaveTextContent('未计价');
  });

  it('Windows 反斜杠路径下载时只用文件名，不把整条路径（含系统用户名）带进下载名', async () => {
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      if (url === '/api/keys') {
        return Promise.resolve({ ok: true, json: async () => ({ default_alias: 'volc', keys: [{
          alias: 'volc', provider: 'seedream', access_key: 'ark...key', secret_key: null, capabilities: ['portrait'],
          models: [{ name: '图片 4.7', id: 'doubao-seedream-4-5-251128' }], notes: '', created_at: '2026-05-25T00:00:00Z', is_default: true,
        }] }) } as any);
      }
      if (url === sessionJobsPath) {
        return Promise.resolve({ ok: true, json: async () => ({ jobs: [{
          job_id: 'job-studio-1', character_id: 'volc', prompt: '城市海报', submitted_at: '2026-05-27T01:00:00Z',
          model: 'doubao-seedream-4-5-251128', params: {},
          output_paths: ['C:\\Users\\someone\\game-atelier\\studio\\job-studio-1\\v1.png'],
          status: 'done', error: null, kind: 'image', namespace: 'studio', alias: 'volc', provider: 'seedream',
        }] }) } as any);
      }
      return Promise.resolve({ ok: true, json: async () => ({}) } as any);
    }) as any;

    renderStudio();

    expect(await screen.findByRole('link', { name: '下载生成结果 1' })).toHaveAttribute('download', 'v1.png');
  });

  it('restores a pending studio job after returning to the page', async () => {
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'oa',
            keys: [{
              alias: 'oa',
              provider: 'openai',
              access_key: 'sk',
              secret_key: null,
              capabilities: [],
              models: [{ name: 'GPT Image 2', id: 'gpt-image-2' }],
              notes: '',
              created_at: '2026-05-25T00:00:00Z',
              is_default: true,
            }],
          }),
        } as any);
      }
      if (url === sessionJobsPath) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ jobs: [{
            job_id: 'job-pending-1',
            character_id: 'oa',
            prompt: '刷新后仍在生成的画面',
            submitted_at: '2026-05-28T02:00:00Z',
            model: 'gpt-image-2',
            params: { ratio: '1:1', resolution: '2K', size: '1024x1024' },
            output_paths: [],
            status: 'pending',
            error: null,
            kind: 'image',
            namespace: 'studio',
            alias: 'oa',
            provider: 'openai',
          }] }),
        } as any);
      }
      return Promise.resolve({ ok: true, json: async () => ({}) } as any);
    }) as any;

    renderStudio();

    expect(await screen.findByText('刷新后仍在生成的画面')).toBeInTheDocument();
    expect(screen.getByTestId('studio-pending-job-pending-1')).toBeInTheDocument();
  });

  it('生成中的记录能「停止」：POST /cancel 后按钮翻成「停止中」，SSE 带回 canceled 后显示已停止且可删除', async () => {
    vi.spyOn(connection, 'useConnectionState').mockReturnValue({ phase: 'ready', generation: 1, editing: true, message: null });
    const events = createTestEventStream();
    const pendingJob = {
      job_id: 'job-stop-1',
      character_id: 'oa',
      prompt: '要停掉的图',
      submitted_at: '2026-09-04T02:05:00Z',
      model: 'gpt-image-2',
      params: { ratio: '1:1', resolution: '2K', size: '1024x1024' },
      output_paths: [],
      status: 'pending',
      error: null,
      kind: 'image',
      namespace: 'studio',
      alias: 'oa',
      provider: 'openai',
    };
    let current: Record<string, unknown> = pendingJob;
    const fetchMock = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
      if (url === '/events') return Promise.resolve(events.response);
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'oa',
            keys: [{
              alias: 'oa', provider: 'openai', access_key: 'sk', secret_key: null, capabilities: [],
              models: [{ name: 'GPT Image 2', id: 'gpt-image-2' }], notes: '', created_at: '2026-05-25T00:00:00Z', is_default: true,
            }],
          }),
        } as any);
      }
      if (url === sessionJobsPath) return Promise.resolve({ ok: true, json: async () => ({ jobs: [current] }) } as any);
      if (url === '/api/jobs/job-stop-1/cancel' && init?.method === 'POST') {
        return Promise.resolve({ ok: true, json: async () => ({ ok: true, job_id: 'job-stop-1', status: 'pending', cancel_requested: true }) } as any);
      }
      if (url === '/api/jobs/job-stop-1') return Promise.resolve({ ok: true, json: async () => current } as any);
      return Promise.resolve({ ok: true, json: async () => ({}) } as any);
    });
    globalThis.fetch = fetchMock as any;

    renderStudio();
    const stop = await screen.findByTestId('studio-cancel-round');
    expect(stop).toHaveAccessibleName('停止生成');
    expect(screen.queryByLabelText('删除出图记录')).not.toBeInTheDocument();

    fireEvent.click(stop);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/jobs/job-stop-1/cancel', expect.objectContaining({ method: 'POST' }));
    });
    expect(await screen.findByTestId('studio-cancel-round')).toHaveTextContent('停止中');
    expect(screen.getByTestId('studio-cancel-round')).toBeDisabled();

    current = { ...pendingJob, status: 'canceled', error: '已停止', cancel_requested_at: '2026-09-04T02:06:00Z' };
    await act(async () => {
      events.emit('job-changed', { job_id: 'job-stop-1', status: 'canceled' });
    });

    const note = await screen.findByTestId('studio-canceled-note');
    expect(note).toHaveTextContent('已停止');
    expect(note.className).not.toContain('destructive');
    expect(screen.getByLabelText('删除已停止记录')).toBeInTheDocument();
    expect(screen.queryByTestId('studio-cancel-round')).not.toBeInTheDocument();
  });

  it('flips a pending studio job to done via SSE targeted update (no 2s full polling)', async () => {
    vi.spyOn(connection, 'useConnectionState').mockReturnValue({ phase: 'ready', generation: 1, editing: true, message: null });
    const events = createTestEventStream();
    const firstJobs = [{
      job_id: 'job-pending-2',
      character_id: 'oa',
      prompt: '轮询完成的图',
      submitted_at: '2026-05-28T02:05:00Z',
      model: 'gpt-image-2',
      params: { ratio: '1:1', resolution: '2K', size: '1024x1024' },
      output_paths: [],
      status: 'pending',
      error: null,
      kind: 'image',
      namespace: 'studio',
      alias: 'oa',
      provider: 'openai',
    }];
    const doneJob = {
      ...firstJobs[0],
      status: 'done',
      output_paths: ['/tmp/studio/job-pending-2/v1.png'],
    };
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      if (url === '/events') return Promise.resolve(events.response);
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'oa',
            keys: [{
              alias: 'oa',
              provider: 'openai',
              access_key: 'sk',
              secret_key: null,
              capabilities: [],
              models: [{ name: 'GPT Image 2', id: 'gpt-image-2' }],
              notes: '',
              created_at: '2026-05-25T00:00:00Z',
              is_default: true,
            }],
          }),
        } as any);
      }
      if (url === sessionJobsPath) {
        return Promise.resolve({ ok: true, json: async () => ({ jobs: firstJobs }) } as any);
      }
      // SSE 定向更新：按 job_id 拉单条，而不是全量 refetch。
      if (url === '/api/jobs/job-pending-2') {
        return Promise.resolve({ ok: true, json: async () => doneJob } as any);
      }
      return Promise.resolve({ ok: true, json: async () => ({}) } as any);
    }) as any;

    renderStudio();
    expect(await screen.findByTestId('studio-pending-job-pending-2')).toBeInTheDocument();
    expect(globalThis.fetch).toHaveBeenCalledWith('/events', expect.anything());

    await act(async () => {
      events.emit('job-changed', { job_id: 'job-pending-2', status: 'done' });
    });

    await waitFor(() => {
      expect(screen.getByRole('img', { name: '生成结果 1' })).toHaveAttribute(
        'src',
        '/api/gallery/image?path=%2Ftmp%2Fstudio%2Fjob-pending-2%2Fv1.png&w=1024',
      );
    });
    expect(screen.queryByTestId('studio-pending-job-pending-2')).not.toBeInTheDocument();
  });

  it('polls /api/jobs while a round is pending and flips it to done without any SSE (Windows 代理缓冲兜底)', async () => {
    // 独立业务测试未建立连接 → useSSE 不建流，隔离出兜底轮询单独路径：
    // 证明就算 SSE 完全不通（系统代理把流式响应缓冲死），pending 卡也能靠 4s 轮询自动翻面。
    vi.useFakeTimers();
    const pendingJob = {
      job_id: 'job-poll-1', character_id: 'oa', prompt: '代理缓冲下也要出图',
      submitted_at: '2026-06-01T02:00:00Z', model: 'gpt-image-2',
      params: { ratio: '1:1', resolution: '2K', size: '1024x1024' },
      output_paths: [] as string[], status: 'pending', error: null,
      kind: 'image', namespace: 'studio', alias: 'oa', provider: 'openai',
    };
    let jobs: unknown[] = [pendingJob];
    const fetchMock = vi.fn((url: RequestInfo | URL) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'oa',
            keys: [{
              alias: 'oa', provider: 'openai', access_key: 'sk', secret_key: null,
              capabilities: [], models: [{ name: 'GPT Image 2', id: 'gpt-image-2' }],
              notes: '', created_at: '2026-05-25T00:00:00Z', is_default: true,
            }],
          }),
        } as any);
      }
      if (url === sessionJobsPath) return Promise.resolve({ ok: true, json: async () => ({ jobs: jobs }) } as any);
      return Promise.resolve({ ok: true, json: async () => ({}) } as any);
    });
    globalThis.fetch = fetchMock as any;

    renderStudio();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByTestId('studio-pending-job-poll-1')).toBeInTheDocument();

    // 后端出图完成（供应商 78s 出好），下一轮轮询应拉到 done 并翻面 —— 全程没有任何 SSE 事件。
    jobs = [{ ...pendingJob, status: 'done', output_paths: ['/tmp/studio/job-poll-1/v1.png'] }];
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });

    expect(screen.getByRole('img', { name: '生成结果 1' })).toHaveAttribute(
      'src', '/api/gallery/image?path=%2Ftmp%2Fstudio%2Fjob-poll-1%2Fv1.png&w=1024',
    );
    expect(screen.queryByTestId('studio-pending-job-poll-1')).not.toBeInTheDocument();
    const jobsCalls = fetchMock.mock.calls.filter(([u]) => u === sessionJobsPath).length;
    expect(jobsCalls).toBeGreaterThanOrEqual(2); // 首载 + 至少一次轮询
  });

  it('does not render the batch submitted time above studio results', async () => {
    renderStudioWithCompletedBatch();

    expect(await screen.findByText(/一个身披白床单/)).toBeInTheDocument();
    expect(screen.queryByText(/1:00:00/)).not.toBeInTheDocument();
  });

  it('renders a completed studio batch with metadata and action buttons', async () => {
    renderStudioWithCompletedBatch();

    // chip 化后提示词文本落在 <p line-clamp-2> 内的 span 里，断言上提到段落容器。
    expect((await screen.findByText(/一个身披白床单/)).closest('p')).toHaveClass('line-clamp-2');
    expect(screen.getByTestId('studio-round-list')).toHaveClass(
      'w-full',
      'min-w-0',
      'max-w-[1024px]',
      'mx-auto',
      'text-left',
    );
    expect(screen.getByRole('img', { name: '参考素材' })).toHaveAttribute(
      'src',
      '/api/raw?path=%2Ftmp%2Fref.png&job_id=job-studio-1&w=256',
    );
    await waitFor(() => expect(screen.getAllByText(/图片 4.7/).length).toBeGreaterThan(0));
    expect(screen.getByText(/4:3/)).toBeInTheDocument();
    expect(screen.getByText(/4:3/)).toBeInTheDocument();
    expect(screen.getAllByRole('img', { name: /生成结果/ })).toHaveLength(2);
    expect(screen.getByTestId('studio-result-thumb-1')).toHaveClass('w-[251.5px]');
    expect(screen.getByTestId('studio-result-thumb-2')).toHaveClass('w-[251.5px]');
    expect(screen.getByTestId('round-generation-cost')).toHaveTextContent('0.63¥');
    expect(screen.getByTestId('round-asset-source')).toHaveTextContent('来源：雨夜电影感');
    expect(screen.getByRole('button', { name: '重新编辑' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '再次生成' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '更多操作' })).toBeInTheDocument();
  });

  it('sizes batch actions to their labels and opens the more menu to the right', async () => {
    renderStudioWithCompletedBatch();

    expect(await screen.findByRole('button', { name: '重新编辑' })).toHaveClass('h-8', 'px-3', 'bg-secondary');
    expect(screen.getByRole('button', { name: '再次生成' })).toHaveClass('h-8', 'px-3', 'bg-secondary');
    expect(screen.getByRole('button', { name: '更多操作' })).toHaveClass('h-8', 'w-8');

    fireEvent.keyDown(screen.getByRole('button', { name: '更多操作' }), { key: 'Enter' });

    expect(screen.getByTestId('studio-more-menu')).toHaveAttribute('data-side', 'right');
    expect(screen.getByRole('menuitem', { name: '删除这一轮' })).toBeInTheDocument();
  });

  it('closes the more menu on Escape', async () => {
    renderStudioWithCompletedBatch();

    fireEvent.keyDown(await screen.findByRole('button', { name: '更多操作' }), { key: 'Enter' });
    expect(screen.getByTestId('studio-more-menu')).toBeInTheDocument();

    fireEvent.keyDown(screen.getByTestId('studio-more-menu'), { key: 'Escape' });

    await waitFor(() => expect(screen.queryByTestId('studio-more-menu')).not.toBeInTheDocument());
  });

  it('re-edits a completed batch into the prompt input and restores controls', async () => {
    renderStudioWithCompletedBatch();

    fireEvent.click(await screen.findByRole('button', { name: '重新编辑' }));

    await waitFor(() => {
      expect(screen.getByLabelText('图片提示词').textContent).toContain('一个身披白床单');
    });
    expect(screen.getByTestId('reference-images-panel').querySelector('img')).not.toBeNull();
    const sizeButton = screen.getByRole('button', { name: '选择比例和分辨率' });
    expect(sizeButton).toHaveTextContent('4:3');
    expect(sizeButton).not.toHaveTextContent('2304');
    expect(sizeButton).toHaveTextContent('2K');
  });

  it('restores serialized reference numbers on re-edit and renumbers remaining images when removing the first', async () => {
    mockCompletedBatchAndKeys({
      prompt: '沿用图1 的机器人，保留图2 的信封。文字图3。构图1:1。',
      images: ['/tmp/office.png', '/tmp/letter.png'],
    });
    renderStudio();
    fireEvent.click(await screen.findByRole('button', { name: '重新编辑' }));
    const editor = screen.getByLabelText('图片提示词');
    await waitFor(() => expect(editor.querySelectorAll('[data-mention]')).toHaveLength(2));
    fireEvent.click(screen.getByTestId('reference-inline-expand'));
    fireEvent.click(screen.getByRole('button', { name: '移除参考素材 1' }));
    await waitFor(() => expect(editor.querySelectorAll('[data-mention]')).toHaveLength(1));
    expect(editor.textContent).toBe('沿用 的机器人，保留图1 的信封。文字图3。构图1:1。');
  });

  it('keeps the current editor snapshot when a re-edit reference cannot be restored', async () => {
    const fetchMock = mockCompletedBatchAndKeys();
    const defaultFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).startsWith('/api/raw')) {
        return Promise.resolve(new Response('', { status: 403 }));
      }
      return defaultFetch(url, init);
    });
    const errorToast = vi.spyOn(notify, 'error');
    renderStudio();

    const editor = screen.getByLabelText('图片提示词');
    typePrompt(editor, '保留当前编辑内容');
    fireEvent.click(await screen.findByRole('button', { name: '重新编辑' }));

    // 不弹原生 alert：原因走错误提示。
    await waitFor(() => expect(errorToast).toHaveBeenCalledWith(expect.stringMatching(/取回参考图失败/)));
    expect(editor.textContent).toContain('保留当前编辑内容');
    expect(editor.textContent).not.toContain('一个身披白床单');
  });

  it('regenerates a completed batch with the same config', async () => {
    const fetchMock = mockCompletedBatchAndKeys();
    renderStudio();

    fireEvent.click(await screen.findByRole('button', { name: '再次生成' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/studio/jobs', expect.any(Object)));
    const studioCall = fetchMock.mock.calls.find(([url, init]) => url === '/api/studio/jobs' && init?.method === 'POST');
    const body = JSON.parse(String(studioCall![1]!.body));
    expect(body).toMatchObject({
      prompt: expect.stringContaining('一个身披白床单'),
      alias: 'volc',
      model: 'doubao-seedream-4-5-251128',
      params: {
        ratio: '4:3',
        resolution: '2K',
        size: '2304x1728',
        creation_asset_source_title: '雨夜电影感',
      },
    });
  });

  it('moves a completed batch into the trash with one round delete', async () => {
    const fetchMock = mockCompletedBatchAndKeys();
    renderStudio();

    fireEvent.keyDown(await screen.findByRole('button', { name: '更多操作' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitem', { name: '删除这一轮' }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/studio/jobs/job-studio-1', expect.objectContaining({ method: 'DELETE' }));
    });
    await waitFor(() => {
      expect(screen.queryByRole('img', { name: '生成结果 1' })).not.toBeInTheDocument();
    });
  });

  it('deletes a persisted failed studio job from the page', async () => {
    const fetchMock = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({ default_alias: null, keys: [] }),
        } as any);
      }
      if (url === sessionJobsPath) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ jobs: [{
            job_id: 'job-failed-1',
            character_id: 'seedream',
            prompt: '失败提示词',
            submitted_at: '2026-05-27T02:00:00Z',
            model: 'doubao',
            params: {},
            output_paths: [],
            status: 'failed',
            error: 'provider timeout',
            kind: 'image',
            namespace: 'studio',
            alias: 'seedream',
            provider: 'seedream',
          }] }),
        } as any);
      }
      if (url === '/api/jobs/job-failed-1' && init?.method === 'DELETE') {
        return Promise.resolve({ ok: true, json: async () => ({ ok: true }) } as any);
      }
      return Promise.resolve({ ok: true, json: async () => ({}) } as any);
    });
    globalThis.fetch = fetchMock as any;

    renderStudio();

    expect(await screen.findByText('provider timeout')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '删除失败记录' }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/jobs/job-failed-1', { method: 'DELETE' });
    });
    await waitFor(() => {
      expect(screen.queryByText('provider timeout')).not.toBeInTheDocument();
    });
  });

  it('shows prompt and action buttons on a failed round card', async () => {
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'volc',
            keys: [{
              alias: 'volc', provider: 'seedream', access_key: 'ak', secret_key: null,
              capabilities: [], models: [{ name: '图片 4.7', id: 'doubao-4.7' }],
              notes: '', created_at: '2026-05-25T00:00:00Z', is_default: true,
            }],
          }),
        } as any);
      }
      if (url === sessionJobsPath) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ jobs: [{
            job_id: 'job-fail-2', character_id: 'volc',
            prompt: '失败的幻想世界', submitted_at: '2026-05-28T01:00:00Z',
            model: 'doubao-4.7', alias: 'volc', provider: 'seedream',
            params: { ratio: '3:4', resolution: '2K', size: '1728x2304' },
            output_paths: [], status: 'failed',
            error: 'API 调用超时', kind: 'image', namespace: 'studio',
          }] }),
        } as any);
      }
      return Promise.resolve({ ok: true, json: async () => ({}) } as any);
    }) as any;

    renderStudio();

    expect(await screen.findByText('失败的幻想世界')).toBeInTheDocument();
    expect(screen.getByText('API 调用超时')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新编辑' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '再次生成' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '删除失败记录' })).toBeInTheDocument();
  });

  it('switches to custom without changing the other dimension', async () => {
    const fetchMock = vi.fn((url: RequestInfo | URL, _init?: RequestInit) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'oa',
            keys: [{
              alias: 'oa', provider: 'openai', access_key: 'sk', secret_key: null,
              capabilities: [], models: [{ name: '图片', id: 'std-image' }],
              notes: '', created_at: '2026-05-25T00:00:00Z', is_default: true,
            }],
          }),
        } as any);
      }
      if (url === sessionJobsPath) {
        return Promise.resolve({ ok: true, json: async () => ({ jobs: [] }) } as any);
      }
      return Promise.resolve({ ok: true, json: async () => ({}) } as any);
    });
    globalThis.fetch = fetchMock as any;

    renderStudio();
    await screen.findByRole('button', { name: /选择比例和分辨率/ });
    fireEvent.click(screen.getByRole('button', { name: /选择比例和分辨率/ }));
    fireEvent.click(screen.getByRole('radio', { name: '4:3' }));

    expect(screen.getByLabelText('输出宽度')).toHaveValue(2048);
    expect(screen.getByLabelText('输出高度')).toHaveValue(1536);

    fireEvent.change(screen.getByLabelText('输出宽度'), { target: { value: '2000' } });
    expect(screen.getByLabelText('输出高度')).toHaveValue(1536);
    expect(screen.getByRole('radio', { name: '4:3' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByRole('radio', { name: '自定义' })).toHaveAttribute('aria-checked', 'true');
  });

  it('submits custom dimensions when W/H are manually edited', async () => {
    const fetchMock = vi.fn((url: RequestInfo | URL, _init?: RequestInit) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'oa',
            keys: [{
              alias: 'oa', provider: 'openai', access_key: 'sk', secret_key: null,
              capabilities: [], models: [{ name: '图片', id: 'std-image' }],
              notes: '', created_at: '2026-05-25T00:00:00Z', is_default: true,
            }],
          }),
        } as any);
      }
      if (url === sessionJobsPath) {
        return Promise.resolve({ ok: true, json: async () => ({ jobs: [] }) } as any);
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ job_id: 'j1', status: 'pending', submitted_at: '2026-05-25T00:00:00Z' }),
      } as any);
    });
    globalThis.fetch = fetchMock as any;

    renderStudio();
    await screen.findByRole('button', { name: /选择比例和分辨率/ });
    fireEvent.click(screen.getByRole('button', { name: /选择比例和分辨率/ }));
    fireEvent.change(screen.getByLabelText('输出宽度'), { target: { value: '1920' } });
    fireEvent.change(screen.getByLabelText('输出高度'), { target: { value: '1080' } });

    typePrompt(screen.getByLabelText('图片提示词'), '自定义尺寸测试');
    fireEvent.click(screen.getByLabelText('生成'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/studio/jobs', expect.any(Object)));
    const call = fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs');
    const body = JSON.parse(String(call![1]!.body));
    expect(body.params.size).toBe('1920x1080');
    expect(body.params.size_mode).toBe('custom');
    expect(body.params).not.toHaveProperty('ratio');
    expect(body.params).not.toHaveProperty('resolution');
    expect(body.params).not.toHaveProperty('custom_size');
  });

  it('ControlButton shows the preset ratio in ratio mode', async () => {
    renderStudio();
    await screen.findByRole('button', { name: /选择比例和分辨率/ });
    fireEvent.click(screen.getByRole('button', { name: /选择比例和分辨率/ }));
    fireEvent.click(screen.getByRole('radio', { name: '16:9' }));

    const sizeButton = screen.getByRole('button', { name: /选择比例和分辨率/ });
    expect(sizeButton).toHaveTextContent('16:9');
    expect(sizeButton).toHaveTextContent('2K');
    expect(sizeButton).not.toHaveTextContent('2560');
  });

  it('defaults to AUTO without stale sizing or guessed price in both fresh Studio surfaces', async () => {
    localStorage.setItem('studio:selection', JSON.stringify({ providerAlias: 'oa', model: 'gpt-image-2' }));
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
    const view = renderStudio();
    fireEvent.click(await screen.findByRole('button', { name: '选择比例和分辨率' }));
    expect(screen.getByRole('radio', { name: 'AUTO' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: '1:1' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByLabelText('输出宽度')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '选择比例和分辨率' })).toHaveTextContent('AUTO');
    typePrompt(screen.getByLabelText('图片提示词'), '自动构图');
    fireEvent.click(screen.getByLabelText('生成'));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/api/studio/jobs')).toBe(true));
    const payload = () => JSON.parse(String(fetchMock.mock.calls.filter(([url]) => url === '/api/studio/jobs').at(-1)![1].body));
    expect(payload().params).toMatchObject({ size_mode: 'auto', size: 'auto' });
    for (const key of ['ratio', 'resolution', 'custom_size', 'estimated_cost_cny']) expect(payload().params).not.toHaveProperty(key);
    view.unmount();
    clearStudioDraft();
    localStorage.setItem('studio:selection', JSON.stringify({ providerAlias: 'oa', model: 'gpt-image-2' }));
    const { hook } = memoryLocation({ path: '/', static: true });
    render(<Router hook={hook}><Studio compact /></Router>);
    await waitFor(() => expect(screen.getByRole('button', { name: '选择比例和分辨率' })).toHaveTextContent('AUTO'));
    typePrompt(screen.getByLabelText('图片提示词'), '首页自动构图');
    fireEvent.click(screen.getByLabelText('生成'));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === '/api/studio/jobs')).toHaveLength(2));
    expect(payload().params).toMatchObject({ size_mode: 'auto', size: 'auto' });
    for (const key of ['ratio', 'resolution', 'custom_size', 'estimated_cost_cny']) expect(payload().params).not.toHaveProperty(key);
  });

  it('restores custom drafts when switching back and blocks invalid size submission', async () => {
    localStorage.setItem('studio:selection', JSON.stringify({ providerAlias: 'oa', model: 'gpt-image-2' }));
    renderStudio();
    fireEvent.click(await screen.findByRole('button', { name: '选择比例和分辨率' }));
    fireEvent.click(screen.getByRole('radio', { name: '自定义' }));
    fireEvent.change(screen.getByLabelText('输出宽度'), { target: { value: '1360' } });
    fireEvent.change(screen.getByLabelText('输出高度'), { target: { value: '2048' } });
    expect(screen.getByRole('radio', { name: '自定义' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('button', { name: '选择比例和分辨率' })).toHaveTextContent('1360×2048');
    fireEvent.click(screen.getByRole('radio', { name: '2:3' }));
    expect(screen.getByRole('radio', { name: '自定义' })).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(screen.getByRole('radio', { name: '自定义' }));
    expect(screen.getByLabelText('输出宽度')).toHaveValue(1360);
    expect(screen.getByLabelText('输出高度')).toHaveValue(2048);
    fireEvent.change(screen.getByLabelText('输出宽度'), { target: { value: '' } });
    typePrompt(screen.getByLabelText('图片提示词'), '无效尺寸');
    expect(screen.getByLabelText('生成')).toBeDisabled();
    fireEvent.keyDown(screen.getByLabelText('图片提示词'), { key: 'Enter' });
    expect((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.some(([url]) => url === '/api/studio/jobs')).toBe(false);
  });

  it('clears an unsupported AUTO selection when switching to a ratio-only model', async () => {
    localStorage.setItem('studio:selection', JSON.stringify({ providerAlias: 'oa', model: 'gpt-image-2', sizeParams: { size_mode: 'auto', size: 'auto' } }));
    renderStudio();
    await waitFor(() => expect(screen.getByRole('button', { name: '选择比例和分辨率' })).toHaveTextContent('AUTO'));
    fireEvent.click(screen.getByRole('button', { name: '选择供应商' }));
    fireEvent.click(screen.getByRole('option', { name: /volc/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: '选择比例和分辨率' })).not.toHaveTextContent('AUTO'));
  });

  it('restores an explicit custom history mode and regenerates without stale ratio', async () => {
    const fetchMock = mockCompletedBatchAndKeys();
    const originalFetch = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
      const response = await originalFetch(url, init);
      if (url !== sessionJobsPath) return response;
      const { jobs } = await response.json();
      jobs[0].params = { ...jobs[0].params, size_mode: 'custom', size: '2048x2048' };
      return { ...response, json: async () => ({ jobs }) };
    });
    renderStudio();
    fireEvent.click(await screen.findByRole('button', { name: '重新编辑' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '选择比例和分辨率' })).toHaveTextContent('2048×2048'));
    fireEvent.click(screen.getByRole('button', { name: '选择比例和分辨率' }));
    expect(screen.getByRole('radio', { name: '自定义' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: '4:3' })).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(screen.getByRole('button', { name: '再次生成' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/api/studio/jobs')).toBe(true));
    const payload = JSON.parse(String(fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs')![1]!.body));
    expect(payload.params).toMatchObject({ size_mode: 'custom', size: '2048x2048' });
    expect(payload.params).not.toHaveProperty('ratio');
    expect(payload.params).not.toHaveProperty('resolution');
  });
});

describe('Studio video submission', () => {
  it('submits a video job with kind=video and video params', async () => {
    const fetchMock = vi.fn((url: RequestInfo | URL, _init?: RequestInit) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'volc',
            keys: [
              {
                alias: 'volc',
                provider: 'seedream',
                access_key: 'ark...key',
                secret_key: null,
                capabilities: ['portrait'],
                modalities: ['image'],
                models: [{ name: '图片 4.7', id: 'doubao-seedream-4-5-251128' }],
                notes: '',
                created_at: '2026-05-25T00:00:00Z',
                is_default: true,
              },
              {
                alias: 'vvolc',
                provider: 'volcengine_video',
                access_key: 'ark...vkey',
                secret_key: null,
                capabilities: [],
                modalities: ['video'],
                models: [{ name: 'Seedance 2.0 Fast', id: 'doubao-seedance-2-0-fast-260128', protocol: 'seedance' }],
                notes: '',
                created_at: '2026-05-25T00:00:00Z',
                is_default: false,
              },
            ],
          }),
        } as any);
      }
      if (url === sessionJobsPath) {
        return Promise.resolve({ ok: true, json: async () => ({ jobs: [] }) } as any);
      }
      if (url === '/api/studio/jobs') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            job_id: 'job-v1', character_id: '', prompt: 'p', submitted_at: new Date().toISOString(),
            model: 'doubao-seedance-2-0-fast-260128', params: {}, output_paths: [],
            status: 'pending', error: null, kind: 'video', namespace: 'studio',
          }),
        } as any);
      }
      return Promise.resolve({ ok: true, json: async () => ({}) } as any);
    });
    globalThis.fetch = fetchMock as any;

    renderStudio();

    // 切到视频生成（kind 弹窗）→ provider 自动收敛到声明了 video 能力的 key（vvolc / seedance 模型）。
    fireEvent.click(await screen.findByRole('button', { name: '选择生成模式' }));
    fireEvent.click(screen.getByRole('option', { name: /^视频$/ }));

    const textarea = screen.getByLabelText('视频提示词');
    typePrompt(textarea, '一段电影质感的镜头');
    fireEvent.click(screen.getByLabelText('生成'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/studio/jobs', expect.any(Object)));
    const studioCall = fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs');
    const body = JSON.parse(String(studioCall![1]!.body));
    expect(body).toMatchObject({
      kind: 'video',
      // 上游 generate_audio 默认 true：音频关闭也必须显式发 false，省略字段≠关闭。
      params: expect.objectContaining({
        duration: 5,
        resolution: '720p',
        generate_audio: false,
        estimated_cost_cny: 3.996,
      }),
    });
  });

  it('submits an i2v video job with a reference image → params.reference_images + frame_mode', async () => {
    if (!URL.createObjectURL) {
      (URL as any).createObjectURL = () => 'blob:stub';
      (URL as any).revokeObjectURL = () => {};
    }
    const fetchMock = vi.fn((url: RequestInfo | URL, _init?: RequestInit) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'vvolc',
            keys: [
              {
                alias: 'vvolc',
                provider: 'volcengine_video',
                access_key: 'ark...vkey',
                secret_key: null,
                capabilities: [],
                modalities: ['video'],
                models: [{ name: 'Seedance 2.0 Fast', id: 'doubao-seedance-2-0-fast-260128', protocol: 'seedance' }],
                notes: '',
                created_at: '2026-05-25T00:00:00Z',
                is_default: true,
              },
            ],
          }),
        } as any);
      }
      if (url === sessionJobsPath) {
        return Promise.resolve({ ok: true, json: async () => ({ jobs: [] }) } as any);
      }
      if (url === '/api/uploads') {
        return Promise.resolve({ ok: true, json: async () => ({ path: '/uploads/ref-first.png' }) } as any);
      }
      if (url === '/api/studio/jobs') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            job_id: 'job-v2', character_id: '', prompt: 'p', submitted_at: new Date().toISOString(),
            model: 'doubao-seedance-2-0-fast-260128', params: {}, output_paths: [],
            status: 'pending', error: null, kind: 'video', namespace: 'studio',
          }),
        } as any);
      }
      return Promise.resolve({ ok: true, json: async () => ({}) } as any);
    });
    globalThis.fetch = fetchMock as any;

    renderStudio();

    // 切到视频生成（kind 弹窗）→ 默认生成方式=首尾帧，渲染「上传首帧/尾帧」双槽。
    fireEvent.click(await screen.findByRole('button', { name: '选择生成模式' }));
    fireEvent.click(screen.getByRole('option', { name: /^视频$/ }));

    // 通过上传按钮找到首帧槽，附一张参考图。
    const srcLabel = await screen.findByLabelText('上传首帧');
    const inputId = srcLabel.getAttribute('aria-controls')!;
    const srcInput = document.getElementById(inputId) as HTMLInputElement;
    const refFile = new File(['x'], 'first.png', { type: 'image/png' });
    fireEvent.change(srcInput, { target: { files: [refFile] } });

    const textarea = screen.getByLabelText('视频提示词');
    typePrompt(textarea, '一段电影质感的镜头');
    fireEvent.click(screen.getByLabelText('生成'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/studio/jobs', expect.any(Object)));
    const studioCall = fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs');
    const body = JSON.parse(String(studioCall![1]!.body));
    // frame_mode 按帧数推导：仅首帧 → first。
    expect(body.params.reference_images).toEqual(['/uploads/ref-first.png']);
    expect(body.params.frame_mode).toBe('first');
  });

  it('blocks last-frame-only submission for Seedance（尾帧必须配首帧）', async () => {
    if (!URL.createObjectURL) {
      (URL as any).createObjectURL = () => 'blob:stub';
      (URL as any).revokeObjectURL = () => {};
    }
    const fetchMock = vi.fn((url: RequestInfo | URL, _init?: RequestInit) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'vvolc',
            keys: [
              {
                alias: 'vvolc',
                provider: 'volcengine_video',
                access_key: 'ark...vkey',
                secret_key: null,
                capabilities: [],
                modalities: ['video'],
                models: [{ name: 'Seedance 2.0 Fast', id: 'doubao-seedance-2-0-fast-260128', protocol: 'seedance' }],
                notes: '',
                created_at: '2026-05-25T00:00:00Z',
                is_default: true,
              },
            ],
          }),
        } as any);
      }
      if (url === sessionJobsPath) {
        return Promise.resolve({ ok: true, json: async () => ({ jobs: [] }) } as any);
      }
      if (url === '/api/uploads') {
        return Promise.resolve({ ok: true, json: async () => ({ path: '/uploads/ref-last.png' }) } as any);
      }
      if (url === '/api/studio/jobs') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            job_id: 'job-v3', character_id: '', prompt: 'p', submitted_at: new Date().toISOString(),
            model: 'doubao-seedance-2-0-fast-260128', params: {}, output_paths: [],
            status: 'pending', error: null, kind: 'video', namespace: 'studio',
          }),
        } as any);
      }
      return Promise.resolve({ ok: true, json: async () => ({}) } as any);
    });
    globalThis.fetch = fetchMock as any;

    renderStudio();

    fireEvent.click(await screen.findByRole('button', { name: '选择生成模式' }));
    fireEvent.click(screen.getByRole('option', { name: /^视频$/ }));

    // 只填尾帧（首帧留空）—— Seedance 不支持，应被客户端拦下：提示出现 + 提交禁用 + 不发出图请求。
    const lastLabel = await screen.findByLabelText('上传尾帧');
    const inputId = lastLabel.getAttribute('aria-controls')!;
    const lastInput = document.getElementById(inputId) as HTMLInputElement;
    fireEvent.change(lastInput, { target: { files: [new File(['y'], 'last.png', { type: 'image/png' })] } });

    typePrompt(screen.getByLabelText('视频提示词'), '收束到这一帧');

    expect(await screen.findByTestId('frame-block-hint')).toBeInTheDocument();
    const submitBtn = screen.getByLabelText('生成') as HTMLButtonElement;
    expect(submitBtn).toBeDisabled();

    fireEvent.click(submitBtn);
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalledWith('/api/studio/jobs', expect.any(Object));
  });

  it('regenerates a video job with the full original params, not the current form state', async () => {
    // 原 job：10s / 1080p / 9:16 / 首帧 / 带音频 / 三类参考资产 —— 表单默认值全是另一套（5s/720p/16:9/auto）。
    const fetchMock = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'vvolc',
            keys: [{
              alias: 'vvolc',
              provider: 'volcengine_video',
              access_key: 'ark...vkey',
              secret_key: null,
              capabilities: [],
              modalities: ['video'],
              models: [{ name: 'Seedance 2.0 Fast', id: 'doubao-seedance-2-0-fast-260128', protocol: 'seedance' }],
              notes: '',
              created_at: '2026-05-25T00:00:00Z',
              is_default: true,
            }],
          }),
        } as any);
      }
      if (url === sessionJobsPath && !init?.method) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ jobs: [{
            job_id: 'job-video-done',
            character_id: '',
            prompt: '镜头缓缓推进',
            submitted_at: '2026-06-09T01:00:00Z',
            model: 'doubao-seedance-2-0-fast-260128',
            params: {
              duration: 10,
              resolution: '1080p',
              ratio: '9:16',
              frame_mode: 'first',
              generate_audio: true,
              reference_images: ['/uploads/first.png'],
              reference_videos: ['https://cdn.x/ref.mp4'],
              reference_audios: ['https://cdn.x/ref.mp3'],
            },
            output_paths: ['/tmp/studio/job-video-done/v1.mp4'],
            status: 'done',
            error: null,
            kind: 'video',
            namespace: 'studio',
            alias: 'vvolc',
            provider: 'volcengine_video',
          }] }),
        } as any);
      }
      if (url === '/api/studio/jobs') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            job_id: 'job-video-regen', character_id: '', prompt: '镜头缓缓推进',
            submitted_at: new Date().toISOString(),
            model: 'doubao-seedance-2-0-fast-260128', params: {}, output_paths: [],
            status: 'pending', error: null, kind: 'video', namespace: 'studio',
          }),
        } as any);
      }
      return Promise.resolve({ ok: true, json: async () => ({}) } as any);
    });
    globalThis.fetch = fetchMock as any;

    renderStudio();

    fireEvent.click(await screen.findByRole('button', { name: '再次生成' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/studio/jobs', expect.any(Object)));
    const studioCall = fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs');
    const body = JSON.parse(String(studioCall![1]!.body));
    expect(body.kind).toBe('video');
    expect(body.params).toMatchObject({
      duration: 10,
      resolution: '1080p',
      ratio: '9:16',
      frame_mode: 'first',
      generate_audio: true,
      reference_images: ['/uploads/first.png'],
      reference_videos: ['https://cdn.x/ref.mp4'],
      reference_audios: ['https://cdn.x/ref.mp3'],
    });
    // 没有任何文件需要重新上传 —— 参考资产复用服务器路径。
    expect(fetchMock).not.toHaveBeenCalledWith('/api/uploads', expect.any(Object));
  });

  it.each(['邮差@图片1 参考@视频1，配合@音频1。', '邮差图1 参考视频1，配合音频1。'])('re-edits a video job with every omni reference asset in %s', async prompt => {
    const fetchMock = vi.fn((url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'tokendance',
            keys: [{
              alias: 'tokendance', provider: 'tokendance', access_key: 'key', secret_key: null,
              capabilities: [], modalities: ['video'],
              models: [{ name: 'Seedance 2.0 Mini', id: 'seedance-2.0-mini', protocol: 'seedance' }],
              notes: '', created_at: '2026-08-22T00:00:00Z', is_default: true,
            }],
          }),
        } as any);
      }
      if (url === sessionJobsPath && !init?.method) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ jobs: [{
            job_id: 'job-video-edit', character_id: '',
            prompt,
            submitted_at: '2026-08-22T14:35:52Z', model: 'seedance-2.0-mini',
            params: {
              duration: 15, resolution: '720p', ratio: '9:16',
              reference_images: ['/characters/cao-cao/portrait/v1.png'],
              reference_videos: ['https://cdn.example/reference.mp4'],
              reference_audios: ['/runtime/uploads/reference.mp3'],
            },
            output_paths: ['/projects/ma-jiang-you-xi/videos/triple-win-chaos/versions/v1.mp4'],
            status: 'done', error: null, kind: 'video', namespace: 'video',
            alias: 'tokendance', provider: 'tokendance', project_id: 'p-975dcbf4f3',
            production_id: 'triple-win-chaos',
          }] }),
        } as any);
      }
      if (href.startsWith('/api/raw') || href.startsWith('https://cdn.example/')) {
        const type = href.includes('.mp4') ? 'video/mp4' : href.includes('.mp3') ? 'audio/mpeg' : 'image/png';
        return Promise.resolve({
          ok: true,
          blob: async () => new Blob(['reference'], { type }),
        } as any);
      }
      return Promise.resolve({ ok: true, json: async () => ({}) } as any);
    });
    globalThis.fetch = fetchMock as any;

    renderStudio();
    fireEvent.click(await screen.findByRole('button', { name: '重新编辑' }));

    const editor = await screen.findByLabelText('视频提示词');
    await waitFor(() => {
      expect(editor.querySelector('[data-mention="图1"]')).not.toBeNull();
      expect(editor.querySelector('[data-mention="视频1"]')).not.toBeNull();
      expect(editor.querySelector('[data-mention="音频1"]')).not.toBeNull();
    });
    // 堆叠只叠前几张、角标显示总数；2–3 张点开原地横向展开并展示逐张引用标签
    expect(screen.getByTestId('reference-stack-count')).toHaveTextContent('3');
    fireEvent.click(screen.getByTestId('reference-inline-expand'));
    const panel = screen.getByTestId('reference-images-panel');
    expect(panel).toHaveAttribute('data-inline-expanded', 'true');
    expect(panel.textContent).toContain('图1');
    expect(panel.textContent).toContain('视频1');
    expect(panel.textContent).toContain('音频1');
    expect(fetchMock.mock.calls.filter(([calledUrl]) => String(calledUrl).startsWith('/api/raw'))).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledWith('https://cdn.example/reference.mp4', { credentials: 'omit' });
  });
});

describe('Studio compact mode errors', () => {
  function renderStudioCompact() {
    const { hook } = memoryLocation({ path: '/', static: true });
    return render(
      <Router hook={hook}>
        <Studio compact />
      </Router>,
    );
  }

  it.each([true, false])('显示服务端快照报价，输入提示词不重复计价 compact=%s', async compact => {
    const estimates: unknown[] = [];
    globalThis.fetch = vi.fn(async (url, init) => {
      if (url === '/api/keys') return Response.json({
        default_alias: 'tuzi', keys: [{
          alias: 'tuzi', provider: 'custom', base_url: 'https://api.tu-zi.com',
          billing_group: 'default', capabilities: [], is_default: true,
          models: [{ name: 'GPT Image 2.6 Flare', id: 'gpt-image-2.6-flare', protocol: 'openai' }],
        }],
      });
      if (url === '/api/pricing/estimate') {
        estimates.push(JSON.parse(String(init?.body)));
        return Response.json({ estimated_cost_cny: 0.21 });
      }
      return Response.json({ jobs: [], keys: [], routes: [] });
    }) as typeof fetch;
    if (compact) renderStudioCompact();
    else renderStudio();
    const field = await screen.findByLabelText('图片提示词');
    const sizes = await screen.findByRole('button', { name: '选择比例和分辨率' });
    fireEvent.click(sizes);
    fireEvent.click(screen.getByRole('radio', { name: '1:1' }));
    fireEvent.click(sizes);
    await waitFor(() => expect(screen.getByLabelText('生成')).toHaveAttribute('data-estimate', '约 0.21¥'));
    vi.useFakeTimers();
    try {
      typePrompt(field, '点亮雨夜邮局门口的灯');
      await act(() => vi.advanceTimersByTimeAsync(350));
    } finally {
      vi.useRealTimers();
    }
    expect(estimates).toEqual([expect.objectContaining({
      alias: 'tuzi', model: 'gpt-image-2.6-flare', kind: 'image',
      params: expect.objectContaining({ n: 1 }),
    })]);
    expect(JSON.stringify(estimates)).not.toContain('雨夜邮局');
  });

  it('shows an inline error when compact submission fails instead of failing silently', async () => {
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'volc',
            keys: [{
              alias: 'volc', provider: 'seedream', access_key: 'ak', secret_key: null,
              capabilities: [], models: [{ name: '图片 4.7', id: 'doubao-seedream-4-5-251128' }],
              notes: '', created_at: '2026-05-25T00:00:00Z', is_default: true,
            }],
          }),
        } as any);
      }
      if (url === '/api/studio/jobs') {
        return Promise.resolve({ ok: false, status: 500, json: async () => ({}) } as any);
      }
      return Promise.resolve({ ok: true, json: async () => ({}) } as any);
    }) as any;

    renderStudioCompact();

    const textarea = await screen.findByLabelText('图片提示词');
    typePrompt(textarea, '失败也要有反馈');
    fireEvent.click(screen.getByLabelText('生成'));

    const alert = await screen.findByRole('alert');
    // 5xx 不能断定没建任务：说清可能已提交、再次生成会先核对（errorText 之外，也不带 HTTP 码）
    expect(alert).toHaveTextContent('生成可能已提交');
    expect(alert).not.toHaveTextContent('HTTP');
  });

  it('freezes the same CNY cost snapshot when submitting from compact mode', async () => {
    const fetchMock = vi.fn((url: RequestInfo | URL, _init?: RequestInit) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'volc',
            keys: [{
              alias: 'volc', provider: 'seedream', base_url: null,
              access_key: 'ak', secret_key: null, capabilities: [],
              models: [{
                name: '图片 4.5', id: 'doubao-seedream-4-5-251128', protocol: 'ark',
              }],
              notes: '', created_at: '2026-05-25T00:00:00Z', is_default: true,
            }],
          }),
        } as any);
      }
      if (url === '/api/studio/jobs') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            job_id: 'compact-priced', status: 'pending', submitted_at: '2026-08-28T00:00:00Z',
          }),
        } as any);
      }
      return Promise.resolve({ ok: true, json: async () => ({}) } as any);
    });
    globalThis.fetch = fetchMock as any;
    renderStudioCompact();

    const textarea = await screen.findByLabelText('图片提示词');
    typePrompt(textarea, '首页也要记录费用');
    fireEvent.click(screen.getByLabelText('生成'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/studio/jobs', expect.any(Object)));
    const request = fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs');
    const body = JSON.parse(String(request![1]!.body));
    expect(body.params.estimated_cost_cny).toBe(0.25);
  });
});

describe('Studio 首页深链定位（?job=）', () => {
  it('目标轮加载后 scrollIntoView 定位（无高亮环，避免推移布局）', async () => {
    mockCompletedBatchAndKeys();
    // jsdom 不实现 scrollIntoView，补个 spy 断言定位动作真的发生。
    const scrollSpy = vi.fn();
    (Element.prototype as any).scrollIntoView = scrollSpy;
    const { hook, searchHook } = memoryLocation({ path: '/studio?job=job-studio-1', static: true });
    const { container } = render(
      <Router hook={hook} searchHook={searchHook}>
        <Studio />
      </Router>,
    );
    await waitFor(() => {
      expect(container.querySelector('[data-round-job="job-studio-1"]')).not.toBeNull();
    });
    await waitFor(() => expect(scrollSpy).toHaveBeenCalled());
    expect(container.querySelector('[data-round-job="job-studio-1"]')!.className).not.toContain('ring-primary');
  });

  it('无 ?job= 参数时不定位', async () => {
    mockCompletedBatchAndKeys();
    const scrollSpy = vi.fn();
    (Element.prototype as any).scrollIntoView = scrollSpy;
    const { container } = renderStudio();
    await waitFor(() => {
      expect(container.querySelector('[data-round-job="job-studio-1"]')).not.toBeNull();
    });
    expect(scrollSpy).not.toHaveBeenCalled();
  });
});

describe('Studio 图卡编辑导入参考图', () => {
  it('取图还没结束时重复点击同一张，只下载一次且只占一个槽', async () => {
    const inner = mockCompletedBatchAndKeys();
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    const download = vi.fn(() => pending);
    globalThis.fetch = vi.fn((url: RequestInfo | URL, init?: RequestInit) =>
      String(url).startsWith('/api/gallery/image') ? download() : inner(url, init));
    renderStudio();
    const [edit] = await screen.findAllByRole('button', { name: /^生成结果 \d+ 用作参考$/ });
    fireEvent.click(edit);
    fireEvent.click(edit);
    expect(download).toHaveBeenCalledOnce();
    finish(new Response(new Blob(['image'], { type: 'image/png' })));
    expect(await screen.findByRole('button', { name: '查看参考图大图' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '展开参考素材（2）' })).toBeNull();
  });

  it('点编辑取图成功：参考图追加进输入框（缩略图出现）', async () => {
    const inner = mockCompletedBatchAndKeys();
    // 编辑取图走 /api/gallery/image → blob；其余请求回落通用 mock
    const fetchMock = vi.fn(((url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).startsWith('/api/gallery/image')) {
        return Promise.resolve({
          ok: true,
          blob: async () => new Blob(['fake-png'], { type: 'image/png' }),
        } as any);
      }
      return (inner as any)(url, init);
    }) as any);
    globalThis.fetch = fetchMock as any;
    (globalThis.URL as any).createObjectURL ??= vi.fn(() => 'blob:test');
    (globalThis.URL as any).revokeObjectURL ??= vi.fn();

    renderStudio();
    const editBtns = await screen.findAllByRole('button', { name: /^生成结果 \d+ 用作参考$/ });
    fireEvent.click(editBtns[0]);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining('/api/gallery/image?path='),
      );
    });
    // 追加成功且无失败提示
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('操作行不再有「用作参考」：每张图左下角已有同一动作（飙哥 11-30 定）', async () => {
    mockCompletedBatchAndKeys();
    renderStudio();
    expect(await screen.findAllByRole('button', { name: /^生成结果 \d+ 用作参考$/ })).not.toHaveLength(0);
    expect(screen.queryByRole('button', { name: '用作参考' })).toBeNull();
  });

  it('取图失败（源文件不在）：不弹提示、也不留半张参考图（飙哥指定：这条链路全程静默）', async () => {
    const inner = mockCompletedBatchAndKeys();
    const fetchMock = vi.fn(((url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).startsWith('/api/gallery/image')) {
        return Promise.resolve({ ok: false, status: 403 } as any);
      }
      return (inner as any)(url, init);
    }) as any);
    globalThis.fetch = fetchMock as any;

    renderStudio();
    const editBtns = await screen.findAllByRole('button', { name: /^生成结果 \d+ 用作参考$/ });
    fireEvent.click(editBtns[0]);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/api/gallery/image?path='));
    });
    expect(screen.queryByRole('alert')).toBeNull();
    // 空参考图槽还在（没有塞进半个坏文件）
    expect(screen.getByLabelText('添加参考图')).toBeInTheDocument();
  });
});

describe('Studio 分享生成结果到团队库', () => {
  function mockShareEndpoints() {
    const fetchMock = mockCompletedBatchAndKeys();
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      if (href === '/api/profile') {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ display_name: '老王' }) } as any);
      }
      if (href === '/api/team-libraries') {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => [{
            library_id: 'lib-art', project_id: 'canvas-1', name: '美术库', mount_path: '/tmp/art',
            mounted_at: '2026-09-20T00:00:00Z', reachable: true, asset_count: 0, scanned_at: null,
          }],
        } as any);
      }
      if (href === '/api/team-libraries/lib-art/share') {
        return Promise.resolve({
          ok: true,
          status: 201,
          json: async () => ({
            id: 'ta_1', kind: 'generation', title: 't', author: '老王', tags: [], mime_type: 'image/png',
            bytes: 1, relative_path: 'shared/老王/ta_1', sha256: null, updated_at: '2026-09-23T00:00:00Z',
            reproducible: true, status: 'ready', model: 'doubao-seedream-4-5-251128', cost_cny: 0.63,
          }),
        } as any);
      }
      return fallback(url, init);
    });
    return fetchMock;
  }

  it('点第 2 张的分享：来源是该 job 的 output_index 1，默认标题取提示词前 24 字，成功后提示库名', async () => {
    const fetchMock = mockShareEndpoints();
    renderStudio();

    fireEvent.keyDown(await screen.findByRole('button', { name: '生成结果 2 的更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByLabelText('分享生成结果 2'));
    expect(await screen.findByText('分享到团队库')).toBeInTheDocument();
    expect(screen.getByLabelText('标题')).toHaveValue(
      '一个身披白床单的幽灵般的身影在上海某城市公园的儿童游乐场玩耍，她戴着太阳镜，没有眼。背景是万圣节夜森。'.slice(0, 24),
    );
    const preview = document.querySelector('img[src*="v2.png"]');
    expect(preview).not.toBeNull();

    const shareButton = screen.getByRole('button', { name: '分享' });
    await waitFor(() => expect(shareButton).not.toBeDisabled());
    fireEvent.click(shareButton);

    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/api/team-libraries/lib-art/share')).toBe(true));
    const call = fetchMock.mock.calls.find(([url]) => url === '/api/team-libraries/lib-art/share')!;
    expect(JSON.parse(String(call[1]!.body)).source).toEqual({
      kind: 'job_output', job_id: 'job-studio-1', output_index: 1,
    });
    expect(await screen.findByText('已分享到 美术库')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('分享到团队库')).not.toBeInTheDocument());
  });
});

function recipe(overrides: Partial<GenerationRecipe> = {}): GenerationRecipe {
  return {
    mode: 'image',
    model: 'gpt-image-2',
    provider: 'openai',
    alias: 'oa',
    final_prompt: '橘猫坐在窗台',
    draft_prompt: null,
    params: { size_mode: 'ratio', ratio: '3:4', resolution: '2K', n: 2 },
    inputs: [{ order: 0, role: 'reference', kind: 'image', sha256: 'a'.repeat(64), mime_type: 'image/png' }],
    cost_cny: 0.21,
    cost_basis: 'actual',
    submitted_at: '2026-09-20T10:00:00Z',
    ...overrides,
  };
}

function generationAsset(snapshot: GenerationRecipe): CreationAsset {
  return {
    asset_id: 'gen-1', kind: 'generation', title: '窗台橘猫', tags: [], project_ids: [], category: null,
    created_at: '2026-09-20T00:00:00Z', updated_at: '2026-09-20T00:00:00Z', last_used_at: null,
    content: {
      kind: 'generation',
      media: { kind: 'media', path: 'creation-assets/blobs/b.png', mime_type: 'image/png', bytes: 3, sha256: 'b'.repeat(64), filename: 'cat.png' },
      snapshot,
    },
  };
}

function mockPanelEndpoints(keys?: unknown, inputResponse?: (order: number) => Promise<any>) {
  const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
  const fallback = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((url: RequestInfo | URL, init?: RequestInit) => {
    const href = String(url);
    if (href === '/api/library') return Promise.resolve({ ok: true, json: async () => ({
      subjects: [], items: {}, folders: [{ id: 'fld-choice', name: '包装终稿', parent_id: null, item_ids: [] }],
    }) } as any);
    if (keys === 'never' && href === '/api/keys') return new Promise(() => {});
    if (keys && href === '/api/keys') return Promise.resolve({ ok: true, json: async () => keys } as any);
    if (inputResponse && href.startsWith('/api/creation-assets/gen-1/inputs/')) {
      return inputResponse(Number(href.split('/').pop()));
    }
    if (href.startsWith('/api/canvas/project-options')) return Promise.resolve({ ok: true, json: async () => [] } as any);
    if (href.startsWith('/api/creation-assets?')) return Promise.resolve({ ok: true, json: async () => ({ revision: 1, assets: [] }) } as any);
    if (href.startsWith('/api/creation-assets/gen-1/inputs/')) {
      const order = Number(href.split('/').pop());
      const type = order === 1 ? 'video/mp4' : 'image/png';
      return Promise.resolve({ ok: true, blob: async () => new Blob(['ref'], { type }) } as any);
    }
    return fallback(url, init);
  });
  return fetchMock;
}

async function reproduceViaTeamAction(asset: CreationAsset) {
  const fetchMock = vi.mocked(globalThis.fetch);
  const fallback = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((url, init) => {
    if (url === '/api/team-libraries/lib-art/assets/ta_1/adopt') return Promise.resolve(Response.json({ asset, created: true }));
    if (url === '/api/creation-assets/gen-1/use') return Promise.resolve(Response.json(asset));
    return fallback(url, init);
  });
  await act(async () => { expect(dispatchTeamAssetAction({ action: 'reproduce', library_id: 'lib-art', asset_id: 'ta_1' })).toBe(true); });
}

async function addPanelReferences(files: File[]) {
  await act(async () => {
    await assetPanelProps.current!.onHistoryReference(files.map(file => ({ kind: 'image', read: async () => file })));
  });
}

describe('Studio 来源标题跟着来源对象走（Windows 实测 W3）', () => {
  it('素材库的图当参考后被移除：来源标题一起清空', async () => {
    mockPanelEndpoints();
    renderStudio();
    await screen.findByText('Volcengine Ark');
    fireEvent.click(screen.getByLabelText('打开创作资产'));
    fireEvent.mouseDown(await screen.findByRole('tab', { name: '素材库' }));
    await waitFor(() => expect(assetPanelProps.current?.onHistoryReference).toBeTypeOf('function'));
    const file = new File(['png'], '雨夜电影感.png', { type: 'image/png' });
    await addPanelReferences([file]);
    await waitFor(() => expect(readStudioDraft()?.promptAssetSourceTitle).toBe('雨夜电影感.png'));

    const [item] = screen.getAllByTestId('reference-stack-item');
    fireEvent.mouseEnter(item);  // 移除按钮只在悬停的缩略图右上角出现
    fireEvent.click(screen.getByRole('button', { name: '移除参考素材 1' }));
    await waitFor(() => expect(screen.queryAllByTestId('reference-stack-item')).toHaveLength(0));
    await waitFor(() => expect(readStudioDraft()?.promptAssetSourceTitle ?? null).toBeNull());
  });

  it('HEIC 参考在后台换成 JPEG 后来源标题还在；再移除才清空', async () => {
    const fetchMock = mockPanelEndpoints();
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      if (href === '/api/uploads') return Promise.resolve({ ok: true, json: async () => ({ path: '/tmp/up/photo.jpg' }) } as any);
      if (href.startsWith('/api/raw?')) return Promise.resolve({ ok: true, blob: async () => new Blob(['jpg'], { type: 'image/jpeg' }) } as any);
      return fallback(url, init);
    });
    renderStudio();
    await screen.findByText('Volcengine Ark');
    fireEvent.click(screen.getByLabelText('打开创作资产'));
    fireEvent.mouseDown(await screen.findByRole('tab', { name: '素材库' }));
    await waitFor(() => expect(assetPanelProps.current?.onHistoryReference).toBeTypeOf('function'));
    const heic = new File(['heic'], 'photo.heic', { type: 'image/heic' });
    await addPanelReferences([heic]);
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/raw?'))).toBe(true));
    await waitFor(() => expect(readStudioDraft()?.referenceImages?.[0]?.name).toBe('photo.jpg'));  // 已换成 JPEG
    expect(readStudioDraft()?.promptAssetSourceTitle).toBe('photo.heic');

    const [item] = screen.getAllByTestId('reference-stack-item');
    fireEvent.mouseEnter(item);
    fireEvent.click(screen.getByRole('button', { name: '移除参考素材 1' }));
    await waitFor(() => expect(readStudioDraft()?.promptAssetSourceTitle ?? null).toBeNull());
  });


});

describe('Studio 复刻生成资产', () => {
  it('输入框为空时直接填入提示词、模型、参数与参考图，来源记为资产标题', async () => {
    const fetchMock = mockPanelEndpoints();
    renderStudio();
    await screen.findByText('Volcengine Ark');

    await reproduceViaTeamAction(generationAsset(recipe()));

    const editor = screen.getByLabelText('图片提示词');
    await waitFor(() => expect(editor.textContent).toContain('橘猫坐在窗台'));
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/creation-assets/gen-1/inputs/0')).toBe(true);
    expect(screen.getByTestId('reference-images-panel').querySelector('img')).not.toBeNull();
    expect(screen.getByLabelText('选择模型')).toHaveTextContent('GPT Image 2');
    expect(screen.getByRole('button', { name: '选择比例和分辨率' })).toHaveTextContent('3:4');
    expect(readStudioDraft()?.promptAssetSourceTitle).toBe('窗台橘猫');
    expect(readStudioDraft()?.count).toBe(2);
    expect(screen.queryByText(/本机没有/)).not.toBeInTheDocument();
  });

  it('已有输入时直接覆盖，不弹确认；「已替换当前输入」的撤销还原原输入', async () => {
    mockPanelEndpoints();
    renderStudio();
    await screen.findByText('Volcengine Ark');
    const editor = screen.getByLabelText('图片提示词');
    typePrompt(editor, '我正在写的');

    await reproduceViaTeamAction(generationAsset(recipe()));
    await waitFor(() => expect(editor.textContent).toContain('橘猫坐在窗台'));
    expect(editor.textContent).not.toContain('我正在写的');
    expect(screen.queryByText('覆盖当前输入？')).not.toBeInTheDocument();

    const notice = await screen.findByTestId('studio-replaced-notice');
    expect(notice).toHaveTextContent('已替换当前输入');
    fireEvent.click(within(notice).getByRole('button', { name: '撤销' }));
    await waitFor(() => expect(editor.textContent).toContain('我正在写的'));
    expect(editor.textContent).not.toContain('橘猫坐在窗台');
  });

  it('本机没有配方模型：模型位空着、生成禁用、常驻提示连同配方提示；选了模型后提示消失', async () => {
    mockPanelEndpoints();
    renderStudio();
    await screen.findByText('Volcengine Ark');

    await reproduceViaTeamAction(generationAsset(recipe({
      model: 'seedream-9',
      provider: 'seedream',
      alias: 'far-away',
      inputs: [
        { order: 0, role: 'reference', kind: 'image', sha256: 'a'.repeat(64), mime_type: 'image/png' },
        { order: 1, role: 'mask', kind: 'image', sha256: 'c'.repeat(64), mime_type: 'image/png' },
      ],
    })));

    const editor = screen.getByLabelText('图片提示词');
    await waitFor(() => expect(editor.textContent).toContain('橘猫坐在窗台'));
    const notice = screen.getByTestId('studio-recipe-notice');
    expect(notice).toHaveTextContent('本机没有 seedream-9');
    expect(notice).toHaveTextContent('遮罩参考未带入');
    expect(screen.getByLabelText('选择模型')).toHaveTextContent('选择模型');
    expect(screen.getByLabelText('生成')).toBeDisabled();

    fireEvent.click(screen.getByLabelText('选择模型'));
    fireEvent.click(screen.getByRole('option', { name: /图片 4.7/ }));
    await waitFor(() => expect(screen.queryByText('本机没有 seedream-9')).not.toBeInTheDocument());
    expect(screen.getByLabelText('生成')).not.toBeDisabled();
  });

  it('带参考视频的视频配方复刻后进全能参考，参考图与参考视频都不丢', async () => {
    const fetchMock = mockPanelEndpoints({
      default_alias: 'tokendance',
      keys: [{
        alias: 'tokendance', provider: 'tokendance', access_key: 'key', secret_key: null,
        capabilities: [], modalities: ['video'],
        models: [{ name: 'Seedance 2.0 Mini', id: 'seedance-2.0-mini', protocol: 'seedance' }],
        notes: '', created_at: '2026-08-22T00:00:00Z', is_default: true,
      }],
    });
    renderStudio();
    await screen.findByLabelText('选择模型');

    await reproduceViaTeamAction(generationAsset(recipe({
      mode: 'video',
      model: 'seedance-2.0-mini',
      provider: 'tokendance',
      alias: 'tokendance',
      final_prompt: '参考@图片1 和@视频1 做个转场',
      params: { duration: 5, resolution: '720p', ratio: '16:9' },
      inputs: [
        { order: 0, role: 'reference', kind: 'image', sha256: 'a'.repeat(64), mime_type: 'image/png' },
        { order: 1, role: 'reference', kind: 'video', sha256: 'd'.repeat(64), mime_type: 'video/mp4' },
      ],
    })));

    await waitFor(() => expect(screen.getByTestId('reference-stack-count')).toHaveTextContent('2'));
    fireEvent.click(screen.getByTestId('reference-inline-expand'));
    const panel = screen.getByTestId('reference-images-panel');
    expect(panel).toHaveAttribute('data-inline-expanded', 'true');
    expect(panel.textContent).toContain('图1');
    expect(panel.textContent).toContain('视频1');
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/creation-assets/gen-1/inputs/1')).toBe(true);
    expect(readStudioDraft()?.videoMode).toBe('omni');
    expect(readStudioDraft()?.referenceVideos).toHaveLength(1);
  });
});

const IMAGE_AND_VIDEO_KEYS = {
  default_alias: 'volc',
  keys: [
    {
      alias: 'volc', provider: 'seedream', access_key: 'ark...key', secret_key: null, capabilities: ['portrait'],
      models: [
        { name: '图片 5.0 Lite', id: 'doubao-seedream-5-0-260128' },
        { name: '图片 4.7', id: 'doubao-seedream-4-5-251128' },
      ],
      notes: '', created_at: '2026-05-25T00:00:00Z', is_default: true,
    },
    {
      alias: 'tokendance', provider: 'tokendance', access_key: 'key', secret_key: null,
      capabilities: [], modalities: ['video'],
      models: [{ name: 'Seedance 2.0', id: 'doubao-seedance-2-0-260128', protocol: 'seedance' }],
      notes: '', created_at: '2026-08-22T00:00:00Z', is_default: false,
    },
  ],
};

function baseDraft(overrides: Partial<StudioDraft> = {}): StudioDraft {
  return {
    providerAlias: 'volc', model: 'doubao-seedream-5-0-260128', kind: 'image', promptText: '',
    promptAssetSourceTitle: null, referenceImages: [], referenceVideos: [], referenceAudios: [],
    videoFrames: { first: null, last: null }, mjRefs: { image: [], sref: [], cref: [], oref: [] },
    mjParams: { ...(readStudioDraft()?.mjParams ?? {}) } as StudioDraft['mjParams'],
    sizeParams: {}, count: 1, quality: 'low',
    videoMode: 'firstlast', duration: 5, videoResolution: '720p', videoRatio: '16:9', videoQuality: 'std',
    videoCount: 1, generateAudio: false,
    ...overrides,
  };
}

function pickKind(label: '图片' | '视频') {
  fireEvent.click(screen.getByLabelText('选择生成模式'));
  fireEvent.click(screen.getByRole('option', { name: label }));
}

describe('Studio 模型选择按模态收敛（界面显示 = 实际提交）', () => {
  it.each([false, true])('切回首尾帧后不上传隐藏的参考音视频，保留全能参考草稿，compact=%s', async compact => {
    const fetchMock = mockPanelEndpoints(IMAGE_AND_VIDEO_KEYS);
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: RequestInfo | URL, init?: RequestInit) => {
      if (url === '/api/studio/jobs') return Promise.resolve(Response.json({
        job_id: 'job-video', status: 'pending', submitted_at: '2026-09-23T00:00:00Z',
      }));
      return fallback(url, init);
    });
    updateStudioView({ inputMode: 'video' });
    writeStudioDraft(baseDraft({
      providerAlias: 'tokendance', model: 'doubao-seedance-2-0-260128', kind: 'video',
      promptText: '雨街', videoMode: 'firstlast',
      referenceVideos: [new File(['v'], 'v.mp4', { type: 'video/mp4' })],
      referenceAudios: [new File(['a'], 'a.wav', { type: 'audio/wav' })],
    }));
    const { hook } = memoryLocation({ path: compact ? '/' : '/studio', static: true });
    render(<Router hook={hook}><Studio compact={compact} /></Router>);
    await waitFor(() => expect(screen.getByLabelText('生成')).toBeEnabled());
    fireEvent.click(screen.getByLabelText('生成'));
    const submitted = () => fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs');
    await waitFor(() => expect(submitted()).toBeDefined());
    const params = JSON.parse(String(submitted()![1]!.body)).params;
    expect(params).not.toHaveProperty('reference_videos');
    expect(params).not.toHaveProperty('reference_audios');
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/uploads')).toBe(false);
    expect(readStudioDraft()?.referenceVideos).toHaveLength(1);
    expect(readStudioDraft()?.referenceAudios).toHaveLength(1);
  });

  it.each([false, true])('视频切回图片后提交的 model 就是界面显示的模型，compact=%s', async (compact) => {
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: RequestInfo | URL, init?: RequestInit) => {
      if (url === '/api/keys') return Promise.resolve({ ok: true, json: async () => IMAGE_AND_VIDEO_KEYS } as any);
      if (url === '/api/studio/jobs') {
        return Promise.resolve({ ok: true, json: async () => ({ job_id: 'job-x', status: 'pending', submitted_at: '2026-09-23T00:00:00Z' }) } as any);
      }
      return fallback(url, init);
    });
    const { hook } = memoryLocation({ path: compact ? '/' : '/studio', static: true });
    render(<Router hook={hook}><Studio compact={compact} /></Router>);
    await waitFor(() => expect(screen.getByLabelText('选择模型')).toHaveTextContent('图片 5.0 Lite'));

    pickKind('视频');
    await waitFor(() => expect(screen.getByLabelText('选择模型')).toHaveTextContent('Seedance 2.0'));
    pickKind('图片');
    await waitFor(() => expect(screen.getByLabelText('选择模型')).toHaveTextContent('图片 5.0 Lite'));

    typePrompt(screen.getByLabelText('图片提示词'), '一座城堡');
    await waitFor(() => expect(screen.getByLabelText('生成')).not.toBeDisabled());
    fireEvent.click(screen.getByLabelText('生成'));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/api/studio/jobs')).toBe(true));
    const payload = JSON.parse(String(fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs')![1]!.body));
    expect(payload.alias).toBe('volc');
    expect(payload.model).toBe('doubao-seedream-5-0-260128');
  });
});

describe('Studio 分享：边界', () => {
  function mockJobs(jobs: unknown[], libraries: unknown[] = []) {
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      if (href === sessionJobsPath) return Promise.resolve({ ok: true, json: async () => ({ jobs: jobs }) } as any);
      if (href === '/api/profile') return Promise.resolve({ ok: true, status: 200, json: async () => ({ display_name: '老王' }) } as any);
      if (href === '/api/team-libraries') return Promise.resolve({ ok: true, status: 200, json: async () => libraries } as any);
      return fallback(url, init);
    });
  }
  const studioJob = (overrides: Record<string, unknown>) => ({
    job_id: 'job-s', character_id: '', prompt: '分享边界', submitted_at: '2026-09-23T01:00:00Z',
    model: 'doubao-seedream-4-5-251128', params: {}, output_paths: ['/tmp/studio/job-s/v1.png'],
    status: 'done', error: null, kind: 'image', namespace: 'studio', alias: 'volc', provider: 'seedream',
    ...overrides,
  });

  it('没有可达团队库时点「挂载」就地打开挂载弹窗，不离开创作台', async () => {
    mockJobs([studioJob({})]);
    const { hook, history } = memoryLocation({ path: '/studio', record: true });
    render(<Router hook={hook}><Studio /></Router>);
    fireEvent.keyDown(await screen.findByRole('button', { name: '生成结果 1 的更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByLabelText('分享生成结果 1'));
    fireEvent.click(await screen.findByRole('button', { name: '挂载' }));
    expect(await screen.findByRole('dialog', { name: '挂载文件夹' })).toBeInTheDocument();
    expect(history).not.toContain('/settings/libraries');
  });

  it('视频结果分享时对话框里没有预览图', async () => {
    mockJobs([studioJob({ kind: 'video', output_paths: ['/tmp/studio/job-s/v1.mp4'], model: 'seedance-2.0-mini' })]);
    renderStudio();
    fireEvent.keyDown(await screen.findByRole('button', { name: '生成结果 1 的更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByLabelText('分享生成结果 1'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.querySelector('img')).toBeNull();
  });

  it('归档来的角色出图记录（非 studio namespace）没有分享按钮', async () => {
    mockJobs([studioJob({ namespace: 'character', params: { archived_from_job_id: 'job-old' } })]);
    renderStudio();
    expect(await screen.findByText('分享边界')).toBeInTheDocument();
    expect(screen.queryByLabelText('分享生成结果 1')).not.toBeInTheDocument();
  });
});

describe('Studio 复刻：边界', () => {
  const file = (name: string, type: string) => new File(['x'], name, { type });

  it.each([
    ['首尾帧', { kind: 'video' as const, videoFrames: { first: file('f.png', 'image/png'), last: null } }],
    ['MJ 参考', { mjRefs: { image: [], sref: [file('s.png', 'image/png')], cref: [], oref: [] } }],
    ['参考音频', { kind: 'video' as const, videoMode: 'omni' as const, referenceAudios: [file('a.mp3', 'audio/mpeg')] }],
  ])('只有%s、没有提示词时覆盖后也给撤销', async (_label, overrides) => {
    writeStudioDraft(baseDraft(overrides));
    mockPanelEndpoints(IMAGE_AND_VIDEO_KEYS);
    renderStudio();
    await waitFor(() => expect(screen.getByLabelText('选择模型')).not.toHaveTextContent('未配置模型'));
    await reproduceViaTeamAction(generationAsset(recipe({ model: 'doubao-seedream-4-5-251128', provider: 'seedream', alias: 'volc' })));
    expect(await screen.findByTestId('studio-replaced-notice')).toHaveTextContent('已替换当前输入');
  });

  it('提交真正发出后复刻提示条清掉', async () => {
    const fetchMock = mockPanelEndpoints();
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: RequestInfo | URL, init?: RequestInit) => {
      if (url === '/api/uploads') return Promise.resolve({ ok: true, json: async () => ({ path: '/runtime/uploads/r.png' }) } as any);
      if (url === '/api/studio/jobs') {
        return Promise.resolve({ ok: true, json: async () => ({ job_id: 'job-x', status: 'pending', submitted_at: '2026-09-23T00:00:00Z' }) } as any);
      }
      return fallback(url, init);
    });
    renderStudio();
    await screen.findByText('Volcengine Ark');
    await reproduceViaTeamAction(generationAsset(recipe({
      inputs: [
        { order: 0, role: 'reference', kind: 'image', sha256: 'a'.repeat(64), mime_type: 'image/png' },
        { order: 1, role: 'mask', kind: 'image', sha256: 'c'.repeat(64), mime_type: 'image/png' },
      ],
    })));
    expect(await screen.findByText('遮罩参考未带入')).toBeInTheDocument();

    await waitFor(() => expect(screen.getByLabelText('生成')).not.toBeDisabled());
    fireEvent.click(screen.getByLabelText('生成'));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/api/studio/jobs')).toBe(true));
    await waitFor(() => expect(screen.queryByText('遮罩参考未带入')).not.toBeInTheDocument());
  });

  it('参考取回失败时输入框保持原样', async () => {
    mockPanelEndpoints(undefined, async () => new Response('', { status: 404 }));
    const errorToast = vi.spyOn(notify, 'error');
    renderStudio();
    await screen.findByText('Volcengine Ark');
    const editor = screen.getByLabelText('图片提示词');
    typePrompt(editor, '我正在写的');

    await reproduceViaTeamAction(generationAsset(recipe()));
    await waitFor(() => expect(errorToast).toHaveBeenCalledWith(expect.stringMatching(/取回复刻参考素材失败/)));
    expect(editor.textContent).toContain('我正在写的');
    expect(screen.getByLabelText('选择模型')).toHaveTextContent('图片 5.0 Lite');
  });

  it('复刻取参考期间再点「重新编辑」，以后点的为准', async () => {
    mockCompletedBatchAndKeys();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    mockPanelEndpoints(undefined, async () => {
      await gate;
      return { ok: true, blob: async () => new Blob(['ref'], { type: 'image/png' }) };
    });
    renderStudio();
    const reEditButton = await screen.findByRole('button', { name: '重新编辑' });
    await reproduceViaTeamAction(generationAsset(recipe()));
    await waitFor(() => expect(vi.mocked(globalThis.fetch).mock.calls.some(([url]) => url === '/api/creation-assets/gen-1/inputs/0')).toBe(true));

    fireEvent.click(reEditButton);
    const editor = screen.getByLabelText('图片提示词');
    await waitFor(() => expect(editor.textContent).toContain('一个身披白床单'));
    await act(async () => { release(); await gate; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(editor.textContent).toContain('一个身披白床单');
    expect(editor.textContent).not.toContain('橘猫坐在窗台');
  });

  it('模型列表已加载但为空（没配任何 key）：照常填入，提示本机没有该模型，生成禁用', async () => {
    const fetchMock = mockPanelEndpoints({ default_alias: null, keys: [] });
    renderStudio();
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/api/keys')).toBe(true));
    await screen.findByLabelText('选择模型');

    await reproduceViaTeamAction(generationAsset(recipe()));

    const editor = screen.getByLabelText('图片提示词');
    await waitFor(() => expect(editor.textContent).toContain('橘猫坐在窗台'));
    expect(screen.queryByText('模型列表未加载')).not.toBeInTheDocument();
    expect(readStudioDraft()?.referenceImages).toHaveLength(1);
    expect(screen.getByTestId('studio-recipe-notice')).toHaveTextContent('本机没有 gpt-image-2');
    expect(screen.getByLabelText('生成')).toBeDisabled();
  });

  it('模型列表还没加载时不判缺模型，也先不填', async () => {
    const fetchMock = mockPanelEndpoints('never');
    renderStudio();
    await reproduceViaTeamAction(generationAsset(recipe()));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByLabelText('图片提示词').textContent).toBe('');
    expect(screen.queryByText(/本机没有/)).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/inputs/'))).toBe(false);
  });

  it('缺模型的视频配方：alias 收敛到视频 key、模型留空，配方参数保留到选模型之后', async () => {
    mockPanelEndpoints(IMAGE_AND_VIDEO_KEYS);
    renderStudio();
    await screen.findByText('Volcengine Ark');

    await reproduceViaTeamAction(generationAsset(recipe({
      mode: 'video',
      model: 'seedance-3.0-pro',
      provider: 'far',
      alias: 'far',
      final_prompt: '雪夜长街',
      params: { duration: 10, resolution: '1080p', ratio: '21:9' },
      inputs: [],
    })));

    await waitFor(() => expect(screen.getByTestId('studio-recipe-notice')).toHaveTextContent('本机没有 seedance-3.0-pro'));
    await waitFor(() => expect(readStudioDraft()?.providerAlias).toBe('tokendance'));
    expect(readStudioDraft()).toMatchObject({ model: '', kind: 'video', duration: 10, videoResolution: '1080p', videoRatio: '21:9' });
    expect(screen.getByLabelText('生成')).toBeDisabled();

    fireEvent.click(screen.getByLabelText('选择模型'));
    fireEvent.click(screen.getByRole('option', { name: /Seedance 2.0/ }));
    await waitFor(() => expect(screen.queryByText(/本机没有/)).not.toBeInTheDocument());
    expect(readStudioDraft()).toMatchObject({
      providerAlias: 'tokendance',
      model: 'doubao-seedance-2-0-260128',
      duration: 10,
      videoResolution: '1080p',
      videoRatio: '21:9',
    });
  });
});

describe('Studio 生成结果保存为创作资产', () => {
  function mockJobs(jobs?: unknown[]) {
    if (!jobs) mockCompletedBatchAndKeys();
    const fetchMock = mockPanelEndpoints();
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      if (jobs && href === sessionJobsPath) return Promise.resolve({ ok: true, json: async () => ({ jobs: jobs }) } as any);
      if (href === '/api/library/fld-choice/history') {
        return Promise.resolve({ ok: true, status: 201, json: async () => generationAsset(recipe()) } as any);
      }
      return fallback(url, init);
    });
    return fetchMock;
  }
  const studioJob = (overrides: Record<string, unknown>) => ({
    job_id: 'job-s', character_id: '', prompt: '保存边界', submitted_at: '2026-09-24T01:00:00Z',
    model: 'doubao-seedream-4-5-251128', params: {}, output_paths: ['/tmp/studio/job-s/v1.png'],
    status: 'done', error: null, kind: 'image', namespace: 'studio', alias: 'volc', provider: 'seedream',
    ...overrides,
  });
  const fromJobBody = (fetchMock: ReturnType<typeof vi.fn>) => {
    const call = fetchMock.mock.calls.find(([url]) => url === '/api/library/fld-choice/history');
    return call ? JSON.parse(String(call[1]!.body)) : null;
  };

  it('图片结果复制到所选文件夹，来源是该 job 的 output_index（= 结果下标）', async () => {
    const fetchMock = mockJobs();
    renderStudio();

    fireEvent.keyDown(await screen.findByRole('button', { name: '生成结果 2 的更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByLabelText('保存生成结果 2 到资产'));
    expect(assetPanelProps.current!.openLibrary).toBe(true);
    fireEvent.click(await screen.findByRole('button', { name: '包装终稿' }));

    await waitFor(() => expect(fromJobBody(fetchMock)).not.toBeNull());
    expect(fromJobBody(fetchMock)).toMatchObject({ job_id: 'job-studio-1', output_index: 1 });
  });

  it('视频结果按来源下标复制到所选文件夹', async () => {
    const fetchMock = mockJobs([studioJob({ kind: 'video', output_paths: ['/tmp/studio/job-s/v1.mp4'], model: 'seedance-2.0-mini' })]);
    renderStudio();

    fireEvent.keyDown(await screen.findByRole('button', { name: '生成结果 1 的更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByLabelText('保存生成结果 1 到资产'));
    fireEvent.click(await screen.findByRole('button', { name: '包装终稿' }));

    await waitFor(() => expect(fromJobBody(fetchMock)).not.toBeNull());
    expect(fromJobBody(fetchMock)).toMatchObject({ job_id: 'job-s', output_index: 0 });
  });

  it('归档来的记录（非 studio namespace）只存成普通媒体', async () => {
    mockJobs([studioJob({ namespace: 'character', params: { archived_from_job_id: 'job-old' } })]);
    renderStudio();

    fireEvent.keyDown(await screen.findByRole('button', { name: '生成结果 1 的更多操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByLabelText('保存生成结果 1 到资产'));
    expect(await screen.findByText('保存到文件夹')).toBeVisible();
    expect(assetPanelProps.current!.saveRequest).toMatchObject({ kind: 'media', sourcePath: '/tmp/studio/job-s/v1.png' });
    expect(assetPanelProps.current!.saveRequest.source).toBeUndefined();
  });
});

describe('Studio 响应团队资产动作', () => {
  const CANVAS = { schema_version: 2, project_id: 'canvas-1', name: '画布一', created_at: '2026-09-20T00:00:00Z', updated_at: '2026-09-20T00:00:00Z' };
  const CANVAS_2 = { ...CANVAS, project_id: 'canvas-2', name: '画布二' };
  const libraryView = (library_id: string, project_id: string, name: string) => ({
    library_id, project_id, name, mount_path: '/x', mounted_at: '', reachable: true, asset_count: 0, scanned_at: null,
  });
  const ok = (body: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => body } as any);

  /** lib-art 挂在第二个画布上；第二个画布还挂着另一个库，默认会选中它。 */
  function mockTeamEndpoints(mounts = [libraryView('lib-art', 'canvas-2', '美术库')]) {
    const fetchMock = mockPanelEndpoints();
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      if (href === '/api/team-libraries/lib-art/assets/ta_1/adopt') {
        return ok({ asset: generationAsset(recipe()), created: true });
      }
      if (href === '/api/creation-assets/gen-1/use') return ok(generationAsset(recipe()));
      if (href.startsWith('/api/canvas/project-options')) return ok([CANVAS, CANVAS_2]);
      if (href === '/api/gateway-libraries') return ok([]);
      if (href === '/api/team-libraries') return ok(mounts);
      if (href === '/api/team-libraries?project_id=canvas-2') {
        return ok([libraryView('lib-other', 'canvas-2', '场景库'), libraryView('lib-art', 'canvas-2', '美术库')]);
      }
      if (/^\/api\/team-libraries\/[^/]+\/assets(\?|$)/.test(href)) return ok({ entries: [], next_cursor: null });
      if (href.startsWith('/api/team-libraries')) return ok([]);
      return fallback(url, init);
    });
    return fetchMock;
  }

  const adoptCalls = (fetchMock: ReturnType<typeof vi.fn>) =>
    fetchMock.mock.calls.filter(([url]) => url === '/api/team-libraries/lib-art/assets/ta_1/adopt');

  it('「复刻」：认领事件，先采用再按配方填入输入框', async () => {
    const fetchMock = mockTeamEndpoints();
    renderStudio();
    await screen.findByText('Volcengine Ark');

    let claimed = false;
    act(() => { claimed = dispatchTeamAssetAction({ library_id: 'lib-art', asset_id: 'ta_1', action: 'reproduce' }); });
    expect(claimed).toBe(true);

    const editor = screen.getByLabelText('图片提示词');
    await waitFor(() => expect(editor.textContent).toContain('橘猫坐在窗台'));
    const calls = adoptCalls(fetchMock);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0][1]!.body))).toEqual({ project_id: null });
  });

  it('「看看」：打开资产面板的团队栏', async () => {
    mockTeamEndpoints();
    renderStudio();
    await screen.findByText('Volcengine Ark');

    let claimed = false;
    act(() => { claimed = dispatchTeamAssetAction({ library_id: 'lib-art', asset_id: 'ta_1', action: 'open' }); });
    expect(claimed).toBe(true);

    await waitFor(() => expect(screen.getByRole('tab', { name: '素材库' })).toHaveAttribute('aria-selected', 'true'));
    expect(screen.getByLabelText('打开创作资产')).toHaveAttribute('aria-expanded', 'true');
  });

  it('「看看」：已挂载的团队库打开素材库共享区域', async () => {
    mockTeamEndpoints();
    renderStudio();
    await screen.findByText('Volcengine Ark');

    act(() => { dispatchTeamAssetAction({ library_id: 'lib-art', asset_id: 'ta_1', action: 'open' }); });

    expect(await screen.findByRole('button', { name: '团队共享' })).toBeVisible();
    expect(assetPanelProps.current!.openLibrary).toBe(true);
  });

  it('「看看」：没有画布挂着这个库时只给一行提示', async () => {
    mockTeamEndpoints([libraryView('lib-other', 'canvas-1', '场景库')]);
    renderStudio();
    await screen.findByText('Volcengine Ark');

    act(() => { dispatchTeamAssetAction({ library_id: 'lib-art', asset_id: 'ta_1', action: 'open' }); });

    expect(await screen.findByText('没有挂载这个团队库')).toBeInTheDocument();
    expect(screen.getByLabelText('打开创作资产')).toHaveAttribute('aria-expanded', 'false');
  });

  it('「复刻」：采用后先记一次使用再填入', async () => {
    const fetchMock = mockTeamEndpoints();
    renderStudio();
    await screen.findByText('Volcengine Ark');

    act(() => { dispatchTeamAssetAction({ library_id: 'lib-art', asset_id: 'ta_1', action: 'reproduce' }); });

    const editor = screen.getByLabelText('图片提示词');
    await waitFor(() => expect(editor.textContent).toContain('橘猫坐在窗台'));
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    const used = urls.indexOf('/api/creation-assets/gen-1/use');
    expect(used).toBeGreaterThan(urls.indexOf('/api/team-libraries/lib-art/assets/ta_1/adopt'));
    expect(used).toBeLessThan(urls.indexOf('/api/creation-assets/gen-1/inputs/0'));
  });

  it('「复刻」：模型列表还没加载时先记下，加载完补做', async () => {
    const fetchMock = mockTeamEndpoints();
    const withTeam = fetchMock.getMockImplementation()!;
    let releaseKeys = () => {};
    const keysGate = new Promise<void>((resolve) => { releaseKeys = resolve; });
    fetchMock.mockImplementation((url: RequestInfo | URL, init?: RequestInit) => (
      String(url) === '/api/keys' ? keysGate.then(() => withTeam(url, init)) : withTeam(url, init)
    ));
    renderStudio();

    act(() => { dispatchTeamAssetAction({ library_id: 'lib-art', asset_id: 'ta_1', action: 'reproduce' }); });
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/api/creation-assets/gen-1/use')).toBe(true));
    await act(async () => { await Promise.resolve(); });
    const editor = screen.getByLabelText('图片提示词');
    expect(editor.textContent).toBe('');

    await act(async () => { releaseKeys(); await keysGate; });
    await waitFor(() => expect(editor.textContent).toContain('橘猫坐在窗台'));
    expect(adoptCalls(fetchMock)).toHaveLength(1);
  });

  it('采用失败时给提示，输入框不动', async () => {
    const fetchMock = mockTeamEndpoints();
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url) === '/api/team-libraries/lib-art/assets/ta_1/adopt') {
        return Promise.resolve(new Response(JSON.stringify({ detail: { code: 'not_adoptable', message: '这条资产还没同步完整' } }), { status: 409 }));
      }
      return fallback(url, init);
    });
    const errorToast = vi.spyOn(notify, 'error');
    renderStudio();
    await screen.findByText('Volcengine Ark');

    act(() => { dispatchTeamAssetAction({ library_id: 'lib-art', asset_id: 'ta_1', action: 'reproduce' }); });
    await waitFor(() => expect(errorToast).toHaveBeenCalledWith(expect.stringMatching(/这条资产还没同步完整/)));
    expect(screen.getByLabelText('图片提示词').textContent).not.toContain('橘猫坐在窗台');
  });

  it('卸载后不再认领', async () => {
    mockTeamEndpoints();
    const { unmount } = renderStudio();
    await screen.findByText('Volcengine Ark');
    unmount();
    expect(dispatchTeamAssetAction({ library_id: 'lib-art', asset_id: 'ta_1', action: 'open' })).toBe(false);
  });

  it('挂载时处理一次 ?team_asset= 并替换掉查询串（不留历史条目）', async () => {
    const fetchMock = mockTeamEndpoints();
    const { hook, searchHook, history } = memoryLocation({
      path: '/studio?team_asset=lib-art:ta_1&team_action=reproduce',
      record: true,
    });
    render(<Router hook={hook} searchHook={searchHook}><Studio /></Router>);

    const editor = await screen.findByLabelText('图片提示词');
    await waitFor(() => expect(editor.textContent).toContain('橘猫坐在窗台'));
    expect(history).toEqual(['/studio']);
    await act(async () => { await Promise.resolve(); });
    expect(adoptCalls(fetchMock)).toHaveLength(1);
  });

  it('查询串是「看看」时打开团队栏', async () => {
    mockTeamEndpoints();
    const { hook, searchHook, history } = memoryLocation({
      path: '/studio?team_asset=lib-art:ta_1&team_action=open',
      record: true,
    });
    render(<Router hook={hook} searchHook={searchHook}><Studio /></Router>);

    await waitFor(() => expect(screen.getByRole('tab', { name: '素材库' })).toHaveAttribute('aria-selected', 'true'));
    expect(history).toEqual(['/studio']);
  });

  it('非法查询串不动作也不改地址', async () => {
    const fetchMock = mockTeamEndpoints();
    const { hook, searchHook, history } = memoryLocation({ path: '/studio?team_asset=bad&team_action=reproduce', record: true });
    render(<Router hook={hook} searchHook={searchHook}><Studio /></Router>);
    await screen.findByText('Volcengine Ark');
    expect(adoptCalls(fetchMock)).toHaveLength(0);
    expect(history).toEqual(['/studio?team_asset=bad&team_action=reproduce']);
  });
});

describe('Studio「自动」供应商', () => {
  const routes = [
    { id: 'doubao-seedream-5-0-260128', name: '图片 5.0 Lite', modality: 'image', members: [
      { alias: 'volc', provider: 'seedream', base_url: null, model_id: 'doubao-seedream-5-0-260128', name: '图片 5.0 Lite', protocol: null },
    ] },
    { id: 'gpt-image-2', name: 'GPT Image 2', modality: 'image', members: [
      { alias: 'oa', provider: 'openai', base_url: null, model_id: 'gpt-image-2', name: 'GPT Image 2', protocol: null },
      { alias: 'volc', provider: 'seedream', base_url: null, model_id: 'gpt-image-2', name: 'GPT Image 2', protocol: null },
    ] },
  ];

  function withRoutes() {
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
    const fallback = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: RequestInfo | URL, init?: RequestInit) => (
      url === '/api/models'
        ? Promise.resolve({ ok: true, json: async () => ({ models: routes }) } as any)
        : fallback(url, init)
    ));
    return fetchMock;
  }

  it.each([false, true])('没有存档时默认选「自动」，提交不带 alias，compact=%s', async (compact) => {
    const fetchMock = withRoutes();
    const { hook } = memoryLocation({ path: compact ? '/' : '/studio', static: true });
    render(<Router hook={hook}><Studio compact={compact} /></Router>);
    expect(await screen.findByRole('button', { name: '选择供应商' })).toHaveTextContent('全部模型');
    typePrompt(screen.getByLabelText('图片提示词'), '城堡');
    await waitFor(() => expect(screen.getByLabelText('生成')).not.toBeDisabled());
    fireEvent.click(screen.getByLabelText('生成'));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/api/studio/jobs')).toBe(true));
    const payload = JSON.parse(String(fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs')![1]!.body));
    expect(payload.alias).toBeUndefined();
    expect(payload.model).toBe('gpt-image-2');
  });

  it('「自动」的模型列表显示模型介绍', async () => {
    withRoutes();
    renderStudio();
    fireEvent.click(await screen.findByRole('button', { name: '选择模型' }));
    const list = await screen.findByRole('listbox', { name: '选择模型列表' });
    expect(list).toHaveTextContent('GPT Image 2');
    expect(list).toHaveTextContent('稳定的全能型，文字渲染强。');
  });

  it('选了具体厂商仍按该 KEY 提交', async () => {
    localStorage.setItem('studio:selection', JSON.stringify({ providerAlias: 'oa', model: 'gpt-image-2' }));
    const fetchMock = withRoutes();
    renderStudio();
    expect(await screen.findByRole('button', { name: '选择供应商' })).not.toHaveTextContent('全部模型');
    typePrompt(screen.getByLabelText('图片提示词'), '城堡');
    await waitFor(() => expect(screen.getByLabelText('生成')).not.toBeDisabled());
    fireEvent.click(screen.getByLabelText('生成'));
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/api/studio/jobs')).toBe(true));
    const payload = JSON.parse(String(fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs')![1]!.body));
    expect(payload.alias).toBe('oa');
  });
});

it.each([false, true])('停用供应商不进入创作台，启用后刷新可用，compact=%s', async compact => {
  let enabled = false;
  const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
  const fallback = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
    const response = await fallback(url, init);
    if (url !== '/api/keys') return response;
    const payload = await response.json();
    return { ok: true, json: async () => ({ ...payload,
      keys: payload.keys.map((key: { alias: string }) => key.alias === 'volc' ? { ...key, enabled } : key),
    }) };
  });
  const { hook } = memoryLocation({ path: compact ? '/' : '/studio', static: true });
  render(<Router hook={hook}><Studio compact={compact} /></Router>);
  await waitFor(() => expect(screen.getByRole('button', { name: '选择供应商' })).toHaveTextContent('OpenAI'));
  fireEvent.click(screen.getByRole('button', { name: '选择供应商' }));
  expect(screen.queryByRole('option', { name: /volc ·/ })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '选择供应商' }));
  enabled = true;
  act(() => window.dispatchEvent(new Event('atelier:keys-changed')));
  fireEvent.click(screen.getByRole('button', { name: '选择供应商' }));
  expect(await screen.findByRole('option', { name: /volc ·/ })).toBeInTheDocument();
});


describe('历史参数不可用原因', () => {
  it('图片模式下的视频记录提示切换到视频', async () => {
    const fetchMock = mockCompletedBatchAndKeys();
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      const response = await original(url, init);
      if (url !== sessionJobsPath) return response;
      const { jobs } = await response.json();
      jobs[0].kind = 'video';
      return { ...response, json: async () => ({ jobs }) };
    });
    renderStudio();
    expect(await hoverHint(await screen.findByRole('button', { name: '4:3' }))).toHaveTextContent('切换到视频模式后可用');
  });

  it.each([
    ['deleted', '该模型已不可用'],
    ['disabled', '该模型已不可用'],
    ['missing-model', '该模型已不可用'],
  ])('区分模型不可用：%s', async (reason, title) => {
    const fetchMock = mockCompletedBatchAndKeys();
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      const response = await original(url, init);
      if (url !== '/api/keys') return response;
      const db = await response.json();
      if (reason === 'deleted') db.keys = [];
      if (reason === 'disabled') db.keys[0].enabled = false;
      if (reason === 'missing-model') db.keys[0].models = [];
      return { ...response, json: async () => db };
    });
    renderStudio();
    const chip = await waitFor(() => {
      const found = screen.getAllByRole('button').find(element => element.getAttribute('aria-disabled') === 'true');
      expect(found).toBeDefined();
      return found!;
    });
    expect(await hoverHint(chip)).toHaveTextContent(title);
    fireEvent.click(chip);
    expect(chip).toHaveAttribute('aria-disabled', 'true');
  });

  it('模式不一致时提示切换模式，匹配时提示能力不支持', async () => {
    const fetchMock = mockCompletedBatchAndKeys();
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      const response = await original(url, init);
      if (url !== sessionJobsPath) return response;
      const { jobs } = await response.json();
      jobs[0].params.quality = 'high';
      return { ...response, json: async () => ({ jobs }) };
    });
    renderStudio();
    expect(await hoverHint(await screen.findByRole('button', { name: '高' }))).toHaveTextContent('当前模型不支持');
    fireEvent.click(screen.getByRole('button', { name: '选择生成模式' }));
    fireEvent.click(screen.getByRole('option', { name: '视频' }));
    // 「高」的提示仍开着，内容随模式更新；再悬停「4:3」，两条提示同时在场。
    fireEvent.pointerMove(screen.getByRole('button', { name: '4:3' }));
    await waitFor(() => expect(screen.getAllByRole('tooltip').map(tip => tip.textContent))
      .toEqual(['切换到图片模式后可用', '切换到图片模式后可用']));
  });
});

it('素材库多选参考连续追加，满额后保留已有文件', async () => {
  mockCompletedBatchAndKeys();
  mockPanelEndpoints();
  renderStudio();
  await screen.findByText('Volcengine Ark');
  fireEvent.click(screen.getByLabelText('打开创作资产'));
  await waitFor(() => expect(assetPanelProps.current?.onHistoryReference).toBeTypeOf('function'));
  const files = Array.from({ length: 50 }, (_, i) => new File([String(i)], i + '.png', { type: 'image/png' }));
  await addPanelReferences(files.slice(0, 2));
  await waitFor(() => expect(readStudioDraft()?.referenceImages).toEqual(files.slice(0, 2)));
  await addPanelReferences(files.slice(2));
  const full = readStudioDraft()!.referenceImages;
  expect(full.length).toBeLessThan(files.length);
  expect(full).toEqual(files.slice(0, full.length));
  await addPanelReferences([files.at(-1)!]);
  expect(readStudioDraft()!.referenceImages).toEqual(full);
  const requests = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls;
  expect(requests.filter(([url, init]) => (String(url).includes('/adopt') || String(url).includes('/creation-assets')) && init?.method && init.method !== 'GET')).toEqual([]);
});

it('三种生成模式共享顶部会话与筛选，切换后保留查询条件', async () => {
  renderStudio();
  fireEvent.click(await screen.findByRole('button', { name: '筛选' }));
  fireEvent.click(screen.getByRole('option', { name: '视频' }));
  fireEvent.click(screen.getByRole('button', { name: '筛选：视频' }));
  for (const mode of ['Agent', '视频', '图片']) {
    fireEvent.click(screen.getByLabelText('选择生成模式'));
    fireEvent.click(screen.getByRole('option', { name: mode }));
    expect(screen.getByLabelText('切换对话')).toBeVisible();
    expect(screen.getByLabelText('新对话')).toBeVisible();
    expect(screen.getByLabelText('筛选：视频')).toBeVisible();
  }
});

it('共享视频复刻后在设置显示零种子，并随实际提交发送', async () => {
  const { setSharedStudioInput } = await import('./sharedStudioInput');
  const fetchMock = mockPanelEndpoints(IMAGE_AND_VIDEO_KEYS);
  setSharedStudioInput({ kind: 'prompt', generation: {
    schema_version: 1, source_kind: 'shared_canvas', mode: 'video', prompt: '固定种子的海浪',
    model_id: 'doubao-seedance-2-0-260128', provider: 'tokendance',
    params: { seed: 0, duration: 5 }, inputs: [],
  }, inputs: [] });
  renderStudio();
  await waitFor(() => expect(readStudioDraft()?.promptText).toBe('固定种子的海浪'));
  fireEvent.click(screen.getByRole('button', { name: '视频设置' }));
  expect(screen.getByText('随机种子')).toBeInTheDocument();
  expect(screen.getByText('0', { exact: true })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '视频设置' }));
  fireEvent.click(screen.getByLabelText('生成'));
  await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === '/api/studio/jobs')).toBe(true));
  const call = fetchMock.mock.calls.find(([url]) => url === '/api/studio/jobs')!;
  expect(JSON.parse(String(call[1]!.body)).params).toMatchObject({ seed: 0, duration: 5 });
});

it('即梦生成确认前不占历史，取消后可以重新报价，完成后展示积分', async () => {
  const original = globalThis.fetch;
  const issued: string[] = [];
  const deleted: string[] = [];
  const submit = vi.fn();
  globalThis.fetch = vi.fn(async (url, init) => {
    const path = String(url);
    const response = (value: unknown) => new Response(JSON.stringify(value));
    if (path === '/api/keys') return response({ default_alias: 'local', keys: [{
      alias: 'local', provider: 'jimeng_cli', models: [{ id: 'img', name: 'Seedream 5.5', modality: 'image', protocol: 'jimeng_cli' }],
    }] });
    if (path === '/api/jimeng-cli/quotes') {
      const id = 'quote-' + issued.length;
      issued.push(id);
      return response({ quote_id: id, credits: 120, balance: 300, quoted_at: Date.now() / 1000 });
    }
    if (path.startsWith('/api/jimeng-cli/quotes/') && init?.method === 'DELETE') {
      deleted.push(path);
      return new Response(null, { status: 204 });
    }
    if (path === '/api/studio/jobs') {
      const body = JSON.parse(String(init?.body));
      submit(body);
      return response({ ...body, params: { ...body.params, jimeng_credits: 120 }, provider: 'jimeng_cli',
        job_id: 'job-jimeng', submitted_at: new Date().toISOString(), status: 'done',
        output_paths: ['/tmp/fake.png'], namespace: 'studio', kind: 'image' });
    }
    return original(url, init);
  });
  renderStudio();
  await screen.findByRole('button', { name: '选择比例和分辨率' });
  typePrompt(screen.getByLabelText('图片提示词'), '猫');
  for (const accept of [false, true]) {
    await waitFor(() => expect(screen.getByLabelText('生成')).toBeEnabled());
    fireEvent.click(screen.getByLabelText('生成'));
    const modal = await screen.findByRole('alertdialog');
    await within(modal).findByText('将消耗 120 积分');
    expect(screen.queryByTestId('pending-run-meta')).toBeNull();
    expect(submit).not.toHaveBeenCalled();
    fireEvent.click(within(modal).getByRole('button', { name: accept ? '生成' : '取消' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    if (!accept) expect(screen.queryByTestId('pending-run-meta')).toBeNull();
  }
  expect(deleted).toEqual(['/api/jimeng-cli/quotes/quote-0']);
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ params: expect.objectContaining({ jimeng_quote_id: 'quote-1' }) }));
  expect(await screen.findByTestId('round-generation-cost')).toHaveTextContent('120 积分');
});

it('音频模式提交 kind=audio 并对参数执行规整', async () => {
  updateStudioView({ inputMode: 'audio' });
  const original = globalThis.fetch;
  const submitted: Array<Record<string, unknown>> = [];
  globalThis.fetch = vi.fn(async (url, init) => {
    const path = String(url);
    if (path === '/api/keys') {
      return new Response(JSON.stringify({
        default_alias: 'volc',
        keys: [
          {
            alias: 'volc',
            provider: 'volces',
            base_url: 'https://ark.cn-beijing.volces.com/api/v3',
            access_key: 'ak...key',
            secret_key: null,
            capabilities: [],
            models: [
              { id: 'doubao-seedream-5-0-260128', name: 'Seedream 5.0', modality: 'image' },
              { id: 'doubao-seed-audio-1-5', name: 'Seed Audio 1.5', modality: 'audio', protocol: 'ark-audio' },
            ],
            notes: '',
            created_at: '2026-12-01T00:00:00Z',
          },
        ],
      }));
    }
    if (path === '/api/studio/jobs') {
      const body = JSON.parse(String(init?.body));
      submitted.push(body);
      return new Response(JSON.stringify({
        ...body,
        namespace: 'studio',
        status: 'pending',
        job_id: 'job-audio-submit',
        submitted_at: new Date().toISOString(),
        output_paths: [],
      }));
    }
    return original(url, init);
  });

  renderStudio();
  await screen.findByRole('button', { name: '音频设置' });
  expect(screen.queryByTestId('studio-estimate')).toBeNull();
  expect(screen.getByLabelText('生成')).toHaveAttribute('data-estimate', '1¥/分钟');

  fireEvent.click(screen.getByRole('button', { name: '音频设置' }));
  fireEvent.click(within(screen.getByLabelText('选择音量')).getByRole('radio', { name: '2x' }));
  fireEvent.click(screen.getByRole('button', { name: '音频设置' }));

  typePrompt(screen.getByLabelText('音频提示词'), '旁白：欢迎来到海边');
  await waitFor(() => expect(screen.getByLabelText('生成')).toBeEnabled());
  fireEvent.click(screen.getByLabelText('生成'));

  await waitFor(() => expect(submitted).toHaveLength(1));
  expect(submitted[0]).toMatchObject({
    kind: 'audio',
    model: 'doubao-seed-audio-1-5',
    prompt: '旁白：欢迎来到海边',
    params: expect.objectContaining({
      response_format: 'wav',
      speed: 1,
      loudness: 100,
    }),
  });
});
