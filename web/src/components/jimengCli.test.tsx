import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { JimengCliStatus } from './keys/JimengCliStatus';
import { useJimengApproval } from './useJimengApproval';
import { ModelPickerList } from './ModelPickerList';
import * as api from '@/api/jimengCli';
import type { KeyView } from '@/api/keys';
import { estimateGenerationCostForSubmission } from '@/lib/generationCost';
import { canvasGenerationModelSupportsMode } from '@/pages/canvasEditorModel';

vi.mock('@/api/jimengCli', () => ({
  cliStatus: vi.fn(), cliLogin: vi.fn(), refreshModels: vi.fn(), quoteGeneration: vi.fn(),
  refreshQuote: vi.fn(), deleteQuote: vi.fn(),
}));
vi.mock('@/lib/useModelPickerMetrics', () => ({ useModelPickerMetrics: () => ({ durations: {}, prices: {} }) }));
const status: api.CliStatus = { installed: true, logged_in: false, version: '1.5.1', account: null, error: null };
const quote: api.Quote = { quote_id: 'q', credits: 4, balance: 10, quoted_at: Date.now() / 1000 };
const submit = vi.fn(async (_params: { jimeng_quote_id: string }) => 'job');
function Generate() {
  const { approve, dialog } = useJimengApproval();
  return <><button onClick={() => void approve([{ prompt: '猫' }], ([id]) => submit({ jimeng_quote_id: id }))}>开始</button>{dialog}</>;
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.cliLogin).mockResolvedValue({ state: 'idle' });
  vi.mocked(api.cliStatus).mockResolvedValue(status);
  vi.mocked(api.deleteQuote).mockResolvedValue(new Response(null, { status: 204 }));
});

describe('即梦供应商', () => {
  it.each([
    [{ installed: false }, '未安装', '安装方法'],
    [{}, '未登录', '授权登录'],
    [{ logged_in: true, account: { membership: 'VIP', credits: 30 } }, 'VIP · 30 积分', '刷新'],
    [{ error: '读取失败' }, '读取失败', '重试'],
    [{ error: '读不懂即梦 CLI 返回的数据（CLI 版本 1.5.1）' }, '读不懂即梦 CLI 返回的数据（CLI 版本 1.5.1）', '重试'],
    [{ error: '即梦 CLI 需要更新', error_action: 'install' }, '即梦 CLI 需要更新', '安装方法'],
    [{ logged_in: true, account: { membership: '', credits: 40 } }, '40 积分', '刷新'],
  ] as const)('根据状态显示操作 %s', async (patch, text, action) => {
    vi.mocked(api.cliStatus).mockResolvedValue({ ...status, ...patch });
    render(<JimengCliStatus />);
    expect(screen.getByText('…')).toBeInTheDocument();
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: action })).toBeEnabled();
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });
  it('安装后在同一行重新检测', async () => {
    vi.mocked(api.cliStatus).mockResolvedValueOnce({ ...status, installed: false }).mockResolvedValue(status);
    render(<JimengCliStatus />);
    fireEvent.click(await screen.findByRole('button', { name: '安装方法' }));
    fireEvent.click(screen.getByRole('button', { name: '重新检测' }));
    expect(await screen.findByRole('button', { name: '授权登录' })).toBeEnabled();
    expect(screen.getByText('未登录')).toBeVisible();
    expect(screen.queryByText('未安装')).toBeNull();
    expect(api.cliStatus).toHaveBeenLastCalledWith(true, 'cn');
  });
  it.each(['pending', 'logged_in'] as const)('授权 %s 后同步状态与目录', async state => {
    const models = [{ id: 'model-i', name: '图片' }];
    const onModels = vi.fn();
    vi.mocked(api.refreshModels).mockResolvedValue({ models });
    vi.mocked(api.cliStatus).mockResolvedValueOnce(status).mockResolvedValue({
      ...status, logged_in: true, account: { membership: 'VIP', credits: 30 },
    });
    vi.mocked(api.cliLogin).mockResolvedValueOnce({ state: 'idle' })
      .mockResolvedValueOnce({ state }).mockResolvedValue({ state: 'logged_in' });
    render(<JimengCliStatus onModels={onModels} />);
    fireEvent.click(await screen.findByRole('button', { name: '授权登录' }));
    expect(await screen.findByText('VIP · 30 积分')).toBeVisible();
    expect(api.refreshModels).toHaveBeenCalledTimes(1);
    expect(onModels).toHaveBeenCalledWith(models);
  });
  it('等待授权时显示验证码、复制与授权地址，取消后可以再次登录', async () => {
    vi.mocked(api.cliLogin).mockImplementation(async method => method === 'POST'
      ? { state: 'pending', verification_url: 'https://example.test', user_code: '1234' } : { state: 'idle' });
    render(<JimengCliStatus />);
    fireEvent.click(await screen.findByText('授权登录'));
    expect(await screen.findByText('等待网页授权')).toBeInTheDocument();
    expect(screen.getByText('验证码 1234')).toBeInTheDocument();
    expect(screen.getByRole('link')).toHaveAttribute('href', 'https://example.test');
    expect(screen.getByRole('button', { name: '复制' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(await screen.findByText('授权登录')).toBeInTheDocument();
    expect(api.cliLogin).toHaveBeenCalledWith('DELETE', 'cn');
  });
  it('目录中的即梦模型在画布可选并显示即梦积分', () => {
    const key: KeyView = { alias: '本机', provider: 'jimeng_cli', models: [
      { id: 'actual', name: '图片', modality: 'image', protocol: 'jimeng_cli' },
    ], access_key: '', secret_key: null, capabilities: [], notes: '', base_url: null, created_at: '' };
    expect(canvasGenerationModelSupportsMode(key, key.models[0], 'image')).toBe(true);
    expect(estimateGenerationCostForSubmission(key, 'actual', 'image', {})).toBeNull();
    render(<ModelPickerList choices={[{ key, model: key.models[0] }]} selected="" onSelect={vi.fn()} />);
    expect(screen.getByText('即梦积分')).toBeInTheDocument();
  });
});

describe('即梦积分确认', () => {
  it('报价超过 3 秒给出预计时间', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(api.quoteGeneration).mockReturnValue(new Promise(() => {}));
      render(<Generate />);
      fireEvent.click(screen.getByText('开始'));
      expect(screen.getByText('正在报价…')).toBeInTheDocument();
      await act(async () => { vi.advanceTimersByTime(3000); });
      expect(screen.getByText('正在向即梦报价，通常需要 10 秒左右')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
  it('先显示报价中，确认后提交同一报价', async () => {
    let done!: (q: api.Quote) => void;
    vi.mocked(api.quoteGeneration).mockReturnValue(new Promise(resolve => { done = resolve; }));
    render(<Generate />);
    fireEvent.click(screen.getByText('开始'));
    expect(screen.getByText('正在报价…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '生成' })).toBeDisabled();
    await act(async () => { done(quote); });
    expect(screen.getByText('将消耗 4 积分')).toBeInTheDocument();
    expect(screen.getByText('当前余额 10 积分')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '生成' }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith({ jimeng_quote_id: 'q' }));
  });
  it('余额不足时只能取消，取消清理报价', async () => {
    vi.mocked(api.quoteGeneration).mockResolvedValue({ ...quote, balance: 1 });
    render(<Generate />);
    fireEvent.click(screen.getByText('开始'));
    expect(await screen.findByText('积分不足，当前余额 1 积分')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '生成' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(api.deleteQuote).toHaveBeenCalledWith('q');
    expect(submit).not.toHaveBeenCalled();
  });
  it('报价失败可重试，余额未知时不显示余额行', async () => {
    vi.mocked(api.quoteGeneration).mockRejectedValueOnce(new Error('无法获取即梦报价，请稍后重试'))
      .mockResolvedValue({ ...quote, balance: null });
    render(<Generate />);
    fireEvent.click(screen.getByText('开始'));
    expect(await screen.findByText('无法获取即梦报价，请稍后重试')).toBeInTheDocument();
    fireEvent.click(screen.getByText('重试'));
    expect(screen.getByRole('button', { name: '生成' })).toBeDisabled();
    expect(await screen.findByText('将消耗 4 积分')).toBeInTheDocument();
    expect(screen.queryByText(/当前余额/)).not.toBeInTheDocument();
  });
  it('超时刷新涨价后必须再次确认', async () => {
    vi.mocked(api.quoteGeneration).mockResolvedValue({ ...quote, quoted_at: Date.now() / 1000 - 601 });
    vi.mocked(api.refreshQuote).mockResolvedValue({ ...quote, credits: 8 });
    render(<Generate />);
    fireEvent.click(screen.getByText('开始'));
    await screen.findByText('将消耗 4 积分');
    fireEvent.click(screen.getByRole('button', { name: '生成' }));
    expect(await screen.findByText('报价已更新：将消耗 8 积分')).toBeInTheDocument();
    expect(submit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '生成' }));
    expect(submit).toHaveBeenCalledTimes(1);
    expect(api.quoteGeneration).toHaveBeenCalledTimes(1);
  });
});
