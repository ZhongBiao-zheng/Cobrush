import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { PluginClient } from '../../../sdk';
import { Panel } from './Panel';

vi.mock('./draw', () => ({ createBoxReader: () => () => null, drawCell: () => 1, token: () => '' }));
afterEach(() => { vi.restoreAllMocks(); });

async function openSheet() {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: vi.fn(), strokeRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  const writeSelf = vi.fn().mockResolvedValue(undefined);
  const client = {
    node: {
      readSelf: async () => ({ payload: { frames: [{ x: 0, y: 0, w: 320, h: 180 }], trim: false } }),
      writeSelf,
    },
    inputs: {
      list: async () => [{ kind: 'image', handle: 'sheet' }],
      readBitmap: async () => ({ width: 1286, height: 544, close: vi.fn() }),
    },
  } as unknown as PluginClient;
  render(<Panel client={client} />);
  await screen.findByRole('option', { name: '第 1 帧' });
  return writeSelf;
}

it('方向键连移在松开时保存最后的位置，关闭前不重复写入', async () => {
  const write = await openSheet();
  fireEvent.keyDown(window, { key: 'ArrowLeft' });
  fireEvent.keyDown(window, { key: 'ArrowLeft', repeat: true });
  expect(write).not.toHaveBeenCalled();
  fireEvent.keyUp(window, { key: 'ArrowLeft' });
  expect(write.mock.calls[0][0].frames[0].ox).toBe(-2);
  fireEvent.blur(window);
  expect(write).toHaveBeenCalledOnce();
});

it('无效网格不能覆盖已经调整的帧', async () => {
  const write = await openSheet();
  const margin = screen.getByRole('textbox', { name: '边距' });
  fireEvent.change(margin, { target: { value: '512' } });
  fireEvent.blur(margin);
  expect(screen.getByRole('alert').textContent).toContain('网格超出图片尺寸');
  const apply = screen.getByRole<HTMLButtonElement>('button', { name: '按网格切' });
  expect(apply.disabled).toBe(true);
  fireEvent.click(apply);
  expect(write).not.toHaveBeenCalled();
  expect(screen.getByRole('option', { name: '第 1 帧' })).toBeTruthy();
});
