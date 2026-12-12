import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { PluginClient } from '../../../sdk';
import { Panel } from './Panel';

afterEach(() => { vi.restoreAllMocks(); });

it('按实际回传的原尺寸副本计数，预览失效时不能按旧尺寸提交', async () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png,thumb');
  const call = vi.fn().mockResolvedValueOnce({ size: [64, 36], colors: [], url: 'data:image/png,result' })
    .mockResolvedValueOnce({ frame_count: 1, original_node_id: 'small' })
    .mockResolvedValueOnce({ frame_count: 1 })
    .mockRejectedValueOnce(new Error('preview failed'));
  const client = {
    node: { readSelf: async () => ({}), writeSelf: async () => {} },
    inputs: {
      list: async () => [{ kind: 'image', handle: 'one' }],
      readBitmap: async () => ({ width: 64, height: 36, close: vi.fn() }),
    },
    server: { call },
  } as unknown as PluginClient;
  render(<Panel client={client} />);
  const submit = await screen.findByRole<HTMLButtonElement>('button', { name: '像素化（1 张）' });
  await waitFor(() => expect(submit.disabled).toBe(false));
  fireEvent.click(submit);
  expect((await screen.findByRole('status')).textContent).toContain('2 张');
  fireEvent.click(screen.getByRole('checkbox', { name: '同时输出原尺寸' }));
  fireEvent.click(submit);
  expect((await screen.findByRole('status')).textContent).toContain('1 张');
  fireEvent.change(screen.getByRole('combobox', { name: '取色' }), { target: { value: 'average' } });
  expect(submit.disabled).toBe(true);
  expect(screen.queryByText('256 × 144')).toBeNull();
  await screen.findByRole('alert');
  expect(submit.disabled).toBe(true);
});
