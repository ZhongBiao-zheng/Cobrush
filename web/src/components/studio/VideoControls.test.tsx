import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { VideoControls } from './VideoControls';
import { videoControlCaps } from '@/lib/videoControlCaps';

const seedance = videoControlCaps('doubao-seedance-2-0-fast-260128');

function setupProps(overrides = {}) {
  return {
    caps: seedance,
    mode: 'firstlast' as const,
    duration: 5,
    resolution: '480p',
    ratio: '16:9',
    generateAudio: false,
    onModeChange: vi.fn(),
    onDurationChange: vi.fn(),
    onResolutionChange: vi.fn(),
    onRatioChange: vi.fn(),
    onGenerateAudioChange: vi.fn(),
    ...overrides,
  };
}

function setup(overrides = {}) {
  const props = setupProps(overrides);
  render(<VideoControls {...props} />);
  return props;
}

describe('VideoControls（五合一汇总按钮）', () => {
  it('stretches and truncates only in the canvas single-row bar, staying content-sized in the studio scroller', () => {
    const { rerender } = render(<VideoControls {...setupProps()} />);
    const wrapper = screen.getByRole('button', { name: '视频设置' }).parentElement!;
    expect(wrapper).not.toHaveClass('flex-1');
    rerender(<VideoControls {...setupProps()} fit="fill" />);
    expect(wrapper).toHaveClass('min-w-0', 'flex-1');
  });

  it('shows a watermark section only when the model and caller support it', () => {
    const onWatermarkChange = vi.fn();
    const { rerender } = render(
      <VideoControls
        {...setupProps()}
        caps={{ ...seedance, supportsWatermark: true }}
        watermark={false}
        onWatermarkChange={onWatermarkChange}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '视频设置' }));
    expect(screen.getByText('视频水印')).toBeInTheDocument();
    const section = screen.getByText('视频水印').closest('section')!;
    fireEvent.click(section.querySelectorAll('[role="radio"]')[0]);
    expect(onWatermarkChange).toHaveBeenCalledWith(true);

    rerender(<VideoControls {...setupProps()} caps={{ ...seedance, supportsWatermark: false }} />);
    expect(screen.queryByText('视频水印')).not.toBeInTheDocument();
  });
  it('collapsed button summarizes mode · ratio · resolution · duration', () => {
    setup();
    const button = screen.getByLabelText('视频设置');
    expect(button).toHaveTextContent('首尾帧 · 16:9 · 480p · 5s');
  });

  it('opens one popover with all five sections', () => {
    setup();
    fireEvent.click(screen.getByLabelText('视频设置'));
    expect(screen.getByLabelText('选择生成方式')).toBeInTheDocument();
    expect(screen.getByLabelText('选择比例')).toBeInTheDocument();
    expect(screen.getByLabelText('选择清晰度')).toBeInTheDocument();
    expect(screen.getByRole('slider', { name: '生成时长' })).toBeInTheDocument();
    expect(screen.getByLabelText('生成音频开关')).toBeInTheDocument();
  });

  it('emits onModeChange when picking 全能参考', () => {
    const props = setup();
    fireEvent.click(screen.getByLabelText('视频设置'));
    fireEvent.click(screen.getByRole('radio', { name: '全能参考' }));
    expect(props.onModeChange).toHaveBeenCalledWith('omni');
  });

  it('emits onDurationChange / onResolutionChange / onRatioChange from the panel', () => {
    // 2.0-fast 官方无 1080p，分辨率断言用非 fast 的 seedance-2.0 caps。
    const props = setup({ caps: videoControlCaps('seedance-2.0') });
    fireEvent.click(screen.getByLabelText('视频设置'));
    const input = screen.getByRole('spinbutton', { name: '生成时长（秒）' });
    fireEvent.change(input, { target: { value: '10' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(props.onDurationChange).toHaveBeenCalledWith(10);
    fireEvent.click(screen.getByRole('radio', { name: '1080p' }));
    expect(props.onResolutionChange).toHaveBeenCalledWith('1080p');
    fireEvent.click(screen.getByRole('radio', { name: /9:16/ }));
    expect(props.onRatioChange).toHaveBeenCalledWith('9:16');
  });

  it('seedance 2.0 panel exposes the official 4-15s duration range, four resolutions in one row and adaptive ratio', () => {
    setup({ caps: videoControlCaps('seedance-2.0') });
    fireEvent.click(screen.getByLabelText('视频设置'));
    const slider = screen.getByRole('slider', { name: '生成时长' });
    expect(slider).toHaveAttribute('aria-valuemin', '4');
    expect(slider).toHaveAttribute('aria-valuemax', '15');
    const resolutions = screen.getByLabelText('选择清晰度');
    expect(resolutions).toHaveClass('grid-flow-col', 'auto-cols-fr');
    expect(resolutions.querySelectorAll('[role="radio"]')).toHaveLength(4);
    expect(screen.getByRole('radio', { name: /自适应/ })).toBeInTheDocument();
  });

  it('duration number input steps with the arrows and clamps typed values to the model range', () => {
    const props = setup({ caps: videoControlCaps('kling-v4', 'klingai'), duration: 30 });
    fireEvent.click(screen.getByLabelText('视频设置'));
    expect(screen.getByRole('button', { name: '增加' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '减少' }));
    expect(props.onDurationChange).toHaveBeenLastCalledWith(29);
    const input = screen.getByRole('spinbutton', { name: '生成时长（秒）' });
    fireEvent.change(input, { target: { value: '1' } });
    fireEvent.blur(input);
    expect(props.onDurationChange).toHaveBeenLastCalledWith(3);
    fireEvent.change(input, { target: { value: 'abc' } });
    fireEvent.blur(input);
    expect(input).toHaveValue('30');
  });

  it('keeps segmented buttons for non-contiguous durations (kling 5s / 10s)', () => {
    const props = setup({ caps: videoControlCaps('kling-v2-1', 'kling') });
    fireEvent.click(screen.getByLabelText('视频设置'));
    expect(screen.queryByRole('slider')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: '10s' }));
    expect(props.onDurationChange).toHaveBeenCalledWith(10);
  });

  it('hides ratio/duration sections when the family has no such params (happyhorse video-edit)', () => {
    setup({ caps: videoControlCaps('happyhorse-1.0-video-edit'), mode: 'omni' as const });
    fireEvent.click(screen.getByLabelText('视频设置'));
    expect(screen.queryByLabelText('选择比例')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('选择生成时长')).not.toBeInTheDocument();
    expect(screen.getByLabelText('选择清晰度')).toBeInTheDocument();
  });

  it('toggles generate-audio via 开启/关闭', () => {
    const props = setup({ generateAudio: false });
    fireEvent.click(screen.getByLabelText('视频设置'));
    fireEvent.click(screen.getByRole('radio', { name: '开启' }));
    expect(props.onGenerateAudioChange).toHaveBeenCalledWith(true);
  });

  it('hides the audio section when caps.supportsAudio is false', () => {
    setup({ caps: videoControlCaps('unknown-model') });
    fireEvent.click(screen.getByLabelText('视频设置'));
    expect(screen.queryByLabelText('生成音频开关')).not.toBeInTheDocument();
  });

  it('HappyWan shows 任务 selector and hides ratio/duration when locked by edit or extend', () => {
    const onVideoTaskChange = vi.fn();
    const hwCaps = videoControlCaps('happywan-prime', 'happywan');
    const { rerender } = render(
      <VideoControls
        {...setupProps({ caps: hwCaps, mode: 'omni' as const, resolution: '720P', ratio: 'adaptive', duration: 5 })}
        videoTask="generate"
        onVideoTaskChange={onVideoTaskChange}
      />,
    );
    fireEvent.click(screen.getByLabelText('视频设置'));
    expect(screen.getByLabelText('选择视频任务')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: '编辑视频' }));
    expect(onVideoTaskChange).toHaveBeenCalledWith('edit');

    rerender(
      <VideoControls
        {...setupProps({ caps: hwCaps, mode: 'omni' as const, resolution: '720P', ratio: 'adaptive', duration: 5 })}
        videoTask="edit"
        onVideoTaskChange={onVideoTaskChange}
      />,
    );
    expect(screen.getByLabelText('视频设置')).toHaveTextContent('编辑视频 · 720P');
    expect(screen.queryByLabelText('选择比例')).not.toBeInTheDocument();
    expect(screen.queryByRole('slider', { name: '生成时长' })).not.toBeInTheDocument();

    rerender(
      <VideoControls
        {...setupProps({ caps: hwCaps, mode: 'omni' as const, resolution: '720P', ratio: 'adaptive', duration: 15 })}
        videoTask="extend"
        onVideoTaskChange={onVideoTaskChange}
      />,
    );
    expect(screen.getByLabelText('视频设置')).toHaveTextContent('延长视频 · 720P · 15s');
    expect(screen.queryByLabelText('选择比例')).not.toBeInTheDocument();
    expect(screen.getByRole('slider', { name: '生成时长' })).toBeInTheDocument();
  });
});

it('明确标示未声明种子支持的视频接口，并允许清除复刻带来的固定种子', () => {
  const onClearSeed = vi.fn();
  setup({ caps: videoControlCaps('kling-v1', 'kling'), seed: 0, onClearSeed });
  const settings = screen.getByRole('button', { name: '视频设置' });
  expect(settings).toHaveTextContent('种子支持未确认');
  fireEvent.click(settings);
  expect(screen.getByText(/当前接口未声明支持固定种子/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '清除种子' }));
  expect(onClearSeed).toHaveBeenCalledOnce();
});
