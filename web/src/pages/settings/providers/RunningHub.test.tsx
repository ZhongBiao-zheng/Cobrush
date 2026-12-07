import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { requestJson } from '@/api/http';
import { RunningHubConnection } from './RunningHub';
import { providerPresetId } from '../providerPresets';

vi.mock('@/api/http', async original => ({ ...await original<typeof import('@/api/http')>(), requestJson: vi.fn() }));

describe('RunningHub 添加供应商', () => {
  it.each([['会员 API Key'], ['企业 API Key'], ['会员 API Key', '企业 API Key']])('接受所填的密钥 %s', async (...labels) => {
    const onCreated = vi.fn();
    vi.mocked(requestJson).mockResolvedValueOnce({ aliases: ['rh'] });
    render(<RunningHubConnection domestic={false} onBack={() => {}} onCreated={onCreated} />);
    const submit = screen.getByRole('button', { name: '添加' });
    expect(submit).toBeDisabled();
    for (const label of labels) fireEvent.change(screen.getByLabelText(label), { target: { value: 'fixture' } });
    fireEvent.click(submit);
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('rh'));
    const call = vi.mocked(requestJson).mock.lastCall!;
    expect(JSON.parse(String(call[2]?.body))).toEqual({ site: 'global',
      member_key: labels.includes('会员 API Key') ? 'fixture' : '',
      enterprise_key: labels.includes('企业 API Key') ? 'fixture' : '' });
  });
  it('切换国内站清除原密钥，只显示会员输入', () => {
    render(<RunningHubConnection domestic={false} onBack={() => {}} onCreated={() => {}} />);
    fireEvent.change(screen.getByLabelText('企业 API Key'), { target: { value: 'fixture' } });
    fireEvent.click(screen.getByRole('radio', { name: '国内站' }));
    expect(screen.queryByLabelText('企业 API Key')).toBeNull();
    expect(screen.getByRole('button', { name: '添加' })).toBeDisabled();
    expect(providerPresetId({ provider: 'custom', base_url: 'https://llm.runninghub.ai/v1' })).toBe('runninghub');
  });
});
