import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';

import { AssetPanelProvider, useGlobalAssetPanel, type GlobalAssetPanelBridge } from '@/components/assets/AssetPanelContext';
import { Home } from './Home';
import { updateStudioView } from './studioDraft';

/** contentEditable prompt 编辑器没有 .value：落 textContent + input 事件等效键入。 */
function typePrompt(editor: Element, value: string) {
  editor.textContent = value;
  fireEvent.input(editor);
}

beforeEach(() => {
  sessionStorage.clear();
  // 这些用例覆盖手动生成；新用户默认 Agent 另有用例。
  updateStudioView({ inputMode: 'image' });
  globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
    if (url === '/api/keys') {
      return Promise.resolve({ ok: true, json: async () => ({ keys: [], default_alias: null }) } as any);
    }
    if (url === '/api/jobs') {
      return Promise.resolve({ ok: true, json: async () => [] } as any);
    }
    return Promise.resolve({ ok: true, json: async () => ({ items: [] }) } as any);
  }) as any;
});

afterEach(() => {
  vi.restoreAllMocks();
});

function renderHome() {
  const { hook } = memoryLocation({ path: '/', static: true });
  return render(
    <Router hook={hook}>
      <Home />
    </Router>,
  );
}

function renderNavigableHome() {
  const location = memoryLocation({ path: '/', record: true });
  const view = render(
    <Router hook={location.hook}>
      <Home />
    </Router>,
  );
  return { ...view, location };
}

describe('Home', () => {
  it('shows TapNow-style studio prompt on top', async () => {
    renderHome();
    expect(screen.getByText('描述你想生成的图片')).toBeInTheDocument();
    expect(screen.getByText('作品展示')).toBeInTheDocument();
  });

  it('uses the responsive prompt shell on the home page', () => {
    renderHome();

    const shell = screen.getByTestId('studio-prompt-shell');
    expect(shell).toHaveAttribute('data-state', 'expanded');
    expect(shell).toHaveClass('h-auto', 'px-4', 'py-2');
  });

  it('shows skeleton during LOADING', async () => {
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      if (url === '/api/keys') {
        return Promise.resolve({ ok: true, json: async () => ({ keys: [], default_alias: null }) } as any);
      }
      if (url === '/api/jobs') {
        return Promise.resolve({ ok: true, json: async () => [] } as any);
      }
      return new Promise(() => {});
    }) as any;
    const { container } = renderHome();
    await waitFor(() => expect(container.querySelectorAll('[data-skeleton]').length).toBeGreaterThan(0));
  });

  it('shows EMPTY copy when 0 characters', async () => {
    renderHome();
    await waitFor(() => {
      expect(screen.getByText(/还没有作品/)).toBeInTheDocument();
    });
  });

  it('renders masonry images on SUCCESS', async () => {
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      if (url === '/api/keys') {
        return Promise.resolve({ ok: true, json: async () => ({ keys: [], default_alias: null }) } as any);
      }
      if (url === '/api/jobs') {
        return Promise.resolve({ ok: true, json: async () => [] } as any);
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          items: [
            {
              character_id: 'char-a',
              project_id: 'p1',
              asset_slot: 'portrait',
              filename: 'a.png',
              path: 'characters/char-a/portrait/a.png',
              job_id: 'job-portrait-1',
              mtime: 0,
            },
          ],
        }),
      } as any);
    }) as any;
    const { container } = renderHome();
    await waitFor(() => {
      expect(container.querySelectorAll('img').length).toBe(1);
    });
    const img = container.querySelector('img')!;
    expect(img.getAttribute('src')).toContain('characters%2Fchar-a%2Fportrait%2Fa.png');
  });

  it('links gallery images to the matching image detail route', async () => {
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      if (url === '/api/keys') {
        return Promise.resolve({ ok: true, json: async () => ({ keys: [], default_alias: null }) } as any);
      }
      if (url === '/api/jobs') {
        return Promise.resolve({ ok: true, json: async () => [] } as any);
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          items: [
            {
              character_id: 'char-a',
              project_id: 'p1',
              asset_slot: 'promo',
              filename: 'kv.png',
              path: 'characters/char-a/promo/kv.png',
              job_id: 'job-promo-1',
              mtime: 0,
            },
            {
              character_id: 'char-b',
              project_id: null,
              asset_slot: 'portrait',
              filename: 'portrait.png',
              path: 'characters/char-b/portrait/portrait.png',
              job_id: 'job-portrait-2',
              mtime: 1,
            },
          ],
        }),
      } as any);
    }) as any;
    const { container } = renderHome();
    await waitFor(() => {
      expect(container.querySelector('img')).toBeInTheDocument();
    });
    // 点作品先开大图，「在创作台打开」才跳转。
    fireEvent.click(screen.getByRole('button', { name: '查看大图 kv.png' }));
    expect((await screen.findByRole('link', { name: '在创作台打开' })).getAttribute('href')).toBe('/studio?job=job-promo-1');
    fireEvent.click(screen.getByRole('button', { name: '下一张' }));
    await waitFor(() => expect(screen.getByRole('link', { name: '在创作台打开' }).getAttribute('href')).toBe('/studio?job=job-portrait-2'));
  });

  it('links studio-sourced gallery items to the studio page', async () => {
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      if (url === '/api/keys') {
        return Promise.resolve({ ok: true, json: async () => ({ keys: [], default_alias: null }) } as any);
      }
      if (url === '/api/jobs') {
        return Promise.resolve({ ok: true, json: async () => [] } as any);
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          items: [
            {
              character_id: null,
              asset_slot: null,
              source: 'studio',
              filename: 'v1.png',
              path: 'studio/job-x/v1.png',
              job_id: 'job-x',
              mtime: 0,
            },
          ],
        }),
      } as any);
    }) as any;
    const { container } = renderHome();
    await waitFor(() => {
      expect(container.querySelector('img')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: '查看大图 v1.png' }));
    const link = await screen.findByRole('link', { name: '在创作台打开' });
    expect(link.getAttribute('href')).toBe('/studio?job=job-x');
  });

  it('documents the gallery source as recent character asset files', async () => {
    const fetchMock = vi.fn((url: RequestInfo | URL) => {
      if (url === '/api/keys') {
        return Promise.resolve({ ok: true, json: async () => ({ keys: [], default_alias: null }) } as any);
      }
      if (url === '/api/jobs') {
        return Promise.resolve({ ok: true, json: async () => [] } as any);
      }
      return Promise.resolve({ ok: true, json: async () => ({ items: [] }) } as any);
    });
    globalThis.fetch = fetchMock as any;
    renderHome();
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/gallery/recent');
    });
  });

  it('shows ERROR state on fetch failure', async () => {
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      if (url === '/api/keys') {
        return Promise.resolve({ ok: true, json: async () => ({ keys: [], default_alias: null }) } as any);
      }
      if (url === '/api/jobs') {
        return Promise.resolve({ ok: true, json: async () => [] } as any);
      }
      return Promise.reject(new Error('boom'));
    }) as any;
    renderHome();
    await waitFor(() => {
      expect(screen.getByText('暂时拿不到作品')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument();
    });
  });

  it('opens compact prompt menus downward on the home page', async () => {
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'seedream',
            keys: [{
              alias: 'seedream',
              provider: 'seedream',
              access_key: 'ark...key',
              secret_key: null,
              capabilities: ['portrait'],
              models: [{ name: 'Doubao', id: 'doubao' }],
              notes: '',
              created_at: '2026-05-27T00:00:00Z',
              is_default: true,
            }],
          }),
        } as any);
      }
      if (url === '/api/jobs') {
        return Promise.resolve({ ok: true, json: async () => [] } as any);
      }
      return Promise.resolve({ ok: true, json: async () => ({ items: [] }) } as any);
    }) as any;
    renderHome();
    const providerBtn = await screen.findByRole('button', { name: /选择供应商/ });
    // 厂商按钮在 /api/keys 加载完前 disabled（visibleProviders 为空）：点击 disabled
    // 按钮是 no-op、弹窗不开。必须等它启用再点（CI 慢环境下不等必现）。
    await waitFor(() => expect(providerBtn).toBeEnabled());
    fireEvent.click(providerBtn);
    // 弹窗 portal 后定位走 inline fixed：向下弹 = 设 top。
    const panel = await screen.findByRole('listbox', { name: '选择供应商列表' });
    expect(panel).toHaveAttribute('data-toolbar-popover');
    expect(panel).toHaveAttribute('data-side', 'bottom');
  });

  it('anchors compact prompt popovers to their selected trigger on the home page', async () => {
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'seedream',
            keys: [{
              alias: 'seedream',
              provider: 'seedream',
              access_key: 'ark...key',
              secret_key: null,
              capabilities: ['portrait'],
              models: [{ name: 'Doubao', id: 'doubao' }],
              notes: '',
              created_at: '2026-05-27T00:00:00Z',
              is_default: true,
            }],
          }),
        } as any);
      }
      if (url === '/api/jobs') {
        return Promise.resolve({ ok: true, json: async () => [] } as any);
      }
      return Promise.resolve({ ok: true, json: async () => ({ items: [] }) } as any);
    }) as any;

    renderHome();

    const providerBtn = await screen.findByRole('button', { name: /选择供应商/ });
    // 厂商按钮在 /api/keys 加载完前 disabled（visibleProviders 为空）：点击 disabled
    // 按钮是 no-op、弹窗不开。必须等它启用再点（CI 慢环境下不等必现）。
    await waitFor(() => expect(providerBtn).toBeEnabled());
    fireEvent.click(providerBtn);
    const providerPanel = await screen.findByRole('listbox', { name: '选择供应商列表' });
    expect(providerPanel).toHaveAttribute('data-toolbar-popover');
    expect(providerPanel).toHaveAttribute('data-side', 'bottom');

    fireEvent.click(screen.getByRole('button', { name: /选择比例和分辨率/ }));
    const sizePanel = await screen.findByTestId('size-popover');
    expect(sizePanel).toHaveAttribute('data-toolbar-popover');
    expect(sizePanel).toHaveAttribute('data-side', 'bottom');
  });

  it('does not show persisted studio generation rounds on the home page', async () => {
    globalThis.fetch = vi.fn((url: RequestInfo | URL) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'seedream',
            keys: [{
              alias: 'seedream',
              provider: 'seedream',
              access_key: 'ark...key',
              secret_key: null,
              capabilities: ['portrait'],
              models: [{ name: 'Doubao', id: 'doubao' }],
              notes: '',
              created_at: '2026-05-27T00:00:00Z',
              is_default: true,
            }],
          }),
        } as any);
      }
      if (url === '/api/jobs') {
        return Promise.resolve({
          ok: true,
          json: async () => [{
            job_id: 'job-studio-1',
            character_id: 'seedream',
            prompt: '首页不该展示的出图信息',
            submitted_at: '2026-05-27T01:00:00Z',
            model: 'doubao',
            params: {},
            output_paths: ['/tmp/studio/job-studio-1/v1.png'],
            status: 'done',
            error: null,
            kind: 'image',
            namespace: 'studio',
            alias: 'seedream',
            provider: 'seedream',
          }],
        } as any);
      }
      return Promise.resolve({ ok: true, json: async () => ({ items: [] }) } as any);
    }) as any;

    renderHome();

    await waitFor(() => {
      expect(globalThis.fetch as unknown as ReturnType<typeof vi.fn>).toHaveBeenCalledWith('/api/keys');
    });
    expect(screen.queryByRole('img', { name: '首页不该展示的出图信息' })).not.toBeInTheDocument();
  });

  it('creates a studio job from the home prompt and navigates to studio', async () => {
    const fetchMock = vi.fn((url: RequestInfo | URL, _init?: RequestInit) => {
      if (url === '/api/keys') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            default_alias: 'seedream',
            keys: [{
              alias: 'seedream',
              provider: 'seedream',
              access_key: 'ark...key',
              secret_key: null,
              capabilities: ['portrait'],
              models: [{ name: 'Doubao', id: 'doubao' }],
              notes: '',
              created_at: '2026-05-27T00:00:00Z',
              is_default: true,
            }],
          }),
        } as any);
      }
      if (url === '/api/studio/jobs') {
        return Promise.resolve({
          ok: true,
          json: async () => ({ job_id: 'job-home-1', status: 'pending', submitted_at: '2026-05-27T01:00:00Z' }),
        } as any);
      }
      if (url === '/api/jobs') {
        return Promise.resolve({ ok: true, json: async () => [] } as any);
      }
      return Promise.resolve({ ok: true, json: async () => ({ items: [] }) } as any);
    });
    globalThis.fetch = fetchMock as any;
    const { location } = renderNavigableHome();

    await screen.findByText('Volcengine Ark');
    typePrompt(screen.getByLabelText('生图 prompt'), '首页提交跳转');
    fireEvent.click(screen.getByLabelText('生成'));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/studio/jobs', expect.any(Object)));
    await waitFor(() => expect(location.history).toContain('/studio'));
  });

  it('registers the global asset panel bridge on home to import references, prompts, and subjects', async () => {
    (URL as unknown as { createObjectURL?: unknown }).createObjectURL ??= vi.fn(() => 'blob:home-test');
    (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL ??= vi.fn();
    let latestBridge: GlobalAssetPanelBridge | null = null;
    function BridgeObserver() {
      latestBridge = useGlobalAssetPanel()?.bridge ?? null;
      return null;
    }
    const { hook } = memoryLocation({ path: '/', static: true });
    const view = render(
      <Router hook={hook}>
        <AssetPanelProvider>
          <BridgeObserver />
          <Home />
        </AssetPanelProvider>
      </Router>,
    );

    await waitFor(() => expect(latestBridge).not.toBeNull());

    const imgFile = new File(['png'], 'hero.png', { type: 'image/png' });
    await act(async () => {
      await latestBridge!.onHistoryReference([{ kind: 'image', read: async () => imgFile }]);
    });
    expect(await screen.findByText('已加入参考图')).toBeInTheDocument();
    expect(screen.getAllByTestId('reference-stack-item')).toHaveLength(1);

    const textFile = Object.assign(new File(['赛博朋克霓虹雨夜'], 'prompt.txt', { type: 'text/plain' }), {
      text: async () => '赛博朋克霓虹雨夜',
    });
    await act(async () => {
      await latestBridge!.onHistoryReference([{ kind: 'text', read: async () => textFile }]);
    });
    expect(screen.getByLabelText('生图 prompt')).toHaveTextContent('赛博朋克霓虹雨夜');

    await act(async () => {
      latestBridge!.onSubject?.('@xiaoming');
    });
    expect(screen.getByLabelText('生图 prompt')).toHaveTextContent('赛博朋克霓虹雨夜 @xiaoming');

    const audio = vi.fn();
    await act(async () => {
      await latestBridge!.onHistoryReference([{ kind: 'audio', read: audio }]);
    });
    expect(audio).not.toHaveBeenCalled();
    expect(await screen.findByText('当前模式不支持音频参考')).toBeInTheDocument();

    view.rerender(
      <Router hook={hook}>
        <AssetPanelProvider>
          <BridgeObserver />
        </AssetPanelProvider>
      </Router>,
    );
    await waitFor(() => expect(latestBridge).toBeNull());
  });
});
