import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { LoraList } from './LoraList';
import type { JobParams } from '@/schema/jobs';
import { configForJob } from '@/pages/studioJobConfig';
import type { KeyView } from '@/api/keys';
import { PromptInput } from './PromptInput';

afterEach(cleanup);

it('添加、删除 LoRA 并在多行时显示权重，最多六行', () => {
  function Editor() {
    const [rows, setRows] = useState<NonNullable<JobParams['loras']>>([]);
    return <LoraList value={rows} onChange={setRows} />;
  }
  render(<Editor />);
  fireEvent.click(screen.getByRole('button', { name: '添加 LoRA' }));
  fireEvent.change(screen.getByPlaceholderText('LoRA 模型 ID'), { target: { value: 'artist/ink' } });
  expect(screen.queryByRole('spinbutton')).toBeNull();
  for (let i = 0; i < 5; i++) fireEvent.click(screen.getByRole('button', { name: '添加 LoRA' }));
  expect(screen.getAllByRole('spinbutton')).toHaveLength(6);
  expect(screen.queryByText('添加 LoRA')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '删除 LoRA 2' }));
  expect(screen.getAllByPlaceholderText('LoRA 模型 ID')).toHaveLength(5);
});

it('历史回填保留原始权重与厂商实际收到的权重', () => {
  const loras = [{ id: 'a', weight: 0.5 }, { id: 'b', weight: 0.3 }];
  const sent = { a: 0.625, b: 0.375 };
  expect(configForJob({ job_id: 'job', character_id: '', prompt: 'p', submitted_at: '2026-12-07',
    output_paths: [], status: 'done', error: null, kind: 'image', model: 'Qwen/Qwen-Image', params: { loras, loras_sent: sent } }))
    .toMatchObject({ loras, lorasSent: sent });
});

it.each(['modelscope-image', 'openai'])('参数菜单按协议 %s 显示 LoRA', protocol => {
  const key: KeyView = { alias: 'test', provider: 'custom', base_url: 'https://api-inference.modelscope.cn',
    access_key: 'fixture', secret_key: null, capabilities: ['portrait'], notes: '', created_at: '2026-12-07',
    models: [{ id: 'Qwen/Qwen-Image', name: 'Qwen-Image', modality: 'image', protocol }] };
  render(<PromptInput providers={[key]} providerAlias="test" model="Qwen/Qwen-Image" onLorasChange={() => {}} onSubmit={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: '选择比例和分辨率' }));
  expect(Boolean(screen.queryByRole('button', { name: '添加 LoRA' }))).toBe(protocol === 'modelscope-image');
});
