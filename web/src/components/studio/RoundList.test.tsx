import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { hoverHint } from '@/test/hint';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MJ_DEFAULTS } from '@/lib/mjParams';
import { RoundList, type RoundState } from './RoundList';
import { expectedDurationMs } from './RoundMotion';
import { useEffect } from 'react';
import type { AgentRound } from '@/lib/historyFilters';

const videoDone: RoundState = {
  kind: 'done',
  jobId: 'job-vid-1',
  submittedAt: new Date().toISOString(),
  imagePaths: ['/data/studio/job-vid-1/v1.mp4'],
  config: {
    prompt: '一只猫在跳舞',
    model: 'doubao-seedance-2-0-fast-260128',
    kind: 'video',
    referenceImages: [],
  },
};

const videoWithRefs: RoundState = {
  kind: 'done',
  jobId: 'job-vid-2',
  submittedAt: new Date().toISOString(),
  imagePaths: ['/data/studio/job-vid-2/v1.mp4'],
  config: {
    // job 里存的是序列化后的 prompt（@视频1 → 视频1），历史 chip 化按此形态匹配。
    prompt: '为视频1 添加图1 风格，配上音频1',
    model: 'doubao-seedance-2-0-fast-260128',
    kind: 'video',
    referenceImages: ['/uploads/ref.png'],
    referenceVideos: ['/uploads/ref.mp4'],
    referenceAudios: ['/uploads/ref.mp3'],
  },
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** 出图参数标签的文本（不含 MJ flags 那一行）。 */
const specChips = (testId: string) =>
  [...screen.getByTestId(testId).querySelectorAll('button.rounded-sm')].map(chip => chip.textContent);

it('Agent 批次按计划编号，前序多图失败或取消后，后面的图片和视频仍可按原号找到', () => {
  const config = { prompt: '两张图', model: 'gpt-image-2', referenceImages: [], n: 2 };
  const pending: RoundState = { kind: 'pending', jobId: 'first', startedAt: 0, config };
  const images: RoundState = { kind: 'done', jobId: 'second', submittedAt: videoDone.submittedAt,
    config, imagePaths: ['/studio/a.png', '/studio/b.png'] };
  const { rerender } = render(<RoundList embedded rounds={[pending, images, videoDone]} />);
  const image = screen.getByTestId('studio-result-thumb-1');
  const video = screen.getByTestId('studio-result-video-1');
  expect(image).toHaveTextContent('#3');
  expect(video).toHaveTextContent('#5');
  for (const canceled of [false, true]) {
    const failed: RoundState = { kind: 'failed', jobId: 'first', submittedAt: videoDone.submittedAt,
      config, canceled, reason: canceled ? '已停止' : '生成失败' };
    rerender(<RoundList embedded rounds={[failed, images, videoDone]} />);
    expect(screen.getByText('#1–#2')).toBeVisible();
    expect(image).toHaveTextContent('#3');
    expect(video).toHaveTextContent('#5');
    expect(screen.getByText('已产出 3 / 5')).toBeVisible();
  }
});

describe('RoundList video', () => {
  it('renders a <video> element for a video round', () => {
    const { container } = render(<RoundList rounds={[videoDone]} />);
    const video = container.querySelector('video');
    expect(video).not.toBeNull();
    expect(video?.getAttribute('src')).toContain('/api/gallery/image?path=');
  });

  it('renders the prompt text', () => {
    render(<RoundList rounds={[videoDone]} />);
    expect(screen.getByText('一只猫在跳舞')).toBeInTheDocument();
  });

  it('expands only truncated prompts into a floating full-text card on hover, and keeps 使用提示词 inline on untruncated ones', async () => {
    const longPrompt = '核心主题：写实暗黑特摄 | BLACK SUN美学风格 面部：参考上传图片，五官、脸型、发型百分百还原，杜绝美化。表情全程阴郁 服装：哑光黑色皮质长风衣';
    // jsdom 不排版：按两行截断后的实际高度模拟「被截断」。
    const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(96);
    const clientHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(48);
    const { unmount } = render(<RoundList rounds={[{
      ...videoDone,
      config: { ...videoDone.config, prompt: longPrompt },
    }]} />);
    expect(screen.queryByTestId('round-prompt-expanded')).toBeNull();
    // 悬停 200ms 才浮现（意图延迟），离开后淡出再卸载。
    fireEvent.mouseEnter(screen.getByTestId('round-prompt-container'));
    expect(screen.queryByTestId('round-prompt-expanded')).toBeNull();
    expect(await screen.findByTestId('round-prompt-expanded')).toHaveTextContent(longPrompt);
    fireEvent.mouseLeave(screen.getByTestId('round-prompt-container'));
    await waitFor(() => expect(screen.queryByTestId('round-prompt-expanded')).toBeNull());
    unmount();
    scrollHeight.mockRestore();
    clientHeight.mockRestore();

    // 「使用提示词」只填正文：走 onUsePrompt，不走整套重新编辑。
    const onUsePrompt = vi.fn();
    render(<RoundList rounds={[videoDone]} onUsePrompt={onUsePrompt} />);
    fireEvent.mouseEnter(screen.getByTestId('round-prompt-container'));
    fireEvent.click(await screen.findByTestId('round-use-prompt'));
    expect(onUsePrompt).toHaveBeenCalledWith(videoDone.config);
    expect(screen.queryByTestId('round-prompt-expanded')).toBeNull();
  });

  it('shows the frozen creation asset title without an interactive reference', () => {
    render(<RoundList rounds={[{
      ...videoDone,
      config: { ...videoDone.config, sourceAssetTitle: '雨夜电影感' },
    }]} />);

    const source = screen.getByTestId('round-asset-source');
    expect(source).toHaveTextContent('来源：雨夜电影感');
    expect(source.closest('a, button')).toBeNull();
  });

  it('does not create players or decode reference videos before the round nears the viewport', () => {
    let intersectionCallback: IntersectionObserverCallback | undefined;
    class MockIntersectionObserver implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = '600px 0px';
      readonly thresholds = [0];
      constructor(callback: IntersectionObserverCallback) {
        intersectionCallback = callback;
      }
      disconnect() {}
      observe() {}
      takeRecords() { return []; }
      unobserve() {}
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
    const createElement = vi.spyOn(document, 'createElement');
    const round: RoundState = {
      ...videoWithRefs,
      jobId: 'job-lazy-video',
      imagePaths: ['/data/studio/job-lazy-video/v1.mp4'],
      config: {
        ...videoWithRefs.config,
        referenceVideos: ['/uploads/lazy-reference.mp4'],
      },
    };

    const { container } = render(<RoundList rounds={[round]} />);
    expect(container.querySelector('video')).toBeNull();
    expect(screen.getByTestId('studio-video-placeholder')).toBeInTheDocument();
    expect(createElement.mock.calls.filter(([tag]) => tag === 'video')).toHaveLength(0);

    act(() => {
      intersectionCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });
    expect(container.querySelector('video')).not.toBeNull();
    expect(createElement.mock.calls.filter(([tag]) => tag === 'video').length).toBeGreaterThan(0);
    const hiddenDecoder = createElement.mock.results
      .map(({ value }) => value)
      .find((node): node is HTMLVideoElement => (
        node instanceof HTMLVideoElement
        && node.preload === 'auto'
        && !container.contains(node)
      ));
    expect(hiddenDecoder?.getAttribute('src')).toContain('lazy-reference.mp4');

    act(() => {
      intersectionCallback?.(
        [{ isIntersecting: false } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });
    expect(container.querySelector('video')).toBeNull();
    expect(hiddenDecoder?.getAttribute('src')).toBeNull();
  });

  it('初始只挂载最新 30 条，向上接近顶部时每次自动追加 30 条', () => {
    const observed = new Map<Element, {
      callback: IntersectionObserverCallback;
      options?: IntersectionObserverInit;
      observer: IntersectionObserver;
    }>();
    class MockIntersectionObserver implements IntersectionObserver {
      readonly root: Element | Document | null;
      readonly rootMargin: string;
      readonly thresholds = [0];
      constructor(
        private callback: IntersectionObserverCallback,
        private options?: IntersectionObserverInit,
      ) {
        this.root = options?.root ?? null;
        this.rootMargin = options?.rootMargin ?? '0px';
      }
      disconnect() {}
      observe(target: Element) {
        observed.set(target, { callback: this.callback, options: this.options, observer: this });
      }
      takeRecords() { return []; }
      unobserve(target: Element) { observed.delete(target); }
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
    const rounds = Array.from({ length: 100 }, (_, index): RoundState => ({
      ...videoDone,
      jobId: `job-video-${index}`,
      submittedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      imagePaths: [`/data/studio/job-video-${index}/v1.mp4`],
    }));
    const { container } = render(
      <div data-studio-history-scroll>
        <RoundList rounds={rounds} />
      </div>,
    );

    expect(container.querySelectorAll('[data-round-job]')).toHaveLength(30);
    expect(container.querySelector('[data-round-job="job-video-0"]')).toBeNull();
    expect(container.querySelector('[data-round-job="job-video-99"]')).not.toBeNull();
    expect(screen.queryByRole('button', { name: /加载更早记录/ })).toBeNull();

    let sentinel = screen.getByTestId('history-load-sentinel');
    const firstObservation = observed.get(sentinel)!;
    expect(firstObservation.options?.root).toBe(container.firstElementChild);
    expect(firstObservation.options?.rootMargin).toBe('800px 0px 0px');

    act(() => firstObservation.callback(
      [{ isIntersecting: true, target: sentinel } as unknown as IntersectionObserverEntry],
      firstObservation.observer,
    ));
    expect(container.querySelectorAll('[data-round-job]')).toHaveLength(60);

    act(() => firstObservation.callback(
      [{ isIntersecting: false, target: sentinel } as unknown as IntersectionObserverEntry],
      firstObservation.observer,
    ));
    act(() => firstObservation.callback(
      [{ isIntersecting: true, target: sentinel } as unknown as IntersectionObserverEntry],
      firstObservation.observer,
    ));
    expect(container.querySelectorAll('[data-round-job]')).toHaveLength(90);

    act(() => firstObservation.callback(
      [{ isIntersecting: false, target: sentinel } as unknown as IntersectionObserverEntry],
      firstObservation.observer,
    ));
    act(() => firstObservation.callback(
      [{ isIntersecting: true, target: sentinel } as unknown as IntersectionObserverEntry],
      firstObservation.observer,
    ));
    expect(container.querySelectorAll('[data-round-job]')).toHaveLength(100);
    expect(screen.queryByTestId('history-load-sentinel')).toBeNull();
  });

  it('keeps an older deep-linked round mounted outside the newest batch', () => {
    const rounds = Array.from({ length: 40 }, (_, index): RoundState => ({
      ...videoDone,
      jobId: `job-focus-${index}`,
      submittedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      imagePaths: [`/data/studio/job-focus-${index}/v1.mp4`],
    }));
    const { container } = render(<RoundList rounds={rounds} focusJobId="job-focus-2" />);
    expect(container.querySelector('[data-round-job="job-focus-2"]')).not.toBeNull();
    expect(container.querySelector('[data-round-job="job-focus-39"]')).not.toBeNull();
  });

  it('深链定位旧记录时不误触发加载，只在用户真实向上滚动后启用', () => {
    const observed = new Map<Element, {
      callback: IntersectionObserverCallback;
      observer: IntersectionObserver;
    }>();
    class MockIntersectionObserver implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = '0px';
      readonly thresholds = [0];
      constructor(private callback: IntersectionObserverCallback) {}
      disconnect() {}
      observe(target: Element) {
        observed.set(target, { callback: this.callback, observer: this });
      }
      takeRecords() { return []; }
      unobserve(target: Element) { observed.delete(target); }
    }
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
    const rounds = Array.from({ length: 100 }, (_, index): RoundState => ({
      ...videoDone,
      jobId: `job-deep-${index}`,
      submittedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      imagePaths: [`/data/studio/job-deep-${index}/v1.mp4`],
    }));
    const { container } = render(
      <div data-studio-history-scroll>
        <RoundList rounds={rounds} focusJobId="job-deep-2" />
      </div>,
    );
    const scrollRoot = container.firstElementChild!;
    const sentinel = screen.getByTestId('history-load-sentinel');

    // 深链定位阶段还没有 loader observer，反复 scrollIntoView 不会吞批次。
    expect(observed.has(sentinel)).toBe(false);
    expect(container.querySelectorAll('[data-round-job]')).toHaveLength(31);

    fireEvent.touchStart(scrollRoot, { touches: [{ clientX: 40, clientY: 100 }] });
    fireEvent.touchMove(scrollRoot, { touches: [{ clientX: 40, clientY: 70 }] });
    expect(observed.has(sentinel)).toBe(false);

    fireEvent.touchStart(scrollRoot, { touches: [{ clientX: 40, clientY: 100 }] });
    fireEvent.touchMove(scrollRoot, { touches: [{ clientX: 100, clientY: 104 }] });
    expect(observed.has(sentinel)).toBe(false);

    fireEvent.touchStart(scrollRoot, { touches: [{ clientX: 40, clientY: 100 }] });
    fireEvent.touchMove(scrollRoot, { touches: [{ clientX: 40, clientY: 130 }] });
    const observation = observed.get(sentinel)!;
    act(() => observation.callback(
      [{ isIntersecting: true, target: sentinel } as unknown as IntersectionObserverEntry],
      observation.observer,
    ));
    expect(container.querySelectorAll('[data-round-job]')).toHaveLength(61);
  });
});

describe('RoundList 大图键盘切换', () => {
  it('在先后生成的多张图之间用方向键和箭头切换，到头置灰', () => {
    const imageRound = (jobId: string, path: string): RoundState => ({
      kind: 'done',
      jobId,
      submittedAt: jobId,
      imagePaths: [path],
      config: {
        prompt: jobId,
        model: 'gpt-image-2',
        kind: 'image',
        referenceImages: [],
      },
    });
    const { container } = render(<RoundList rounds={[
      imageRound('job-first', '/data/studio/job-first/v1.png'),
      imageRound('job-second', '/data/studio/job-second/v1.png'),
    ]} />);

    fireEvent.click(container.querySelectorAll('[data-testid="studio-result-thumb-1"]')[0]);
    expect(screen.getByAltText('大图')).toHaveAttribute(
      'src',
      expect.stringContaining('job-first%2Fv1.png'),
    );

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(screen.getByAltText('大图')).toHaveAttribute(
      'src',
      expect.stringContaining('job-second%2Fv1.png'),
    );

    // 到最后一张不再循环：右箭头置灰，方向键不动。
    expect(screen.getByRole('button', { name: '下一张' })).toBeDisabled();
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(screen.getByAltText('大图')).toHaveAttribute(
      'src',
      expect.stringContaining('job-second%2Fv1.png'),
    );

    fireEvent.click(screen.getByRole('button', { name: '上一张' }));
    expect(screen.getByAltText('大图')).toHaveAttribute(
      'src',
      expect.stringContaining('job-first%2Fv1.png'),
    );
    expect(screen.getByRole('button', { name: '上一张' })).toBeDisabled();
    expect(screen.getByRole('link', { name: '下载图片' })).toHaveAttribute('download', 'v1.png');
  });
});

describe('RoundList skill 出图删除门控', () => {
  const imageDone = (shareable = true): RoundState => ({
    kind: 'done',
    shareable,
    jobId: 'job-img-1',
    submittedAt: new Date().toISOString(),
    imagePaths: ['/data/characters/cao-cao/promo/v1.png'],
    config: { prompt: '立绘', model: 'gpt-image-2', kind: 'image', referenceImages: [] },
  });

  it('studio 出图保留「更多操作」（含删除该批次）', () => {
    render(<RoundList rounds={[imageDone()]} />);
    expect(screen.getByLabelText('更多操作')).toBeInTheDocument();
  });

  it('通过更多操作显式保存历史提示词资产', () => {
    const onSavePromptAsset = vi.fn();
    render(<RoundList rounds={[imageDone()]} onSavePromptAsset={onSavePromptAsset} />);
    fireEvent.keyDown(screen.getByLabelText('更多操作'), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitem', { name: '保存资产' }));
    expect(onSavePromptAsset).toHaveBeenCalledWith(imageDone().config);
  });

  it('skill 出图不暴露删除入口（防从出图页抹掉角色磁盘资产）', () => {
    render(<RoundList rounds={[imageDone(false)]} />);
    expect(screen.queryByLabelText('更多操作')).toBeNull();
  });
});

describe('RoundList 静默改写提示（params.warnings）', () => {
  const withWarnings = (warnings?: string[]): RoundState => ({
    kind: 'done',
    jobId: 'job-warn-1',
    submittedAt: new Date().toISOString(),
    imagePaths: ['/data/studio/job-warn-1/v1.png'],
    config: { prompt: '一张图', model: 'doubao-seedream-4-5-251128', kind: 'image', referenceImages: [], warnings },
  });

  it('后端回写的提示逐条展示', () => {
    render(<RoundList rounds={[withWarnings(['尺寸 2048x1152 已归一化为 2560x1440', '参考图超过上限，只发了前 10 张'])]} />);
    expect(screen.getByTestId('round-warnings').children).toHaveLength(2);
    expect(screen.getByText('尺寸 2048x1152 已归一化为 2560x1440')).toBeInTheDocument();
  });

  it('没有提示时不占位', () => {
    render(<RoundList rounds={[withWarnings([])]} />);
    expect(screen.queryByTestId('round-warnings')).toBeNull();
    cleanup();
    render(<RoundList rounds={[withWarnings(undefined)]} />);
    expect(screen.queryByTestId('round-warnings')).toBeNull();
  });
});

describe('RoundList 单图隐藏', () => {
  const imageDone: RoundState = {
    kind: 'done',
    jobId: 'job-hide-1',
    submittedAt: new Date().toISOString(),
    imagePaths: ['/data/studio/job-hide-1/v1.png', '/data/studio/job-hide-1/v2.png'],
    config: { prompt: '两张图', model: 'gpt-image-2', kind: 'image', referenceImages: [] },
  };

  it('传了 onToggleHidden 时每张图渲染隐藏按钮，点击回传该图 path', () => {
    const onToggleHidden = vi.fn();
    render(<RoundList rounds={[imageDone]} hiddenPaths={[]} onToggleHidden={onToggleHidden} />);
    const buttons = screen.getAllByLabelText('从首页隐藏');
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1]);
    expect(onToggleHidden).toHaveBeenCalledWith('/data/studio/job-hide-1/v2.png');
  });

  it('已隐藏的图显示「取消隐藏」态（后缀比对：sidecar 存相对路径）', () => {
    render(
      <RoundList
        rounds={[imageDone]}
        hiddenPaths={['studio/job-hide-1/v1.png']}
        onToggleHidden={() => {}}
      />,
    );
    expect(screen.getAllByLabelText('在首页展示')).toHaveLength(1);
    expect(screen.getAllByLabelText('从首页隐藏')).toHaveLength(1);
  });

  it('不传 onToggleHidden 时不渲染隐藏按钮（视频卡也没有）', () => {
    render(<RoundList rounds={[imageDone, videoDone]} />);
    expect(screen.queryByLabelText('从首页隐藏')).toBeNull();
  });
});

describe('RoundList 图卡编辑（导入为参考图）', () => {
  const imageDone: RoundState = {
    kind: 'done',
    jobId: 'job-edit-1',
    submittedAt: new Date().toISOString(),
    imagePaths: ['/data/studio/job-edit-1/v1.png', '/data/studio/job-edit-1/v2.png'],
    config: { prompt: '两张图', model: 'gpt-image-2', kind: 'image', referenceImages: [] },
  };

  it('传了 onEditAsReference 时每张图渲染编辑按钮，点击回传该图 path', () => {
    const onEditAsReference = vi.fn();
    render(<RoundList rounds={[imageDone]} onEditAsReference={onEditAsReference} />);
    const buttons = screen.getAllByRole('button', { name: /^生成结果 \d+ 用作参考$/ });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1]);
    expect(onEditAsReference).toHaveBeenCalledWith('/data/studio/job-edit-1/v2.png');
  });

  it('不传 onEditAsReference 时不渲染编辑按钮（视频卡也没有）', () => {
    render(<RoundList rounds={[imageDone, videoDone]} onEditAsReference={undefined} />);
    expect(screen.queryByTitle('编辑（导入为参考图）')).toBeNull();
    cleanup();
    render(<RoundList rounds={[videoDone]} onEditAsReference={vi.fn()} />);
    expect(screen.queryByTitle('编辑（导入为参考图）')).toBeNull();
  });
});

describe('RoundList 深链定位锚点', () => {
  const imageDone: RoundState = {
    kind: 'done',
    jobId: 'job-focus-1',
    submittedAt: new Date().toISOString(),
    imagePaths: ['/data/studio/job-focus-1/v1.png'],
    config: { prompt: '定位这轮', model: 'gpt-image-2', kind: 'image', referenceImages: [] },
  };

  it('每轮带 data-round-job 锚点，且不渲染高亮环（高亮会推移布局，已砍）', () => {
    const { container } = render(<RoundList rounds={[imageDone]} />);
    const anchor = container.querySelector('[data-round-job="job-focus-1"]');
    expect(anchor).not.toBeNull();
    expect(anchor!.className ?? '').not.toContain('ring-primary');
  });

  it('对话轮从乐观占位换成服务端正式轮（turn_id 变、client_message_id 不变）时不重挂', () => {
    const mounts = vi.fn();
    function TurnProbe({ turnId }: { turnId: string }) {
      useEffect(() => { mounts(); }, []);
      return <p>{turnId}</p>;
    }
    const agentRound = (turnId: string): AgentRound => ({
      kind: 'agent', submittedAt: new Date().toISOString(), messages: [], jobs: [],
      turn: { turn_id: turnId, client_message_id: 'client-1', status: 'running', attachment_ids: [], asset_ids: [], steps: [] },
    });
    const renderAgent = (round: AgentRound) => <TurnProbe turnId={round.turn.turn_id} />;
    const view = render(<RoundList rounds={[imageDone, agentRound('outgoing-1')]} renderAgent={renderAgent} />);
    view.rerender(<RoundList rounds={[imageDone, agentRound('turn-1')]} renderAgent={renderAgent} />);
    expect(screen.getByText('turn-1')).toBeInTheDocument();
    expect(mounts).toHaveBeenCalledTimes(1);
  });
});

describe('RoundList progress badge', () => {
  function pendingRound(over: Record<string, unknown>): RoundState {
    return {
      kind: 'pending',
      jobId: 'job-p1',
      startedAt: Date.now(),
      config: {
        prompt: 'p',
        model: 'm',
        kind: 'video',
        duration: 5,
        referenceImages: [],
      },
      ...over,
    } as RoundState;
  }

  const lineScale = () => screen.getByTestId('progress-line').style.transform;

  it('视频还没提交上游：角标「准备中…」，细条停在起点', () => {
    render(<RoundList rounds={[pendingRound({ progressPhase: null })]} />);
    expect(screen.getByTestId('progress-badge').textContent).toBe('准备中…');
    expect(lineScale()).toBe('scaleX(0)');
  });

  it('排队位置只显示在图片角标，顶部不显示按耗时推测的文案', () => {
    render(<RoundList rounds={[pendingRound({
      startedAt: Date.now() - 10_000,
      progressPhase: 'queued:3',
      config: { prompt: 'p', model: 'm', kind: 'image', referenceImages: [] },
    })]} />);
    expect(screen.getAllByText('排队第 3 位')).toHaveLength(1);
    expect(screen.getByTestId('progress-badge').textContent).toBe('排队第 3 位');
    expect(screen.queryByText('正在调度…')).not.toBeInTheDocument();
  });

  it('提交上游后显示「生成中…」，下载产物时显示「下载中…」并推到 95%', () => {
    const { unmount } = render(<RoundList rounds={[pendingRound({ progressPhase: 'sent' })]} />);
    expect(screen.getByTestId('progress-badge').textContent).toBe('生成中…');
    unmount();
    render(<RoundList rounds={[pendingRound({ progressPhase: 'downloading' })]} />);
    expect(screen.getByTestId('progress-badge').textContent).toBe('下载中…');
    expect(lineScale()).toBe('scaleX(0.95)');
  });

  it('图片按预期耗时渐近推进：前 60% 线性，之后逼近 90% 不越过', () => {
    const image = { prompt: 'p', model: 'm', kind: 'image', referenceImages: [] };
    const { unmount } = render(<RoundList rounds={[pendingRound({ startedAt: Date.now() - 30_000, config: image })]} />);
    expect(screen.getByTestId('progress-badge').textContent).toBe('生成中…');
    expect(parseFloat(lineScale().slice(7))).toBeCloseTo(0.5, 1);
    unmount();
    render(<RoundList rounds={[pendingRound({ startedAt: Date.now() - 600_000, config: image })]} />);
    const late = parseFloat(lineScale().slice(7));
    expect(late).toBeGreaterThan(0.85);
    expect(late).toBeLessThan(0.9);
  });

  it('生成中显示模型、参数、提交时间，并且耗时每秒动态更新', () => {
    vi.useFakeTimers();
    const startedAt = Date.UTC(2026, 6, 8, 10, 0, 0);
    vi.setSystemTime(startedAt + 21_000);
    const round = pendingRound({
      startedAt,
      config: {
        prompt: '正在生成的图',
        model: 'mj_fast_imagine',
        modelName: 'Midjourney',
        kind: 'image',
        ratio: '3:4',
        n: 4,
        referenceImages: [],
      },
    });

    render(<RoundList rounds={[round]} />);

    expect(specChips('pending-spec-meta')).toEqual(['Midjourney', '3:4', '4 张']);
    expect(screen.getByTestId('pending-run-meta')).toHaveTextContent('21s · 18:00');
    act(() => vi.advanceTimersByTime(1_000));
    expect(screen.getByTestId('pending-run-meta')).toHaveTextContent('22s · 18:00');
  });
});

describe('RoundList done metadata: 耗时 + 生成时间', () => {
  const timedDone: RoundState = {
    kind: 'done',
    jobId: 'job-timed',
    submittedAt: '2026-07-08T10:00:00+00:00',
    completedAt: '2026-07-08T10:00:12+00:00', // +12s；北京时间 = UTC+8 → 18:00
    imagePaths: ['/data/studio/job-timed/v1.png'],
    config: {
      prompt: '一张图',
      model: 'gpt-image-2',
      kind: 'image',
      ratio: '16:9',
      resolution: '2K',
      referenceImages: [],
    },
  };

  it('size 与 ratio 相同时只显示一次比例', () => {
    render(<RoundList rounds={[{
      ...timedDone,
      config: {
        ...timedDone.config,
        modelName: 'Nano Banana Pro 4K',
        size: '3:4',
        ratio: '3:4',
        resolution: undefined,
      },
    }]} />);
    expect(specChips('round-spec-meta')).toEqual(['Nano Banana Pro 4K', '3:4']);
  });

  it('自定义与 AUTO 摘要使用生效尺寸并展示记录中的分辨率', () => {
    const { rerender } = render(<RoundList rounds={[{ ...timedDone, config: {
      ...timedDone.config, sizeMode: 'custom', size: '1360x2048', ratio: '2:3', resolution: '2K',
    } }]} />);
    expect(specChips('round-spec-meta')).toEqual(['GPT Image 2', '1360×2048', '2K']);
    rerender(<RoundList rounds={[{ ...timedDone, config: {
      ...timedDone.config, sizeMode: 'auto', size: 'auto', ratio: '2:3', resolution: '2K',
    } }]} />);
    expect(specChips('round-spec-meta')).toEqual(['GPT Image 2', 'AUTO', '2K']);
  });

  it('显示出图耗时（completed_at − submitted_at）与北京时间生成时间', () => {
    const { container } = render(<RoundList rounds={[timedDone]} />);
    // 日期在分组标题上，运行信息只留耗时与时分
    expect(container.textContent).toContain('2026-07-08');
    expect(container.textContent).toContain('12s · 18:00');
  });

  it('耗时/生成时间与出图参数分行（次行更小更淡，参数行不含耗时）', () => {
    const { getByTestId } = render(<RoundList rounds={[timedDone]} />);
    const runLine = getByTestId('round-run-meta');
    expect(runLine.textContent).toBe('12s · 18:00·未计价');
    expect(runLine.className).toContain('text-xs');
    // 参数行是另一个元素，不含耗时/时间
    const specLine = getByTestId('round-spec-meta');
    expect(specLine.textContent).toContain('GPT Image 2');
    expect(specLine).not.toBe(runLine);
    expect(specLine.textContent).not.toContain('12s');
  });

  it('可计价时在运行信息行最右侧显示费用，最多保留两位小数', () => {
    render(<RoundList rounds={[{
      ...timedDone,
      generationCost: 10.111,
    }]} />);

    const runLine = screen.getByTestId('round-run-meta');
    const cost = screen.getByTestId('round-generation-cost');
    expect(runLine).toHaveClass('flex', 'border-l', 'tabular-nums');
    expect(cost).toHaveTextContent('10.11¥');
    expect(runLine.lastElementChild).toBe(cost);
  });

  it('无法计价时写「未计价」，不留空（2026-11-26 试用反馈：看不到花费）', () => {
    render(<RoundList rounds={[timedDone]} />);
    expect(screen.getByTestId('round-generation-cost')).toHaveTextContent('未计价');
    expect(screen.getByTestId('round-run-meta').lastElementChild).toBe(screen.getByTestId('round-generation-cost'));
  });

  it('旧 job 无 completed_at 时不显示耗时/时间（优雅降级）', () => {
    const { completedAt: _omit, ...legacy } = timedDone;
    const { container } = render(<RoundList rounds={[legacy as RoundState]} />);
    expect(container.textContent).not.toContain('耗时');
  });
});

describe('RoundList 生成中占位按目标比例', () => {
  function pendingWith(config: Record<string, unknown>): RoundState {
    return {
      kind: 'pending',
      jobId: 'job-ph',
      startedAt: Date.now(),
      config: { prompt: 'p', model: 'gpt-image-2', kind: 'image', referenceImages: [], ...config },
    } as RoundState;
  }

  it('比例 9:16 → 占位框 aspect-ratio 9 / 16（不再固定 1:1 方框）', () => {
    const { container } = render(<RoundList rounds={[pendingWith({ ratio: '9:16' })]} />);
    const skel = container.querySelector('[data-skeleton]') as HTMLElement;
    expect(skel.style.aspectRatio).toBe('9 / 16');
  });

  it('自定义占位按像素，AUTO 不使用缓存比例', () => {
    const { container, rerender } = render(<RoundList rounds={[pendingWith({ sizeMode: 'custom', size: '1360x2048', ratio: '1:1' })]} />);
    expect((container.querySelector('[data-skeleton]') as HTMLElement).style.aspectRatio).toBe('1360 / 2048');
    rerender(<RoundList rounds={[pendingWith({ sizeMode: 'auto', size: 'auto', ratio: '9:16' })]} />);
    expect((container.querySelector('[data-skeleton]') as HTMLElement).style.aspectRatio).toBe('1 / 1');
  });

  it('无比例退回尺寸 1024x1536 → 1024 / 1536；都无退回 1 / 1', () => {
    const { container: c1 } = render(<RoundList rounds={[pendingWith({ size: '1024x1536' })]} />);
    expect((c1.querySelector('[data-skeleton]') as HTMLElement).style.aspectRatio).toBe('1024 / 1536');
    const { container: c2 } = render(<RoundList rounds={[pendingWith({})]} />);
    expect((c2.querySelector('[data-skeleton]') as HTMLElement).style.aspectRatio).toBe('1 / 1');
  });
});

describe('RoundList reference assets', () => {
  it('shows the reference stack for video rounds with only video/audio refs', () => {
    const onlyMedia: RoundState = {
      ...videoWithRefs,
      config: { ...videoWithRefs.config, referenceImages: [] },
    };
    render(<RoundList rounds={[onlyMedia]} />);
    expect(screen.getByTestId('reference-stack')).toBeInTheDocument();
  });

  it('renders serialized mention tokens in the prompt as chips with labels', () => {
    const { container } = render(<RoundList rounds={[videoWithRefs]} />);
    expect(container.querySelector('[data-mention="视频1"]')).not.toBeNull();
    expect(container.querySelector('[data-mention="图1"]')).not.toBeNull();
    expect(container.querySelector('[data-mention="音频1"]')).not.toBeNull();
    expect(container.textContent).toContain('视频1');
  });

  it('renders skill prompt @图片N aliases with the same omni reference chip', () => {
    const round: RoundState = {
      ...videoWithRefs,
      config: {
        ...videoWithRefs.config,
        prompt: '曹操@图片1 推出一张牌',
      },
    };
    const { container } = render(<RoundList rounds={[round]} />);
    const chip = container.querySelector('[data-mention="图1"]');
    expect(chip).not.toBeNull();
    expect(chip?.querySelector('img')?.getAttribute('src')).toContain('job_id=job-vid-2');
    expect(container.textContent).not.toContain('@图片1');
  });

  it('keeps tokens without a matching reference as plain text (no chip)', () => {
    const noRefs: RoundState = {
      ...videoWithRefs,
      config: { ...videoWithRefs.config, prompt: '视频1 里有 2 只猫', referenceVideos: [] },
    };
    const { container } = render(<RoundList rounds={[noRefs]} />);
    expect(container.querySelector('[data-mention]')).toBeNull();
    expect(container.textContent).toContain('视频1 里有 2 只猫');
  });

  it('shows a hover preview above a mention chip and hides it on leave', () => {
    const { container } = render(<RoundList rounds={[videoWithRefs]} />);
    const chip = container.querySelector('[data-mention="视频1"]')!;
    fireEvent.mouseEnter(chip);
    const preview = document.body.querySelector('[data-testid="round-mention-preview"]');
    expect(preview).not.toBeNull();
    expect(preview!.querySelector('video')).not.toBeNull();
    fireEvent.mouseLeave(chip);
    expect(document.body.querySelector('[data-testid="round-mention-preview"]')).toBeNull();
  });

  it('MJ 历史把四类参考图并入缩略图堆叠，并从文字参数中移除参考 URL', () => {
    const round: RoundState = {
      kind: 'done',
      jobId: 'job-mj-refs',
      submittedAt: new Date().toISOString(),
      imagePaths: ['/data/studio/job-mj-refs/v1.png'],
      config: {
        prompt: '东方庭院',
        model: 'mj_fast_imagine',
        kind: 'image',
        referenceImages: ['/other-game/characters/hero.png'],
        mjRefPaths: {
          sref: ['/runtime/uploads/style-a.png', 'https://cdn.example/style-b.png'],
          cref: ['/runtime/uploads/character.png'],
        },
        mjFlags: '--v 6 --sref https://oss.example/style-a.png https://oss.example/style-b.png --sw 300 --cref https://oss.example/character.png --cw 60 --chaos 10',
      },
    };

    const onReuseReferences = vi.fn();
    render(<RoundList rounds={[round]} onReuseReferences={onReuseReferences} />);
    const stack = screen.getByTestId('reference-stack');
    // 最多叠 3 张，第 4 张记在 +1 上。
    expect(stack.children).toHaveLength(3);
    expect(screen.getByTestId('reference-stack-more')).toHaveTextContent('+1');
    expect(stack.querySelector('img')?.getAttribute('src')).toContain('job_id=job-mj-refs');
    expect(stack.querySelector('img')?.getAttribute('src')).toContain('/api/raw');
    fireEvent.click(screen.getByRole('button', { name: '复用这组参考素材' }));
    expect(onReuseReferences).toHaveBeenCalledWith(round.config, 'job-mj-refs');
    expect(screen.getByTestId('round-mj-flags')).toHaveTextContent('--v 6 --chaos 10');
    expect(screen.getByTestId('round-mj-flags')).not.toHaveTextContent('oss.example');
    expect(screen.getByTestId('round-mj-flags')).not.toHaveTextContent('--sref');
  });

  it('MJ 历史在实际 flag 未含 seed 时补上后端取回的生成 seed', () => {
    const round: RoundState = {
      kind: 'done',
      jobId: 'job-mj-seed',
      submittedAt: '2026-07-08T10:00:00+00:00',
      completedAt: '2026-07-08T10:01:00+00:00',
      imagePaths: ['/data/studio/job-mj-seed/v1.png'],
      config: {
        prompt: '有 seed 的图',
        model: 'mj_fast_imagine',
        modelName: 'Midjourney',
        kind: 'image',
        referenceImages: [],
        mjParams: { ...MJ_DEFAULTS, seed: '636646138' },
        mjFlags: '--niji 7 --ar 3:4 --stylize 100 --chaos 0 --weird 0',
      },
    };

    render(<RoundList rounds={[round]} />);

    expect(screen.getByTestId('round-mj-flags')).toHaveTextContent('--seed 636646138');
  });

  it('MJ 历史保留编号式 sref，不把它当作图片 URL 隐藏', () => {
    const round: RoundState = {
      kind: 'done',
      jobId: 'job-mj-sref-code',
      submittedAt: '2026-08-28T10:00:00+08:00',
      imagePaths: ['/data/studio/job-mj-sref-code/v1.png'],
      config: {
        prompt: '编号风格',
        model: 'mj_fast_imagine',
        kind: 'image',
        referenceImages: [],
        mjParams: { ...MJ_DEFAULTS, srefCode: '1967932137', sw: 250 },
        mjFlags: '--v 8.2 --sref 1967932137 --sw 250',
      },
    };

    render(<RoundList rounds={[round]} />);

    expect(screen.getByTestId('round-mj-flags')).toHaveTextContent('--sref 1967932137');
    expect(screen.getByTestId('round-mj-flags')).toHaveTextContent('--sw 250');
  });

  it('MJ 提交中也展示结构化 profile，不等待 caller 回写 flags', () => {
    const round: RoundState = {
      kind: 'pending',
      jobId: 'job-mj-profile',
      startedAt: Date.now(),
      config: {
        prompt: '建筑',
        model: 'mj_fast_imagine',
        kind: 'image',
        referenceImages: [],
        mjParams: { ...MJ_DEFAULTS, profile: 'e6wl24r' },
      },
    };

    render(<RoundList rounds={[round]} />);

    expect(screen.getByTestId('pending-spec-meta')).toHaveTextContent('--profile e6wl24r');
  });
});

describe('RoundList 分享到团队库', () => {
  const imageBatch: RoundState = {
    kind: 'done',
    mode: 'image',
    jobId: 'job-share-image',
    shareable: true,
    submittedAt: '2026-09-23T10:00:00Z',
    imagePaths: ['/data/studio/job-share-image/v1.png', '/data/studio/job-share-image/v2.png'],
    config: { prompt: '立绘', model: 'gpt-image-2', kind: 'image', referenceImages: [] },
  };

  it('每张图片结果都有分享按钮，回传 imagePaths 下标', () => {
    const onShareResult = vi.fn();
    render(<RoundList rounds={[imageBatch]} onShareResult={onShareResult} />);

    fireEvent.keyDown(screen.getByRole('button', { name: '生成结果 2 的更多操作' }), { key: 'Enter' });
    fireEvent.click(screen.getByLabelText('分享生成结果 2'));
    expect(onShareResult).toHaveBeenCalledWith(
      'job-share-image',
      1,
      '/data/studio/job-share-image/v2.png',
      imageBatch.config,
    );
  });

  it('视频结果也能分享', () => {
    const onShareResult = vi.fn();
    render(<RoundList rounds={[{ ...videoDone, shareable: true } as RoundState]} onShareResult={onShareResult} />);

    fireEvent.keyDown(screen.getByRole('button', { name: '生成结果 1 的更多操作' }), { key: 'Enter' });
    fireEvent.click(screen.getByLabelText('分享生成结果 1'));
    expect(onShareResult).toHaveBeenCalledWith('job-vid-1', 0, '/data/studio/job-vid-1/v1.mp4', videoDone.config);
  });

  it('点分享不打开大图', () => {
    render(<RoundList rounds={[imageBatch]} onShareResult={vi.fn()} />);
    fireEvent.keyDown(screen.getByRole('button', { name: '生成结果 1 的更多操作' }), { key: 'Enter' });
    fireEvent.click(screen.getByLabelText('分享生成结果 1'));
    expect(screen.queryByAltText('大图')).not.toBeInTheDocument();
  });

  it('不可分享的记录（非 studio namespace，含归档来的角色出图）与未传回调时不显示分享', () => {
    const { unmount } = render(
      <RoundList rounds={[{ ...imageBatch, shareable: false }, videoDone]} onShareResult={vi.fn()} />,
    );
    expect(screen.queryByLabelText(/分享生成结果/)).not.toBeInTheDocument();
    unmount();
    render(<RoundList rounds={[imageBatch]} />);
    expect(screen.queryByLabelText(/分享生成结果/)).not.toBeInTheDocument();
  });
});

describe('RoundList 保存为创作资产', () => {
  const imageBatch: RoundState = {
    kind: 'done',
    mode: 'image',
    jobId: 'job-save-image',
    shareable: true,
    submittedAt: '2026-09-24T10:00:00Z',
    imagePaths: ['/data/studio/job-save-image/v1.png', '/data/studio/job-save-image/v2.png'],
    config: { prompt: '立绘', model: 'gpt-image-2', kind: 'image', referenceImages: [] },
  };

  it('图片结果回传 imagePaths 下标、媒体类型与是否 Studio 自家出图', () => {
    const onSaveResultAsset = vi.fn();
    render(<RoundList rounds={[imageBatch]} onSaveResultAsset={onSaveResultAsset} />);

    fireEvent.keyDown(screen.getByRole('button', { name: '生成结果 2 的更多操作' }), { key: 'Enter' });
    fireEvent.click(screen.getByLabelText('保存生成结果 2 到资产'));
    expect(onSaveResultAsset).toHaveBeenCalledWith({
      jobId: 'job-save-image',
      index: 1,
      path: '/data/studio/job-save-image/v2.png',
      mediaKind: 'image',
      generated: true,
      config: imageBatch.config,
    });
    expect(screen.queryByAltText('大图')).not.toBeInTheDocument();
  });

  it('视频结果也有保存按钮', () => {
    const onSaveResultAsset = vi.fn();
    render(<RoundList rounds={[{ ...videoDone, shareable: true } as RoundState]} onSaveResultAsset={onSaveResultAsset} />);

    fireEvent.keyDown(screen.getByRole('button', { name: '生成结果 1 的更多操作' }), { key: 'Enter' });
    fireEvent.click(screen.getByLabelText('保存生成结果 1 到资产'));
    expect(onSaveResultAsset).toHaveBeenCalledWith({
      jobId: 'job-vid-1',
      index: 0,
      path: '/data/studio/job-vid-1/v1.mp4',
      mediaKind: 'video',
      generated: true,
      config: videoDone.config,
    });
  });

  it('非 studio namespace 的记录照样能存，但不算 Studio 生成结果', () => {
    const onSaveResultAsset = vi.fn();
    render(<RoundList rounds={[{ ...imageBatch, shareable: false }]} onSaveResultAsset={onSaveResultAsset} />);

    fireEvent.keyDown(screen.getByRole('button', { name: '生成结果 1 的更多操作' }), { key: 'Enter' });
    fireEvent.click(screen.getByLabelText('保存生成结果 1 到资产'));
    expect(onSaveResultAsset).toHaveBeenCalledWith(expect.objectContaining({ generated: false }));
  });

  it('没传回调时不显示保存按钮', () => {
    render(<RoundList rounds={[imageBatch, { ...videoDone, shareable: true } as RoundState]} />);
    expect(screen.queryByLabelText(/为资产$/)).not.toBeInTheDocument();
  });
});

describe('history parameter buttons', () => {
  it('shows all recorded image fields and invokes only the clicked field', async () => {
    const apply = vi.fn();
    const reuseParameter = vi.fn((_config, parameter) => parameter === 'quality' ? apply : '当前模型不支持');
    render(<RoundList rounds={[{ kind: 'done', jobId: 'tags', submittedAt: new Date().toISOString(), imagePaths: [],
      config: { prompt: 'p', model: 'gpt-image-2', modelName: 'OpenAI: GPT Image 2', ratio: '16:9',
        resolution: '2K', quality: 'high', n: 1, referenceImages: [] } }]} reuseParameter={reuseParameter} />);
    expect(specChips('round-spec-meta')).toEqual(['GPT Image 2', '16:9', '2K', '高', '1 张']);
    const quality = screen.getByRole('button', { name: '高' });
    fireEvent.click(quality);
    expect(apply).toHaveBeenCalledOnce();
    const ratio = screen.getByRole('button', { name: '16:9' });
    expect(ratio).toHaveAttribute('aria-disabled', 'true');
    expect(await hoverHint(ratio)).toHaveTextContent('当前模型不支持');
    fireEvent.click(ratio);
    expect(apply).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: 'GPT Image 2' }).querySelector('svg')).toHaveAttribute('width', '14');
  });
  it('shows video fields in order including explicitly disabled audio', () => {
    render(<RoundList rounds={[{ ...videoDone, config: { ...videoDone.config,
      ratio: '16:9', videoResolution: '720p', duration: 10, videoQuality: 'pro', n: 1, generateAudio: false } }]} />);
    expect(specChips('round-spec-meta').slice(1)).toEqual(['16:9', '720p', '10s', '专家', '1 张', '无音频']);
  });
  it('does not invent a ratio for a record without sizing fields', () => {
    render(<RoundList rounds={[{ ...videoDone, config: { ...videoDone.config, kind: 'image', sizeMode: 'ratio' } }]} />);
    expect(specChips('round-spec-meta')).toHaveLength(1);
  });
});

it('shows a saved subject name in the record even after the subject has gone', () => {
  const prompt = '@[subject:sbj_' + 'a'.repeat(32) + ':%E9%98%BF%E6%A9%99] 站在海边';
  render(<RoundList rounds={[{ kind: 'done', shareable: true, jobId: 'job-name', submittedAt: new Date().toISOString(),
    imagePaths: ['studio/v1.png'], config: { prompt, model: 'gpt-image-2', kind: 'image', referenceImages: [] } }]} />);
  expect(screen.getByTestId('round-prompt-container')).toHaveTextContent('@阿橙 站在海边');
  expect(screen.getByTestId('round-prompt-container')).not.toHaveTextContent('@[subject:');
});

describe('RoundList audio', () => {
  it('按 output_roles 渲染音频、成品视频、字幕与原文字幕，并支持查看字幕全文', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('1\n00:00:00,000 --> 00:00:02,000\nHello world\n', { status: 200 })));
    const audioRound: RoundState = {
      kind: 'done',
      mode: 'audio',
      jobId: 'job-aud-1',
      submittedAt: new Date().toISOString(),
      shareable: true,
      imagePaths: [
        '/data/studio/job-aud-1/track1.mp3',
        '/data/studio/job-aud-1/dub.mp4',
        '/data/studio/job-aud-1/sub.srt',
        '/data/studio/job-aud-1/sub_src.srt',
      ],
      config: {
        prompt: '',
        kind: 'audio',
        model: 'doubao-seed-audio-1-5',
        referenceImages: [],
        audioParams: { audio_task: 'dub', dub_language: 'en', response_format: 'mp3' },
        outputRoles: ['audio', 'video', 'subtitle', 'subtitle_source'],
        audioTracks: [{ description: '英语人声' }],
      },
    };
    const { container } = render(
      <RoundList
        rounds={[audioRound]}
        canvasTargets={[{ projectId: 'c1', name: '画布 A' }]}
        onAddToCanvas={vi.fn()}
      />,
    );

    expect(screen.getByTestId('studio-result-audio-1')).toHaveTextContent('英语人声');
    expect(container.querySelector('audio')).not.toBeNull();
    expect(screen.getByTestId('studio-result-video-2')).toBeInTheDocument();
    expect(container.querySelector('video')).not.toBeNull();
    expect(screen.getByTestId('studio-result-subtitle-3')).toHaveTextContent('字幕');
    expect(screen.getByTestId('studio-result-subtitle-4')).toHaveTextContent('原文字幕');

    const subtitleCard = screen.getByTestId('studio-result-subtitle-3');
    fireEvent.click(subtitleCard.querySelector('button')!);
    expect(await screen.findByText(/Hello world/)).toBeInTheDocument();
  });

  it('没有 output_roles 的旧音频任务全部按音频显示', () => {
    const legacyAudio: RoundState = {
      kind: 'done',
      mode: 'audio',
      jobId: 'job-aud-legacy',
      submittedAt: new Date().toISOString(),
      imagePaths: ['/data/studio/job-aud-legacy/v1.mp3', '/data/studio/job-aud-legacy/v2.mp3'],
      config: {
        prompt: '分轨',
        kind: 'audio',
        model: 'doubao-seed-audio-1-5',
        referenceImages: [],
      },
    };
    const { container } = render(<RoundList rounds={[legacyAudio]} />);
    expect(container.querySelectorAll('audio')).toHaveLength(2);
    expect(screen.getByTestId('studio-result-audio-1')).toBeInTheDocument();
    expect(screen.getByTestId('studio-result-audio-2')).toBeInTheDocument();
  });

  it('进度预期耗时：音频 60s，翻配 600s', () => {
    expect(expectedDurationMs('audio')).toBe(60_000);
    expect(expectedDurationMs('audio', undefined, 'separate')).toBe(60_000);
    expect(expectedDurationMs('audio', undefined, 'dub')).toBe(600_000);
  });

  it('纯图片轮次不建立视口 IntersectionObserver，避免滚动时频繁重渲染', () => {
    const observed: Element[] = [];
    class SpyIntersectionObserver implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = '600px 0px';
      readonly thresholds = [0];
      disconnect() {}
      observe(target: Element) { observed.push(target); }
      takeRecords() { return []; }
      unobserve() {}
    }
    vi.stubGlobal('IntersectionObserver', SpyIntersectionObserver);
    const imageRound: RoundState = {
      kind: 'done',
      jobId: 'job-img-only',
      submittedAt: new Date().toISOString(),
      imagePaths: ['/data/studio/job-img-only/v1.png'],
      config: { prompt: '红苹果', model: 'gpt-image-2', kind: 'image', referenceImages: [] },
    };
    render(<RoundList rounds={[imageRound]} />);
    expect(observed).toHaveLength(0);
    expect(screen.getByTestId('studio-round-list')).toHaveClass('mb-auto');
  });

  it('嵌入 Agent 回合的生成中卡片展示模型参数元信息且不提前显示重新编辑或再次生成', () => {
    const pending: RoundState = {
      kind: 'pending',
      jobId: 'job-agent-pending',
      startedAt: Date.now() - 5_000,
      config: {
        prompt: '一只渴望自由的鸟',
        model: 'models/gemini-nano-banana-3',
        provider: 'custom',
        ratio: '4:3',
        resolution: '2K',
        background: 'transparent',
        thinking_level: 'high',
        kind: 'image',
        referenceImages: [],
      },
    };
    render(<RoundList embedded rounds={[pending]} onCancel={vi.fn()} onReEdit={vi.fn()} onRegenerate={vi.fn()} />);
    const meta = screen.getByTestId('embedded-spec-meta');
    expect(meta).toHaveTextContent('Nano Banana 3');
    expect(meta).toHaveTextContent('4:3');
    expect(meta).toHaveTextContent('2K');
    expect(meta).toHaveTextContent('透明背景');
    expect(screen.getByTestId('studio-cancel-round')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '重新编辑' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '再次生成' })).not.toBeInTheDocument();
  });
});
