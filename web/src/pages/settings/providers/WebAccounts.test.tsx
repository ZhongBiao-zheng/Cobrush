import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { listWebAccounts } from '@/api/webAccounts';
import { WebAccountsGroup } from './WebAccounts';

vi.mock('@/api/webAccounts', async importOriginal => ({
  ...await importOriginal<typeof import('@/api/webAccounts')>(),
  listWebAccounts: vi.fn(),
  showUnverified: vi.fn(),
  saveBrowser: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

const SAMPLE_CATALOG = {
  browser: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  show_unverified: true,
  sites: [
    {
      site: 'chatgpt',
      name: 'ChatGPT 网页',
      verified: false,
      capabilities: ['text', 'image'] as ('text' | 'image' | 'video')[],
      alias: null,
      profile_exists: false,
      running: false,
      connected: false,
      error: null,
      error_code: null,
    },
    {
      site: 'doubao',
      name: '豆包网页',
      verified: false,
      capabilities: ['text', 'image', 'video'] as ('text' | 'image' | 'video')[],
      alias: null,
      profile_exists: false,
      running: false,
      connected: false,
      error: null,
      error_code: null,
    },
  ],
};

describe('WebAccountsGroup', () => {
  it('shows brief usage guidance and unverified sites by default under the 网页账号 tab', async () => {
    vi.mocked(listWebAccounts).mockResolvedValue(SAMPLE_CATALOG);
    render(<WebAccountsGroup onSelect={vi.fn()} keyword="" capabilities={[]} settings />);

    expect(await screen.findByText(/免 API Key/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /ChatGPT 网页/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /豆包网页/ })).toBeInTheDocument();
    expect(screen.getAllByText('实验')).toHaveLength(2);
  });

  it('includes unverified experimental sites in the 全部 tab when show_unverified is enabled', async () => {
    vi.mocked(listWebAccounts).mockResolvedValue(SAMPLE_CATALOG);
    render(<WebAccountsGroup onSelect={vi.fn()} keyword="" capabilities={[]} settings={false} />);

    expect(await screen.findByRole('button', { name: /ChatGPT 网页/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /豆包网页/ })).toBeInTheDocument();
  });

  it('shows a clear empty hint when user disables unverified sites', async () => {
    vi.mocked(listWebAccounts).mockResolvedValue({ ...SAMPLE_CATALOG, show_unverified: false });
    render(<WebAccountsGroup onSelect={vi.fn()} keyword="" capabilities={[]} settings />);

    expect(await screen.findByText(/开启右上角「显示未核对的网站」即可查看/)).toBeInTheDocument();
  });
});
