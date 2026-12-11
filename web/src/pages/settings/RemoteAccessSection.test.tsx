import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { RemoteAccessRow } from './RemoteAccessSection';

describe('RemoteAccessRow', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('未检测到 Tailscale 时关闭并禁用开关，提示「Tailscale 未启动」且支持重新检测恢复', async () => {
    let detected = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('/api/remote-access');
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { enabled: boolean };
        return new Response(JSON.stringify({
          detected,
          enabled: body.enabled && detected,
          url: body.enabled && detected ? 'http://100.64.0.9:5174' : null,
          error: null,
        }));
      }
      return new Response(JSON.stringify({
        detected,
        enabled: false,
        url: null,
        error: null,
      }));
    }));

    render(<RemoteAccessRow />);
    expect(await screen.findByText('Tailscale 未启动')).toBeInTheDocument();
    const toggle = screen.getByRole('switch', { name: 'Tailscale 远程访问' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(toggle).toBeDisabled();

    // 启动 Tailscale 后点击「重新检测」即可解锁开启。
    detected = true;
    fireEvent.click(screen.getByRole('button', { name: '重新检测' }));
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(screen.queryByText('Tailscale 未启动')).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(await screen.findByText('http://100.64.0.9:5174')).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-checked', 'true');
  });
});
