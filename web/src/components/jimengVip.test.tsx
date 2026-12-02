import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as api from '@/api/jimengCli';
import { imageControlCaps, type ImageControlCaps } from '@/lib/imageControlCaps';
import { jimengModelVipOnly, resetJimengVipForTest } from '@/lib/jimengVip';
import { rememberJimengModels } from '@/lib/jimengModelCaps';
import type { KeyView } from '@/api/keys';
import { videoControlCaps, type VideoControlCaps } from '@/lib/videoControlCaps';
import { ImageSizeFields } from './studio/ImageSizeFields';
import { VideoControls } from './studio/VideoControls';

vi.mock('@/api/jimengCli', () => ({ cliStatus: vi.fn() }));

const caps: ImageControlCaps = {
  ...imageControlCaps('seedream_5.5', 'jimeng_cli'),
  ratios: ['1:1'], resolutions: ['1.5K', '2K', '3K'] as never, vipResolutions: ['2K', '3K'],
};
function account(isVip: boolean | null) {
  return { installed: true, logged_in: isVip !== null, version: '1.5.1', error: null,
    account: isVip === null ? null : { membership: isVip ? '会员' : '非会员', credits: 40, is_vip: isVip } };
}
beforeEach(() => { resetJimengVipForTest(); vi.resetAllMocks(); });

describe('即梦会员选项', () => {
  it('非会员时会员分辨率置灰、点了不选、悬停给出提示', async () => {
    vi.mocked(api.cliStatus).mockResolvedValue(account(false));
    const onPatch = vi.fn();
    render(<ImageSizeFields caps={caps} model="seedream_5.5" params={{}} onPatch={onPatch} />);
    await waitFor(() => expect(screen.getByRole('radio', { name: '2K' })).toHaveAttribute('aria-disabled', 'true'));
    const locked = screen.getByRole('radio', { name: '2K' });
    expect(screen.getByRole('radio', { name: '1.5K' })).not.toHaveAttribute('aria-disabled');
    fireEvent.click(locked);
    expect(onPatch).not.toHaveBeenCalledWith(expect.objectContaining({ resolution: '2K' }));
    await act(async () => { fireEvent.pointerMove(locked); fireEvent.focus(locked); });
    expect((await screen.findAllByText('需要即梦会员')).length).toBeGreaterThan(0);
  });

  it('会员状态未知时不置灰', async () => {
    vi.mocked(api.cliStatus).mockResolvedValue(account(null));
    render(<ImageSizeFields caps={caps} model="seedream_5.5" params={{}} onPatch={vi.fn()} />);
    await waitFor(() => expect(api.cliStatus).toHaveBeenCalled());
    expect(screen.getByRole('radio', { name: '2K' })).not.toHaveAttribute('aria-disabled');
  });

  it('非会员停在会员档时自动退回可用档', async () => {
    vi.mocked(api.cliStatus).mockResolvedValue(account(false));
    const onPatch = vi.fn();
    render(<ImageSizeFields caps={caps} model="seedream_5.5" params={{ resolution: '2K' }} onPatch={onPatch} />);
    await waitFor(() => expect(onPatch).toHaveBeenCalledWith({ resolution: '1.5K', size: undefined }));
    const video: VideoControlCaps = { ...videoControlCaps('seedance_pro_fast', 'jimeng_cli'), resolutions: ['720p', '1080p'], vipResolutions: ['1080p'] };
    const onResolutionChange = vi.fn();
    render(<VideoControls caps={video} mode="firstlast" duration={5} resolution="1080p" ratio="16:9"
      onModeChange={vi.fn()} onDurationChange={vi.fn()} onResolutionChange={onResolutionChange} onRatioChange={vi.fn()}
      generateAudio={false} onGenerateAudioChange={vi.fn()} />);
    await waitFor(() => expect(onResolutionChange).toHaveBeenCalledWith('720p'));
  });
});

describe('即梦会员模型', () => {
  it('每档分辨率都要会员的模型对非会员整体不可用，会员状态未知时不判', () => {
    rememberJimengModels([{ provider: 'jimeng_cli', models: [
      { id: 'jimeng_smart_image_v1', name: '即梦 ImageMax 1.0' }, { id: 'seedream_5.5', name: 'Seedream 5.5' },
    ] } as unknown as KeyView]);
    expect(jimengModelVipOnly(false, 'image', 'jimeng_smart_image_v1')).toBe(true);
    expect(jimengModelVipOnly(false, 'image', 'seedream_5.5')).toBe(false);
    expect(jimengModelVipOnly(null, 'image', 'jimeng_smart_image_v1')).toBe(false);
    expect(jimengModelVipOnly(true, 'image', 'jimeng_smart_image_v1')).toBe(false);
  });
});
