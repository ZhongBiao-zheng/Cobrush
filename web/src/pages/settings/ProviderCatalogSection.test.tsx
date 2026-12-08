import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { getChatGPTSubscription } from '@/api/keys';
import { PROVIDER_PRESETS, type ProviderPreset } from './providerPresets';
import { ProviderCatalogSection } from './ProviderCatalogSection';

vi.mock('@/api/keys', () => ({
  getChatGPTSubscription: vi.fn(),
}));

vi.mock('./providerPresets', async importOriginal => {
  const actual = await importOriginal<typeof import('./providerPresets')>();
  const unsupportedPreset: ProviderPreset = {
    id: 'mock-unsupported',
    value: 'mock-unsupported',
    label: '实验供应商',
    kind: 'official',
    modalities: ['image'],
    defaultBaseUrl: 'https://api.mock-unsupported.test',
    defaultModels: [],
    executable: false,
  };
  return {
    ...actual,
    PROVIDER_PRESETS: [...actual.PROVIDER_PRESETS, unsupportedPreset],
  };
});

beforeEach(() => {
  vi.mocked(getChatGPTSubscription).mockReset().mockResolvedValue({
    available: false,
    email: null,
    plan: null,
  });
});

describe('ProviderCatalogSection', () => {
  it('按域名搜索 seedance 能找到贞贞工坊', async () => {
    const user = userEvent.setup();
    render(<ProviderCatalogSection keys={[]} onSelect={vi.fn()} />);

    await user.type(screen.getByPlaceholderText('搜索供应商'), 'seedance');

    expect(screen.getByRole('button', { name: /贞贞工坊/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Anthropic/ })).not.toBeInTheDocument();
  });

  it.each(['火山', '方舟', '豆包'])('搜索「%s」能找到火山方舟（显示名不变）', async query => {
    const user = userEvent.setup();
    render(<ProviderCatalogSection keys={[]} onSelect={vi.fn()} />);

    await user.type(screen.getByPlaceholderText('搜索供应商'), query);

    expect(screen.getByRole('button', { name: /Volcengine Ark/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Anthropic/ })).not.toBeInTheDocument();
  });

  it('切到「中转」页签只剩 kind === relay 的卡片', async () => {
    const user = userEvent.setup();
    render(<ProviderCatalogSection keys={[]} onSelect={vi.fn()} />);

    await user.click(screen.getByRole('tab', { name: '中转' }));

    const relayPresets = PROVIDER_PRESETS.filter(preset => preset.kind === 'relay');
    const filterGroup = screen.getByRole('toolbar', { name: '能力筛选' });
    const cards = screen
      .getAllByRole('button')
      .filter(button => !filterGroup.contains(button) && button.textContent !== '其他中转');

    expect(cards).toHaveLength(relayPresets.length);
    for (const preset of relayPresets) {
      expect(cards.some(card => within(card).queryByText(preset.label) !== null)).toBe(true);
    }
    expect(cards.some(card => within(card).queryByText('OpenAI') !== null)).toBe(false);
  });

  it('能力筛选按多选并集过滤：先选视频隐藏 Anthropic，再选对话后恢复', async () => {
    const user = userEvent.setup();
    render(<ProviderCatalogSection keys={[]} onSelect={vi.fn()} />);

    const filterGroup = screen.getByRole('toolbar', { name: '能力筛选' });
    expect(screen.getByRole('button', { name: /Anthropic/ })).toBeInTheDocument();

    await user.click(within(filterGroup).getByRole('button', { name: '视频' }));
    expect(screen.queryByRole('button', { name: /Anthropic/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /贞贞工坊/ })).toBeInTheDocument();

    await user.click(within(filterGroup).getByRole('button', { name: '对话' }));
    expect(screen.getByRole('button', { name: /Anthropic/ })).toBeInTheDocument();
  });

  it('仅对话预置在视频筛选中隐藏，xAI 和 MiniMax 在视频和对话中均可选择', async () => {
    const user = userEvent.setup();
    render(<ProviderCatalogSection keys={[]} onSelect={vi.fn()} />);
    const llmOnly = ['腾讯混元', '302.AI', 'Together AI', '派欧云', '模力方舟'];
    const filterGroup = screen.getByRole('toolbar', { name: '能力筛选' });

    await user.click(within(filterGroup).getByRole('button', { name: '视频' }));
    expect(screen.getByRole('button', { name: /MiniMax/ })).toBeInTheDocument();
    for (const label of llmOnly) expect(screen.queryByRole('button', { name: new RegExp(label.replace('.', '\\.')) })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /DMXAPI/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /xAI/ })).toBeInTheDocument();

    await user.click(within(filterGroup).getByRole('button', { name: '视频' }));
    await user.click(within(filterGroup).getByRole('button', { name: '对话' }));
    expect(screen.getByRole('button', { name: /xAI/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /MiniMax/ })).toBeInTheDocument();
    for (const label of llmOnly) expect(screen.getByRole('button', { name: new RegExp(label.replace('.', '\\.')) })).toBeInTheDocument();
  });

  it('已配置的预置卡片显示「已添加」且点击仍触发 onSelect', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <ProviderCatalogSection
        keys={[{ provider: 'custom', base_url: 'https://api.seedance.nz' }]}
        onSelect={onSelect}
      />,
    );

    const card = screen.getByRole('button', { name: /贞贞工坊/ });
    expect(within(card).getByText('已添加')).toBeInTheDocument();

    await user.click(card);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'zhenzhen' }));
  });

  it('executable 为 false 的预置显示「未支持」，与「已添加」可同时展示', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <ProviderCatalogSection
        keys={[{ provider: 'mock-unsupported' }]}
        onSelect={onSelect}
      />,
    );

    const card = screen.getByRole('button', { name: /实验供应商/ });
    expect(within(card).getByText('未支持')).toBeInTheDocument();
    expect(within(card).getByText('已添加')).toBeInTheDocument();

    await user.click(card);
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'mock-unsupported' }));
  });

  it('点击底部「其他中转」调用 onSelect 并传入 id 为 custom 的预置', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<ProviderCatalogSection keys={[]} onSelect={onSelect} />);

    expect(screen.queryByRole('button', { name: /^自定义/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '其他中转' }));

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'custom' }));
  });

  it('没有匹配结果时显示空状态文案', async () => {
    const user = userEvent.setup();
    render(<ProviderCatalogSection keys={[]} onSelect={vi.fn()} />);

    await user.type(screen.getByPlaceholderText('搜索供应商'), 'no-such-provider-xyz');

    expect(screen.getByText('没有匹配的供应商')).toBeInTheDocument();
  });

  it('ChatGPT 订阅卡片显示订阅状态而非能力小字', async () => {
    vi.mocked(getChatGPTSubscription).mockResolvedValue({
      available: true,
      email: 'artist@example.com',
      plan: 'Plus',
    });
    render(<ProviderCatalogSection keys={[]} onSelect={vi.fn()} />);

    const card = screen.getByRole('button', { name: /ChatGPT/ });
    await waitFor(() => {
      expect(within(card).getByText('artist@example.com · Plus')).toBeInTheDocument();
    });
    expect(within(card).queryByText('图片')).not.toBeInTheDocument();
  });
});


it('shows both WorkBuddy connections under subscriptions and keeps personal sign-in unavailable', async () => {
  const user = userEvent.setup();
  const onSelect = vi.fn();
  render(<ProviderCatalogSection keys={[]} onSelect={onSelect} />);
  await user.click(screen.getByRole('tab', { name: '订阅' }));
  const personal = screen.getByRole('button', { name: /WorkBuddy 个人账号/ });
  expect(personal).toBeDisabled();
  expect(personal).toHaveTextContent('待接入');
  await user.click(personal);
  expect(onSelect).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: /WorkBuddy（Key \/ Token）/ }));
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'workbuddy-key' }));
});
