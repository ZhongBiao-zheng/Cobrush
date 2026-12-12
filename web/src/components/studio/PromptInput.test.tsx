import { describe, it, expect, vi, beforeAll } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

import { PromptInput, domToText, renumberMentions, serializeMentions } from './PromptInput';
import { AUDIO_CAPS } from '@/lib/audioCaps';
import type { KeyView } from '@/api/keys';
import { useState } from 'react';
import { promptFromAsset, promptVariableToken, resolvePromptVariables } from '@/lib/promptVariables';

const hkKey: KeyView = {
  alias: 'hk',
  provider: 'custom',
  base_url: 'https://api.openai-hk.com',
  access_key: 'hk...key',
  secret_key: null,
  capabilities: ['portrait'],
  models: [
    { name: 'GPT Image 2', id: 'gpt-image-2' },
    { name: 'Nano Banana', id: 'nano-banana' },
    { name: 'Nano Banana Pro 4K', id: 'nano-banana-pro-4k' },
  ],
  notes: '',
  created_at: '2026-05-25T00:00:00Z',
};

function renderWith(model: string) {
  return render(
    <PromptInput
      onSubmit={vi.fn()}
      providers={[hkKey]}
      providerAlias="hk"
      model={model}
    />,
  );
}

describe('PromptInput 编辑区', () => {
  it('EvoLink 隐藏角色和 Omni 参考槽并固定四张，保留图片与风格参考', () => {
    const evoKey: KeyView = { ...hkKey, alias: 'EvoLink', provider: 'evolink',
      base_url: 'https://api.evolink.ai/v1', models: [{ name: 'Midjourney V8.2', id: 'mj-v8.2', modality: 'image', protocol: 'evolink' }] };
    render(<PromptInput onSubmit={vi.fn()} providers={[evoKey]} providerAlias="EvoLink"
      model="mj-v8.2" onMjRefsChange={vi.fn()} count={1} />);
    expect(screen.queryByLabelText('上传角色参考图')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('上传 Omni 参考图')).not.toBeInTheDocument();
    expect(screen.getByLabelText('上传垫图')).toBeInTheDocument();
    expect(screen.getByLabelText('上传风格参考图')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '选择出图数量' })).toHaveTextContent('4 张');
    fireEvent.click(screen.getByRole('button', { name: 'Midjourney 参数' }));
    expect(screen.queryByLabelText('选择版本')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('profile')).not.toBeInTheDocument();
    cleanup();
  });
  it('EvoLink 在创作台展示 Nano Banana 3 并隐藏超分派生模型', () => {
    const evoKey: KeyView = {
      ...hkKey,
      alias: 'EvoLink',
      provider: 'evolink',
      base_url: 'https://api.evolink.ai/v1',
      models: [
        { name: 'Midjourney V8.2', id: 'mj-v8.2', modality: 'image', protocol: 'evolink' },
        { name: 'Nano Banana 3', id: 'gemini-nano-banana-3', modality: 'image', protocol: 'evolink' },
        { name: 'Nano Banana 3 Upscale', id: 'gemini-nano-banana-3-upscale', modality: 'image', protocol: 'evolink' },
      ],
    };
    render(<PromptInput onSubmit={vi.fn()} providers={[evoKey]} providerAlias="EvoLink"
      model="gemini-nano-banana-3" count={1} />);
    fireEvent.click(screen.getByRole('button', { name: '选择模型' }));
    expect(screen.getByRole('option', { name: /Nano Banana 3/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Upscale/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '选择比例和分辨率' }));
    expect(screen.getByRole('radio', { name: 'AUTO' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '8K' })).toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: '选择思考等级' })).toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: '选择背景' })).toBeInTheDocument();
    cleanup();
  });
  it('隐藏原生滚动条并保留纵向滚动', () => {
    renderWith('gpt-image-2');
    const editor = screen.getByRole('textbox', { name: '图片提示词' });
    expect(editor).toHaveClass('no-scrollbar', 'overflow-y-auto');
    cleanup();
  });
  it('窄屏从生成参数滚回模式和模型，每步不跳过中间控件', () => {
    renderWith('gpt-image-2');
    const track = screen.getByTestId('kind-control-wrap').parentElement!;
    const scrollBy = vi.fn();
    Object.defineProperties(track, {
      clientWidth: { value: 240 },
      scrollWidth: { value: 480 },
      scrollBy: { value: scrollBy },
    });
    fireEvent.scroll(track);
    expect(screen.queryByLabelText('向左滚动查看更多')).toBeNull();
    fireEvent.click(screen.getByLabelText('向右滚动查看更多'));
    const step = scrollBy.mock.calls[0][0].left;
    expect(step).toBeGreaterThan(0);
    expect(step).toBeLessThanOrEqual(120);
    track.scrollLeft = 240;
    fireEvent.scroll(track);
    expect(screen.queryByLabelText('向右滚动查看更多')).toBeNull();
    fireEvent.click(screen.getByLabelText('向左滚动查看更多'));
    expect(scrollBy).toHaveBeenLastCalledWith(expect.objectContaining({ left: -step }));
  });
});

describe('PromptInput 行内变量', () => {
  const template = promptFromAsset([
    { kind: 'text', text: '以' },
    { kind: 'variable', name: '风格', default_value: '卡通矢量' },
    { kind: 'text', text: '处理 @图1；保持' },
    { kind: 'variable', name: '风格', default_value: '卡通矢量' },
  ]);
  function Editor({ onSubmit = vi.fn(), onChange = vi.fn(), initial = template }) {
    const [value, setValue] = useState(initial);
    return <PromptInput onSubmit={onSubmit} providers={[hkKey]} providerAlias="hk" model="gpt-image-2"
      value={value} onValueChange={(next) => { setValue(next); onChange(next); }} />;
  }

  it('空框只显示默认内容，可直接生成，填写后同步同名变量并覆盖默认内容', () => {
    const onSubmit = vi.fn();
    const onChange = vi.fn();
    render(<Editor onSubmit={onSubmit} onChange={onChange} />);
    const fields = screen.getAllByLabelText('变量：风格') as HTMLInputElement[];
    expect(fields[0]).toHaveFocus();
    expect(fields[0]).toHaveValue('');
    expect(fields[0]).toHaveAttribute('placeholder', '卡通矢量');
    expect(fields[0]).toHaveAttribute('aria-required', 'false');
    const editor = screen.getByLabelText('图片提示词');
    fireEvent.keyDown(editor, { key: 'Enter', metaKey: true });
    expect(onSubmit.mock.lastCall![0]).toBe('以卡通矢量处理 图1；保持卡通矢量');
    onSubmit.mockClear();
    fireEvent.input(fields[0], { target: { value: '水彩' } });
    expect(screen.getAllByLabelText('变量：风格')[0]).toBe(fields[0]);
    expect(fields[1]).toHaveValue('水彩');
    expect(resolvePromptVariables(onChange.mock.lastCall![0])).toBe('以水彩处理 @图1；保持水彩');
    fireEvent.keyDown(fields[0], { key: 'Enter' });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(fields[0], { key: 'Tab' })).toBe(true);
    fireEvent.keyDown(editor, { key: 'Enter', metaKey: true });
    expect(onSubmit.mock.lastCall![0]).toBe('以水彩处理 图1；保持水彩');
    expect(resolvePromptVariables(onSubmit.mock.lastCall![1])).toBe(onSubmit.mock.lastCall![0]);
    cleanup();
  });

  it('提交缺值时跳过已有默认内容的空框', () => {
    const initial = promptVariableToken({ name: '风格', example: '水墨', value: '' })
      + promptVariableToken({ name: '主体', example: '', value: '' });
    const onSubmit = vi.fn();
    render(<Editor initial={initial} onSubmit={onSubmit} />);
    expect(screen.getByLabelText('变量：风格')).toHaveFocus();
    fireEvent.keyDown(screen.getByLabelText('图片提示词'), { key: 'Enter', metaKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByLabelText('变量：主体')).toHaveFocus();
    cleanup();
  });

  it.each([
    '@[variable:damaged]',
    promptVariableToken({ name: '内部字面量', example: '', value: '不能被展开' }),
  ])('变量值含 token 字面量时只在冻结边界解析一次：%s', (literal) => {
    const onSubmit = vi.fn();
    const initial = `保留${promptVariableToken({ name: '内容', example: '', value: literal })}和 @图1`;
    render(<Editor initial={initial} onSubmit={onSubmit} />);
    fireEvent.keyDown(screen.getByLabelText('图片提示词'), { key: 'Enter', metaKey: true });
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(onSubmit.mock.lastCall![0]).toBe(`保留${literal}和 图1`);
    expect(resolvePromptVariables(onSubmit.mock.lastCall![1])).toBe(onSubmit.mock.lastCall![0]);
    cleanup();
  });

  it('中文组合结束才回写，原生撤销 input 事件恢复同名框而不替换正在编辑的 DOM', () => {
    const onChange = vi.fn();
    render(<Editor onChange={onChange} />);
    const field = screen.getAllByLabelText('变量：风格')[0] as HTMLInputElement;
    fireEvent.compositionStart(field);
    fireEvent.input(field, { target: { value: '水' }, isComposing: true });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.compositionEnd(field, { data: '水彩', target: { value: '水彩' } });
    expect(screen.getAllByLabelText('变量：风格')[1]).toHaveValue('水彩');
    fireEvent.input(field, { target: { value: '' }, inputType: 'historyUndo' });
    expect(screen.getAllByLabelText('变量：风格')[0]).toBe(field);
    expect(screen.getAllByLabelText('变量：风格')[1]).toHaveValue('');
    cleanup();
  });

  it('草稿重建保留变量结构和值，复制正文不泄露内部编码', () => {
    const initial = `以${promptVariableToken({ name: '风格', example: '矢量', value: '水彩' })}绘制`;
    const { unmount } = render(<Editor initial={initial} />);
    const saved = domToText(screen.getByLabelText('图片提示词'));
    unmount();
    render(<Editor initial={saved} />);
    expect(screen.getByLabelText('变量：风格')).toHaveValue('水彩');
    const editor = screen.getByLabelText('图片提示词');
    const range = document.createRange();
    range.selectNodeContents(editor);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const setData = vi.fn();
    fireEvent.copy(editor, { clipboardData: { setData } });
    expect(setData).toHaveBeenCalledWith('text/plain', '以水彩绘制');
    fireEvent.cut(editor, { clipboardData: { setData } });
    expect(setData).toHaveBeenLastCalledWith('text/plain', '以水彩绘制');
    expect(domToText(editor)).toBe('');
    cleanup();
  });

  it('资产插入在既有光标位置生成变量框，不把编码显示成普通文字', () => {
    const props = { onSubmit: vi.fn(), providers: [hkKey], providerAlias: 'hk', model: 'gpt-image-2', value: '前后', onValueChange: vi.fn() };
    const { rerender } = render(<PromptInput {...props} />);
    const editor = screen.getByLabelText('图片提示词');
    const range = document.createRange();
    range.setStart(editor.firstChild!, 1);
    range.collapse(true);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    fireEvent.mouseUp(editor);
    rerender(<PromptInput {...props} insertTextRequest={{ requestId: 'variable-insert', text: template }} />);
    expect(screen.getAllByLabelText('变量：风格')[0]).toHaveFocus();
    expect(domToText(editor)).toBe(`前${template}后`);
    expect(editor.textContent).not.toContain('@[variable:');
    cleanup();
  });
});

describe('PromptInput 尺寸面板按模型族渲染', () => {
  it('gpt-image: 显示自定义尺寸 + 质量，不显示分辨率', () => {
    renderWith('gpt-image-2');
    fireEvent.click(screen.getByRole('button', { name: /选择比例和分辨率/ }));
    expect(screen.getByLabelText('输出宽度')).toBeInTheDocument();
    expect(screen.getByLabelText('选择质量')).toBeInTheDocument();
    expect(screen.queryByLabelText('选择分辨率')).not.toBeInTheDocument();
    cleanup();
  });

  it('nano-banana: 仅显示质量，不显示分辨率/自定义尺寸', () => {
    renderWith('nano-banana');
    fireEvent.click(screen.getByRole('button', { name: /选择比例和分辨率/ }));
    expect(screen.getByLabelText('选择质量')).toBeInTheDocument();
    expect(screen.queryByLabelText('选择分辨率')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('输出宽度')).not.toBeInTheDocument();
    cleanup();
  });

  it('固定 4K nano-banana: 型号已经定档，不再显示质量', () => {
    renderWith('nano-banana-pro-4k');
    const sizeButton = screen.getByRole('button', { name: /选择比例和分辨率/ });
    expect(sizeButton).toHaveTextContent(/^1:1$/);
    expect(sizeButton).not.toHaveTextContent('|');
    fireEvent.click(sizeButton);
    expect(screen.queryByLabelText('选择质量')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('选择分辨率')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('输出宽度')).not.toBeInTheDocument();
    cleanup();
  });
});

// --- video mode ---
import { videoControlCaps } from '@/lib/videoControlCaps';

const videoKey = {
  alias: 'ark', provider: 'volcengine_video', base_url: null, access_key: '***', secret_key: null,
  capabilities: [], models: [{ name: 'Seedance', id: 'doubao-seedance-2-0-fast-260128' }],
  modalities: ['video'], notes: '', created_at: '',
};

function renderVideoMode(overrides = {}) {
  const onModeChange = vi.fn();
  render(
    <PromptInput
      onSubmit={vi.fn()}
      providers={[videoKey as any]}
      providerAlias="ark"
      model="doubao-seedance-2-0-fast-260128"
      kind="video"
      onKindChange={vi.fn()}
      videoMode="firstlast"
      videoCaps={videoControlCaps('doubao-seedance-2-0-fast-260128')}
      duration={5}
      videoResolution="720p"
      videoRatio="16:9"
      generateAudio={false}
      onVideoModeChange={onModeChange}
      onDurationChange={vi.fn()}
      onVideoResolutionChange={vi.fn()}
      onVideoRatioChange={vi.fn()}
      onGenerateAudioChange={vi.fn()}
      referenceVideos={[]}
      referenceAudios={[]}
      onReferenceVideosChange={vi.fn()}
      onReferenceAudiosChange={vi.fn()}
      referenceImages={[]}
      onReferenceImagesChange={vi.fn()}
      videoFrames={{ first: null, last: null }}
      onVideoFramesChange={vi.fn()}
      {...overrides}
    />,
  );
  return { onModeChange };
}

describe('PromptInput video mode', () => {
  it.each([
    ['i2v', '首帧', '请添加首帧图'],
    ['r2v', '参考图', '请添加参考图'],
    ['t2v', '文生视频', null],
    ['video-edit', '编辑视频', 'HappyHorse 编辑仅支持公网视频直链'],
  ])('HappyHorse %s 的输入要求与模式摘要一致', (variant, label, problem) => {
    const videoCaps = videoControlCaps('happyhorse-1.1-' + variant);
    const onSubmit = vi.fn();
    renderVideoMode({ videoCaps, videoMode: videoCaps.modes[0], value: '雨街', onSubmit });
    expect(screen.getByLabelText('视频设置')).toHaveTextContent(label!);
    const generate = screen.getByLabelText('生成');
    if (problem) {
      expect(generate).toBeDisabled();
      expect(screen.getByRole('status')).toHaveTextContent(problem);
      fireEvent.keyDown(screen.getByLabelText('视频提示词'), { key: 'Enter', metaKey: true });
      expect(onSubmit).not.toHaveBeenCalled();
    } else expect(generate).toBeEnabled();
    cleanup();
  });

  it('renders the combined video settings button in video kind', () => {
    renderVideoMode();
    expect(screen.getByLabelText('视频设置')).toBeInTheDocument();
    cleanup();
  });

  it('does not render the image size control in video kind', () => {
    renderVideoMode();
    expect(screen.queryByLabelText('选择比例和分辨率')).not.toBeInTheDocument();
    cleanup();
  });

  it('renders 首尾帧 slots left of the textarea in firstlast mode', () => {
    renderVideoMode({ videoMode: 'firstlast' });
    expect(screen.getByLabelText('上传首帧')).toBeInTheDocument();
    expect(screen.getByLabelText('上传尾帧')).toBeInTheDocument();
    expect(screen.getByLabelText('互换首尾帧')).toBeInTheDocument();
    cleanup();
  });

  it('renders the omni reference stack entry left of the textarea in omni mode', () => {
    renderVideoMode({ videoMode: 'omni' });
    expect(screen.getByLabelText('添加参考内容')).toBeInTheDocument();
    expect(screen.getByTestId('reference-images-panel')).toBeInTheDocument();
    expect(screen.queryByLabelText('上传首帧')).not.toBeInTheDocument();
    cleanup();
  });

  it('kind button opens a popover and selecting 图片生成 emits onKindChange', () => {
    const onKindChange = vi.fn();
    renderVideoMode({ onKindChange });
    fireEvent.click(screen.getByLabelText('选择生成模式'));
    fireEvent.click(screen.getByRole('option', { name: /^图片$/ }));
    expect(onKindChange).toHaveBeenCalledWith('image');
    cleanup();
  });
});

describe('PromptInput 模型按分类过滤（模型级 modality 优先，key 级兜底）', () => {
  const mixedKey: KeyView = {
    ...hkKey,
    alias: 'mixed',
    base_url: 'https://api.example.com',
    models: [
      { name: 'GPT Image 2', id: 'gpt-image-2', modality: 'image' },
      { name: 'Sora 2', id: 'sora-2', modality: 'video' },
    ],
    modalities: ['image', 'video'],
  };

  it('图片模式同时列出图片和视频模型', () => {
    render(
      <PromptInput onSubmit={vi.fn()} providers={[mixedKey]} providerAlias="mixed" model="gpt-image-2" />,
    );
    fireEvent.click(screen.getByLabelText('选择模型'));
    expect(screen.getByRole('option', { name: /GPT Image 2/ })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /Sora 2/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '图片' })).toHaveAttribute('aria-selected', 'true');
    cleanup();
  });

  it('视频模式仍显示两种模态，并高亮「视频」标签', () => {
    renderVideoMode({ providers: [mixedKey as any], providerAlias: 'mixed', model: 'sora-2' });
    fireEvent.click(screen.getByLabelText('选择模型'));
    expect(screen.getByRole('option', { name: /Sora 2/ })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /GPT Image 2/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: '视频' })).toHaveAttribute('aria-selected', 'true');
    cleanup();
  });

  it('未标注模型按 key 级 modalities 兜底（纯 video key 在视频模式可见）', () => {
    renderVideoMode();
    fireEvent.click(screen.getByLabelText('选择模型'));
    expect(screen.getByRole('option', { name: /Seedance/ })).toBeInTheDocument();
    cleanup();
  });

  it('底栏按钮的模型名带变体标签', () => {
    const sized: KeyView = { ...mixedKey, models: [
      { name: 'gemini-3-pro-image-preview', id: 'gemini-3-pro-image-preview', modality: 'image' },
      { name: 'gemini-3-pro-image-preview-2k', id: 'gemini-3-pro-image-preview-2k', modality: 'image' },
    ] };
    render(<PromptInput onSubmit={vi.fn()} providers={[sized]} providerAlias="mixed" model="gemini-3-pro-image-preview-2k" />);
    expect(screen.getByLabelText('选择模型')).toHaveTextContent('Nano Banana Pro · 2K');
    cleanup();
  });
});

describe('PromptInput @引用参考素材', () => {
  beforeAll(() => {
    if (!URL.createObjectURL) (URL as any).createObjectURL = () => 'blob:stub';
    if (!URL.revokeObjectURL) (URL as any).revokeObjectURL = () => {};
  });

  it('renumberMentions：被删序号的引用移除，更大序号前移，其他类目不动', () => {
    expect(renumberMentions('@图1 模仿 @图2，音色参考 @音频1', '图', 1)).toBe(' 模仿 @图1，音色参考 @音频1');
  });

  it('serializeMentions：提交时剥掉 @，序号自然语言保留', () => {
    expect(serializeMentions('@图1 模仿 @视频2 的动作')).toBe('图1 模仿 视频2 的动作');
    expect(serializeMentions('@图片1 保持角色身份')).toBe('图1 保持角色身份');
  });

  /** jsdom 没有真实键入：直接落 '@' 文本节点 + 设光标 + 触发 input，等效敲 @。 */
  function typeAtSign(editor: HTMLElement) {
    const textNode = document.createTextNode('@');
    editor.appendChild(textNode);
    const range = document.createRange();
    range.setStart(textNode, 1);
    range.collapse(true);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    fireEvent.input(editor);
  }

  // @引用开放给 omni 全能参考与图片图生图（MJ 除外），见 PromptInput mentionsEnabled 门控。
  it('omni 模式有素材时敲 @ 弹菜单，点选项把 @ 替换成原子 chip 并关闭菜单', () => {
    const onSubmit = vi.fn();
    const file = new File(['x'], 'hero.png', { type: 'image/png' });
    renderVideoMode({ videoMode: 'omni', referenceImages: [file], onSubmit });
    const editor = screen.getByLabelText('视频提示词');
    typeAtSign(editor);
    expect(screen.getByTestId('mention-popover')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('option', { name: /图1/ }));
    expect(editor.querySelector('[data-mention="图1"]')).not.toBeNull();
    expect(screen.queryByTestId('mention-popover')).toBeNull();
    // 触发字符 @ 被 chip 吞掉，提交序列化成纯序号
    fireEvent.click(screen.getByLabelText('生成'));
    expect(onSubmit).toHaveBeenCalledWith('图1');
    cleanup();
  });

  it('连续引用两张图后，文字留在对应的引用后面，提交时保留顺序', () => {
    const onSubmit = vi.fn();
    const files = ['邮局', '信封'].map(name => new File(['x'], name + '.png', { type: 'image/png' }));
    render(<PromptInput onSubmit={onSubmit} providers={[hkKey]} providerAlias="hk" model="gpt-image-2"
      referenceImages={files} onReferenceImagesChange={vi.fn()} />);
    const editor = screen.getByLabelText('图片提示词');
    for (const [i, text] of ['的机器人，参考', '的信封'].entries()) {
      typeAtSign(editor);
      if (i) fireEvent.keyDown(editor, { key: 'ArrowDown' });
      fireEvent.keyDown(editor, { key: 'Enter' });
      const chip = editor.querySelector(`[data-mention="图${i + 1}"]`);
      // Chromium 的 insertHTML 会把光标停在 user-select:none 标签前。
      expect(chip).not.toHaveClass('select-none');
      window.getSelection()!.getRangeAt(0).insertNode(document.createTextNode(text));
      fireEvent.input(editor);
    }
    fireEvent.click(screen.getByLabelText('生成'));
    expect(onSubmit).toHaveBeenCalledWith('图1 的机器人，参考图2 的信封');
  });

  it('能用键盘聚焦的添加参考图按钮打开多选文件输入框', () => {
    render(<PromptInput onSubmit={vi.fn()} providers={[hkKey]} providerAlias="hk" model="gpt-image-2" onReferenceImagesChange={vi.fn()} />);
    const button = screen.getByRole('button', { name: '添加参考图' });
    const file = document.getElementById(button.getAttribute('aria-controls')!) as HTMLInputElement;
    const open = vi.spyOn(file, 'click');
    expect(file.multiple).toBe(true);
    expect(button.tabIndex).toBe(0);
    fireEvent.click(button);
    expect(open).toHaveBeenCalledOnce();
  });

  it('没有素材时敲 @ 不弹菜单', () => {
    render(<PromptInput onSubmit={vi.fn()} providers={[hkKey]} providerAlias="hk" model="gpt-image-2" />);
    typeAtSign(screen.getByLabelText('图片提示词'));
    expect(screen.queryByTestId('mention-popover')).toBeNull();
    cleanup();
  });

  it('omni 受控 value 里的 @图N 字面量渲染成 chip，提交时序列化为纯序号', () => {
    const onSubmit = vi.fn();
    const file = new File(['x'], 'hero.png', { type: 'image/png' });
    renderVideoMode({
      videoMode: 'omni', referenceImages: [file], onSubmit,
      value: '@图1 在雨中奔跑', onValueChange: vi.fn(),
    });
    const editor = screen.getByLabelText('视频提示词');
    expect(editor.querySelector('[data-mention="图1"]')).not.toBeNull();
    fireEvent.click(screen.getByLabelText('生成'));
    expect(onSubmit).toHaveBeenCalledWith('图1 在雨中奔跑');
    cleanup();
  });

  it('omni hover chip 在上方弹出素材预览，移出关闭', () => {
    const file = new File(['x'], 'hero.png', { type: 'image/png' });
    renderVideoMode({
      videoMode: 'omni', referenceImages: [file],
      value: '@图1 ', onValueChange: vi.fn(),
    });
    const chip = screen.getByLabelText('视频提示词').querySelector('[data-mention="图1"]')!;
    fireEvent.mouseOver(chip);
    expect(screen.getByTestId('mention-preview')).toBeInTheDocument();
    fireEvent.mouseOut(chip);
    expect(screen.queryByTestId('mention-preview')).toBeNull();
    cleanup();
  });

  it('domToText：chip 还原 @字面量，BR 还原换行', () => {
    const root = document.createElement('div');
    root.appendChild(document.createTextNode('看'));
    const chip = document.createElement('span');
    chip.setAttribute('data-mention', '视频1');
    chip.textContent = '视频1';
    root.appendChild(chip);
    root.appendChild(document.createElement('br'));
    root.appendChild(document.createTextNode('动作'));
    expect(domToText(root)).toBe('看@视频1\n动作');
  });
});

describe('PromptInput 参考素材超限提示', () => {
  beforeAll(() => {
    if (!URL.createObjectURL) (URL as any).createObjectURL = () => 'blob:stub';
    if (!URL.revokeObjectURL) (URL as any).revokeObjectURL = () => {};
  });

  it('超出上限的文件被忽略并给出按类目提示（nano-banana 上限 3）', () => {
    const onChange = vi.fn();
    const { container } = render(
      <PromptInput onSubmit={vi.fn()} providers={[hkKey]} providerAlias="hk" model="nano-banana"
        referenceImages={[]} onReferenceImagesChange={onChange} />,
    );
    const input = container.querySelector('input[type=file]')!;
    const files = [1, 2, 3, 4].map((i) => new File(['x'], `r${i}.png`, { type: 'image/png' }));
    fireEvent.change(input, { target: { files } });
    expect(onChange).toHaveBeenCalledWith(files.slice(0, 3));
    cleanup();
  });

  // 上限按模型族走：换模型（gpt-image 16 → nano-banana 3）不截参考，超出的留在堆叠里置灰（提交时只发前 3 张），
  // 换回模型自动恢复。
  it('切换到上限更低的模型时超出的参考图置灰、不裁掉', () => {
    const onChange = vi.fn();
    const files = [1, 2, 3, 4, 5].map((i) => new File(['x'], `r${i}.png`, { type: 'image/png' }));
    const { rerender, container } = render(
      <PromptInput onSubmit={vi.fn()} providers={[hkKey]} providerAlias="hk" model="gpt-image-2"
        referenceImages={files} onReferenceImagesChange={onChange} />,
    );
    expect(container.querySelectorAll('[data-over-limit]')).toHaveLength(0); // gpt-image 上限 16，5 张都生效
    rerender(
      <PromptInput onSubmit={vi.fn()} providers={[hkKey]} providerAlias="hk" model="nano-banana"
        referenceImages={files} onReferenceImagesChange={onChange} />,
    );
    expect(onChange).not.toHaveBeenCalled();
    // 堆叠只叠前 3 张；超出的在抽屉里逐张置灰
    fireEvent.click(screen.getByTestId('reference-drawer-expand'));
    expect(container.querySelectorAll('[data-testid=reference-drawer-item][data-over-limit]')).toHaveLength(2);
    cleanup();
  });
});

describe('PromptInput 费用展示位置', () => {
  it('输入区不再显示费用，费用只放在生成历史', () => {
    render(
      <PromptInput onSubmit={vi.fn()} providers={[hkKey]} providerAlias="hk" model="gpt-image-2" quality="low" count={3} />,
    );
    expect(screen.queryByTestId('generation-cost-hint')).toBeNull();
    cleanup();
  });
});

describe('PromptInput 键盘提交规范（⌘↵ / Ctrl+↵ 生成，Enter 换行）', () => {
  function renderForKey() {
    const onSubmit = vi.fn();
    render(
      <PromptInput
        onSubmit={onSubmit}
        providers={[hkKey]}
        providerAlias="hk"
        model="gpt-image-2"
        value="画一只猫"
        onValueChange={vi.fn()}
      />,
    );
    return { onSubmit, editor: screen.getByLabelText('图片提示词') };
  }

  it('⌘↵ / Ctrl+↵ 提交，单按 Enter 换行不提交', () => {
    const { onSubmit, editor } = renderForKey();
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(editor, { key: 'Enter', metaKey: true });
    expect(onSubmit).toHaveBeenCalledWith('画一只猫');
    onSubmit.mockClear();
    fireEvent.keyDown(editor, { key: 'Enter', ctrlKey: true });
    expect(onSubmit).toHaveBeenCalledWith('画一只猫');
    cleanup();
  });

  it('Shift+Enter 换行不提交', () => {
    const { onSubmit, editor } = renderForKey();
    fireEvent.keyDown(editor, { key: 'Enter', shiftKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
    cleanup();
  });

  it('输入法组合期 Enter 不提交（确认候选）', () => {
    const { onSubmit, editor } = renderForKey();
    fireEvent.compositionStart(editor);
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(onSubmit).not.toHaveBeenCalled();
    cleanup();
  });
});

describe('PromptInput 创作资产插入', () => {
  it('把提示词资产插入最后一次编辑光标，不额外添加空格', () => {
    const onValueChange = vi.fn();
    const { rerender } = render(
      <PromptInput
        onSubmit={vi.fn()}
        providers={[hkKey]}
        providerAlias="hk"
        model="gpt-image-2"
        value="前后"
        onValueChange={onValueChange}
      />,
    );
    const editor = screen.getByLabelText('图片提示词');
    const textNode = editor.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 1);
    range.collapse(true);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    fireEvent.mouseUp(editor);

    rerender(
      <PromptInput
        onSubmit={vi.fn()}
        providers={[hkKey]}
        providerAlias="hk"
        model="gpt-image-2"
        value="前后"
        onValueChange={onValueChange}
        insertTextRequest={{ requestId: 'insert-1', text: '资产' }}
      />,
    );

    expect(onValueChange).toHaveBeenLastCalledWith('前资产后');
    cleanup();
  });
});

describe('PromptInput 模型不在当前列表（复刻缺模型）', () => {
  function renderModel(model: string, providers: KeyView[] = [hkKey], alias = 'hk') {
    return render(
      <PromptInput onSubmit={vi.fn()} providers={providers} providerAlias={alias} model={model} value="一座城堡" />,
    );
  }

  it('model 为空：模型位显示「选择模型」，生成禁用，不回落第一个模型', () => {
    renderModel('');
    const modelButton = screen.getByLabelText('选择模型');
    expect(modelButton).toHaveTextContent('选择模型');
    expect(modelButton).not.toHaveTextContent('GPT Image 2');
    expect(screen.getByLabelText('生成')).toBeDisabled();
    fireEvent.click(modelButton);
    expect(screen.getByRole('option', { name: /GPT Image 2/ })).toHaveAttribute('aria-selected', 'false');
    cleanup();
  });

  it('本机没有的模型 id 同样显示「选择模型」且生成禁用', () => {
    renderModel('seedream-9');
    expect(screen.getByLabelText('选择模型')).toHaveTextContent('选择模型');
    expect(screen.getByLabelText('生成')).toBeDisabled();
    cleanup();
  });

  it('选中列表内模型后可生成', () => {
    renderModel('nano-banana');
    expect(screen.getByLabelText('选择模型')).toHaveTextContent('Nano Banana');
    expect(screen.getByLabelText('生成')).not.toBeDisabled();
    cleanup();
  });

  const mixedKey: KeyView = {
    ...hkKey,
    alias: 'mixed',
    models: [
      { name: 'GPT Image 2', id: 'gpt-image-2', modality: 'image' },
      { name: 'Sora 2', id: 'sora-2', modality: 'video' },
    ],
    modalities: ['image', 'video'],
  };

  it('残留的另一类模型也不回落：显示「选择模型」、生成禁用（收敛由上层做）', () => {
    render(
      <PromptInput onSubmit={vi.fn()} providers={[mixedKey]} providerAlias="mixed" model="gpt-image-2" kind="video" value="跑步" />,
    );
    expect(screen.getByLabelText('选择模型')).toHaveTextContent('选择模型');
    expect(screen.getByLabelText('生成')).toBeDisabled();
    cleanup();
  });

  it('点厂商按当前生成类型取该厂商第一个模型', () => {
    const onModelChange = vi.fn();
    const onProviderChange = vi.fn();
    const imageFirst: KeyView = { ...mixedKey, alias: 'image-first', models: [
      ...mixedKey.models, { name: 'Chat', id: 'chat', modality: 'text' },
      { name: 'Speech', id: 'speech', modality: 'audio' },
    ] };
    render(
      <PromptInput
        onSubmit={vi.fn()}
        providers={[imageFirst]}
        providerAlias="image-first"
        model="sora-2"
        kind="video"
        onModelChange={onModelChange}
        onProviderChange={onProviderChange}
      />,
    );
    fireEvent.click(screen.getByLabelText('选择供应商'));
    // 图片与视频可跨组选择，不能把对话、语音算进可选数量。
    expect(screen.getByRole('option')).toHaveTextContent('2 个模型');
    fireEvent.click(screen.getAllByRole('option')[0]);
    expect(onProviderChange).toHaveBeenCalledWith('image-first');
    expect(onModelChange).toHaveBeenCalledWith('sora-2');
    cleanup();
  });
});

describe('shared model picker interactions', () => {
  it('selects across sections, moves keyboard focus continuously and hides a single section tab', () => {
    const onKindChange = vi.fn(), onModelChange = vi.fn();
    const mixed: KeyView = { ...hkKey, models: [
      { id: 'seedance-2.5', name: 'Seedance', modality: 'video' },
      { id: 'nano-banana', name: 'Banana', modality: 'image' },
      { id: 'gpt-image-2.5-sunburst', name: 'Sunburst', modality: 'image' },
    ] };
    render(<PromptInput onSubmit={vi.fn()} providers={[mixed]} providerAlias="hk" model="nano-banana"
      onKindChange={onKindChange} onModelChange={onModelChange} />);
    fireEvent.click(screen.getByLabelText('选择模型'));
    expect(screen.getAllByRole('option').map(item => item.getAttribute('aria-label')))
      .toEqual(['Sunburst', 'Banana', 'Seedance']);
    const banana = screen.getByRole('option', { name: 'Banana' });
    banana.focus();
    fireEvent.keyDown(banana, { key: 'ArrowDown' });
    expect(screen.getByRole('option', { name: 'Seedance' })).toHaveFocus();
    fireEvent.click(screen.getByRole('option', { name: 'Seedance' }));
    expect(onKindChange).toHaveBeenCalledWith('video');
    expect(onModelChange).toHaveBeenCalledWith('seedance-2.5');
    expect(screen.queryByRole('listbox', { name: '选择模型列表' })).not.toBeInTheDocument();
    cleanup();
    renderWith('gpt-image-2');
    fireEvent.click(screen.getByLabelText('选择模型'));
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    cleanup();
  });
});


describe('参考素材堆叠与顶部抽屉', () => {
  it('4 张及以上时点击打开顶部抽屉，悬停时角标随首图联动、后层微散开、+ 移向最右且在最顶层', () => {
    const onChange = vi.fn();
    const files = [0, 1, 2, 3].map(i => new File(['image'], `${i}.png`, { type: 'image/png' }));
    render(<PromptInput onSubmit={vi.fn()} providers={[hkKey]} providerAlias="hk" model="gpt-image-2" referenceImages={files} onReferenceImagesChange={onChange} />);
    expect(screen.getAllByTestId('reference-stack-item')).toHaveLength(3);
    const countBadge = screen.getByTestId('reference-stack-count');
    expect(countBadge).toHaveTextContent('4');
    // 角标挂载在首图变换容器内，保证悬停上下浮动时与首图 1:1 联动
    expect(screen.getAllByTestId('reference-stack-item')[0]).toContainElement(countBadge);
    const addButton = screen.getByTestId('reference-stack-add');
    const addWrapper = addButton.parentElement!;
    expect(addWrapper.className).toContain('z-50');
    const restingAddTransform = addWrapper.style.transform;
    const restingSecondTransform = screen.getAllByTestId('reference-stack-item')[1].style.transform;

    // 悬停：首图左倾、后层右倾沿统一水平基线（-4px）以偏下枢轴张开，+ 右移至最顶层且容器保持 62px 不推右侧文字
    const stack = screen.getByTestId('reference-drawer-expand');
    const panel = screen.getByTestId('reference-images-panel');
    expect(panel.style.width).toBe('62px');
    fireEvent.mouseEnter(stack);
    expect(panel.style.width).toBe('62px');
    expect(screen.getByTestId('reference-hover-preview').style.translate).toBe('16px -100%');
    const hoveredItems = screen.getAllByTestId('reference-stack-item');
    expect(hoveredItems[0].style.transformOrigin).toBe('50% 85%');
    expect(hoveredItems[0].style.transform).toContain('translateY(calc(-50% + -4px)) rotate(-8deg) scale(1.02)');
    expect(hoveredItems[1].style.transform).toContain('translateX(15px) translateY(calc(-50% + -4px)) rotate(3deg)');
    expect(hoveredItems[2].style.transform).toContain('translateX(30px) translateY(calc(-50% + -4px)) rotate(9deg)');
    expect(hoveredItems[1].style.transform).not.toBe(restingSecondTransform);
    expect(addWrapper.style.transform).not.toBe(restingAddTransform);
    expect(screen.queryByRole('button', { name: /移除参考素材/ })).toBeNull();

    // 点击堆叠 → 打开输入框顶部素材抽屉
    fireEvent.click(stack);
    expect(screen.getByTestId('reference-drawer')).toBeInTheDocument();
    expect(screen.getAllByTestId('reference-drawer-item')).toHaveLength(4);
    expect(screen.getByRole('button', { name: '全部 (4)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '图片 (4)' })).toBeInTheDocument();

    // 收起回到堆叠态
    fireEvent.click(screen.getByTestId('reference-drawer-collapse'));
    expect(screen.queryByTestId('reference-drawer')).toBeNull();
    expect(screen.getAllByTestId('reference-stack-item')).toHaveLength(3);

    // 再次展开并清空全部素材
    fireEvent.click(screen.getByTestId('reference-drawer-expand'));
    fireEvent.click(screen.getByTestId('reference-drawer-clear'));
    expect(onChange).toHaveBeenCalledWith([]);
    cleanup();
  });

  it('2–3 张时点击原地横向丝滑展开、不弹顶部抽屉，点输入框或外部空白自动收起', () => {
    const onChange = vi.fn();
    const files = [0, 1, 2].map(i => new File(['image'], `${i}.png`, { type: 'image/png' }));
    render(<PromptInput onSubmit={vi.fn()} providers={[hkKey]} providerAlias="hk" model="gpt-image-2" referenceImages={files} onReferenceImagesChange={onChange} />);

    const panel = screen.getByTestId('reference-images-panel');
    expect(panel).not.toHaveAttribute('data-inline-expanded');
    expect(screen.queryByTestId('reference-drawer-expand')).toBeNull();

    // 点击 3 张堆叠：原地展开，不触发顶部抽屉
    fireEvent.click(screen.getByTestId('reference-inline-expand'));
    expect(panel).toHaveAttribute('data-inline-expanded', 'true');
    expect(screen.queryByTestId('reference-drawer')).toBeNull();
    expect(screen.getAllByTestId('reference-stack-item')).toHaveLength(3);
    expect(screen.getByTestId('reference-stack-count')).toHaveAttribute('data-hidden', 'true');
    expect(panel.textContent).toContain('图1');
    expect(panel.textContent).toContain('图2');
    expect(panel.textContent).toContain('图3');

    // 原地展开态下可直接 hover 第 2 张预览并删除
    const items = screen.getAllByTestId('reference-stack-item');
    fireEvent.mouseEnter(items[1]);
    expect(screen.getByTestId('reference-hover-preview').style.translate).toBe('72px -100%');
    fireEvent.click(screen.getByRole('button', { name: '移除参考素材 2' }));
    expect(onChange).toHaveBeenCalledWith([files[0], files[2]]);

    // 点输入框收起回堆叠态
    fireEvent.pointerDown(screen.getByLabelText('图片提示词'));
    expect(panel).not.toHaveAttribute('data-inline-expanded');
    expect(screen.getByTestId('reference-inline-expand')).toBeInTheDocument();

    // 再次展开后点外部空白收起
    fireEvent.click(screen.getByTestId('reference-inline-expand'));
    expect(panel).toHaveAttribute('data-inline-expanded', 'true');
    fireEvent.pointerDown(document.body);
    expect(panel).not.toHaveAttribute('data-inline-expanded');
    cleanup();
  });

  it('一张时没有角标，悬停出 ×，点击看大图', () => {
    const onChange = vi.fn();
    const file = new File(['image'], '0.png', { type: 'image/png' });
    render(<PromptInput onSubmit={vi.fn()} providers={[hkKey]} providerAlias="hk" model="gpt-image-2" referenceImages={[file]} onReferenceImagesChange={onChange} />);
    expect(screen.queryByTestId('reference-stack-count')).toBeNull();
    expect(screen.queryByTestId('reference-drawer-expand')).toBeNull();
    expect(screen.queryByTestId('reference-inline-expand')).toBeNull();
    fireEvent.mouseEnter(screen.getByRole('button', { name: '查看参考图大图' }));
    fireEvent.click(screen.getByRole('button', { name: '移除参考素材 1' }));
    expect(onChange).toHaveBeenCalledWith([]);
    cleanup();
  });
});


describe('质量参数分段选项', () => {
  it('选质量后更新选中项并保持尺寸弹窗打开', () => {
    const onChange = vi.fn();
    function QualityInput() {
      const [quality, setQuality] = useState<import('@/lib/imageControlCaps').Quality>('low');
      return <PromptInput onSubmit={vi.fn()} providers={[hkKey]} providerAlias="hk" model="gpt-image-2" quality={quality}
        onQualityChange={value => { onChange(value); setQuality(value); }} />;
    }
    render(<QualityInput />);
    fireEvent.click(screen.getByLabelText('选择比例和分辨率'));
    fireEvent.click(screen.getByRole('radio', { name: '高' }));
    expect(onChange).toHaveBeenCalledWith('high');
    expect(screen.getByTestId('size-popover')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '高' })).toHaveAttribute('data-state', 'on');
    fireEvent.click(screen.getByRole('radio', { name: '低' }));
    expect(onChange).toHaveBeenLastCalledWith('low');
    expect(screen.getByTestId('size-popover')).toBeInTheDocument();
    cleanup();
  });
});

describe('PromptInput 音频模式', () => {
  const mixedProvider: KeyView = {
    alias: 'volc',
    provider: 'volces',
    base_url: 'https://ark.cn-beijing.volces.com/api/v3',
    access_key: 'ak...key',
    secret_key: null,
    capabilities: [],
    models: [
      { id: 'doubao-seedream-5-0-260128', name: 'Seedream 5.0', modality: 'image' },
      { id: 'doubao-seedance-2-0-260128', name: 'Seedance 2.0', modality: 'video' },
      { id: 'doubao-seed-audio-1-5', name: 'Seed Audio 1.5', modality: 'audio', protocol: 'ark-audio' },
      { id: 'tts-1', name: 'OpenAI TTS', modality: 'audio', protocol: 'openai-speech' },
    ],
    notes: '',
    created_at: '2026-12-01T00:00:00Z',
  };

  it('模式菜单包含「音频」且音频模式只列音频模型', () => {
    render(
      <PromptInput
        kind="audio"
        onSubmit={vi.fn()}
        providers={[mixedProvider]}
        providerAlias="volc"
        model="doubao-seed-audio-1-5"
        audioCaps={AUDIO_CAPS['ark-audio']}
        audioParams={{}}
        onAudioParamsChange={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByLabelText('选择生成模式'));
    expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual(['Agent', '图片', '视频', '音频']);
    fireEvent.click(screen.getByRole('option', { name: '音频' }));

    fireEvent.click(screen.getByLabelText('选择模型'));
    expect(screen.getByRole('option', { name: 'Seed Audio 1.5' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'OpenAI TTS' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Seedream 5.0' })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Seedance 2.0' })).not.toBeInTheDocument();
    cleanup();
  });

  it('三项参考上限全为 0 的音频模型隐藏参考素材入口；翻配允许空提示词提交', () => {
    const onSubmit = vi.fn();
    const { rerender } = render(
      <PromptInput
        kind="audio"
        onSubmit={onSubmit}
        providers={[mixedProvider]}
        providerAlias="volc"
        model="tts-1"
        audioCaps={AUDIO_CAPS['openai-speech']}
        audioParams={{}}
        onReferenceImagesChange={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('reference-images-panel')).not.toBeInTheDocument();

    rerender(
      <PromptInput
        kind="audio"
        onSubmit={onSubmit}
        providers={[mixedProvider]}
        providerAlias="volc"
        model="doubao-seed-audio-1-5"
        audioCaps={AUDIO_CAPS['ark-audio']}
        audioParams={{ audio_task: 'dub', dub_language: 'en' }}
        onReferenceImagesChange={vi.fn()}
        onReferenceVideosChange={vi.fn()}
        onReferenceAudiosChange={vi.fn()}
      />,
    );
    expect(screen.getByTestId('reference-images-panel')).toBeInTheDocument();
    expect(screen.getByText('翻配不需要提示词')).toBeInTheDocument();
    const submitBtn = screen.getByRole('button', { name: '生成' });
    expect(submitBtn).toBeEnabled();
    fireEvent.click(submitBtn);
    expect(onSubmit).toHaveBeenCalledWith('');
    cleanup();
  });
});


it('Tuzi 动图只显示可生效的帧参数，加参考图后如实切回图片', () => {
  const model = { id: 'gpt-image-2.6-1k', name: '2.6 1K', modality: 'image' as const };
  const key = { ...hkKey, base_url: 'https://api.tu-zi.com/v1', provider: 'custom', models: [model] };
  const props = {
    providers: [key], model: model.id, providerAlias: key.alias, onSubmit: vi.fn(),
    sizeParams: { output_format: 'gif' as const, frame_count: 12, frame_duration_ms: 120, ratio: '1:1' },
    onSizeParamsChange: vi.fn(), onReferenceImagesChange: vi.fn(),
  };
  const { rerender } = render(<PromptInput {...props} />);
  const trigger = screen.getByRole('button', { name: '选择比例和分辨率' });
  expect(trigger).toHaveTextContent('GIF 12 帧');
  fireEvent.click(trigger);
  expect(screen.getByLabelText('帧数')).toHaveValue('12');
  for (const label of ['选择图片尺寸', '选择质量', '选择规划强度']) expect(screen.queryByLabelText(label)).toBeNull();
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:local' });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
  rerender(<PromptInput {...props} referenceImages={[new File(['test'], 'ref.png', { type: 'image/png' })]} />);
  expect(screen.getByRole('radio', { name: 'GIF' })).toBeDisabled();
  expect(screen.getByRole('radio', { name: '图片' })).toHaveAttribute('aria-checked', 'true');
  expect(screen.queryByLabelText('帧数')).toBeNull();
  expect(screen.getByLabelText('选择质量')).toBeInTheDocument();
  rerender(<PromptInput {...props} referenceImages={[]} />);
  expect(screen.getByLabelText('帧数')).toHaveValue('12');
});

it('keeps Flow edits blocked until a reference image is attached', () => {
  const model = { id: 'web-flow-image-edit', name: 'Flow 图片编辑', modality: 'image' as const,
    protocol: 'web_account', min_refs: 1, max_refs: 1, input_modalities: ['text', 'image'] as ('text' | 'image')[] };
  const key = { ...hkKey, alias: 'flow', provider: 'web_account', models: [model] };
  const props = { providers: [key], model: model.id, providerAlias: key.alias, value: '调整色调', onSubmit: vi.fn() };
  const { rerender } = render(<PromptInput {...props} />);
  expect(screen.getByText('需要一张参考图')).toBeVisible();
  fireEvent.keyDown(screen.getByLabelText('图片提示词'), { key: 'Enter', metaKey: true });
  expect(props.onSubmit).not.toHaveBeenCalled();
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:local' });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => {} });
  rerender(<PromptInput {...props} referenceImages={[new File(['fixture'], 'image.png', { type: 'image/png' })]} />);
  expect(screen.getByRole('button', { name: '生成' })).toBeEnabled();
  rerender(<PromptInput {...props} referenceImages={[
    new File(['fixture1'], 'a.png', { type: 'image/png' }),
    new File(['fixture2'], 'b.png', { type: 'image/png' }),
  ]} />);
  expect(screen.getByText('最多支持 1 张参考图')).toBeVisible();
  expect(screen.getByRole('button', { name: '生成' })).toBeDisabled();
});
