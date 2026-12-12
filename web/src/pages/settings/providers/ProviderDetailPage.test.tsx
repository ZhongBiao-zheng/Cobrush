import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';
import * as keys from '@/api/keys';
import * as onboarding from '@/api/onboarding';
import * as comfyApi from '@/api/comfyui';
import * as tuziAccount from '@/api/tuziAccount';
import * as toolKeys from '@/api/toolKeys';
import type { KeyModel, KeyView, RemoteModel } from '@/api/keys';
import { ProviderDetailPage } from './ProviderDetailPage';
import { ModelEditDialog } from './ModelEditDialog';
import { forgetPreview } from './modelStore';

vi.mock('@/api/keys', async original => ({
  ...await original<typeof import('@/api/keys')>(),
  listKeys: vi.fn(),
  patchKey: vi.fn(),
  previewModels: vi.fn(),
  deleteKey: vi.fn(),
  fetchKeyHealth: vi.fn().mockResolvedValue({}),
  fetchKeyBalance: vi.fn().mockResolvedValue({ value: null, unit: null, detail: null, at: '2026-12-03T05:00:00Z' }),
  saveVolcengineBilling: vi.fn(),
  deleteVolcengineBilling: vi.fn(),
  reportKeyHealth: vi.fn().mockResolvedValue(undefined),
  getChatGPTSubscription: vi.fn().mockResolvedValue({ available: false, email: null, plan: null }),
  testChatGPTSubscription: vi.fn().mockResolvedValue({
    ok: false, available: false, email: null, plan: null,
    latency_ms: null, error: '请先在 Codex 里用 ChatGPT 登录', detail: null,
  }),
}));
vi.mock('@/api/onboarding', async original => ({
  ...await original<typeof import('@/api/onboarding')>(),
  probeStoredKey: vi.fn(),
}));
vi.mock('@/api/comfyui', async original => ({
  ...await original<typeof import('@/api/comfyui')>(),
  checkComfyUI: vi.fn(),
  listWorkflows: vi.fn().mockResolvedValue({ workflows: [] }),
}));
vi.mock('@/api/gateway', async original => ({
  ...await original<typeof import('@/api/gateway')>(),
  fetchGatewayMembers: vi.fn().mockResolvedValue({ members: [], unavailable_routes: [] }),
}));
vi.mock('@/api/tuziAccount', async original => ({
  ...await original<typeof import('@/api/tuziAccount')>(),
  fetchTuziAccountStatus: vi.fn().mockResolvedValue({
    logged_in: false, pending: false, authorize_url: null, username: null, error: null,
  }),
  startTuziAccountLogin: vi.fn(),
  cancelTuziAccountLogin: vi.fn(),
  logoutTuziAccount: vi.fn(),
}));
vi.mock('@/api/toolKeys', async original => ({
  ...await original<typeof import('@/api/toolKeys')>(),
  getJimengKeyStatus: vi.fn().mockResolvedValue({ configured: false, access_key_id_hint: null }),
}));
// 单价接口另有测试；这里按用例给估价结果。
const pickerMetrics = vi.hoisted(() => ({ prices: {} as Record<string, number | null> }));
vi.mock('@/lib/useModelPickerMetrics', () => ({ useModelPickerMetrics: () => ({ prices: pickerMetrics.prices, durations: {} }) }));
// 视频每秒价：用例里直接给接口结果。
const videoRates = vi.hoisted(() => ({ values: {} as Record<string, unknown> }));
vi.mock('@/lib/videoRates', async original => ({
  ...await original<typeof import('@/lib/videoRates')>(),
  useVideoRates: () => videoRates.values,
}));

const remote = (id: string, category: RemoteModel['category'], modality: RemoteModel['modality'] = null): RemoteModel =>
  ({ id, name: id, category, modality, protocol: null, input_modalities: [] });
// 目录外的图片系列（带尺寸变体），用来测「未启用」段里目录外的系列。
const UNLISTED = 'hidream-i1-full';
const UPSTREAM: RemoteModel[] = [
  remote('gpt-image-2', 'image', 'image'),
  remote('seedream-5.5', 'image', 'image'),
  ...['', '-2k', '-2k-vip', '-4k', '-4k-vip', '-vip'].map(suffix => remote(`${UNLISTED}${suffix}`, 'image', 'image')),
  ...['-i2v', '-t2v', '-r2v', '-video-edit'].map(suffix => remote(`happyhorse-1.0${suffix}`, 'video', 'video')),
  remote('tripo-3.0', '3d'),
  remote('mystery-model', 'unknown'),
];
const enabled: KeyModel = { id: 'gpt-image-2', name: 'gpt-image-2', modality: 'image', protocol: null, input_modalities: [] };
const tuzi = (overrides: Partial<KeyView> = {}): KeyView => ({
  alias: 'tuzi', provider: 'custom', base_url: 'https://api.tu-zi.com/v1', access_key: 'sk-****8a2f', secret_key: null,
  capabilities: [], models: [enabled], notes: '', created_at: '', ...overrides,
} as KeyView);

const sentModels = (call: number) => (vi.mocked(keys.patchKey).mock.calls[call][1].models ?? []).map(model => model.id);

function renderDetail(key: KeyView, search = '') {
  vi.mocked(keys.listKeys).mockResolvedValue({ keys: [key] } as Awaited<ReturnType<typeof keys.listKeys>>);
  const location = memoryLocation({ path: `/settings/providers/${encodeURIComponent(key.alias)}`, searchPath: search, record: true });
  render(<Router hook={location.hook} searchHook={location.searchHook}><ProviderDetailPage alias={key.alias} /></Router>);
  return location;
}
const models = () => screen.findByRole('region', { name: '模型' });
// 未启用段默认折叠：等上游列表到了（段出现）再展开。
const openDisabled = async () => {
  fireEvent.click(await within(await models()).findByRole('button', { name: /未启用/ }));
};

beforeEach(() => {
  forgetPreview('tuzi');
  vi.mocked(keys.previewModels).mockResolvedValue({ models: UPSTREAM, total: UPSTREAM.length, excluded: 3 });
  vi.mocked(keys.patchKey).mockResolvedValue(undefined as never);
});
afterEach(() => { vi.clearAllMocks(); pickerMetrics.prices = {}; videoRates.values = {}; });

it('开关一个变体立即保存一次，models 多了这个 id', async () => {
  renderDetail(tuzi());
  await openDisabled();
  fireEvent.click(screen.getByRole('button', { name: `展开 ${UNLISTED}` }));
  fireEvent.click(screen.getByRole('switch', { name: `启用 ${UNLISTED}-2k` }));
  await waitFor(() => expect(keys.patchKey).toHaveBeenCalledTimes(1));
  expect(sentModels(0)).toEqual(['gpt-image-2', `${UNLISTED}-2k`]);
  expect(vi.mocked(keys.patchKey).mock.calls[0][1].modalities).toEqual(['image']);
  expect(screen.getByRole('switch', { name: `启用 ${UNLISTED}-2k` })).toBeChecked();
});

it('连续点两个变体：两次请求串行，后一次带上前一次的结果', async () => {
  let release!: () => void;
  vi.mocked(keys.patchKey).mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(undefined as never); }));
  renderDetail(tuzi());
  await openDisabled();
  fireEvent.click(screen.getByRole('button', { name: `展开 ${UNLISTED}` }));
  fireEvent.click(screen.getByRole('switch', { name: `启用 ${UNLISTED}-2k` }));
  await waitFor(() => expect(keys.patchKey).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('switch', { name: `启用 ${UNLISTED}-4k` }));
  // 第一次还在途：第二次排队，不发。
  await act(async () => { await Promise.resolve(); });
  expect(keys.patchKey).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('switch', { name: `启用 ${UNLISTED}-4k` })).toBeChecked();
  expect(sentModels(0)).toEqual(['gpt-image-2', `${UNLISTED}-2k`]);
  await act(async () => { release(); });
  await waitFor(() => expect(keys.patchKey).toHaveBeenCalledTimes(2));
  expect(sentModels(1)).toEqual(['gpt-image-2', `${UNLISTED}-2k`, `${UNLISTED}-4k`]);
});

it('保存失败回滚到服务端确认的列表并报错', async () => {
  vi.mocked(keys.patchKey).mockRejectedValueOnce(new Error('写入失败'));
  renderDetail(tuzi());
  await openDisabled();
  fireEvent.click(screen.getByRole('switch', { name: '启用 Seedream 5.5' }));
  expect(await screen.findByText('写入失败')).toBeVisible();
  expect(screen.getByRole('switch', { name: '启用 Seedream 5.5' })).not.toBeChecked();
});

it('系列开关：关闭移除这个系列的全部变体，打开只加默认变体', async () => {
  renderDetail(tuzi({ models: [enabled, { ...enabled, id: 'happyhorse-1.0-r2v', name: 'happyhorse-1.0-r2v', modality: 'video' },
    { ...enabled, id: 'happyhorse-1.0-t2v', name: 'happyhorse-1.0-t2v', modality: 'video' }] }));
  fireEvent.mouseDown(await screen.findByRole('tab', { name: /视频/ }));
  fireEvent.click(screen.getByRole('switch', { name: '启用 HappyHorse 1.0' }));
  await waitFor(() => expect(keys.patchKey).toHaveBeenCalledTimes(1));
  expect(sentModels(0)).toEqual(['gpt-image-2']);
  // 关掉后系列仍留在已启用段（行不跳段），直接再打开。
  fireEvent.click(screen.getByRole('switch', { name: '启用 HappyHorse 1.0' }));
  await waitFor(() => expect(keys.patchKey).toHaveBeenCalledTimes(2));
  // 默认变体：都有后缀时取字典序第一个。
  expect(sentModels(1)).toEqual(['gpt-image-2', 'happyhorse-1.0-i2v']);
});

it('分「已启用 / 未启用」两段，没有推荐段；未启用默认折叠，目录条目在前；未识别的默认不显示', async () => {
  renderDetail(tuzi());
  const area = await models();
  const toggle = await within(area).findByRole('button', { name: /未启用/ });
  expect(toggle).toHaveAttribute('aria-expanded', 'false');
  expect(within(area).queryByRole('heading', { name: '推荐' })).not.toBeInTheDocument();
  const enabledSection = within(area).getByRole('heading', { name: '已启用' }).nextElementSibling as HTMLElement;
  expect(within(enabledSection).getByText('GPT Image 2')).toBeVisible();
  expect(within(area).queryByText('Seedream 5.5')).not.toBeInTheDocument();
  expect(within(area).queryByText(UNLISTED)).not.toBeInTheDocument();
  fireEvent.click(toggle);
  const order = [...area.querySelectorAll<HTMLElement>('[data-series]')].map(row => row.dataset.series);
  expect(order.indexOf('seedream-5.5')).toBeLessThan(order.indexOf(UNLISTED));
  expect(within(area).getByRole('tab', { name: /图片\s*8/ })).toHaveAttribute('aria-selected', 'true');
  expect(within(area).queryByRole('tab', { name: /未识别/ })).not.toBeInTheDocument();
});

it('gemini-3-pro-image-preview 的尺寸变体归到 Nano Banana Pro，进未启用段', async () => {
  vi.mocked(keys.previewModels).mockResolvedValue({ total: 3, excluded: 0, models: [
    remote('gemini-3-pro-image-preview', 'image', 'image'), remote('gemini-3-pro-image-preview-2k', 'image', 'image'),
    remote('gemini-3-pro-image-preview-4k-vip', 'image', 'image'),
  ] });
  renderDetail(tuzi({ models: [] }));
  const area = await models();
  await openDisabled();
  expect(within(area).getByText('Nano Banana Pro')).toBeVisible();
  expect(within(area).getByRole('button', { name: /未启用\s*1/ })).toBeInTheDocument();
});

it('模型区搜索或「仅看已启用」没有结果时显示「没有匹配的模型」', async () => {
  renderDetail(tuzi({ models: [] }));
  const area = await models();
  await within(area).findByRole('button', { name: /未启用/ });
  expect(within(area).queryByText('没有匹配的模型')).not.toBeInTheDocument();
  fireEvent.change(within(area).getByRole('textbox', { name: '搜索模型' }), { target: { value: 'no-such-model' } });
  expect(within(area).getByText('没有匹配的模型')).toBeVisible();
  fireEvent.change(within(area).getByRole('textbox', { name: '搜索模型' }), { target: { value: '' } });
  fireEvent.click(within(area).getByRole('switch', { name: '仅看已启用' }));
  expect(within(area).getByText('没有匹配的模型')).toBeVisible();
});

it('搜索匹配原始 id 时只留命中的变体并自动展开', async () => {
  renderDetail(tuzi());
  await within(await models()).findByRole('button', { name: /未启用/ });
  fireEvent.change(screen.getByRole('textbox', { name: '搜索模型' }), { target: { value: '4k-vip' } });
  expect(await screen.findByText(`${UNLISTED}-4k-vip`)).toBeVisible();
  expect(screen.queryByText(`${UNLISTED}-2k`)).not.toBeInTheDocument();
  expect(screen.queryByText('Seedream 5.5')).not.toBeInTheDocument();
});

it('?model=<id> 打开这个模型的编辑弹窗并聚焦单价', async () => {
  renderDetail(tuzi({ models: [{ ...enabled, unpriced: true }] }), 'model=gpt-image-2');
  const dialog = await screen.findByRole('dialog', { name: '编辑模型' });
  await waitFor(() => expect(within(dialog).getByLabelText('单价')).toHaveFocus());
  fireEvent.change(within(dialog).getByLabelText('单价'), { target: { value: '0.24' } });
  fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(keys.patchKey).toHaveBeenCalledTimes(1));
  expect(vi.mocked(keys.patchKey).mock.calls[0][1].models).toEqual([
    { id: 'gpt-image-2', name: 'gpt-image-2', modality: 'image', protocol: null, input_modalities: [], per_call_cny: 0.24 },
  ]);
});

it('?model=<id> 等上游模型列表到了再开弹窗：同步来的模型不被当成手动模型', async () => {
  let resolvePreview!: (preview: keys.ModelsPreview) => void;
  vi.mocked(keys.previewModels).mockReturnValueOnce(new Promise(resolve => { resolvePreview = resolve; }));
  renderDetail(tuzi({ models: [{ ...enabled, unpriced: true }] }), 'model=gpt-image-2');
  await models();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(screen.queryByRole('dialog', { name: '编辑模型' })).not.toBeInTheDocument();
  await act(async () => { resolvePreview({ models: UPSTREAM, total: UPSTREAM.length, excluded: 0 }); });
  const dialog = await screen.findByRole('dialog', { name: '编辑模型' });
  expect(within(dialog).getByDisplayValue('gpt-image-2')).toHaveAttribute('readonly');
  expect(within(dialog).queryByRole('button', { name: '删除' })).not.toBeInTheDocument();
});

it('「显示不支持的模型」后，embedding 这类不可生成的模型开关禁用、批量不可勾选', async () => {
  vi.mocked(keys.previewModels).mockResolvedValue({ models: [...UPSTREAM, remote('text-embedding-3-large', 'excluded')],
    total: UPSTREAM.length + 1, excluded: 0 });
  renderDetail(tuzi());
  const area = await models();
  await within(area).findByRole('button', { name: /未启用/ });
  fireEvent.keyDown(within(area).getByRole('button', { name: '模型操作' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: '显示不支持的模型' }));
  fireEvent.mouseDown(await within(area).findByRole('tab', { name: /未识别/ }));
  await openDisabled();
  const embedding = await within(area).findByRole('switch', { name: '启用 text-embedding-3-large' });
  expect(embedding).toBeDisabled();
  // 认不出类型的照常可以开（先在弹窗里选类型）。
  expect(within(area).getByRole('switch', { name: '启用 mystery-model' })).toBeEnabled();
  fireEvent.keyDown(within(area).getByRole('button', { name: '模型操作' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: '批量管理' }));
  expect(within(area).getByRole('checkbox', { name: '选择 text-embedding-3-large' })).toBeDisabled();
  expect(within(area).getByRole('checkbox', { name: '选择 mystery-model' })).toBeEnabled();
});

it('3D 页签只读：开关禁用，顶部提示当前不支持', async () => {
  renderDetail(tuzi());
  fireEvent.mouseDown(await screen.findByRole('tab', { name: /3D/ }));
  expect(screen.getByText('当前不支持 3D 生成')).toBeVisible();
  await openDisabled();
  expect(screen.getByRole('switch', { name: '启用 tripo-3.0' })).toBeDisabled();
});

it('批量管理：勾选后一次启用，完成后收起勾选框', async () => {
  renderDetail(tuzi());
  await openDisabled();
  fireEvent.keyDown(screen.getByRole('button', { name: '模型操作' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: '批量管理' }));
  fireEvent.click(screen.getByRole('checkbox', { name: '选择 Seedream 5.5' }));
  fireEvent.click(screen.getByRole('button', { name: '启用 1' }));
  await waitFor(() => expect(keys.patchKey).toHaveBeenCalledTimes(1));
  expect(sentModels(0)).toEqual(['gpt-image-2', 'seedream-5.5']);
  fireEvent.click(screen.getByRole('button', { name: '完成' }));
  expect(screen.queryByRole('checkbox', { name: '选择 Seedream 5.5' })).not.toBeInTheDocument();
});

it('批量管理：勾系列只启用默认变体（同系列开关），按系列计数', async () => {
  renderDetail(tuzi());
  fireEvent.mouseDown(await screen.findByRole('tab', { name: /视频/ }));
  await openDisabled();
  fireEvent.keyDown(screen.getByRole('button', { name: '模型操作' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: '批量管理' }));
  fireEvent.click(screen.getByRole('checkbox', { name: '选择 HappyHorse 1.0' }));
  fireEvent.click(screen.getByRole('button', { name: '启用 1' }));
  await waitFor(() => expect(keys.patchKey).toHaveBeenCalledTimes(1));
  expect(sentModels(0)).toEqual(['gpt-image-2', 'happyhorse-1.0-i2v']);
});

it('连接状态只在连接卡片里，页头不重复显示', async () => {
  renderDetail(tuzi());
  const card = await screen.findByRole('region', { name: '连接' });
  expect(within(card).getByText('未检测')).toBeVisible();
  expect(screen.getAllByText('未检测')).toHaveLength(1);
});

it('未支持的预置：模型区只有「当前不支持生成」，不拉模型、不显示同步模型', async () => {
  renderDetail(tuzi({ alias: '可灵', base_url: 'https://api-beijing.klingai.com', models: [] }));
  const area = await models();
  expect(within(area).getByText('当前不支持生成')).toBeVisible();
  expect(screen.queryByRole('button', { name: '同步模型' })).not.toBeInTheDocument();
  expect(screen.queryByRole('switch', { name: /^启用 (?!可灵)/ })).not.toBeInTheDocument();
  expect(keys.previewModels).not.toHaveBeenCalled();
});

const kling = () => tuzi({ alias: '可灵', base_url: 'https://api-beijing.klingai.com', models: [] });

it('未支持的预置：「重新检测」只走免费探针，密钥无效记成调用失败，不拉模型列表', async () => {
  vi.mocked(onboarding.probeStoredKey).mockResolvedValueOnce('invalid');
  renderDetail(kling());
  const card = await screen.findByRole('region', { name: '连接' });
  fireEvent.click(within(card).getByRole('button', { name: '重新检测' }));
  expect(await within(card).findByText('调用失败')).toBeVisible();
  expect(onboarding.probeStoredKey).toHaveBeenCalledWith('kling', '可灵');
  expect(keys.reportKeyHealth).toHaveBeenCalledWith('可灵', { ok: false, error: '密钥无效' });
  expect(keys.previewModels).not.toHaveBeenCalled();
});

it('未支持的预置：探针判断不了（unknown）时不写健康记录，状态保持「未检测」', async () => {
  vi.mocked(onboarding.probeStoredKey).mockResolvedValueOnce('unknown');
  renderDetail(kling());
  const card = await screen.findByRole('region', { name: '连接' });
  fireEvent.click(within(card).getByRole('button', { name: '重新检测' }));
  await waitFor(() => expect(onboarding.probeStoredKey).toHaveBeenCalled());
  await waitFor(() => expect(within(card).getByRole('button', { name: '重新检测' })).toBeEnabled());
  expect(within(card).getByText('未检测')).toBeVisible();
  expect(keys.reportKeyHealth).not.toHaveBeenCalled();
  expect(keys.previewModels).not.toHaveBeenCalled();
});

it('未支持的预置：连接卡片保存后的自动检测走免费探针，不拉模型列表', async () => {
  vi.mocked(onboarding.probeStoredKey).mockResolvedValueOnce('ok');
  renderDetail(kling());
  const card = await screen.findByRole('region', { name: '连接' });
  fireEvent.click(within(card).getByRole('button', { name: '编辑' }));
  fireEvent.change(within(card).getByRole('textbox', { name: '密钥' }), { target: { value: 'sk-new-kling' } });
  fireEvent.click(within(card).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(keys.patchKey).toHaveBeenCalledWith('可灵', { access_key: 'sk-new-kling' }));
  await waitFor(() => expect(keys.reportKeyHealth).toHaveBeenCalledWith('可灵', { ok: true, error: null }));
  expect(onboarding.probeStoredKey).toHaveBeenCalledWith('kling', '可灵');
  expect(keys.previewModels).not.toHaveBeenCalled();
});

const failedHealth = { at: '2026-12-04T05:00:00Z', ok: false, source: 'job' as const, error: '上游 401：invalid key' };

it('连接卡片：调用失败的健康记录晚于挂载到达时自动展开', async () => {
  let resolveHealth!: (records: Record<string, keys.ProviderHealth>) => void;
  vi.mocked(keys.fetchKeyHealth).mockReturnValueOnce(new Promise(resolve => { resolveHealth = resolve; }));
  renderDetail(tuzi());
  const card = await screen.findByRole('region', { name: '连接' });
  expect(within(card).getByRole('button', { name: '编辑' })).toBeVisible();
  await act(async () => { resolveHealth({ tuzi: failedHealth }); });
  await waitFor(() => expect(within(card).queryByRole('button', { name: '编辑' })).not.toBeInTheDocument());
  expect(within(card).getByRole('textbox', { name: '密钥' })).toBeVisible();
});

it('连接卡片：用户点「取消」收起后，再次检测失败也不自动展开', async () => {
  vi.mocked(keys.fetchKeyHealth).mockResolvedValueOnce({ tuzi: failedHealth });
  vi.mocked(keys.previewModels).mockRejectedValue(new Error('上游 401：invalid key'));
  renderDetail(tuzi());
  const card = await screen.findByRole('region', { name: '连接' });
  fireEvent.click(await within(card).findByRole('button', { name: '取消' }));
  expect(await within(card).findByRole('button', { name: '编辑' })).toBeVisible();
  fireEvent.click(within(card).getByRole('button', { name: '重新检测' }));
  await waitFor(() => expect(keys.reportKeyHealth).toHaveBeenCalledWith('tuzi', expect.objectContaining({ ok: false })));
  expect(within(card).getByRole('button', { name: '编辑' })).toBeVisible();
});

it('连接卡片：保存后自动检测失败时不收起，错误显示在表单下方', async () => {
  vi.mocked(keys.previewModels).mockRejectedValue(new Error('上游 401：invalid key'));
  renderDetail(tuzi());
  const card = await screen.findByRole('region', { name: '连接' });
  fireEvent.click(within(card).getByRole('button', { name: '编辑' }));
  fireEvent.change(within(card).getByRole('textbox', { name: '密钥' }), { target: { value: 'sk-wrong' } });
  fireEvent.click(within(card).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(keys.patchKey).toHaveBeenCalledWith('tuzi', { access_key: 'sk-wrong' }));
  expect(await within(card).findByText(/^已保存，检测未通过：/)).toBeVisible();
  expect(within(card).getByRole('textbox', { name: '密钥' })).toBeVisible();
  expect(within(card).queryByRole('button', { name: '编辑' })).not.toBeInTheDocument();
});

it('「重新检测」和连接卡片保存后都强制刷新额度', async () => {
  vi.mocked(keys.previewModels).mockResolvedValue({ models: [], total: 0, excluded: 0 });
  renderDetail(tuzi());
  const card = await screen.findByRole('region', { name: '连接' });
  fireEvent.click(within(card).getByRole('button', { name: '重新检测' }));
  await waitFor(() => expect(keys.fetchKeyBalance).toHaveBeenCalledWith('tuzi', true));
  vi.mocked(keys.fetchKeyBalance).mockClear();
  await waitFor(() => expect(within(card).getByRole('button', { name: '重新检测' })).toBeEnabled());
  fireEvent.click(within(card).getByRole('button', { name: '编辑' }));
  fireEvent.change(within(card).getByRole('textbox', { name: '密钥' }), { target: { value: 'sk-recharged' } });
  fireEvent.click(within(card).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(keys.fetchKeyBalance).toHaveBeenCalledWith('tuzi', true));
});

const comfy = () => tuzi({ alias: 'comfy', provider: 'comfyui', base_url: 'http://127.0.0.1:8188', access_key: '' as never, models: [] });
const running = { devices: [] };

it('ComfyUI：「重新检测」同时重测实时状态，启动后不再停在「未启动」', async () => {
  vi.mocked(comfyApi.checkComfyUI).mockRejectedValueOnce(new Error('连不上')).mockResolvedValue(running);
  renderDetail(comfy());
  const card = await screen.findByRole('region', { name: '连接' });
  expect(await within(card).findByText('未启动')).toBeVisible();
  fireEvent.click(within(card).getByRole('button', { name: '重新检测' }));
  expect(await within(card).findByText('可用')).toBeVisible();
});

it('ComfyUI：连接卡片保存后用新地址检测', async () => {
  vi.mocked(comfyApi.checkComfyUI).mockImplementation(async url => {
    if (url === 'http://127.0.0.1:8190') return running;
    throw new Error('连不上');
  });
  renderDetail(comfy());
  const card = await screen.findByRole('region', { name: '连接' });
  if (within(card).queryByRole('button', { name: '编辑' })) fireEvent.click(within(card).getByRole('button', { name: '编辑' }));
  fireEvent.change(await within(card).findByLabelText('ComfyUI 地址'), { target: { value: 'http://127.0.0.1:8190' } });
  fireEvent.click(within(card).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(keys.patchKey).toHaveBeenCalledWith('comfy', { base_url: 'http://127.0.0.1:8190' }));
  await waitFor(() => expect(keys.reportKeyHealth).toHaveBeenCalledWith('comfy', { ok: true, error: null }));
  expect(keys.reportKeyHealth).not.toHaveBeenCalledWith('comfy', expect.objectContaining({ ok: false }));
});

it('页头 ⋯ 菜单里的检测叫「重新检测」，和连接卡片一致', async () => {
  vi.mocked(keys.previewModels).mockResolvedValue({ models: [], total: 0, excluded: 0 });
  renderDetail(tuzi());
  await screen.findByRole('region', { name: '连接' });
  fireEvent.keyDown(screen.getByRole('button', { name: '更多操作' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: '重新检测' }));
  expect(screen.queryByRole('menuitem', { name: '测试连接' })).not.toBeInTheDocument();
  await waitFor(() => expect(keys.reportKeyHealth).toHaveBeenCalledWith('tuzi', { ok: true, error: null }));
});

it('页头额度：没有额度值时不显示「—」，有值时照常显示', async () => {
  renderDetail(tuzi());
  await screen.findByRole('region', { name: '连接' });
  await waitFor(() => expect(keys.fetchKeyBalance).toHaveBeenCalled());
  expect(screen.queryByText('—')).not.toBeInTheDocument();
});

it('页头额度：有值时显示', async () => {
  vi.mocked(keys.fetchKeyBalance).mockResolvedValueOnce({ value: 12.5, unit: 'cny', detail: null, at: '2026-12-03T05:00:00Z' });
  renderDetail(tuzi());
  expect(await screen.findByText('¥12.50')).toBeVisible();
});

// 下面四条由原编辑弹窗的用例搬来：同样的规则，现在落在详情页页头与连接卡片上。
it('连接卡片改请求地址：只 PATCH 改了的字段、不重发掩码密钥，保存后自动测试连接', async () => {
  renderDetail(tuzi());
  const card = await screen.findByRole('region', { name: '连接' });
  expect(within(card).getByText(/sk-••••8a2f · api\.tu-zi\.com/)).toBeVisible();
  fireEvent.click(within(card).getByRole('button', { name: '编辑' }));
  fireEvent.change(within(card).getByLabelText('请求地址'), { target: { value: 'https://api.tu-zi.com/v2' } });
  fireEvent.click(within(card).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(keys.patchKey).toHaveBeenCalledWith('tuzi', { base_url: 'https://api.tu-zi.com/v2' }));
  await waitFor(() => expect(keys.reportKeyHealth).toHaveBeenCalledWith('tuzi', { ok: true, error: null }));
  expect(keys.previewModels).toHaveBeenLastCalledWith(expect.objectContaining({ alias: 'tuzi', base_url: 'https://api.tu-zi.com/v2' }));
});

it('连接卡片显示已选的对话接口，没改动时不出现保存', async () => {
  // 自定义地址（不是预置站点）才有对话接口。
  renderDetail(tuzi({ base_url: 'https://relay.example/v1', text_protocol: 'anthropic-messages' }));
  const card = await screen.findByRole('region', { name: '连接' });
  fireEvent.click(within(card).getByRole('button', { name: '编辑' }));
  expect(within(card).getByRole('combobox', { name: '对话接口' })).toHaveTextContent('Anthropic');
  expect(within(card).queryByRole('button', { name: '保存' })).not.toBeInTheDocument();
});

it('页头显示 KEY 的图标', async () => {
  const sha = 'd'.repeat(64);
  renderDetail(tuzi({ icon: `file:${sha}` }));
  await waitFor(() => expect(screen.getByRole('button', { name: '更换图标' }).querySelector('img'))
    .toHaveAttribute('src', `/api/provider-icons/${sha}`));
});

it('即梦 CLI：安装与授权在连接卡片里完成，拉到的模型显示在模型区', async () => {
  const cli = await import('@/api/jimengCli');
  const row = { alias: '本机即梦', provider: 'jimeng_cli', access_key: '', secret_key: null, base_url: null,
    capabilities: [], models: [], notes: '', created_at: '' } as unknown as KeyView;
  const initial = { installed: false, logged_in: false, version: null, account: null, error: null };
  // 页头探测一次、卡片挂载一次，都是未安装；之后重新检测装好，授权后登录。
  const status = vi.spyOn(cli, 'cliStatus').mockResolvedValueOnce(initial).mockResolvedValueOnce(initial)
    .mockResolvedValueOnce({ ...initial, installed: true })
    .mockResolvedValue({ ...initial, installed: true, logged_in: true, account: { membership: 'VIP', credits: 120 } });
  const login = vi.spyOn(cli, 'cliLogin').mockResolvedValueOnce({ state: 'idle' }).mockResolvedValue({ state: 'logged_in' });
  const pulled = [{ id: 'i', name: '图片', modality: 'image' as const }, { id: 'v', name: '视频', modality: 'video' as const }];
  const refresh = vi.spyOn(cli, 'refreshModels').mockResolvedValue({ models: pulled });
  try {
    renderDetail(row);
    await screen.findByRole('region', { name: '连接' });
    // 拉到模型后页面重读 KEY：这时 KEY 上已经存了模型。
    vi.mocked(keys.listKeys).mockResolvedValue({ keys: [{ ...row, models: pulled }] } as never);
    const card = await screen.findByRole('region', { name: '连接' });
    fireEvent.click(await within(card).findByRole('button', { name: '安装方法' }));
    const install = (await screen.findAllByRole('dialog')).at(-1)!;
    fireEvent.click(within(install).getByRole('button', { name: '重新检测' }));
    fireEvent.click(await within(card).findByRole('button', { name: '授权登录' }));
    expect(await within(card).findByText('VIP · 120 积分')).toBeVisible();
    const rows = await within(await models()).findAllByRole('listitem');
    expect(rows.map(row => row.textContent)).toEqual(['图片图片', '视频视频']);
    expect(refresh).toHaveBeenCalledOnce();
  } finally { status.mockRestore(); login.mockRestore(); refresh.mockRestore(); }
});

it('ChatGPT 订阅详情页展示来源提示，重新检测走真实网络探测并同步刷新账号', async () => {
  vi.mocked(keys.getChatGPTSubscription)
    .mockResolvedValueOnce({ available: true, email: 'old@example.test', plan: 'plus' })
    .mockResolvedValueOnce({ available: true, email: 'old@example.test', plan: 'plus' })
    .mockResolvedValue({ available: true, email: 'new@example.test', plan: 'pro' });
  vi.mocked(keys.testChatGPTSubscription).mockResolvedValueOnce({
    ok: false, available: true, email: 'new@example.test', plan: 'pro',
    latency_ms: null, error: '无法连接 ChatGPT，请检查网络或代理设置', detail: 'ReadTimeout',
  });
  renderDetail({
    alias: 'chatgpt', provider: 'chatgpt', auth_source: 'codex-cli', base_url: null,
    access_key: '', secret_key: null, capabilities: [], notes: '', created_at: '',
    models: [{ id: 'gpt-image-2', name: 'GPT Image', modality: 'image' }],
  } as KeyView);
  const card = await screen.findByRole('region', { name: '连接' });
  expect(await within(card).findByText('old@example.test · plus')).toBeVisible();
  expect(within(card).getByText(/读取本机 Codex 登录/)).toBeVisible();
  fireEvent.click(within(card).getByRole('button', { name: '重新检测' }));
  await waitFor(() => expect(keys.testChatGPTSubscription).toHaveBeenCalledOnce());
  expect(await within(card).findByText('new@example.test · pro')).toBeVisible();
  expect(await within(card).findByText('调用失败')).toBeVisible();
});

it('alias 不存在时回到供应商列表', async () => {
  vi.mocked(keys.listKeys).mockResolvedValue({ keys: [] } as never);
  const location = memoryLocation({ path: '/settings/providers/gone', record: true });
  render(<Router hook={location.hook}><ProviderDetailPage alias="gone" /></Router>);
  await waitFor(() => expect(location.history.at(-1)).toBe('/settings/providers'));
});

const FAMILY_UPSTREAM: RemoteModel[] = ['gpt-image-2.6', 'gpt-image-2.6-flare', 'gpt-image-2.6-flare-2k', 'gpt-image-2.6-sunburst',
  'nano-banana-pro', 'nano-banana-pro-2k', 'nano-banana-2'].map(id => remote(id, 'image', 'image'));
const useFamilies = () => vi.mocked(keys.previewModels)
  .mockResolvedValue({ models: FAMILY_UPSTREAM, total: FAMILY_UPSTREAM.length, excluded: 0 });

it('家族 → 系列 → 变体：展开家族看到系列，再展开系列看到尺寸变体；家族行没有开关', async () => {
  useFamilies();
  renderDetail(tuzi({ models: [] }));
  await openDisabled();
  const area = await models();
  const family = area.querySelector<HTMLElement>('[data-family="gpt-image-2.6"]')!;
  expect(within(family.firstElementChild as HTMLElement).getByText('已启用 0 / 3')).toBeVisible();
  expect(within(family.firstElementChild as HTMLElement).queryByRole('switch')).not.toBeInTheDocument();
  expect(within(area).queryByRole('switch', { name: '启用 GPT Image 2.6 Flare' })).not.toBeInTheDocument();
  fireEvent.click(within(area).getByRole('button', { name: '展开 GPT Image 2.6' }));
  expect(await within(area).findByRole('switch', { name: '启用 GPT Image 2.6 Flare' })).toBeInTheDocument();
  expect(within(area).getByRole('switch', { name: '启用 GPT Image 2.6 Sunburst' })).toBeInTheDocument();
  expect(within(area).queryByText('gpt-image-2.6-flare-2k')).not.toBeInTheDocument();
  fireEvent.click(within(area).getByRole('button', { name: '展开 GPT Image 2.6 Flare' }));
  expect(await within(area).findByRole('switch', { name: '启用 gpt-image-2.6-flare-2k' })).toBeInTheDocument();
});

it('搜索系列名自动展开所在家族，只留命中的系列', async () => {
  useFamilies();
  renderDetail(tuzi({ models: [] }));
  const area = await models();
  await within(area).findByRole('button', { name: /未启用/ });
  fireEvent.change(within(area).getByRole('textbox', { name: '搜索模型' }), { target: { value: 'sunburst' } });
  expect(await within(area).findByRole('switch', { name: '启用 GPT Image 2.6 Sunburst' })).toBeInTheDocument();
  expect(within(area).queryByRole('switch', { name: '启用 GPT Image 2.6 Flare' })).not.toBeInTheDocument();
  expect(within(area).getByRole('button', { name: '收起 GPT Image 2.6' })).toHaveAttribute('aria-expanded', 'true');
});

it('?model=<id> 指向家族里的尺寸变体：展开家族与系列，那一行在页面上，并打开编辑弹窗', async () => {
  useFamilies();
  const flare2k: KeyModel = { ...enabled, id: 'gpt-image-2.6-flare-2k', name: 'gpt-image-2.6-flare-2k', unpriced: true };
  renderDetail(tuzi({ models: [flare2k] }), 'model=gpt-image-2.6-flare-2k');
  const dialog = await screen.findByRole('dialog', { name: '编辑模型' });
  expect(within(dialog).getByDisplayValue('gpt-image-2.6-flare-2k')).toHaveAttribute('readonly');
  const area = screen.getByRole('region', { name: '模型', hidden: true });
  expect(area.querySelector('[data-family="gpt-image-2.6"] [aria-label="收起 GPT Image 2.6"]')).not.toBeNull();
  expect(area.querySelector('[aria-label="收起 GPT Image 2.6 Flare"]')).not.toBeNull();
  expect(area.querySelector('[data-model="gpt-image-2.6-flare-2k"]')).not.toBeNull();
});

it('批量管理：勾家族 = 勾它下面的全部系列，每个系列只开默认变体，按系列计数', async () => {
  useFamilies();
  renderDetail(tuzi({ models: [] }));
  await openDisabled();
  fireEvent.keyDown(screen.getByRole('button', { name: '模型操作' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('menuitem', { name: '批量管理' }));
  fireEvent.click(screen.getByRole('checkbox', { name: '选择 GPT Image 2.6' }));
  fireEvent.click(screen.getByRole('button', { name: '启用 3' }));
  await waitFor(() => expect(keys.patchKey).toHaveBeenCalledTimes(1));
  expect(sentModels(0)).toEqual(['gpt-image-2.6-sunburst', 'gpt-image-2.6-flare', 'gpt-image-2.6']);
});

const rate = (resolution: string, silent: number | null, sound: number | null, perSecondSound = false) => ({
  default_resolution: resolution, per_second: silent ?? sound, per_second_sound: perSecondSound,
  by_resolution: [{ resolution, silent, sound }], source: 'synced',
});
const videoModel = (id: string): KeyModel => ({ ...enabled, id, name: id, modality: 'video' });

it('视频行按秒显示价格：非 720p 带分辨率、只有有声价带「含声」，接口返回 null 才显示未计价', async () => {
  const ids = ['kling-3.0', 'minimax-h3', 'veo-3.1', 'sora-2-pro'];
  vi.mocked(keys.previewModels).mockResolvedValue({ models: ids.map(id => remote(id, 'video', 'video')), total: 4, excluded: 0 });
  videoRates.values = {
    'tuzi:kling-3.0': { ...rate('720p', 0.48, 0.72), by_resolution: [{ resolution: '720p', silent: 0.48, sound: 0.72 },
      { resolution: '1080p', silent: 0.8, sound: 1.2 }, { resolution: '4k', silent: 1.6, sound: null }] },
    'tuzi:minimax-h3': rate('768p', 0.425, null),
    'tuzi:veo-3.1': rate('720p', null, 0.72, true),
    'tuzi:sora-2-pro': null,
  };
  renderDetail(tuzi({ models: ids.map(videoModel) }));
  const area = await models();
  const row = (series: string) => area.querySelector<HTMLElement>(`[data-series="${series}"]`)!;
  await within(area).findByText('0.48¥/秒');
  expect(within(row('kling-3.0')).getByText('0.48¥/秒')).toBeVisible();
  expect(within(row('minimax-h3')).getByText('0.43¥/秒 · 768P')).toBeVisible();
  expect(within(row('veo-3.1')).getByText('0.72¥/秒 · 含声')).toBeVisible();
  expect(within(row('sora-2-pro')).getByText('未计价')).toBeVisible();
  expect(within(area).queryByText(/\/次/)).not.toBeInTheDocument();
});

it('多变体系列收起时只启用了默认变体：系列行显示默认变体的每秒价', async () => {
  vi.mocked(keys.previewModels).mockResolvedValue({ models: [remote('seedance-2.0', 'video', 'video'),
    remote('seedance-2.0:save', 'video', 'video')], total: 2, excluded: 0 });
  videoRates.values = { 'tuzi:seedance-2.0': rate('720p', 0.6, 0.6) };
  renderDetail(tuzi({ models: [videoModel('seedance-2.0')] }));
  const area = await models();
  fireEvent.mouseDown(await within(area).findByRole('tab', { name: /视频/ }));
  const series = area.querySelector<HTMLElement>('[data-series="seedance-2.0"]')!;
  expect(await within(series).findByText('0.6¥/秒')).toBeVisible();
  fireEvent.click(within(series).getByRole('button', { name: '展开 Seedance 2.0' }));
  // 展开后价格只在变体行里。
  expect(within(series).getAllByText('0.6¥/秒')).toHaveLength(1);
  expect(within(series.querySelector<HTMLElement>('[data-model="seedance-2.0"]')!).getByText('0.6¥/秒')).toBeVisible();
});

it('修改未识别模型类型时，只校验并提交当前计价方式的输入', async () => {
  const save = vi.fn();
  render(<ModelEditDialog open target={{ model: { name: 'rain', id: 'rain' }, manual: false, typeLocked: false, defaultModality: 'text' }}
    existingIds={new Set()} onClose={vi.fn()} onDelete={vi.fn()} onSave={save} />);
  const input = screen.getByLabelText('输入单价');
  fireEvent.change(input, { target: { value: '-1' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  expect(save).not.toHaveBeenCalled();
  expect(input).toHaveAttribute('aria-invalid', 'true');
  fireEvent.keyDown(screen.getByRole('combobox', { name: '类型' }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: '图片' }));
  fireEvent.change(await screen.findByRole('textbox', { name: '单价' }), { target: { value: '0.25' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ modality: 'image', per_call_cny: 0.25 }), 'rain');
  expect(save.mock.calls[0][0]).not.toHaveProperty('input_cny_per_m');
});

it('?model=<视频 id> 聚焦「元/秒」，保存写 per_second_cny；已存的 per_call_cny 原样保留', async () => {
  vi.mocked(keys.previewModels).mockResolvedValue({ models: [remote('kling-3.0', 'video', 'video')], total: 1, excluded: 0 });
  videoRates.values = { 'tuzi:kling-3.0': null };
  renderDetail(tuzi({ models: [{ ...videoModel('kling-3.0'), unpriced: true, per_call_cny: 2 }] }), 'model=kling-3.0');
  const dialog = await screen.findByRole('dialog', { name: '编辑模型' });
  await waitFor(() => expect(within(dialog).getByLabelText('单价')).toHaveFocus());
  expect(within(dialog).getByText('元/秒')).toBeVisible();
  expect(within(dialog).getByLabelText('单价')).toHaveValue('');
  fireEvent.change(within(dialog).getByLabelText('单价'), { target: { value: '0.5' } });
  fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(keys.patchKey).toHaveBeenCalledTimes(1));
  expect(vi.mocked(keys.patchKey).mock.calls[0][1].models).toEqual([
    { id: 'kling-3.0', name: 'kling-3.0', modality: 'video', protocol: null, input_modalities: [],
      per_call_cny: 2, per_second_cny: 0.5 },
  ]);
});

it('参考估算价带 ≈ 前缀，精确同步价不带；手填单价保存后不写回只读标记', async () => {
  vi.mocked(keys.previewModels).mockResolvedValue({
    models: [remote('mj_imagine', 'image', 'image'), remote('kling-3.0', 'video', 'video')],
    total: 2, excluded: 0,
  });
  pickerMetrics.prices = { 'tuzi:mj_imagine': 0.35 };
  videoRates.values = { 'tuzi:kling-3.0': { ...rate('720p', 0.588, 0.882), approximate: true } };
  renderDetail(tuzi({
    models: [
      { id: 'mj_imagine', name: 'Midjourney', modality: 'image', protocol: null, input_modalities: [], price_approximate: true },
      videoModel('kling-3.0'),
    ],
  }));
  const area = await models();
  expect(await within(area).findByText('≈0.35¥/张')).toBeVisible();
  fireEvent.click(within(area).getByRole('button', { name: '编辑 mj_imagine' }));
  const dialog = await screen.findByRole('dialog', { name: '编辑模型' });
  fireEvent.change(within(dialog).getByLabelText('单价'), { target: { value: '0.45' } });
  fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));
  await waitFor(() => expect(keys.patchKey).toHaveBeenCalledTimes(1));
  expect(vi.mocked(keys.patchKey).mock.calls[0][1].models?.[0]).toEqual({
    id: 'mj_imagine', name: 'Midjourney', modality: 'image', protocol: null, input_modalities: [], per_call_cny: 0.45,
  });
  expect(await within(area).findByText('0.35¥/张')).toBeVisible();
  expect(within(area).queryByText('≈0.35¥/张')).not.toBeInTheDocument();
  fireEvent.mouseDown(within(area).getByRole('tab', { name: /视频/ }));
  expect(await within(area).findByText('≈0.59¥/秒')).toBeVisible();
});

it('家族里的系列显示去掉家族名的短名，去完为空叫「标准」；搜索仍按完整系列名匹配', async () => {
  useFamilies();
  renderDetail(tuzi());
  await openDisabled();
  const area = await models();
  fireEvent.click(within(area).getByRole('button', { name: '展开 GPT Image 2.6' }));
  fireEvent.click(within(area).getByRole('button', { name: '展开 Nano Banana' }));
  const title = (series: string) => area.querySelector<HTMLElement>(`[data-series="${series}"] span.font-medium`)!.textContent;
  expect(['gpt-image-2.6-sunburst', 'gpt-image-2.6-flare', 'gpt-image-2.6', 'nano-banana-pro', 'nano-banana-2'].map(title))
    .toEqual(['Sunburst', 'Flare', '标准', 'Pro', '2']);
  // 读屏标签仍是完整名；家族外单独显示的系列不缩写。
  expect(within(area).getByRole('switch', { name: '启用 GPT Image 2.6 Flare' })).toBeInTheDocument();
  expect(title('gpt-image-2')).toBe('GPT Image 2');
  fireEvent.change(within(area).getByRole('textbox', { name: '搜索模型' }), { target: { value: '2.6 flare' } });
  expect(await within(area).findByRole('switch', { name: '启用 GPT Image 2.6 Flare' })).toBeInTheDocument();
  expect(within(area).queryByRole('switch', { name: '启用 GPT Image 2.6 Sunburst' })).not.toBeInTheDocument();
});

it('开关不让行跳段：关掉已启用的系列仍留在已启用段、开关显示关；改搜索后段归属重算', async () => {
  renderDetail(tuzi());
  const area = await models();
  await within(area).findByRole('button', { name: /未启用/ });
  const enabledSection = () => within(area).queryByRole('heading', { name: '已启用' })?.nextElementSibling as HTMLElement | undefined;
  fireEvent.click(within(enabledSection()!).getByRole('switch', { name: '启用 GPT Image 2' }));
  await waitFor(() => expect(keys.patchKey).toHaveBeenCalledTimes(1));
  expect(sentModels(0)).toEqual([]);
  await waitFor(() => expect(within(enabledSection()!).getByRole('switch', { name: '启用 GPT Image 2' })).not.toBeChecked());
  expect(within(area).getByRole('button', { name: /未启用/ })).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(within(enabledSection()!).getByRole('switch', { name: '启用 GPT Image 2' }));
  await waitFor(() => expect(keys.patchKey).toHaveBeenCalledTimes(2));
  expect(within(enabledSection()!).getByRole('switch', { name: '启用 GPT Image 2' })).toBeChecked();
  fireEvent.click(within(enabledSection()!).getByRole('switch', { name: '启用 GPT Image 2' }));
  await waitFor(() => expect(keys.patchKey).toHaveBeenCalledTimes(3));
  fireEvent.change(within(area).getByRole('textbox', { name: '搜索模型' }), { target: { value: 'gpt image 2' } });
  await waitFor(() => expect(enabledSection()).toBeUndefined());
  expect(within(area).getByRole('switch', { name: '启用 GPT Image 2' })).not.toBeChecked();
});

it('Tuzi 详情页支持 OAuth 登录查余额：授权完成后刷新页头账户余额，退出后恢复未登录', async () => {
  const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
  try {
    vi.mocked(tuziAccount.fetchTuziAccountStatus)
      .mockResolvedValueOnce({ logged_in: false, pending: false, authorize_url: null, username: null, error: null })
      .mockResolvedValue({ logged_in: true, pending: false, authorize_url: null, username: '小郑', error: null });
    vi.mocked(tuziAccount.startTuziAccountLogin).mockResolvedValueOnce({
      logged_in: false, pending: true, authorize_url: 'https://api.tu-zi.com/mcp/authorize?state=1', username: null, error: null,
    });
    vi.mocked(tuziAccount.logoutTuziAccount).mockResolvedValueOnce({
      logged_in: false, pending: false, authorize_url: null, username: null, error: null,
    });
    vi.mocked(keys.fetchKeyBalance)
      .mockResolvedValueOnce({ value: null, unit: null, detail: '令牌不限额度', at: '2026-12-09T06:00:00Z' })
      .mockResolvedValueOnce({ value: 88.5, unit: 'cny', detail: '兔子账号 · 小郑', at: '2026-12-09T06:01:00Z' })
      .mockResolvedValueOnce({ value: null, unit: null, detail: '令牌不限额度', at: '2026-12-09T06:02:00Z' });

    renderDetail(tuzi());
    const loginBtn = await screen.findByRole('button', { name: '登录查余额' });
    fireEvent.click(loginBtn);

    await waitFor(() => expect(openSpy).toHaveBeenCalledWith(
      'https://api.tu-zi.com/mcp/authorize?state=1', '_blank', 'noopener,noreferrer',
    ));
    expect(await screen.findByText('等待网页授权')).toBeInTheDocument();

    // 窗口重新获得焦点触发状态刷新，拿到已登录态后立刻刷新余额。
    fireEvent(window, new Event('focus'));
    expect(await screen.findByText('小郑')).toBeInTheDocument();
    expect(await screen.findByText('¥88.50')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '退出登录' }));
    const confirm = await screen.findByRole('alertdialog');
    fireEvent.click(within(confirm).getByRole('button', { name: '退出登录' }));
    expect(await screen.findByRole('button', { name: '登录查余额' })).toBeInTheDocument();
  } finally {
    openSpy.mockRestore();
  }
});

it('火山引擎详情页支持绑定 / 复用即梦密钥 / 解绑火山余额密钥并刷新页头余额', async () => {
  const arkUnbound: KeyView = {
    alias: 'seedream', provider: 'seedream', base_url: 'https://ark.cn-beijing.volces.com/api/v3',
    access_key: 'ark...123', secret_key: null, capabilities: ['image'], models: [], notes: '', created_at: '2026-12-12T00:00:00Z',
  };
  const arkBound: KeyView = { ...arkUnbound, billing_access_key_hint: 'AKLT…7890' };
  vi.mocked(toolKeys.getJimengKeyStatus).mockResolvedValue({ configured: true, access_key_id_hint: 'AKLT…7890' });
  vi.mocked(keys.saveVolcengineBilling).mockResolvedValueOnce({
    billing_access_key_hint: 'AKLT…7890',
    balance: { value: 74.18, unit: 'cny', detail: null, at: '2026-12-12T07:30:00Z' },
  });
  vi.mocked(keys.deleteVolcengineBilling).mockResolvedValueOnce({ billing_access_key_hint: null });
  vi.mocked(keys.fetchKeyBalance)
    .mockResolvedValueOnce({ value: null, unit: null, detail: null, at: '2026-12-12T07:29:00Z' })
    .mockResolvedValueOnce({ value: 74.18, unit: 'cny', detail: null, at: '2026-12-12T07:30:00Z' })
    .mockResolvedValueOnce({ value: null, unit: null, detail: null, at: '2026-12-12T07:31:00Z' });
  vi.mocked(keys.listKeys)
    .mockResolvedValueOnce({ keys: [arkUnbound] })
    .mockResolvedValueOnce({ keys: [arkBound] })
    .mockResolvedValueOnce({ keys: [arkUnbound] });

  renderDetail(arkUnbound);
  // renderDetail 默认设置 listKeys 为 mockResolvedValue，需要重设一次按序返回
  vi.mocked(keys.listKeys)
    .mockResolvedValueOnce({ keys: [arkBound] })
    .mockResolvedValueOnce({ keys: [arkUnbound] });

  fireEvent.click(await screen.findByRole('button', { name: '绑定查余额' }));
  const reuseBtn = await screen.findByRole('button', { name: '直接复用' });
  fireEvent.click(reuseBtn);

  await waitFor(() => expect(keys.saveVolcengineBilling).toHaveBeenCalledWith('seedream', { reuse_jimeng: true }));
  expect(await screen.findByText('AKLT…7890')).toBeInTheDocument();
  expect(await screen.findByText('¥74.18')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '解绑' }));
  const confirm = await screen.findByRole('alertdialog');
  fireEvent.click(within(confirm).getByRole('button', { name: '解绑' }));
  await waitFor(() => expect(keys.deleteVolcengineBilling).toHaveBeenCalledWith('seedream'));
  expect(await screen.findByRole('button', { name: '绑定查余额' })).toBeInTheDocument();
});
