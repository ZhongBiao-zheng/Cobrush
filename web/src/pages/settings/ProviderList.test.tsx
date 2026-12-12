import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ProviderRow } from '@/components/keys/ProviderRow';
import { providerStatus } from '@/lib/providerStatus';
import { KeysPage } from './Keys';
import * as keys from '@/api/keys';
import { fetchKeyLastUsed } from '@/api/usage';
import * as comfyApi from '@/api/comfyui';

vi.mock('@/api/keys', async original => ({
  ...await original<typeof import('@/api/keys')>(),
  listKeys: vi.fn(),
  fetchKeyHealth: vi.fn().mockResolvedValue({}),
  fetchKeyBalance: vi.fn().mockResolvedValue({ value: null, unit: null, detail: null, at: '2026-12-03T05:00:00Z' }),
  reportKeyHealth: vi.fn().mockResolvedValue(undefined),
  previewModels: vi.fn(),
  createKey: vi.fn(),
  getChatGPTSubscription: vi.fn().mockResolvedValue({ available: true, email: null, plan: null }),
}));
vi.mock('@/api/comfyui', async original => ({
  ...await original<typeof import('@/api/comfyui')>(),
  checkComfyUI: vi.fn(),
}));
vi.mock('@/api/usage', () => ({ fetchKeyLastUsed: vi.fn(async () => ({ recent: new Date().toISOString() })) }));
vi.mock('@/api/gateway', () => ({ fetchGatewayMembers: async () => ({ members: [], unavailable_routes: [] }) }));
vi.mock('@/api/jimengCli', async original => ({
  ...await original<typeof import('@/api/jimengCli')>(),
  cliStatus: vi.fn().mockResolvedValue({ installed: true, logged_in: true, version: '1', error: null,
    account: { membership: '高级会员', credits: 40 } }),
  cliLogin: vi.fn().mockResolvedValue({ state: 'idle' }),
}));

const key = (alias: string, extra: Partial<keys.KeyView> = {}) => ({ alias, provider: 'custom', base_url: `https://${alias}.example.com/v1`,
  access_key: 'sk-...abc', secret_key: null, models: [], capabilities: [], notes: '', created_at: '', ...extra }) as keys.KeyView;
const failed = { at: '2026-12-03T05:00:00Z', ok: false, source: 'job' as const, error: '上游 401：invalid key' };
const rowProps = { pending: false, onRetest: vi.fn(), onRefreshBalance: vi.fn(), onEdit: vi.fn(), onToggle: vi.fn() };
const row = { alias: 'tuzi', provider: 'custom', base_url: 'https://api.tu-zi.com', masked_secret: 'sk-...abc', models: [] };

describe('状态列（SPEC A2）', () => {
  it('调用失败：行内只有状态值，点开弹层才有原文与「重新检测」', async () => {
    const onRetest = vi.fn();
    render(<ul><ProviderRow {...rowProps} onRetest={onRetest} row={row}
      status={providerStatus({ provider: 'custom', keyMissing: false, overdue: false, health: failed })} /></ul>);
    const item = screen.getByRole('listitem');
    expect(within(item).getByText('调用失败')).toBeInTheDocument();
    expect(within(item).queryByText('上游 401：invalid key')).not.toBeInTheDocument();
    expect(within(item).queryByRole('button', { name: '重新检测' })).not.toBeInTheDocument();
    fireEvent.click(within(item).getByRole('button', { name: 'tuzi：调用失败' }));
    const popover = await screen.findByRole('dialog');
    expect(within(popover).getByText('上游 401：invalid key')).toBeInTheDocument();
    fireEvent.click(within(popover).getByRole('button', { name: '重新检测' }));
    expect(onRetest).toHaveBeenCalledOnce();
    // 弹层里的点击不冒泡成「进入编辑」。
    expect(rowProps.onEdit).not.toHaveBeenCalled();
  });

  it('停用行照常显示真实状态，整行半透明，状态文字与圆点不用故障色', () => {
    render(<ul><ProviderRow {...rowProps} row={{ ...row, enabled: false }}
      status={providerStatus({ provider: 'custom', keyMissing: false, overdue: false, health: failed })} /></ul>);
    expect(screen.getByRole('listitem')).toHaveClass('opacity-50');
    const label = screen.getByText('调用失败');
    expect(label).toHaveClass('text-muted-foreground');
    expect(label.previousElementSibling).toHaveClass('text-muted-foreground');
    expect(label.previousElementSibling).not.toHaveClass('text-[color:var(--status-failed)]');
  });
});

describe('供应商列表', () => {
  it('最近使用尚未返回时，可以先进入供应商详情', async () => {
    let finish!: (rows: Record<string, string>) => void;
    vi.mocked(fetchKeyLastUsed).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    vi.mocked(keys.listKeys).mockResolvedValueOnce({ keys: [key('recent')] });
    render(<KeysPage embedded />);
    expect(await screen.findByRole('button', { name: '编辑 recent' })).toBeEnabled();
    await act(async () => finish({ recent: new Date().toISOString() }));
    expect(screen.getByRole('button', { name: '编辑 recent' })).toBeEnabled();
  });

  it('额度慢时为页面导航保留连接，离开页面后不再发出排队请求', async () => {
    const balance = vi.mocked(keys.fetchKeyBalance);
    balance.mockClear();
    let finish!: (result: keys.KeyBalance) => void;
    const pending = new Promise<keys.KeyBalance>(resolve => { finish = resolve; });
    for (let index = 0; index < 3; index++) balance.mockReturnValueOnce(pending);
    vi.mocked(keys.listKeys).mockResolvedValueOnce({ keys: Array.from({ length: 12 }, (_, i) => key(`demo${i}`)) });
    const view = render(<KeysPage embedded />);
    await screen.findByRole('button', { name: '编辑 demo11' });
    expect(balance).toHaveBeenCalledTimes(3);
    view.unmount();
    await act(async () => finish({ value: 8, unit: 'cny', detail: null, at: '' }));
    expect(balance).toHaveBeenCalledTimes(3);
  });

  it('即梦 CLI：额度列显示积分，行内没有「刷新」，弹层里有会员等级与刷新', async () => {
    vi.mocked(keys.listKeys).mockResolvedValueOnce({ keys: [key('即梦', { provider: 'jimeng_cli', base_url: null, access_key: '' as never })] });
    vi.mocked(keys.fetchKeyBalance).mockResolvedValueOnce({ value: 40, unit: 'credits', detail: '高级会员', at: '2026-12-03T05:00:00Z' });
    render(<KeysPage embedded />);
    const list = await screen.findByRole('list', { name: '供应商列表' });
    expect(await within(list).findByText('40 积分')).toBeInTheDocument();
    expect(within(list).getByText('可用')).toBeInTheDocument();
    expect(within(list).queryByRole('button', { name: '刷新' })).not.toBeInTheDocument();
    fireEvent.click(within(list).getByRole('button', { name: '即梦 额度' }));
    const popover = await screen.findByRole('dialog');
    expect(within(popover).getByText('高级会员')).toBeInTheDocument();
    expect(within(popover).getByText(/^更新于 \d{2}:\d{2}$/)).toBeInTheDocument();
    fireEvent.click(within(popover).getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(keys.fetchKeyBalance).toHaveBeenLastCalledWith('即梦', true));
  });

  it('调用失败的排在最近使用的可用行前面；已停用折叠在底部', async () => {
    vi.mocked(keys.listKeys).mockResolvedValueOnce({ keys: [
      key('recent'), key('broken'), key('off', { enabled: false }),
    ] });
    vi.mocked(keys.fetchKeyHealth).mockResolvedValueOnce({ recent: { ...failed, ok: true, error: null }, broken: failed });
    render(<KeysPage embedded />);
    const list = await screen.findByRole('list', { name: '供应商列表' });
    await waitFor(() => expect(within(list).getAllByRole('button', { name: /^编辑 / }).map(button => button.getAttribute('aria-label')))
      .toEqual(['编辑 broken', '编辑 recent']));
    expect(screen.getByRole('button', { name: /已停用\s*1/ })).toHaveAttribute('aria-expanded', 'false');
  });

  it('「重新检测」做一次测试连接并上报，状态随结果更新', async () => {
    vi.mocked(keys.listKeys).mockResolvedValueOnce({ keys: [key('broken')] });
    vi.mocked(keys.fetchKeyHealth).mockResolvedValueOnce({ broken: failed });
    vi.mocked(keys.previewModels).mockResolvedValueOnce({ models: [] } as never);
    render(<KeysPage embedded />);
    fireEvent.click(await screen.findByRole('button', { name: 'broken：调用失败' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '重新检测' }));
    expect(await screen.findByText('可用')).toBeInTheDocument();
    expect(keys.previewModels).toHaveBeenCalledWith(expect.objectContaining({ alias: 'broken', access_key: null }));
    expect(keys.reportKeyHealth).toHaveBeenCalledWith('broken', { ok: true, error: null });
  });

  it('「重新检测」顺带强制刷新额度，充值后不再停在余额不足', async () => {
    let initial!: (result: keys.KeyBalance) => void;
    vi.mocked(keys.fetchKeyBalance)
      .mockReturnValueOnce(new Promise(resolve => { initial = resolve; }))
      .mockResolvedValueOnce({ value: 40, unit: 'credits', detail: null, at: '' });
    vi.mocked(keys.listKeys).mockResolvedValueOnce({ keys: [key('broken')] });
    vi.mocked(keys.fetchKeyHealth).mockResolvedValueOnce({ broken: failed });
    vi.mocked(keys.previewModels).mockResolvedValueOnce({ models: [] } as never);
    render(<KeysPage embedded />);
    fireEvent.click(await screen.findByRole('button', { name: 'broken：调用失败' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '重新检测' }));
    await waitFor(() => expect(keys.fetchKeyBalance).toHaveBeenCalledWith('broken', true));
    expect(await screen.findByText('40 积分')).toBeInTheDocument();
    await act(async () => initial({ value: 0, unit: 'credits', detail: null, at: '' }));
    expect(screen.getByText('40 积分')).toBeInTheDocument();
  });

  it('ComfyUI 行「重新检测」同时重测实时状态，启动后不再停在「未启动」', async () => {
    vi.mocked(keys.listKeys).mockResolvedValueOnce({ keys: [key('comfy', { provider: 'comfyui', base_url: 'http://127.0.0.1:8188', access_key: '' as never })] });
    vi.mocked(comfyApi.checkComfyUI).mockRejectedValueOnce(new Error('连不上')).mockResolvedValue({ devices: [] });
    render(<KeysPage embedded />);
    fireEvent.click(await screen.findByRole('button', { name: 'comfy：未启动' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '重新检测' }));
    expect(await screen.findByText('可用')).toBeInTheDocument();
  });

  it('搜索没有结果时显示「没有匹配的供应商」', async () => {
    vi.mocked(keys.listKeys).mockResolvedValueOnce({ keys: [key('recent')] });
    render(<KeysPage embedded />);
    await screen.findByRole('list', { name: '供应商列表' });
    fireEvent.change(screen.getByRole('textbox', { name: '搜索供应商' }), { target: { value: 'missing' } });
    expect(screen.getByText('没有匹配的供应商')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: '供应商列表' })).not.toBeInTheDocument();
  });

  it('「添加供应商」打开弹窗，页面底部不再常驻目录', async () => {
    vi.mocked(keys.listKeys).mockResolvedValueOnce({ keys: [key('recent')] });
    render(<KeysPage embedded />);
    await screen.findByRole('list', { name: '供应商列表' });
    expect(screen.queryByRole('region', { name: '添加供应商' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '添加供应商' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('region', { name: '添加供应商' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '自定义供应商' })).toBeInTheDocument();
  });

  it('点击「自定义供应商」打开完整表单（含名称、对话接口、更换图标与获取模型）', async () => {
    vi.mocked(keys.listKeys).mockResolvedValueOnce({ keys: [key('recent')] });
    render(<KeysPage embedded />);
    await screen.findByRole('list', { name: '供应商列表' });
    fireEvent.click(screen.getByRole('button', { name: '添加供应商' }));
    const catalogDialog = await screen.findByRole('dialog');
    fireEvent.click(within(catalogDialog).getByRole('button', { name: '自定义供应商' }));
    expect(await screen.findByRole('heading', { name: '自定义供应商' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: '对话接口' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '更换图标' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新获取' })).toBeInTheDocument();
  });

  it('选中卡片切到精简表单，「返回」回目录；已添加的再加一个，验证后进它的详情页', async () => {
    vi.mocked(keys.listKeys).mockResolvedValue({ keys: [key('tuzi', { base_url: 'https://api.tu-zi.com/v1' })] });
    vi.mocked(keys.previewModels).mockResolvedValue({ models: [], total: 0, excluded: 0 });
    vi.mocked(keys.createKey).mockImplementation(async payload => ({ alias: payload.alias }));
    render(<KeysPage embedded />);
    await screen.findByRole('list', { name: '供应商列表' });
    fireEvent.click(screen.getByRole('button', { name: '添加供应商' }));
    const dialog = await screen.findByRole('dialog');
    const card = () => within(dialog).getByRole('button', { name: /Tuzi/ });
    expect(within(card()).getByText('已添加')).toBeInTheDocument();
    fireEvent.click(card());
    expect(within(dialog).getByRole('form', { name: '添加 Tuzi' })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '返回' }));
    fireEvent.click(card());
    fireEvent.change(within(dialog).getByLabelText('密钥'), { target: { value: 'sk-test-1234' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '验证并添加' }));
    await waitFor(() => expect(window.location.pathname).toBe(`/settings/providers/${encodeURIComponent('Tuzi 2')}`));
    expect(vi.mocked(keys.createKey).mock.calls[0][0]).toMatchObject({ alias: 'Tuzi 2', access_key: 'sk-test-1234' });
    window.history.replaceState(null, '', '/');
  });
});
