import { beforeEach, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { ProviderRow } from '@/components/keys/ProviderRow';
import { providerStatus } from '@/lib/providerStatus';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';
import { KeysPage } from './Keys';
import * as keys from '@/api/keys';
import * as comfyui from '@/api/comfyui';
vi.mock('@/api/comfyui', async original => ({
  ...await original<typeof import('@/api/comfyui')>(),
  checkComfyUI: vi.fn().mockResolvedValue({ devices: [] }),
}));
vi.mock('@/api/keys', async original => ({
  ...await original<typeof import('@/api/keys')>(),
  getChatGPTSubscription: vi.fn().mockResolvedValue({ available: false, email: null, plan: null }),
  testChatGPTSubscription: vi.fn().mockResolvedValue({ ok: false, available: false, email: null, plan: null, latency_ms: null, error: '请先在 Codex 里用 ChatGPT 登录', detail: null }),
  reportKeyHealth: vi.fn().mockResolvedValue(undefined),
  fetchKeyHealth: vi.fn().mockResolvedValue({}),
  fetchKeyBalance: vi.fn().mockResolvedValue({ value: null, unit: null, detail: null, at: '2026-12-03T05:00:00Z' }),
  patchKey: vi.fn().mockResolvedValue(undefined),
  listKeys: async () => ({ keys: [
    { alias: 'local', provider: 'custom', base_url: 'https://models.example.com/v1', access_key: '***', models: [] },
    { alias: 'lan', provider: 'atelier', access_key: '***', models: [] },
  ] }),
}));
vi.mock('@/api/usage', () => ({
  fetchKeyLastUsed: async () => ({ local: new Date().toISOString() }),
}));
vi.mock('@/api/models', () => ({
  listModelRoutes: async () => [{ id: 'gpt', name: 'GPT', modality: 'image', mode: 'order', candidate_alias: 'B', members: [
    { alias: 'A', provider: 'custom' }, { alias: 'B', provider: 'custom' },
  ] }],
}));
vi.mock('@/api/gateway', () => ({
  fetchGatewayMembers: async () => ({
    members: [{ modality: 'image', alias: 'A', since: '2026-10-24T00:00:00Z', route_ids: ['gpt'] }],
    unavailable_routes: [{ id: 'gpt', name: 'GPT', modality: 'image' }],
  }),
}));
const card = (catalog: HTMLElement, label: string) =>
  within(catalog).getAllByRole('button').find(button => button.querySelector('.truncate')?.textContent === label);
const openCatalog = async () => {
  fireEvent.click(screen.getByRole('button', { name: '添加供应商' }));
  return within(await screen.findByRole('dialog')).findByRole('region', { name: '添加供应商' });
};
it('添加页返回时保留目录筛选，搜索框先用 Escape 清空再关闭', async () => {
  vi.spyOn(keys, 'listKeys').mockResolvedValueOnce({ keys: [] });
  render(<KeysPage embedded />);
  await screen.findByText('还没有配置供应商');
  const catalog = await openCatalog();
  fireEvent.mouseDown(within(catalog).getByRole('tab', { name: '官方' }));
  fireEvent.click(within(catalog).getByRole('button', { name: '音频' }));
  const search = within(catalog).getByRole('textbox', { name: '搜索供应商' });
  fireEvent.change(search, { target: { value: 'MiniMax' } });
  fireEvent.click(card(catalog, 'MiniMax')!);
  fireEvent.click(await screen.findByRole('button', { name: '返回' }));
  const restored = within(screen.getByRole('dialog'));
  expect(restored.getByRole('textbox', { name: '搜索供应商' })).toHaveValue('MiniMax');
  expect(restored.getByRole('tab', { name: '官方' })).toHaveAttribute('aria-selected', 'true');
  expect(restored.getByRole('button', { name: '音频' })).toHaveAttribute('aria-pressed', 'true');
  search.focus();
  fireEvent.keyDown(search, { key: 'Escape' });
  expect(search).toHaveValue('');
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  fireEvent.keyDown(search, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
});
it('缺地址的团队网关排第一显示待配置，添加弹窗里已配置的团队网关标已添加', async () => {
  render(<KeysPage embedded />);
  await screen.findByText('lan');
  const rows = screen.getAllByRole('listitem');
  expect(rows[0]).toHaveTextContent('lan');
  expect(rows[1]).toHaveTextContent('local');
  expect(rows[0]).toHaveTextContent('待配置');
  expect(rows[1]).toHaveTextContent('未检测');
  // 已配置的预置仍留在目录里（可再加一个账号），标「已添加」；「自定义供应商」固定在底部。
  const catalog = await openCatalog();
  expect(card(catalog, '团队网关')).toHaveTextContent('已添加');
  expect(within(catalog).getByRole('button', { name: '自定义供应商' })).toBeInTheDocument();
});
it('添加弹窗按渠道页签筛选，点击自定义供应商打开完整表单，无包裹框', async () => {
  vi.spyOn(keys, 'listKeys').mockResolvedValueOnce({ keys: [] });
  render(<KeysPage embedded />);
  await screen.findByText('还没有配置供应商');
  const catalog = await openCatalog();
  expect(within(catalog).getAllByRole('tab').map(tab => tab.textContent)).toEqual(['全部', '官方', '中转', '本机', '订阅', '团队网关', '网页账号']);
  const tuziBtn = within(catalog).getByRole('button', { name: /Tuzi/ });
  expect(tuziBtn).not.toHaveClass('bg-card');
  expect(within(catalog).getByRole('button', { name: /OpenAI-HK/ })).toBeInTheDocument();
  fireEvent.click(within(catalog).getByRole('button', { name: '自定义供应商' }));
  expect(await screen.findByRole('dialog')).toBeInTheDocument();
  expect(screen.getByLabelText('请求地址')).toBeInTheDocument();
});
it('已启用和已停用的预置供应商在目录里都标已添加，按域名识别 custom 预设', async () => {
  vi.spyOn(keys, 'listKeys').mockResolvedValueOnce({ keys: [
    { alias: '我的兔子', provider: 'custom', enabled: true, base_url: 'https://api.tu-zi.com/v1', access_key: '***', secret_key: null, models: [], capabilities: [], notes: '', created_at: '' },
    { alias: 'OpenAI', provider: 'openai', enabled: false, base_url: 'https://api.openai.com/v1', access_key: '***', secret_key: null, models: [], capabilities: [], notes: '', created_at: '' },
  ] });
  render(<KeysPage embedded />);
  await screen.findByText('我的兔子');
  // 已停用的供应商默认收起。
  expect(screen.getByRole('button', { name: /已停用/ })).toHaveAttribute('aria-expanded', 'false');
  const catalog = await openCatalog();
  expect(card(catalog, 'Tuzi')).toHaveTextContent('已添加');
  expect(card(catalog, 'OpenAI')).toHaveTextContent('已添加');
  expect(card(catalog, 'OpenAI-HK')).not.toHaveTextContent('已添加');
});
it('未知自定义供应商不影响下方预置目录', async () => {
  vi.spyOn(keys, 'listKeys').mockResolvedValueOnce({ keys: [{ alias: '自己的服务', provider: 'custom',
    base_url: 'https://models.example.com/v1', access_key: '***', secret_key: null, models: [], capabilities: [], notes: '', created_at: '' }] });
  render(<KeysPage embedded />);
  await screen.findByText('自己的服务');
  const catalog = await openCatalog();
  expect(within(catalog).getByRole('button', { name: /Tuzi/ })).toBeInTheDocument();
  expect(within(catalog).getByRole('button', { name: /OpenAI-HK/ })).toBeInTheDocument();
  expect(card(catalog, 'Tuzi')).not.toHaveTextContent('已添加');
  expect(within(catalog).getByRole('button', { name: '自定义供应商' })).toBeInTheDocument();
});

beforeEach(() => { vi.mocked(keys.patchKey).mockReset().mockResolvedValue(undefined); });
it('按名称、类型、域名和模型过滤供应商', async () => {
  vi.spyOn(keys, 'listKeys').mockResolvedValueOnce({ keys: [
    { alias: 'local', provider: 'custom', base_url: 'https://models.example.com/v1', access_key: '***', secret_key: null,
      models: [{ id: 'flux-pro', name: 'FLUX Pro' }], capabilities: [], notes: '', created_at: '' },
    { alias: 'lan', provider: 'atelier', base_url: null, access_key: '***', secret_key: null, models: [], capabilities: [], notes: '', created_at: '' },
  ] });
  render(<KeysPage embedded />);
  await screen.findByText('local');
  const search = screen.getByRole('textbox', { name: '搜索供应商' });
  for (const query of ['LOCAL', '自定义', 'models.example.com', 'flux-pro', 'FLUX Pro']) {
    fireEvent.change(search, { target: { value: query } });
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByRole('listitem')).toHaveTextContent('local');
  }
  fireEvent.change(search, { target: { value: 'missing' } });
  expect(screen.queryByRole('list', { name: '供应商列表' })).not.toBeInTheDocument();
});
it('停用立即变淡并提交，请求期间不禁用，失败回滚', async () => {
  let reject!: (error: Error) => void;
  vi.mocked(keys.patchKey).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  render(<KeysPage embedded />);
  const toggle = await screen.findByRole('switch', { name: '启用 local' });
  fireEvent.click(toggle);
  expect(toggle.closest('li')).toHaveClass('opacity-50');
  // 乐观切换：请求期间开关不禁用，只标保存中。
  expect(toggle).toBeEnabled();
  expect(toggle.closest('li')).toHaveAttribute('aria-busy', 'true');
  expect(keys.patchKey).toHaveBeenCalledWith('local', { enabled: false });
  reject(new Error('保存失败'));
  await screen.findByText('保存失败');
  expect(toggle).toHaveAttribute('aria-checked', 'true');
  expect(toggle).toBeEnabled();
  expect(toggle.closest('li')).not.toHaveClass('opacity-50');
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle).toBeEnabled());
  expect(toggle).toHaveAttribute('aria-checked', 'false');
});


it('订阅卡片展示账号和套餐', async () => {
  vi.spyOn(keys, 'listKeys').mockResolvedValueOnce({ keys: [] });
  vi.mocked(keys.getChatGPTSubscription).mockResolvedValueOnce({ available: true, email: 'artist@example.test', plan: 'plus' });
  render(<KeysPage embedded />);
  await screen.findByText('还没有配置供应商');
  const catalog = await openCatalog();
  const subscriptionCard = within(catalog).getByRole('button', { name: /ChatGPT/ });
  await waitFor(() => expect(subscriptionCard).toHaveTextContent('artist@example.test · plus'));
});

it('订阅状态加载失败不冒充未登录', async () => {
  vi.spyOn(keys, 'listKeys').mockResolvedValueOnce({ keys: [] });
  vi.mocked(keys.getChatGPTSubscription).mockRejectedValueOnce(new Error('读取登录状态失败'));
  render(<KeysPage embedded />);
  await screen.findByText('还没有配置供应商');
  const catalog = await openCatalog();
  expect(await within(catalog).findByText('读取登录状态失败')).toBeInTheDocument();
  expect(within(catalog).queryByText('请先在 Codex 里用 ChatGPT 登录')).not.toBeInTheDocument();
});


it('订阅供应商列表显示品牌名称', () => {
  render(<ProviderRow row={{ alias: 'chatgpt', provider: 'chatgpt', masked_secret: '', models: [{ id: 'gpt-image-2', name: 'GPT Image' }] }}
    status={providerStatus({ provider: 'chatgpt', keyMissing: true, overdue: false })}
    pending={false} onRetest={vi.fn()} onRefreshBalance={vi.fn()} onEdit={vi.fn()} onToggle={vi.fn()} />);
  expect(screen.getByText('ChatGPT（Codex 登录）')).toBeInTheDocument();
});

it('供应商列表探测已启用的 ComfyUI 并在切回窗口时静默刷新状态', async () => {
  vi.mocked(comfyui.checkComfyUI).mockReset()
    .mockRejectedValueOnce(new Error('主机的 ComfyUI 未启动'))
    .mockResolvedValueOnce({ devices: [{ name: 'RTX 4090', vram_total: 24 * 1024 ** 3 }] });
  vi.spyOn(keys, 'listKeys').mockResolvedValueOnce({ keys: [
    { alias: 'ComfyUI', provider: 'comfyui', base_url: 'http://127.0.0.1:8188', access_key: '', secret_key: null, models: [], capabilities: [], notes: '', created_at: '', enabled: true },
    { alias: '停用的 ComfyUI', provider: 'comfyui', base_url: 'http://127.0.0.1:8199', access_key: '', secret_key: null, models: [], capabilities: [], notes: '', created_at: '', enabled: false },
  ] });
  render(<KeysPage embedded />);
  await screen.findByText('未启动');
  expect(comfyui.checkComfyUI).toHaveBeenCalledTimes(1);
  expect(comfyui.checkComfyUI).toHaveBeenCalledWith('http://127.0.0.1:8188');

  window.dispatchEvent(new Event('focus'));
  await screen.findByText('可用');
  expect(comfyui.checkComfyUI).toHaveBeenCalledTimes(2);
});

it('订阅供应商重新检测走真实网络探测，不因本地文件存在而把失败覆写成可用', async () => {
  vi.spyOn(keys, 'listKeys').mockResolvedValueOnce({ keys: [
    { alias: 'chatgpt', provider: 'chatgpt', auth_source: 'codex-cli', base_url: null, access_key: '', secret_key: null,
      models: [{ id: 'gpt-image-2', name: 'GPT Image', modality: 'image' }], capabilities: [], notes: '', created_at: '' },
  ] });
  vi.mocked(keys.getChatGPTSubscription).mockResolvedValueOnce({ available: true, email: 'a@example.test', plan: 'pro' });
  vi.mocked(keys.fetchKeyHealth).mockResolvedValueOnce({
    chatgpt: { at: '2026-12-04T00:00:00Z', ok: false, source: 'job', error: 'ChatGPT 出图网络请求失败' },
  });
  vi.mocked(keys.testChatGPTSubscription).mockResolvedValueOnce({
    ok: false, available: true, email: 'a@example.test', plan: 'pro',
    latency_ms: null, error: '无法连接 ChatGPT，请检查网络或代理设置', detail: 'ReadTimeout',
  });
  render(<KeysPage embedded />);
  const trigger = await screen.findByRole('button', { name: /调用失败/ });
  fireEvent.click(trigger);
  fireEvent.click(await screen.findByRole('button', { name: '重新检测' }));
  await waitFor(() => expect(keys.testChatGPTSubscription).toHaveBeenCalledOnce());
  expect(await screen.findByText(/ReadTimeout/)).toBeInTheDocument();
  expect(screen.queryByText('可用')).not.toBeInTheDocument();
});

// 安装与授权搬到了详情页的连接卡片，见 providers/ProviderDetailPage.test.tsx。
it('即梦供应商行内只显示状态，点行进入详情页', async () => {
  const cli = await import('@/api/jimengCli');
  const row = { alias: '本机即梦', provider: 'jimeng_cli', access_key: '', secret_key: null, base_url: null,
    capabilities: [], models: [], notes: '', created_at: '' };
  vi.spyOn(keys, 'listKeys').mockResolvedValue({ keys: [row] });
  const status = vi.spyOn(cli, 'cliStatus').mockResolvedValue({ installed: false, logged_in: false, version: null, account: null, error: null });
  const location = memoryLocation({ path: '/settings/providers', record: true });
  try {
    render(<Router hook={location.hook}><KeysPage embedded /></Router>);
    const list = await screen.findByRole('list', { name: '供应商列表' });
    expect(await within(list).findByText('未启动')).toBeVisible();
    expect(within(list).queryByRole('button', { name: '安装方法' })).not.toBeInTheDocument();
    fireEvent.click(within(list).getByRole('button', { name: '编辑 本机即梦' }));
    expect(location.history.at(-1)).toBe(`/settings/providers/${encodeURIComponent('本机即梦')}`);
  } finally { status.mockRestore(); vi.mocked(keys.listKeys).mockRestore(); }
});
