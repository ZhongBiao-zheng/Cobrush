import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { chooseOption } from '@/test/select';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getChatGPTSubscription, testChatGPTSubscription, reportKeyHealth, createKey, patchKey, previewModels } from '@/api/keys';
import { KeyForm } from './KeyForm';

vi.mock('@/api/keys', async importOriginal => ({
  ...await importOriginal<typeof import('@/api/keys')>(),
  getChatGPTSubscription: vi.fn(),
  testChatGPTSubscription: vi.fn(),
  reportKeyHealth: vi.fn().mockResolvedValue(undefined),
  createKey: vi.fn(),
  patchKey: vi.fn(),
  previewModels: vi.fn(),
}));

beforeEach(() => vi.clearAllMocks());

describe('EvoLink key preset', () => {
  it('saves the normal V8.2 model and its protocol without derivative actions', async () => {
    vi.mocked(createKey).mockResolvedValue({ alias: 'evolink' });
    render(<KeyForm onCreated={vi.fn()} onCancel={vi.fn()} />);
    await chooseOption(screen.getByLabelText('供应商选择'), /^EvoLink ·/);
    expect(screen.getByLabelText('模型名称 1')).toHaveValue('Midjourney V8.2');
    expect(screen.getByLabelText('模型 ID 1')).toHaveValue('mj-v8.2');
    fireEvent.change(screen.getByLabelText('密钥'), { target: { value: 'test-key' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(createKey).toHaveBeenCalledOnce());
    expect(vi.mocked(createKey).mock.calls[0][0]).toMatchObject({
      alias: 'evolink', provider: 'evolink', base_url: 'https://api.evolink.ai/v1',
      modalities: ['image'], models: [
        { name: 'Midjourney V8.2', id: 'mj-v8.2', modality: 'image', protocol: 'evolink' },
        { name: 'Nano Banana 3', id: 'gemini-nano-banana-3', modality: 'image', protocol: 'evolink', input_modalities: ['text', 'image'] },
      ],
    });
  });
});


describe('供应商弹窗', () => {
  it.each(['create', 'edit'] as const)('offers a diagnostic download when %s fails', async mode => {
    const error = new Error('无法保存供应商');
    if (mode === 'edit') vi.mocked(patchKey).mockRejectedValueOnce(error);
    else vi.mocked(createKey).mockRejectedValueOnce(error);
    render(<KeyForm mode={mode} presetId="tuzi" initial={{ alias: 'Tuzi', provider: 'custom',
      base_url: 'https://api.tu-zi.com', access_key: 'fixture', models: [] }}
      onCreated={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.queryByRole('link', { name: '导出诊断日志' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(error.message);
    const download = within(alert).getByRole('link', { name: '导出诊断日志' });
    expect(download).toHaveAttribute('href', '/api/diagnostics/export');
    expect(download).toHaveAttribute('download');
  });

  it('opens the Tuzi preset directly and saves its name and address', async () => {
    vi.mocked(createKey).mockResolvedValue({ alias: 'Tuzi' });
    render(<KeyForm presetId="tuzi" onCreated={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Tuzi');
    expect(screen.queryByLabelText('供应商选择')).not.toBeInTheDocument();
    expect(screen.getByLabelText('名称')).toHaveValue('Tuzi');
    expect(screen.getByLabelText('请求地址')).toHaveValue('https://api.tu-zi.com');
    expect(screen.getByRole('link', { name: '获取密钥 ↗' })).toHaveAttribute('href', 'https://api.tu-zi.com');
    fireEvent.change(screen.getByLabelText('密钥'), { target: { value: 'test-key' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(createKey).toHaveBeenCalledWith(expect.objectContaining({
      alias: 'Tuzi', provider: 'custom', enabled: true, base_url: 'https://api.tu-zi.com',
    })));
  });

  it.each([false, true])('preserves or explicitly toggles disabled state (toggle=%s)', async toggle => {
    vi.mocked(patchKey).mockResolvedValue(undefined);
    render(<KeyForm mode="edit" initial={{ alias: 'custom-key', provider: 'custom',
      base_url: 'https://example.com', access_key: 'sk...mask', enabled: false, models: [] }}
      onCreated={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByRole('switch')).not.toBeChecked();
    // 编辑时名称可改，改的是显示名，alias 不变。
    expect(screen.getByLabelText('名称')).not.toHaveAttribute('readonly');
    if (toggle) fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(patchKey).toHaveBeenCalledWith('custom-key', expect.objectContaining({ enabled: toggle, models: [] })));
    expect(vi.mocked(patchKey).mock.calls[0][1]).not.toHaveProperty('access_key');
  });

  it('tests connectivity with the stored credential and leaves model selection unchanged', async () => {
    vi.mocked(previewModels).mockResolvedValue({ models: [{ id: 'remote', name: 'remote', modality: 'video', category: 'video', protocol: null, input_modalities: [] }], total: 1, excluded: 0 });
    vi.mocked(patchKey).mockResolvedValue(undefined);
    render(<KeyForm mode="edit" initial={{ alias: 'Tuzi', provider: 'custom', base_url: 'https://api.tu-zi.com', access_key: 'sk...mask',
      models: [{ id: 'gpt-image-2', name: 'My model', modality: 'image' }] }} onCreated={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/可用 · \d+ ms/);
    expect(previewModels).toHaveBeenCalledWith(expect.objectContaining({ alias: 'Tuzi', access_key: null }));
    expect(screen.getByRole('checkbox', { name: /remote/ })).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(patchKey).toHaveBeenCalledWith('Tuzi', expect.objectContaining({ models: [expect.objectContaining({ id: 'gpt-image-2', name: 'My model' })] })));
  });

  it('shows a connection error without removing configured models', async () => {
    vi.mocked(previewModels).mockRejectedValue(new Error('密钥无效，请检查后重试'));
    render(<KeyForm presetId="tuzi" initial={{ access_key: 'test' }} onCreated={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('密钥无效，请检查后重试');
    expect(screen.getByRole('button', { name: '移除 gpt-image-2' })).toBeInTheDocument();
  });

  it('submits checked preview tags directly and prevents unresolved classifications', async () => {
    vi.mocked(previewModels).mockResolvedValue({ models: [{ id: 'mystery', name: 'Mystery', modality: null, category: 'unknown', protocol: null, input_modalities: [] }], total: 1, excluded: 0 });
    vi.mocked(createKey).mockResolvedValue({ alias: 'test' });
    render(<KeyForm presetId="custom" initial={{ alias: 'test', base_url: 'https://example.com', access_key: 'test', models: [] }} onCreated={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '重新获取' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /mystery/ }));
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    await chooseOption(screen.getByRole('combobox', { name: '类型 mystery' }), '视频');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(createKey).toHaveBeenCalledWith(expect.objectContaining({ models: [expect.objectContaining({ id: 'mystery', modality: 'video' })] })));
  });

  it('supports Escape dismissal through the dialog', () => {
    const cancel = vi.fn();
    render(<KeyForm presetId="tuzi" onCreated={vi.fn()} onCancel={cancel} />);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(cancel).toHaveBeenCalledOnce();
  });
});


it('keeps selected preview models when switching to the enabled segment', async () => {
  vi.mocked(previewModels).mockResolvedValue({ models: [{ id: 'remote', name: 'Remote', modality: 'video', category: 'video', protocol: 'seedance', input_modalities: [] }], total: 1, excluded: 0 });
  vi.mocked(createKey).mockResolvedValue({ alias: 'test' });
  render(<KeyForm presetId="custom" initial={{ alias: 'test', base_url: 'https://example.com', access_key: 'test', models: [] }} onCreated={vi.fn()} onCancel={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '重新获取' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: /remote/ }));
  fireEvent.click(screen.getByRole('radio', { name: '已启用 1' }));
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(createKey).toHaveBeenCalledWith(expect.objectContaining({ models: [expect.objectContaining({ id: 'remote', modality: 'video' })] })));
});

it('restores stored classification and name when a removed tag is selected again', async () => {
  vi.mocked(previewModels).mockResolvedValue({ models: [{ id: 'stored', name: 'Upstream', modality: 'image', category: 'image', protocol: 'openai', input_modalities: [] }], total: 1, excluded: 0 });
  vi.mocked(patchKey).mockResolvedValue(undefined);
  render(<KeyForm mode="edit" initial={{ alias: 'test', provider: 'custom', base_url: 'https://example.com', access_key: 'masked',
    models: [{ id: 'stored', name: 'Custom name', modality: 'video' }] }} onCreated={vi.fn()} onCancel={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '移除 stored' }));
  fireEvent.click(screen.getByRole('button', { name: '重新获取' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: /stored/ }));
  fireEvent.click(screen.getByRole('button', { name: '启用所选（1）' }));
  fireEvent.click(screen.getByText('模型详情'));
  expect(within(screen.getByLabelText('模型分类 1')).queryByRole('radio')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(patchKey).toHaveBeenCalledWith('test', expect.objectContaining({ models: [expect.objectContaining({ id: 'stored', name: 'Custom name', modality: 'video', protocol: 'openai' })] })));
});

it('includes a manually added upstream model while the all segment is open', async () => {
  vi.mocked(previewModels).mockResolvedValue({ models: [{ id: 'remote', name: 'Remote', modality: 'video', category: 'video', protocol: 'seedance', input_modalities: [] }], total: 1, excluded: 0 });
  vi.mocked(createKey).mockResolvedValue({ alias: 'test' });
  render(<KeyForm presetId="custom" initial={{ alias: 'test', base_url: 'https://example.com', access_key: 'test', models: [] }} onCreated={vi.fn()} onCancel={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: '重新获取' }));
  await screen.findByRole('checkbox', { name: /remote/ });
  fireEvent.click(screen.getByText('模型详情'));
  fireEvent.click(screen.getByRole('button', { name: '添加模型' }));
  fireEvent.change(screen.getByLabelText('模型名称 1'), { target: { value: 'Remote' } });
  fireEvent.change(screen.getByLabelText('模型 ID 1'), { target: { value: 'remote' } });
  fireEvent.click(within(screen.getByLabelText('模型分类 1')).getByRole('radio', { name: '视频' }));
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(createKey).toHaveBeenCalledWith(expect.objectContaining({ models: [expect.objectContaining({ id: 'remote', modality: 'video' })] })));
});


describe('ChatGPT subscription', () => {
  it('shows the local account and saves only the fixed model and auth source', async () => {
    vi.mocked(getChatGPTSubscription).mockResolvedValue({ available: true, email: 'artist@example.test', plan: 'plus' });
    vi.mocked(createKey).mockResolvedValue({ alias: 'chatgpt' });
    render(<KeyForm presetId="chatgpt" onCreated={vi.fn()} onCancel={vi.fn()} />);
    expect(await screen.findByText('artist@example.test')).toBeInTheDocument();
    expect(screen.getByText('plus')).toBeInTheDocument();
    expect(screen.queryByLabelText('密钥')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('请求地址')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '添加模型' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(createKey).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'chatgpt', auth_source: 'codex-cli', access_key: '', base_url: null,
      models: [{ id: 'gpt-image-2', name: 'GPT Image', modality: 'image', protocol: null, input_modalities: [] }],
    })));
  });

  it('requires Codex login before adding the subscription', async () => {
    vi.mocked(getChatGPTSubscription).mockResolvedValue({ available: false, email: null, plan: null });
    render(<KeyForm presetId="chatgpt" onCreated={vi.fn()} onCancel={vi.fn()} />);
    expect(await screen.findByText('请先在 Codex 里用 ChatGPT 登录')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
  });

  it('refreshes local Codex account and tests subscription connection', async () => {
    vi.mocked(getChatGPTSubscription)
      .mockResolvedValueOnce({ available: true, email: 'old@example.test', plan: 'plus' })
      .mockResolvedValueOnce({ available: true, email: 'new@example.test', plan: 'pro' });
    vi.mocked(testChatGPTSubscription)
      .mockResolvedValueOnce({
        ok: false, available: true, email: 'new@example.test', plan: 'pro',
        latency_ms: null, error: '无法连接 ChatGPT，请检查网络或代理设置', detail: 'ProxyError 连接代理失败',
      })
      .mockResolvedValueOnce({
        ok: true, available: true, email: 'new@example.test', plan: 'pro',
        latency_ms: 145, error: null, detail: null,
      });
    render(<KeyForm mode="edit" initial={{
      alias: 'chatgpt', provider: 'chatgpt', auth_source: 'codex-cli', access_key: '',
      models: [{ id: 'gpt-image-2', name: 'GPT Image', modality: 'image' }],
    }} onCreated={vi.fn()} onCancel={vi.fn()} />);
    expect(await screen.findByText('old@example.test')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByText('new@example.test')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(await screen.findByText('无法连接 ChatGPT，请检查网络或代理设置')).toBeInTheDocument();
    await waitFor(() => expect(reportKeyHealth).toHaveBeenCalledWith('chatgpt', {
      ok: false, error: '无法连接 ChatGPT，请检查网络或代理设置 · ProxyError 连接代理失败',
    }));

    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(await screen.findByText('可用 · 145 ms')).toBeInTheDocument();
    await waitFor(() => expect(reportKeyHealth).toHaveBeenCalledWith('chatgpt', { ok: true, error: null }));
  });
});


it('can disable an existing subscription even after Codex logout', async () => {
  vi.mocked(getChatGPTSubscription).mockResolvedValue({ available: false, email: null, plan: null });
  vi.mocked(patchKey).mockResolvedValue(undefined);
  render(<KeyForm mode="edit" initial={{ alias: 'chatgpt', provider: 'chatgpt', auth_source: 'codex-cli', access_key: '', models: [{ id: 'gpt-image-2', name: 'GPT Image', modality: 'image' }] }} onCreated={vi.fn()} onCancel={vi.fn()} />);
  expect(await screen.findByText('请先在 Codex 里用 ChatGPT 登录')).toBeInTheDocument();
  expect(screen.queryByLabelText('密钥')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('switch'));
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(patchKey).toHaveBeenCalledWith('chatgpt', expect.objectContaining({ enabled: false })));
});

describe('未计价模型的单价', () => {
  const initial = {
    alias: 'Vendor', provider: 'custom' as const, base_url: 'https://api.example.com', access_key: 'sk...mask',
    models: [
      { id: 'cheap', name: '未定价模型', modality: 'image' as const, unpriced: true },
      { id: 'priced', name: '有同步价', modality: 'image' as const },
    ],
  };

  it('只在未计价的模型行出现，已存的分类仍是只读', () => {
    render(<KeyForm mode="edit" initial={initial} onCreated={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByText('模型详情'));
    expect(screen.getByLabelText('单价 1')).toBeInTheDocument();
    expect(screen.queryByLabelText('单价 2')).not.toBeInTheDocument();
    expect(screen.getByRole('group', { name: '模型分类 1' })).toHaveTextContent('图片');
  });

  it('新配置中按次和按秒的价格分开保留，隐藏的对话单价不阻止保存', async () => {
    vi.mocked(createKey).mockResolvedValue({ alias: initial.alias });
    render(<KeyForm mode="create" presetId="custom" initial={initial} onCreated={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByText('模型详情'));
    const choose = (name: string) => fireEvent.click(within(screen.getByLabelText('模型分类 1')).getByRole('radio', { name }));
    fireEvent.change(screen.getByLabelText('单价 1'), { target: { value: '0.25' } });
    choose('视频');
    expect(screen.getByLabelText('单价 1')).toHaveValue('');
    fireEvent.change(screen.getByLabelText('单价 1'), { target: { value: '0.6' } });
    choose('对话');
    fireEvent.change(screen.getByLabelText('输入单价 1'), { target: { value: '10001' } });
    choose('图片');
    expect(screen.getByLabelText('单价 1')).toHaveValue('0.25');
    choose('视频');
    expect(screen.getByLabelText('单价 1')).toHaveValue('0.6');
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(createKey).toHaveBeenCalled());
    const saved = vi.mocked(createKey).mock.calls.at(-1)![0].models![0];
    expect(saved).toMatchObject({ modality: 'video', per_second_cny: 0.6 });
    expect(saved).not.toHaveProperty('per_call_cny');
    expect(saved).not.toHaveProperty('input_cny_per_m');
  });

  it('保存时带上单价，清空即回到未计价', async () => {
    vi.mocked(patchKey).mockResolvedValue(undefined);
    render(<KeyForm mode="edit" initial={initial} onCreated={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByText('模型详情'));
    fireEvent.change(screen.getByLabelText('单价 1'), { target: { value: '0.3' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(patchKey).toHaveBeenCalled());
    const [first, second] = vi.mocked(patchKey).mock.calls[0][1].models!;
    expect(first).toMatchObject({ id: 'cheap', per_call_cny: 0.3 });
    expect(first).not.toHaveProperty('unpriced');
    expect(second).not.toHaveProperty('per_call_cny');
  });

  it('视频模型按秒：单位是「元/秒」，回显并写 per_second_cny，不写 per_call_cny', async () => {
    vi.mocked(patchKey).mockResolvedValue(undefined);
    const video = { id: 'kling-3.0', name: 'kling-3.0', modality: 'video' as const, unpriced: true, per_second_cny: 0.4 };
    render(<KeyForm mode="edit" initial={{ ...initial, models: [video, initial.models[0]] }} onCreated={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByText('模型详情'));
    expect(screen.getByLabelText('单价 1')).toHaveValue('0.4');
    expect(screen.getByText('元/秒')).toBeInTheDocument();
    expect(screen.getByText('元/次')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('单价 1'), { target: { value: '0.5' } });
    fireEvent.change(screen.getByLabelText('单价 2'), { target: { value: '0.3' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(patchKey).toHaveBeenCalled());
    const [first, second] = vi.mocked(patchKey).mock.calls[0][1].models!;
    expect(first).toMatchObject({ id: 'kling-3.0', per_second_cny: 0.5 });
    expect(first).not.toHaveProperty('per_call_cny');
    expect(second).toMatchObject({ id: 'cheap', per_call_cny: 0.3 });
    expect(second).not.toHaveProperty('per_second_cny');
  });

  it('回显已存单价，清空后不再提交', async () => {
    vi.mocked(patchKey).mockResolvedValue(undefined);
    render(<KeyForm mode="edit" initial={{ ...initial, models: [{ ...initial.models[0], per_call_cny: 0.5 }] }}
      onCreated={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByText('模型详情'));
    expect(screen.getByLabelText('单价 1')).toHaveValue('0.5');
    fireEvent.change(screen.getByLabelText('单价 1'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(patchKey).toHaveBeenCalled());
    expect(vi.mocked(patchKey).mock.calls[0][1].models![0]).not.toHaveProperty('per_call_cny');
  });

  it('非法单价不提交', () => {
    render(<KeyForm mode="edit" initial={initial} onCreated={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByText('模型详情'));
    fireEvent.change(screen.getByLabelText('单价 1'), { target: { value: '-1' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(screen.getByText('单价请填 0 到 10000 之间的数字')).toBeInTheDocument();
    expect(patchKey).not.toHaveBeenCalled();
  });
});
