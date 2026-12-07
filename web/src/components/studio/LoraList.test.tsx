import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { LoraList } from './LoraList';
import type { JobParams } from '@/schema/jobs';
import { configForJob } from '@/pages/studioJobConfig';
import type { Job } from '@/schema/jobs';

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
  expect(configForJob({ kind: 'image', model: 'Qwen/Qwen-Image', params: { loras, loras_sent: sent } } as Job))
    .toMatchObject({ loras, lorasSent: sent });
});
