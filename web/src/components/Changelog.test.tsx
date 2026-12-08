import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { ChangelogRow } from './Changelog';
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
