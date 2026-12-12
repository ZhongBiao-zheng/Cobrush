import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { pointerDownOutside } from '@/test/hint';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import * as http from '@/api/http';
import type { KeyView } from '@/api/keys';
import { imageControlCaps } from '@/lib/imageControlCaps';
import { AUDIO_CAPS } from '@/lib/audioCaps';
import {
  CanvasAudioSettings,
  CanvasMusicSettings,
  CanvasImageSettings,
  CanvasModelPicker,
  CanvasTextSettings,
} from './CanvasGenerationControls';

function key(alias: string, provider: string, model: string): KeyView {
  return {
    alias,
    provider,
    base_url: null,
    access_key: '***',
    secret_key: null,
    capabilities: [],
    models: [{ id: model, name: model, modality: 'image' }],
    notes: '',
    created_at: '2026-08-25T00:00:00Z',
  };
}

describe('CanvasModelPicker', () => {
  it('模型按钮的名称带变体标签', () => {
    const tuzi = key('Tuzi', 'custom', 'gemini-3-pro-image-preview');
    tuzi.models.push({ id: 'gemini-3-pro-image-preview-4k', name: 'gemini-3-pro-image-preview-4k', modality: 'image' });
    const choices = tuzi.models.map(model => ({ key: tuzi, model }));
    render(<CanvasModelPicker choices={choices} alias="Tuzi" model="gemini-3-pro-image-preview-4k" onSelect={vi.fn()} />);
    expect(screen.getByRole('button', { name: '选择生成模型' })).toHaveTextContent('Nano Banana Pro · 4K');
  });

  it('全部模型按钮和列表显示同一标签与图标', () => {
    const auto = key('@auto', 'auto', 'gpt-image-2');
    render(<CanvasModelPicker choices={[{ key: auto, model: auto.models[0] }]} alias={null} model="gpt-image-2" onSelect={vi.fn()} />);
    const button = screen.getByRole('button', { name: '选择生成供应商' });
    expect(button).toHaveTextContent('全部模型');
    expect(button.querySelector('[data-icon="product"]')).toBeInTheDocument();
    fireEvent.click(button);
    expect(screen.getByRole('option', { name: '全部模型' })).toBeInTheDocument();
  });

  it('selects a provider and its highest ranked model, then shows only its models', () => {
    const first = key('主力', 'openai', 'gpt-image-2');
    const second = key('备用', 'custom', 'nano-banana');
    second.models.push({ id: 'gpt-image-2.5-flare', name: 'Flare', modality: 'image' });
    const choices = [first, second].flatMap(key => key.models.map(model => ({ key, model })));
    const onSelect = vi.fn();
    const view = render(<CanvasModelPicker choices={choices} alias="主力" model="gpt-image-2" onSelect={onSelect} />);
    fireEvent.click(screen.getByRole('button', { name: '选择生成供应商' }));
    fireEvent.click(screen.getByRole('option', { name: /备用/ }));
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ key: second, model: second.models[1] }));
    view.rerender(<CanvasModelPicker choices={choices} alias="备用" model="gpt-image-2.5-flare" onSelect={onSelect} />);
    fireEvent.click(screen.getByRole('button', { name: '选择生成模型' }));
    expect(screen.getAllByRole('option').map(item => item.getAttribute('aria-label'))).toEqual(['Flare', 'Nano Banana Pro']);
    expect(screen.queryByRole('option', { name: 'GPT Image 2' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('option', { name: 'Nano Banana Pro' }));
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ key: second, model: second.models[0] }));
  });

  it('loads metrics only while open, prices one result, and omits missing metadata', async () => {
    const first = key('主力', 'openai', 'gpt-image-2');
    first.models.push(
      { id: 'nano-banana', name: 'Banana' },
      { id: 'mj_imagine', name: 'Midjourney', price_approximate: true },
      { id: 'unknown', name: 'Unknown' },
    );
    const request = vi.spyOn(http, 'requestJson').mockImplementation(async (url) => {
      if (url === '/api/models/durations') return { '主力:gpt-image-2': 120 } as never;
      return { '主力:gpt-image-2': 0.24, '主力:nano-banana': 0.1, '主力:mj_imagine': 0.35, '主力:unknown': null } as never;
    });
    try {
      render(<CanvasModelPicker choices={first.models.map(model => ({ key: first, model }))}
        alias="主力" model="gpt-image-2" params={{ n: 4, quality: 'high' }} onSelect={vi.fn()} />);
      expect(request).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: '选择生成模型' }));
      await waitFor(() => expect(screen.getByRole('option', { name: 'GPT Image 2' })).toHaveTextContent('0.24¥'));
      expect(screen.getByRole('option', { name: 'GPT Image 2' })).toHaveTextContent('120s');
      expect(screen.getByRole('option', { name: 'Banana' })).toHaveTextContent('0.1¥');
      expect(screen.getByRole('option', { name: 'Banana' })).not.toHaveTextContent('≈');
      expect(screen.getByRole('option', { name: 'Midjourney' })).toHaveTextContent('≈0.35¥');
      expect(screen.getByRole('option', { name: 'Unknown' })).toHaveTextContent(/^Unknown$/);
      const batch = request.mock.calls.find(([url]) => url === '/api/pricing/estimate-batch')!;
      expect(JSON.parse(String(batch[2]?.body))).toMatchObject({ kind: 'image', params: { n: 1, quality: 'high' } });
    } finally { request.mockRestore(); }
  });

  it('moves focus into the portal and returns it to the trigger after Escape', async () => {
    const first = key('主力', 'openai', 'gpt-image-2');
    render(
      <CanvasModelPicker
        choices={[{ key: first, model: first.models[0] }]}
        alias="主力"
        model="gpt-image-2"
        onSelect={vi.fn()}
      />,
    );

    const trigger = screen.getByRole('button', { name: '选择生成模型' });
    fireEvent.click(trigger);
    await waitFor(() => expect(screen.getByRole('option', { name: 'GPT Image 2' })).toHaveFocus());

    fireEvent.keyDown(screen.getByTestId('canvas-model-popover'), { key: 'Escape' });
    expect(screen.queryByTestId('canvas-model-popover')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('returns focus after choosing a model with Enter', async () => {
    const user = userEvent.setup();
    const first = key('主力', 'openai', 'gpt-image-2');
    const onSelect = vi.fn();
    render(
      <CanvasModelPicker
        choices={[{ key: first, model: first.models[0] }]}
        alias={null}
        model=""
        onSelect={onSelect}
      />,
    );

    const trigger = screen.getByRole('button', { name: '选择生成模型' });
    await user.click(trigger);
    await waitFor(() => expect(screen.getByRole('option', { name: 'GPT Image 2' })).toHaveFocus());
    await user.keyboard('{Enter}');

    expect(onSelect).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('canvas-model-popover')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});

describe('CanvasTextSettings', () => {
  it('shows reasoning and candidate controls in an independent portal', async () => {
    const user = userEvent.setup();
    const onPatch = vi.fn();
    render(<CanvasTextSettings supportsReasoning params={{ n: 2, reasoning_effort: 'auto' }} onPatch={onPatch} />);

    const trigger = screen.getByRole('button', { name: '文本设置' });
    await user.click(trigger);
    const popover = screen.getByTestId('canvas-text-settings-popover');
    expect(popover).toHaveAttribute('data-toolbar-popover');
    expect(screen.getByLabelText('选择推理强度')).toBeInTheDocument();
    expect(screen.getByLabelText('选择文本生成数量')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: '极高' }));
    expect(onPatch).toHaveBeenCalledWith({ reasoning_effort: 'xhigh' });
  });

  it('saves Antigravity maximum effort without exposing unavailable sampling controls', () => {
    const onPatch = vi.fn();
    render(<CanvasTextSettings supportsReasoning antigravity params={{ n: 1 }} onPatch={onPatch} />);
    fireEvent.click(screen.getByRole('button', { name: '文本设置' }));
    fireEvent.click(screen.getByRole('radio', { name: '最高' }));
    expect(onPatch).toHaveBeenCalledWith({ agy_effort: 'max' });
    expect(screen.queryByLabelText('选择对话随机性')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('选择最大输出长度')).not.toBeInTheDocument();
  });

  it('hides reasoning for chat-completions models', () => {
    const onPatch = vi.fn();
    render(<CanvasTextSettings supportsReasoning={false} params={{ n: 1 }} onPatch={onPatch} />);
    fireEvent.click(screen.getByRole('button', { name: '文本设置' }));
    expect(screen.queryByLabelText('选择推理强度')).not.toBeInTheDocument();
    expect(screen.getByLabelText('选择文本生成数量')).toBeInTheDocument();
    expect(screen.getByLabelText('选择对话随机性')).toBeInTheDocument();
    expect(screen.getByLabelText('选择最大输出长度')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: '均衡' }));
    fireEvent.click(screen.getByRole('radio', { name: '2048' }));
    expect(onPatch).toHaveBeenNthCalledWith(1, { temperature: 0.7 });
    expect(onPatch).toHaveBeenNthCalledWith(2, { max_tokens: 2048 });
  });
});

describe('CanvasAudioSettings', () => {
  it('shows voice, format, speed and instructions in an independent portal', () => {
    const onPatch = vi.fn();
    render(<CanvasAudioSettings
      caps={AUDIO_CAPS['openai-speech']}
      params={{ voice: 'alloy', response_format: 'mp3', speed: 1 }}
      onPatch={onPatch}
    />);

    fireEvent.click(screen.getByRole('button', { name: '音频设置' }));
    const popover = screen.getByTestId('canvas-audio-settings-popover');
    expect(popover).toHaveAttribute('data-toolbar-popover');
    expect(screen.getByLabelText('选择音色')).toBeInTheDocument();
    expect(screen.getByLabelText('选择音频格式')).toBeInTheDocument();
    expect(screen.getByLabelText('自定义语速')).toHaveValue(1);
    expect(screen.getByLabelText('朗读指令')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: 'Marin' }));
    fireEvent.click(screen.getByRole('radio', { name: 'PCM' }));
    fireEvent.click(screen.getByRole('radio', { name: '1.25x' }));
    expect(onPatch).toHaveBeenNthCalledWith(1, { voice: 'marin' });
    expect(onPatch).toHaveBeenNthCalledWith(2, { response_format: 'pcm' });
    expect(onPatch).toHaveBeenNthCalledWith(3, { speed: 1.25 });
  });

  it('Seed Audio：三个任务按任务显隐控件，生成有音色/语速/音量/音调/字幕，分轨只有格式，翻配只有格式/字幕/目标语言/成品视频', () => {
    const onPatch = vi.fn();
    const caps = AUDIO_CAPS['ark-audio'];
    const { rerender } = render(<CanvasAudioSettings caps={caps} params={{}} onPatch={onPatch} />);
    fireEvent.click(screen.getByRole('button', { name: '音频设置' }));

    // 三个任务全部可见
    expect(screen.getByRole('radio', { name: '生成' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '分轨' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '翻配' })).toBeInTheDocument();

    // 生成任务：音色（首项「自动」）、格式、语速、音量、音调、字幕；未连视频时不出成品视频、不出目标语言
    const voiceRadios = within(screen.getByRole('radiogroup', { name: '选择音色' })).getAllByRole('radio');
    expect(voiceRadios[0]).toHaveTextContent('自动');
    expect(screen.getByPlaceholderText('音色 ID')).toBeInTheDocument();
    expect(screen.getByLabelText('选择音频格式')).toBeInTheDocument();
    expect(screen.getByLabelText('选择语速预设')).toBeInTheDocument();
    expect(screen.getByLabelText('选择音量')).toBeInTheDocument();
    expect(screen.getByLabelText('选择音调')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: '字幕' })).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: '目标语言' })).not.toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: '成品视频' })).not.toBeInTheDocument();

    // 音量选「2x」写入 loudness: 100
    fireEvent.click(within(screen.getByLabelText('选择音量')).getByRole('radio', { name: '2x' }));
    expect(onPatch).toHaveBeenLastCalledWith({ loudness: 100 });

    // 生成且连了视频时显示「成品视频」开关（默认开）
    rerender(<CanvasAudioSettings caps={caps} params={{}} hasVideoReference onPatch={onPatch} />);
    expect(screen.getByRole('switch', { name: '成品视频' })).toBeChecked();

    // 切到分轨：只有格式
    fireEvent.click(screen.getByRole('radio', { name: '分轨' }));
    expect(onPatch).toHaveBeenLastCalledWith({ audio_task: 'separate' });
    rerender(<CanvasAudioSettings caps={caps} params={{ audio_task: 'separate' }} onPatch={onPatch} />);
    expect(screen.getByLabelText('选择音频格式')).toBeInTheDocument();
    expect(screen.queryByLabelText('选择音色')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('选择语速预设')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('选择音量')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('选择音调')).not.toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: '字幕' })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: '目标语言' })).not.toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: '成品视频' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '音频设置' })).toHaveTextContent('分轨');

    // 切到翻配：只有格式、字幕、目标语言、成品视频
    fireEvent.click(screen.getByRole('radio', { name: '翻配' }));
    expect(onPatch).toHaveBeenLastCalledWith({ audio_task: 'dub' });
    rerender(<CanvasAudioSettings caps={caps} params={{ audio_task: 'dub', dub_language: 'en' }} onPatch={onPatch} />);
    expect(screen.getByLabelText('选择音频格式')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: '字幕' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: '目标语言' })).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: '成品视频' })).toBeChecked();
    expect(screen.queryByLabelText('选择音色')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('选择语速预设')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('选择音量')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('选择音调')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '音频设置' })).toHaveTextContent('翻配 · 英语');

    // 切回生成删掉 audio_task
    fireEvent.click(screen.getByRole('radio', { name: '生成' }));
    expect(onPatch).toHaveBeenLastCalledWith({ audio_task: undefined });
  });

  it('生成偏好里不出现任务、字幕、目标语言、成品视频，保留音色/格式/语速/音量/音调', () => {
    render(<CanvasAudioSettings caps={AUDIO_CAPS['ark-audio']} params={{}} hasVideoReference rememberedOnly onPatch={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '音频设置' }));
    expect(screen.queryByLabelText('选择音频任务')).not.toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: '字幕' })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: '目标语言' })).not.toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: '成品视频' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('选择音色')).toBeInTheDocument();
    expect(screen.getByLabelText('选择音频格式')).toBeInTheDocument();
    expect(screen.getByLabelText('选择语速预设')).toBeInTheDocument();
    expect(screen.getByLabelText('选择音量')).toBeInTheDocument();
    expect(screen.getByLabelText('选择音调')).toBeInTheDocument();
  });

  it('commits clamped custom speed and trimmed instructions on blur', () => {
    const onPatch = vi.fn();
    render(<CanvasAudioSettings
      caps={AUDIO_CAPS['openai-speech']}
      params={{ voice: 'alloy', response_format: 'mp3', speed: 1 }}
      onPatch={onPatch}
    />);
    fireEvent.click(screen.getByRole('button', { name: '音频设置' }));
    fireEvent.change(screen.getByLabelText('自定义语速'), { target: { value: '8' } });
    fireEvent.blur(screen.getByLabelText('自定义语速'));
    fireEvent.change(screen.getByLabelText('朗读指令'), { target: { value: '  温柔、克制  ' } });
    fireEvent.blur(screen.getByLabelText('朗读指令'));
    expect(onPatch).toHaveBeenCalledWith({ speed: 4 });
    expect(onPatch).toHaveBeenCalledWith({ instructions: '温柔、克制' });
  });

  it('commits pending fields atomically before an outside click closes the portal', async () => {
    const onPatch = vi.fn();
    render(<CanvasAudioSettings
      caps={AUDIO_CAPS['openai-speech']}
      params={{ voice: 'alloy', response_format: 'mp3', speed: 1 }}
      onPatch={onPatch}
    />);
    fireEvent.click(screen.getByRole('button', { name: '音频设置' }));
    fireEvent.change(screen.getByLabelText('自定义语速'), { target: { value: '1.35' } });
    fireEvent.change(screen.getByLabelText('朗读指令'), { target: { value: '  平静旁白  ' } });

    await pointerDownOutside();

    expect(screen.queryByTestId('canvas-audio-settings-popover')).not.toBeInTheDocument();
    expect(onPatch).toHaveBeenCalledOnce();
    expect(onPatch).toHaveBeenCalledWith({ speed: 1.35, instructions: '平静旁白' });
  });

  it('follows the MiniMax protocol: its voices, custom voice ID, no instructions', () => {
    const onPatch = vi.fn();
    render(<CanvasAudioSettings
      caps={AUDIO_CAPS['minimax-t2a']}
      params={{ voice: 'alloy', response_format: 'pcm', speed: 4 }}
      onPatch={onPatch}
    />);
    // 别的协议的内置音色与格式不会带过来：摘要显示 MiniMax 的默认值，语速夹到 2。
    expect(screen.getByRole('button', { name: '音频设置' })).toHaveTextContent('青涩青年 · MP3 · 2x');
    fireEvent.click(screen.getByRole('button', { name: '音频设置' }));
    expect(screen.queryByRole('radio', { name: 'Alloy' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'PCM' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: '0.75x' })).toBeInTheDocument();
    expect(screen.queryByLabelText('朗读指令')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: '御姐' }));
    expect(onPatch).toHaveBeenLastCalledWith({ voice: 'female-yujie' });
    fireEvent.change(screen.getByLabelText('自定义音色 ID'), { target: { value: '  my-voice  ' } });
    fireEvent.blur(screen.getByLabelText('自定义音色 ID'));
    expect(onPatch).toHaveBeenLastCalledWith({ voice: 'my-voice' });
  });

  it('shows a committed custom voice in the input and the summary', () => {
    render(<CanvasAudioSettings
      caps={AUDIO_CAPS['minimax-t2a']}
      params={{ voice: 'my-voice', response_format: 'wav', speed: 1 }}
      onPatch={vi.fn()}
    />);
    expect(screen.getByRole('button', { name: '音频设置' })).toHaveTextContent('my-voice · WAV · 1x');
    fireEvent.click(screen.getByRole('button', { name: '音频设置' }));
    expect(screen.getByLabelText('自定义音色 ID')).toHaveValue('my-voice');
  });
});

describe('CanvasImageSettings', () => {
  it('does not label the default OpenRouter tier as 2K', () => {
    const props = {
      caps: imageControlCaps('openai/gpt-image-2.5-sunburst', 'openrouter'),
      model: 'openai/gpt-image-2.5-sunburst',
      onPatch: vi.fn(),
    };
    const { rerender } = render(<CanvasImageSettings {...props} params={{ size_mode: 'ratio', ratio: '16:9' }} />);
    expect(screen.getByRole('button', { name: '图片设置' })).not.toHaveTextContent('2K');
    rerender(<CanvasImageSettings {...props} params={{ size_mode: 'ratio', ratio: '16:9', resolution: '4K' }} />);
    expect(screen.getByRole('button', { name: '图片设置' })).toHaveTextContent('4K');
  });
  it('Tuzi 动图隐藏不生效的参数，连接参考图后不允许选择 GIF', () => {
    const model = 'gpt-image-2.6-1k';
    const caps = imageControlCaps(model, 'custom', 'https://api.tu-zi.com');
    const props = { model, caps, onPatch: vi.fn() };
    const { rerender } = render(<CanvasImageSettings {...props}
      params={{ output_format: 'gif', frame_count: 12, ratio: '1:1', quality: 'low' }} />);
    const trigger = screen.getByRole('button', { name: '图片设置' });
    expect(trigger).toHaveTextContent('GIF 12 帧');
    expect(trigger).not.toHaveTextContent('1:1');
    fireEvent.click(trigger);
    expect(screen.getByLabelText('帧数')).toHaveValue('12');
    expect(screen.queryByText('质量')).toBeNull();
    expect(screen.queryByText('规划')).toBeNull();
    rerender(<CanvasImageSettings {...props} hasReferences params={{ ratio: '1:1' }} />);
    expect(screen.getByRole('radio', { name: 'GIF' })).toBeDisabled();
    expect(screen.getByText('质量')).toBeInTheDocument();
  });

  it('shows only direct GPT Image controls, including editable count', () => {
    render(
      <CanvasImageSettings
        caps={imageControlCaps('gpt-image-2', 'openai')}
        model="gpt-image-2"
        params={{ n: 3, ratio: '1:1', quality: 'high', size: '2048x2048' }}
        onPatch={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '图片设置' }));
    expect(screen.getByText('自定义尺寸')).toBeInTheDocument();
    expect(screen.getByText('质量')).toBeInTheDocument();
    expect(screen.getByLabelText('选择图片生成数量')).toBeInTheDocument();
    expect(screen.queryByText('分辨率')).not.toBeInTheDocument();
  });

  it('uses Seedream resolution controls without inventing quality', () => {
    render(
      <CanvasImageSettings
        caps={imageControlCaps('seedream-5.0-lite', 'seedream')}
        model="seedream-5.0-lite"
        params={{ n: 1, ratio: '16:9', resolution: '2K', size: '2560x1440' }}
        onPatch={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '图片设置' }));
    expect(screen.getByText('分辨率')).toBeInTheDocument();
    expect(screen.getByText('自定义尺寸')).toBeInTheDocument();
    expect(screen.queryByText('质量')).not.toBeInTheDocument();
  });

  it('Seedream 5.5 的「背景」开关写 background=transparent，5.0 Pro 没有这个开关', () => {
    const onPatch = vi.fn();
    const { unmount } = render(
      <CanvasImageSettings
        caps={imageControlCaps('seedream-5.5', 'tokendance')}
        model="seedream-5.5"
        params={{ n: 1, ratio: '1:1', resolution: '2K' }}
        onPatch={onPatch}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '图片设置' }));
    fireEvent.click(screen.getByRole('radio', { name: '透明' }));
    expect(onPatch).toHaveBeenCalledWith({ background: 'transparent' });
    unmount();
    render(
      <CanvasImageSettings
        caps={imageControlCaps('seedream-5.0-pro', 'tokendance')}
        model="seedream-5.0-pro"
        params={{ n: 1, ratio: '1:1', resolution: '2K' }}
        onPatch={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '图片设置' }));
    expect(screen.queryByLabelText('选择背景')).not.toBeInTheDocument();
  });

  it('explains Midjourney fixed outputs instead of rendering a fake count control', () => {
    render(
      <CanvasImageSettings
        caps={imageControlCaps('midjourney-v7', 'custom')}
        model="midjourney-v7"
        params={{ n: 4, ratio: '1:1' }}
        onPatch={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '图片设置' }));
    expect(screen.getByText('Midjourney 每次任务固定返回 4 张方案。')).toBeInTheDocument();
    expect(screen.queryByLabelText('选择图片生成数量')).not.toBeInTheDocument();
  });

  it('Nano Banana 3 渲染思考等级与透明背景控件，切回旧模型时消失', () => {
    const onPatch = vi.fn();
    const nb3Caps = imageControlCaps('gemini-nano-banana-3', 'custom', 'https://generativelanguage.googleapis.com/v1beta/openai');
    const { rerender } = render(
      <CanvasImageSettings
        caps={nb3Caps}
        model="gemini-nano-banana-3"
        baseUrl="https://generativelanguage.googleapis.com/v1beta/openai"
        params={{ n: 1, ratio: '1:1', resolution: '2K' }}
        onPatch={onPatch}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '图片设置' }));
    expect(screen.getByRole('radiogroup', { name: '选择思考等级' })).toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: '选择背景' })).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('radiogroup', { name: '选择思考等级' })).getByRole('radio', { name: '高' }));
    expect(onPatch).toHaveBeenCalledWith({ thinking_level: 'high' });
    fireEvent.click(within(screen.getByRole('radiogroup', { name: '选择背景' })).getByRole('radio', { name: '透明' }));
    expect(onPatch).toHaveBeenCalledWith({ background: 'transparent' });

    rerender(
      <CanvasImageSettings
        caps={imageControlCaps('gemini-2.5-flash-image', 'custom', 'https://generativelanguage.googleapis.com/v1beta/openai')}
        model="gemini-2.5-flash-image"
        baseUrl="https://generativelanguage.googleapis.com/v1beta/openai"
        params={{ n: 1, ratio: '1:1' }}
        onPatch={onPatch}
      />,
    );
    expect(screen.queryByRole('radiogroup', { name: '选择思考等级' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radiogroup', { name: '选择背景' })).not.toBeInTheDocument();
  });
});

describe('CanvasMusicSettings', () => {
  it('switches song / instrumental, commits lyrics on blur and picks the song count', () => {
    const onPatch = vi.fn();
    const { rerender } = render(<CanvasMusicSettings
      caps={AUDIO_CAPS['yinchao-song']}
      modelId="yc-song-4.0"
      params={{ instrumental: false, n: 1 }}
      onPatch={onPatch}
    />);
    expect(screen.getByRole('button', { name: '音乐设置' })).toHaveTextContent('歌曲 · 1 首');
    fireEvent.click(screen.getByRole('button', { name: '音乐设置' }));
    fireEvent.change(screen.getByLabelText('歌词'), { target: { value: '  [VERSE]\n海风  ' } });
    fireEvent.blur(screen.getByLabelText('歌词'));
    expect(onPatch).toHaveBeenLastCalledWith({ lyrics: '[VERSE]\n海风' });
    fireEvent.click(screen.getByRole('radio', { name: '2 首' }));
    expect(onPatch).toHaveBeenLastCalledWith({ n: 2 });
    fireEvent.click(screen.getByRole('radio', { name: '纯音乐' }));
    expect(onPatch).toHaveBeenLastCalledWith({ instrumental: true });

    rerender(<CanvasMusicSettings
      caps={AUDIO_CAPS['yinchao-song']}
      modelId="yc-song-4.0"
      params={{ instrumental: true, n: 2, lyrics: '词' }}
      onPatch={onPatch}
    />);
    expect(screen.getByRole('button', { name: '音乐设置' })).toHaveTextContent('纯音乐 · 2 首');
    expect(screen.queryByLabelText('歌词')).not.toBeInTheDocument();
  });

  it('only offers the remembered instrumental switch in preferences', () => {
    render(<CanvasMusicSettings
      caps={AUDIO_CAPS['yinchao-song']}
      modelId="yc-song-4.0"
      params={{ instrumental: false, n: 2, lyrics: '词' }}
      onPatch={vi.fn()}
      rememberedOnly
    />);
    expect(screen.getByRole('button', { name: '音乐设置' })).toHaveTextContent(/^歌曲$/);
    fireEvent.click(screen.getByRole('button', { name: '音乐设置' }));
    expect(screen.getByRole('radio', { name: '纯音乐' })).toBeInTheDocument();
    expect(screen.queryByLabelText('歌词')).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: '2 首' })).not.toBeInTheDocument();
  });

  it('hides the instrumental choice for a model without it', () => {
    render(<CanvasMusicSettings
      caps={AUDIO_CAPS['yinchao-song']}
      modelId="yc-song-3.5"
      params={{ instrumental: true, lyrics: '词' }}
      onPatch={vi.fn()}
    />);
    expect(screen.getByRole('button', { name: '音乐设置' })).toHaveTextContent('自定义歌词 · 1 首');
    fireEvent.click(screen.getByRole('button', { name: '音乐设置' }));
    expect(screen.queryByRole('radio', { name: '纯音乐' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('歌词')).toHaveValue('词');
  });
});
