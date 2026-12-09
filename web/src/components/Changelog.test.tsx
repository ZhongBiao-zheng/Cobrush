import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { ChangelogRow } from './Changelog';
import { AnnouncementDialog } from './AnnouncementDialog';
import { ConnectionInterrupted } from '@/api/connection';
import type { KeyView, RemoteModel } from '@/api/keys';
import type { Announcement } from '@/lib/announcements';
import { CHANGELOG, CURRENT_VERSION } from '@/lib/changelog';

// 已读版本存在服务端 /api/ui-prefs：用内存里的一份假偏好代替。
const SEEN_KEY = 'changelog-seen';
let prefs: Record<string, unknown> = {};

beforeEach(() => {
  prefs = {};
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/ui-prefs') return new Response(JSON.stringify({ prefs }));
    if (url.startsWith('/api/ui-prefs/') && init?.method === 'PUT') {
      prefs = { ...prefs, [decodeURIComponent(url.slice('/api/ui-prefs/'.length))]: JSON.parse(String(init.body)).value };
      return new Response(JSON.stringify({ prefs }));
    }
    return new Response(JSON.stringify({ announcements: [] }));
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ChangelogRow', () => {
  it('首次使用：不弹面板、不亮圆点，并静默记下当前版本', async () => {
    render(<ChangelogRow />);
    expect(screen.queryByTestId('changelog-panel')).not.toBeInTheDocument();
    await waitFor(() => expect(prefs[SEEN_KEY]).toBe(CURRENT_VERSION));
    expect(screen.queryByTestId('changelog-unread-dot')).not.toBeInTheDocument();
  });

  it('读过旧版本后升级：只亮圆点，不自动展开，也不提前标记已读', async () => {
    prefs = { [SEEN_KEY]: '0.0.1' };
    render(<ChangelogRow />);
    expect(await screen.findByTestId('changelog-unread-dot')).toBeInTheDocument();
    expect(screen.queryByTestId('changelog-panel')).not.toBeInTheDocument();
    expect(prefs[SEEN_KEY]).toBe('0.0.1');
  });

  it('打开即记为已读，圆点消失，重新进入时不再亮', async () => {
    prefs = { [SEEN_KEY]: '0.0.1' };
    const { unmount } = render(<ChangelogRow />);
    await screen.findByTestId('changelog-unread-dot');
    fireEvent.click(screen.getByTestId('changelog-trigger'));
    expect(screen.queryByTestId('changelog-unread-dot')).not.toBeInTheDocument();
    await waitFor(() => expect(prefs[SEEN_KEY]).toBe(CURRENT_VERSION));
    unmount();
    render(<ChangelogRow />);
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.filter(([url]) => url === '/api/ui-prefs')).toHaveLength(2));
    expect(screen.queryByTestId('changelog-unread-dot')).not.toBeInTheDocument();
  });

  it('弹窗列出全部版本条目', () => {
    render(<ChangelogRow />);
    fireEvent.click(screen.getByTestId('changelog-trigger'));
    const panel = within(screen.getByTestId('changelog-panel'));
    for (const e of CHANGELOG) {
      expect(panel.getByText(`v${e.version}`)).toBeInTheDocument();
      expect(panel.getByText(e.headline)).toBeInTheDocument();
    }
  });
});

describe('AnnouncementDialog 快速添加', () => {
  const nb3Announcement: Announcement = {
    id: '2026-12-nano-banana-3',
    date: '2026-12-09',
    version: CURRENT_VERSION,
    title: 'Nano Banana 3 上线',
    summary: 'Google 新一代图像模型',
    imageUrl: 'https://example.com/nb3.png',
    models: [{ name: 'Nano Banana 3', ids: ['gemini-nano-banana-3', 'google/gemini-nano-banana-3'] }],
  };
  const makeKey = (alias: string, provider: string, base_url: string | null, enabled = true): KeyView => ({
    alias, provider, enabled, base_url, access_key: '***', secret_key: null, capabilities: [], models: [], notes: '', created_at: '',
  });
  const remoteNb3 = (id: string): RemoteModel => ({
    id, name: 'Nano Banana 3', modality: 'image', category: 'image', protocol: null, input_modalities: ['text', 'image'],
  });

  it('只扫描已启用且支持模型列表的供应商，只列出拉取成功且匹配到的项，并限制并发', async () => {
    const keys: KeyView[] = [
      makeKey('Tuzi', 'custom', 'https://api.tu-zi.com'),
      makeKey('Broken', 'custom', 'https://broken.example.com/v1'),
      makeKey('OpenRouter', 'openrouter', 'https://openrouter.ai/api/v1'),
      makeKey('NoMatch', 'seedream', 'https://ark.cn-beijing.volces.com/api/v3'),
      makeKey('Disabled', 'evolink', 'https://api.evolink.ai/v1', false),
      makeKey('ComfyUI', 'comfyui', 'http://127.0.0.1:8188'),
      makeKey('即梦 CLI', 'jimeng_cli', null),
      makeKey('chatgpt', 'chatgpt', null),
    ];
    let inFlight = 0;
    let peakInFlight = 0;
    const requestedAliases: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/keys') return new Response(JSON.stringify({ keys }), { headers: { 'Content-Type': 'application/json' } });
      if (url === '/api/keys/models-preview') {
        const { alias } = JSON.parse(String(init?.body)) as { alias: string };
        requestedAliases.push(alias);
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, 10));
        inFlight--;
        if (alias === 'Broken') return new Response(JSON.stringify({ detail: '上游 502' }), { status: 502 });
        if (alias === 'Tuzi') return new Response(JSON.stringify({ models: [remoteNb3('gemini-nano-banana-3')], total: 1, excluded: 0 }));
        if (alias === 'OpenRouter') return new Response(JSON.stringify({ models: [remoteNb3('google/gemini-nano-banana-3')], total: 1, excluded: 0 }));
        return new Response(JSON.stringify({ models: [], total: 0, excluded: 0 }));
      }
      return new Response(JSON.stringify({}));
    }));

    render(<AnnouncementDialog announcement={nb3Announcement} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /快速添加/ }));

    expect(await screen.findByText('添加到供应商')).toBeInTheDocument();
    expect(screen.getByText('gemini-nano-banana-3')).toBeInTheDocument();
    expect(screen.getByText('google/gemini-nano-banana-3')).toBeInTheDocument();
    expect(screen.queryByText(/拉取模型列表失败/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Broken/)).not.toBeInTheDocument();
    expect(screen.queryByText(/NoMatch/)).not.toBeInTheDocument();
    expect(screen.queryByText(/ComfyUI/)).not.toBeInTheDocument();
    expect(requestedAliases).toEqual(['Tuzi', 'Broken', 'OpenRouter', 'NoMatch']);
    expect(peakInFlight).toBeLessThanOrEqual(3);
  });

  it('本机连接中断时在弹窗内直接提示连接错误，不伪装成所有供应商失败', async () => {
    const keys: KeyView[] = [makeKey('Tuzi', 'custom', 'https://api.tu-zi.com')];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/keys') return new Response(JSON.stringify({ keys }), { headers: { 'Content-Type': 'application/json' } });
      if (url === '/api/keys/models-preview') throw new ConnectionInterrupted('当前页面只读，请先接管编辑。');
      return new Response(JSON.stringify({}));
    }));

    render(<AnnouncementDialog announcement={nb3Announcement} onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: /快速添加/ }));

    expect(await screen.findByRole('alert')).toHaveTextContent('当前页面只读，请先接管编辑。');
    expect(screen.queryByText('添加到供应商')).not.toBeInTheDocument();
  });
});
