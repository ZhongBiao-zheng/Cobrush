import { fireEvent, render, screen } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { FirstLastFrames } from './VideoReferenceAssets';

beforeAll(() => {
  if (!URL.createObjectURL) {
    (URL as any).createObjectURL = () => 'blob:stub';
    (URL as any).revokeObjectURL = () => {};
  }
});

/** 通过上传按钮的 aria-controls 找到对应的文件输入框。 */
function inputFor(labelText: string): HTMLInputElement | null {
  const label = screen.getByRole('button', { name: labelText });
  const id = label.getAttribute('aria-controls');
  return id ? document.getElementById(id) as HTMLInputElement | null : null;
}

describe('FirstLastFrames（首尾帧双 slot）', () => {
  it('renders 首帧 + 尾帧 slots with a swap button, 语义标注在槽位内', () => {
    render(<FirstLastFrames frames={{ first: null, last: null }} onChange={vi.fn()} />);
    expect(screen.getByLabelText('上传首帧')).toHaveTextContent('首帧');
    expect(screen.getByLabelText('上传尾帧')).toHaveTextContent('尾帧');
    expect(screen.getByLabelText('互换首尾帧')).toBeInTheDocument();
  });

  it('没有首帧也能传尾帧（无门控），写入 last 槽', () => {
    const onChange = vi.fn();
    render(<FirstLastFrames frames={{ first: null, last: null }} onChange={onChange} />);
    const lastInput = inputFor('上传尾帧');
    expect(lastInput).not.toBeNull();
    const lastFile = new File(['y'], 'last.png', { type: 'image/png' });
    fireEvent.change(lastInput!, { target: { files: [lastFile] } });
    expect(onChange).toHaveBeenCalledWith({ first: null, last: lastFile });
  });

  it('首帧写入 first 槽', () => {
    const onChange = vi.fn();
    render(<FirstLastFrames frames={{ first: null, last: null }} onChange={onChange} />);
    const firstFile = new File(['x'], 'first.png', { type: 'image/png' });
    fireEvent.change(inputFor('上传首帧')!, { target: { files: [firstFile] } });
    expect(onChange).toHaveBeenCalledWith({ first: firstFile, last: null });
  });

  it('互换按钮：全空禁用，单帧可换位到另一槽，双帧互换', () => {
    const onChange = vi.fn();
    const firstFile = new File(['x'], 'first.png', { type: 'image/png' });
    const lastFile = new File(['y'], 'last.png', { type: 'image/png' });

    const { rerender } = render(
      <FirstLastFrames frames={{ first: null, last: null }} onChange={onChange} />,
    );
    expect(screen.getByLabelText('互换首尾帧')).toBeDisabled();

    rerender(<FirstLastFrames frames={{ first: firstFile, last: null }} onChange={onChange} />);
    const swap = screen.getByLabelText('互换首尾帧');
    expect(swap).toBeEnabled();
    fireEvent.click(swap);
    expect(onChange).toHaveBeenCalledWith({ first: null, last: firstFile });

    rerender(<FirstLastFrames frames={{ first: firstFile, last: lastFile }} onChange={onChange} />);
    fireEvent.click(screen.getByLabelText('互换首尾帧'));
    expect(onChange).toHaveBeenLastCalledWith({ first: lastFile, last: firstFile });
  });
});
