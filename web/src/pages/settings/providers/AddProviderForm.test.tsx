import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as keys from '@/api/keys';
import * as onboarding from '@/api/onboarding';
import type { ModelsPreview, RemoteModel } from '@/api/keys';
import { PROVIDER_PRESETS, type ProviderPreset } from '../providerPresets';
import { AddProviderForm } from './AddProviderForm';
import { cachedPreview, forgetPreview } from './modelStore';

vi.mock('@/api/keys', async original => ({
  ...await original<typeof import('@/api/keys')>(),
  previewModels: vi.fn(),
  createKey: vi.fn(),
  reportKeyHealth: vi.fn().mockResolvedValue(undefined),
  getChatGPTSubscription: vi.fn().mockResolvedValue({ available: false, email: null, plan: null }),
  testChatGPTSubscription: vi.fn().mockResolvedValue({
    ok: false, available: false, email: null, plan: null,
    latency_ms: null, error: '请先在 Codex 里用 ChatGPT 登录', detail: null,
  }),
}));
vi.mock('@/api/onboarding', async original => ({
  ...await original<typeof import('@/api/onboarding')>(),
  probeKey: vi.fn(),
}));
vi.mock('@/api/providerIcons', async original => ({
  ...await original<typeof import('@/api/providerIcons')>(),
  fetchProviderIcon: vi.fn().mockRejectedValue(new Error('no icon')),
}));

const preset = (id: string) => PROVIDER_PRESETS.find(item => item.id === id)!;
const remote = (id: string, modality: RemoteModel['modality']): RemoteModel =>
  ({ id, name: id, category: modality ?? 'unknown', modality, protocol: null, input_modalities: [] });
const PREVIEW: ModelsPreview = { models: [remote('seedream-5.5', 'image'), remote('mystery', null)], total: 2, excluded: 0 };

const created = () => vi.mocked(keys.createKey).mock.calls[0][0];

function renderForm(target: ProviderPreset, taken: string[] = []) {
  const onCreated = vi.fn();
  render(<AddProviderForm preset={target} taken={new Set(taken)} onBack={() => {}} onCreated={onCreated} />);
  return onCreated;
}
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const verify = () => fireEvent.click(screen.getByRole('button', { name: '验证并添加' }));

beforeEach(() => {
  vi.mocked(keys.previewModels).mockResolvedValue(PREVIEW);
  vi.mocked(keys.createKey).mockImplementation(async payload => ({ alias: payload.alias }));
});
afterEach(() => { vi.clearAllMocks(); forgetPreview('Tuzi'); forgetPreview('Tuzi 2'); });

describe('AddProviderForm', () => {
  it('在局域网地址验证 Ollama，保存已安装模型的输入能力', async () => {
    vi.mocked(keys.previewModels).mockResolvedValueOnce({
      total: 1, excluded: 0, models: [{ ...remote('local-model', 'text'), protocol: 'openai-chat', input_modalities: ['text', 'image'] }],
    });
    const onCreated = renderForm(preset('ollama'));
    const url = 'http://192.168.1.20:11434/v1';
    fill('请求地址', url);
    expect(screen.queryByLabelText('密钥')).toBeNull();
    verify();
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('Ollama'));
    expect(keys.previewModels).toHaveBeenCalledWith(expect.objectContaining({ base_url: url, ollama: true }));
    expect(created()).toMatchObject({ access_key: '', base_url: url, modalities: ['llm'],
      models: [{ id: 'local-model', protocol: 'openai-chat', input_modalities: ['text', 'image'] }] });
  });

  it('官方 / 中转预置只填密钥：测试连接拉模型，预选认识的模型，保存后写健康记录并交回 alias', async () => {
    const tuzi = preset('tuzi');
    const onCreated = renderForm(tuzi);
    expect(screen.getByLabelText('请求地址')).toHaveValue(tuzi.defaultBaseUrl);
    expect(screen.getByRole('button', { name: '验证并添加' })).toBeDisabled();
    fill('密钥', 'sk-test-1234');
    verify();
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('Tuzi'));
    expect(keys.previewModels).toHaveBeenCalledWith(expect.objectContaining({ base_url: tuzi.defaultBaseUrl, access_key: 'sk-test-1234' }));
    expect(created()).toMatchObject({ alias: 'Tuzi', provider: tuzi.value, access_key: 'sk-test-1234', modalities: ['image'] });
    expect(created().models?.map(model => model.id)).toEqual(['seedream-5.5']);
    expect(keys.reportKeyHealth).toHaveBeenCalledWith('Tuzi', { ok: true, error: null });
    // 详情页直接用这次拉到的列表。
    expect(cachedPreview('Tuzi')?.preview).toEqual(PREVIEW);
  });

  it('已添加的预置再添加：默认名递增为「名称 2」，冲突继续递增', async () => {
    const onCreated = renderForm(preset('tuzi'), ['Tuzi', 'Tuzi 2']);
    fill('密钥', 'sk-test-1234');
    verify();
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('Tuzi 3'));
  });

  it('验证失败不保存，错误显示在表单下方', async () => {
    vi.mocked(keys.previewModels).mockRejectedValueOnce(new Error('密钥无效或已过期'));
    const onCreated = renderForm(preset('tuzi'));
    fill('密钥', 'sk-bad-1234');
    verify();
    expect(await screen.findByText('密钥无效或已过期')).toBeVisible();
    expect(keys.createKey).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('其他中转：填请求地址与密钥，默认名用站点自报的名称', async () => {
    vi.mocked(keys.previewModels).mockResolvedValueOnce({ ...PREVIEW,
      detected: { protocol: null, family: 'new-api', label: null, site_name: 'Relay Hub' } });
    const onCreated = renderForm(preset('custom'));
    fill('请求地址', 'https://relay.example/v1');
    fill('密钥', 'sk-test-1234');
    verify();
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('Relay Hub'));
    // 自己填地址的不替用户预选模型。
    expect(created()).toMatchObject({ provider: 'custom', base_url: 'https://relay.example/v1', models: [] });
  });

  it('其他中转：站点不报名称（/api/status 404）时默认名用域名', async () => {
    const onCreated = renderForm(preset('custom'));
    fill('请求地址', 'https://relay.example/v1');
    fill('密钥', 'sk-test-1234');
    verify();
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('relay.example'));
  });

  it('未支持的预置：只验密钥不拉模型，保存后 models 为空、不进模型菜单', async () => {
    vi.mocked(onboarding.probeKey).mockResolvedValue('unknown');
    const kling = preset('kling');
    expect(kling.executable).toBe(false);
    const onCreated = renderForm(kling);
    fill('密钥', 'ak-test-1234');
    verify();
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('可灵'));
    expect(keys.previewModels).not.toHaveBeenCalled();
    expect(created()).toMatchObject({ models: [], modalities: [] });
    // 没法验证就不写健康记录，状态留「未检测」。
    expect(keys.reportKeyHealth).not.toHaveBeenCalled();
  });

  it('未支持的预置：密钥被判无效时不保存', async () => {
    vi.mocked(onboarding.probeKey).mockResolvedValue('invalid');
    renderForm(preset('kling'));
    fill('密钥', 'ak-bad-1234');
    verify();
    expect(await screen.findByText('密钥无效')).toBeVisible();
    expect(keys.createKey).not.toHaveBeenCalled();
  });

  it('ChatGPT 订阅：支持刷新本机登录，验证并添加走真实网络测试且失败不保存', async () => {
    vi.mocked(keys.getChatGPTSubscription)
      .mockResolvedValueOnce({ available: true, email: 'old@example.test', plan: 'plus' })
      .mockResolvedValueOnce({ available: true, email: 'new@example.test', plan: 'pro' })
      .mockResolvedValue({ available: true, email: 'new@example.test', plan: 'pro' });
    vi.mocked(keys.testChatGPTSubscription)
      .mockResolvedValueOnce({
        ok: false, available: true, email: 'new@example.test', plan: 'pro',
        latency_ms: null, error: '无法连接 ChatGPT，请检查网络或代理设置', detail: 'ProxyError 连接代理失败',
      })
      .mockResolvedValueOnce({
        ok: true, available: true, email: 'new@example.test', plan: 'pro',
        latency_ms: 98, error: null, detail: null,
      });
    const onCreated = renderForm(preset('chatgpt'));
    expect(await screen.findByText('old@example.test · plus')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByText('new@example.test · pro')).toBeVisible();

    verify();
    expect(await screen.findByText('无法连接 ChatGPT，请检查网络或代理设置')).toBeVisible();
    expect(keys.createKey).not.toHaveBeenCalled();

    verify();
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('chatgpt'));
    expect(keys.testChatGPTSubscription).toHaveBeenCalledTimes(2);
  });
});


it('tests a WorkBuddy key once and saves through the fixed provider endpoint', async () => {
  const onCreated = renderForm(preset('workbuddy-key'));
  expect(screen.queryByLabelText('请求地址')).not.toBeInTheDocument();
  fill('Key / Token', 'workbuddy-fake');
  fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
  expect(await screen.findByText('已找到 2 个模型')).toBeVisible();
  expect(keys.previewModels).toHaveBeenCalledTimes(1);
  expect(keys.previewModels).toHaveBeenCalledWith({ provider: 'workbuddy', access_key: 'workbuddy-fake' });
  expect(keys.createKey).not.toHaveBeenCalled();
  verify();
  await waitFor(() => expect(onCreated).toHaveBeenCalled());
  expect(created()).toMatchObject({ provider: 'workbuddy', auth_mode: 'key', base_url: null,
    access_key: 'workbuddy-fake' });
});
