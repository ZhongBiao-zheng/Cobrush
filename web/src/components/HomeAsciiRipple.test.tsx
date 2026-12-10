import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import {
  AMBIENT_LIFE,
  CELL_H,
  CELL_W,
  CLICK_SPEED,
  CLICK_STRENGTH,
  CLICK_WIDTH,
  FEATURED_CREATIVE_MODELS,
  GLYPH_RAMP,
  HomeAsciiRipple,
  IDLE_DELAY_MS,
  MAX_RIPPLES,
  SECOND_GAIN,
  SECOND_LAG,
  SPEED,
  TRAIL_MIN_DIST,
  TRAIL_MIN_DT,
  WIDTH,
  WORD_FRINGE_RAMP,
  WORD_SEPARATOR,
  WORD_THRESHOLD,
  accumulateRipple,
  buildWordTape,
  computeCellAlpha,
  computeTrailStrength,
  evalRipple,
  pruneRipples,
  pushRipple,
  rippleGlyph,
  selectCellGlyph,
  type Ripple,
} from './HomeAsciiRipple';
import { HomeDottedBackground } from './HomeDottedBackground';
import { setTheme } from '@/lib/theme';

vi.mock('@/components/reactbits/DotGrid', () => ({
  default: () => <div data-testid="mock-dot-grid" />,
}));

vi.mock('@/components/HomeDotGhost', () => ({
  HomeDotGhost: () => <div data-testid="mock-dot-ghost" />,
}));

function stubMatchMedia(overrides: Record<string, boolean>) {
  const listeners = new Map<string, Set<(event: MediaQueryListEvent) => void>>();
  const matchMedia = vi.fn((query: string) => ({
    matches: overrides[query] ?? false,
    media: query,
    onchange: null,
    addEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => {
      const set = listeners.get(query) ?? new Set();
      set.add(cb);
      listeners.set(query, set);
    },
    removeEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => {
      listeners.get(query)?.delete(cb);
    },
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
  vi.stubGlobal('matchMedia', matchMedia);
  return {
    setMatch(query: string, matches: boolean) {
      overrides[query] = matches;
      listeners.get(query)?.forEach(cb => cb({ matches, media: query } as MediaQueryListEvent));
    },
  };
}

function createMockCanvasContext() {
  return {
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    fillText: vi.fn(),
    getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([10, 10, 11, 255]) })),
    font: '',
    textBaseline: 'top' as CanvasTextBaseline,
    fillStyle: '',
    globalAlpha: 1,
  };
}

function dispatchPointer(
  type: 'pointermove' | 'pointerdown',
  clientX: number,
  clientY: number,
  pointerType = 'mouse',
) {
  const event = new Event(type);
  Object.defineProperties(event, {
    clientX: { value: clientX },
    clientY: { value: clientY },
    pointerType: { value: pointerType },
  });
  window.dispatchEvent(event);
}

describe('HomeAsciiRipple 数学模型与词带映射', () => {
  it('双峰高斯环函数在主峰与滞后次峰位置精确响应，并在生命周期外归零', () => {
    expect(evalRipple(0, -0.01, 1, 2, SPEED, WIDTH)).toBe(0);
    expect(evalRipple(0, 2.01, 1, 2, SPEED, WIDTH)).toBe(0);

    // 早期 radius <= secondGap 时只有主峰、没有次峰
    const earlyAge = 0.2; // radius = 16.8 < 48
    const earlyRadius = earlyAge * SPEED;
    const expectedEarlyDecay = (1 - earlyAge / 2) ** 2;
    expect(evalRipple(earlyRadius, earlyAge, 1, 2, SPEED, WIDTH)).toBeCloseTo(expectedEarlyDecay, 6);

    // radius > secondGap 时主峰 + 滞后次峰同时存在
    const laterAge = 1.0; // radius = 84 > 48
    const laterRadius = laterAge * SPEED;
    const decay = (1 - laterAge / 2) ** 2;
    const atPrimary = evalRipple(laterRadius, laterAge, 1, 2, SPEED, WIDTH);
    const atSecondary = evalRipple(laterRadius - SECOND_LAG, laterAge, 1, 2, SPEED, WIDTH);
    const primaryTailAtSecondary = Math.exp(-((-SECOND_LAG / WIDTH) ** 2));
    expect(atPrimary).toBeCloseTo(decay * (1 + SECOND_GAIN * Math.exp(-((SECOND_LAG / WIDTH) ** 2))), 6);
    expect(atSecondary).toBeCloseTo(decay * (primaryTailAtSecondary + SECOND_GAIN), 6);

    // hold 衰减曲线为 1 - (age / life)^4，比普通平方衰减更持久
    const holdAtHalf = evalRipple(laterRadius, laterAge, 1, 2, SPEED, WIDTH, true);
    expect(holdAtHalf).toBeGreaterThan(atPrimary);
    expect(holdAtHalf / atPrimary).toBeCloseTo((1 - 0.5 ** 4) / (1 - 0.5) ** 2, 6);
  });

  it('词带模式下低强度边缘只用极简 . · :，达阈值显模型名；空词带回退 7 阶符号阶梯', () => {
    expect(GLYPH_RAMP).toBe(' .·:-=+');
    expect(WORD_FRINGE_RAMP).toBe(' .·:');
    expect(rippleGlyph(-0.5)).toBe(' ');
    expect(rippleGlyph(0.14)).toBe(' ');
    expect(rippleGlyph(0.15)).toBe('.');
    expect(rippleGlyph(0.999)).toBe('+');

    const tape = buildWordTape(['Nano Banana 3', 'Seedance 2.5']);
    expect(tape).toBe(`Nano Banana 3${WORD_SEPARATOR}Seedance 2.5${WORD_SEPARATOR}`);

    // 低于显字阈值时只映射为 ' ' / '.' / '·' / ':'，不出现 -=+
    for (const sample of [0.02, 0.1, 0.2, 0.3]) {
      const ch = selectCellGlyph(sample, 2, 1, tape);
      expect(WORD_FRINGE_RAMP.includes(ch)).toBe(true);
      expect('-=+'.includes(ch)).toBe(false);
    }

    // 达到显字阈值时映射词带字符
    expect(selectCellGlyph(WORD_THRESHOLD, 2, 1, tape)).toBe(tape[(2 + 1 * 17) % tape.length]);
    expect(selectCellGlyph(0.8, 2, 1, '')).toBe(rippleGlyph(0.8));

    // 单字透明度随强度平滑单调递增并封顶于 1
    expect(computeCellAlpha(0.1)).toBeLessThan(computeCellAlpha(0.5));
    expect(computeCellAlpha(1.2)).toBe(1);
  });

  it('默认旗舰热榜全为 ASCII 英文短名，确保等宽网格不破位', () => {
    expect(FEATURED_CREATIVE_MODELS.length).toBeGreaterThanOrEqual(12);
    for (const model of FEATURED_CREATIVE_MODELS) {
      expect(/^[\x20-\x7E]+$/.test(model)).toBe(true);
    }
  });

  it('速度耦合强度单调递增并封顶于 1', () => {
    const slow = computeTrailStrength(TRAIL_MIN_DIST, 340);
    const fast = computeTrailStrength(TRAIL_MIN_DIST * 3, 24);
    expect(slow).toBeGreaterThan(0.45);
    expect(slow).toBeLessThan(0.6);
    expect(fast).toBe(1);
  });

  it('并发上限 48 淘汰最早的非 hold 波纹，保留 hold 波纹', () => {
    const ripples: Ripple[] = [];
    pushRipple(ripples, { x: 1, y: 1, bornAt: 0, strength: 1, life: 5, speed: SPEED, width: WIDTH, hold: true });
    for (let i = 1; i < MAX_RIPPLES; i++) {
      pushRipple(ripples, { x: i + 1, y: 0, bornAt: i * 0.01, strength: 0.5, life: 2, speed: SPEED, width: WIDTH });
    }
    expect(ripples).toHaveLength(MAX_RIPPLES);

    pushRipple(ripples, { x: 999, y: 999, bornAt: 1, strength: 0.8, life: 2, speed: SPEED, width: WIDTH });
    expect(ripples).toHaveLength(MAX_RIPPLES);
    expect(ripples[0].hold).toBe(true);
    expect(ripples[1].x).toBe(3); // 原 index 1（x=2）被淘汰
    expect(ripples[ripples.length - 1].x).toBe(999);
  });

  it('多波纹在包围盒内线性累加形成真实干涉，并跳过包围盒外网格', () => {
    const cols = 60;
    const rows = 35;
    const field = new Float32Array(cols * rows);
    const r1: Ripple = { x: 100, y: 100, bornAt: 0, strength: 0.6, life: 2, speed: SPEED, width: WIDTH };
    const r2: Ripple = { x: 110, y: 100, bornAt: 0, strength: 0.5, life: 2, speed: SPEED, width: WIDTH };

    accumulateRipple(field, cols, rows, r1, 0.4);
    const single = Float32Array.from(field);
    accumulateRipple(field, cols, rows, r2, 0.4);

    // 交叉处严格大于单波纹
    const probeCol = Math.floor(105 / CELL_W);
    const probeRow = Math.floor(136 / CELL_H);
    const idx = probeRow * cols + probeCol;
    expect(single[idx]).toBeGreaterThan(0);
    expect(field[idx]).toBeGreaterThan(single[idx]);

    // 远角在包围盒之外保持为 0
    expect(field[(rows - 1) * cols + (cols - 1)]).toBe(0);
    expect(pruneRipples([r1, r2], 2.5)).toEqual([]);
  });
});

describe('HomeAsciiRipple 与 HomeDottedBackground 交互与生命周期', () => {
  let ctx: ReturnType<typeof createMockCanvasContext>;
  let rafCallbacks: Map<number, FrameRequestCallback>;
  let nextRafId: number;
  let cancelRafSpy: ReturnType<typeof vi.fn>;
  let hiddenValue: boolean;
  let clockMs: number;

  function advance(ms: number) {
    clockMs += ms;
    vi.advanceTimersByTime(ms);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    ctx = createMockCanvasContext();
    rafCallbacks = new Map();
    nextRafId = 1;
    cancelRafSpy = vi.fn((id: number) => {
      rafCallbacks.delete(id);
    });
    hiddenValue = false;
    clockMs = 1000;

    vi.spyOn(performance, 'now').mockImplementation(() => clockMs);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ctx as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 56,
      top: 8,
      right: 656,
      bottom: 408,
      width: 600,
      height: 400,
      x: 56,
      y: 8,
      toJSON: () => {},
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 56,
      top: 8,
      right: 656,
      bottom: 408,
      width: 600,
      height: 400,
      x: 56,
      y: 8,
      toJSON: () => {},
    });

    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    }));
    vi.stubGlobal('cancelAnimationFrame', cancelRafSpy);
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hiddenValue,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.documentElement.classList.remove('light');
  });

  function flushOneFrame() {
    const entries = [...rafCallbacks.entries()];
    rafCallbacks.clear();
    for (const [, cb] of entries) {
      cb(clockMs);
    }
  }

  it('HomeDottedBackground 按主题分流：浅色挂 HomeAsciiRipple，深色维持 DotGrid + HomeDotGhost', () => {
    stubMatchMedia({
      '(hover: hover) and (pointer: fine)': true,
      '(prefers-reduced-motion: reduce)': false,
    });

    act(() => {
      setTheme('dark');
    });
    const { rerender } = render(<HomeDottedBackground />);
    expect(screen.getByTestId('mock-dot-grid')).toBeInTheDocument();
    expect(screen.getByTestId('mock-dot-ghost')).toBeInTheDocument();
    expect(screen.queryByTestId('home-ascii-ripple')).not.toBeInTheDocument();

    act(() => {
      setTheme('light');
    });
    rerender(<HomeDottedBackground />);
    expect(screen.getByTestId('home-ascii-ripple')).toBeInTheDocument();
    expect(screen.queryByTestId('mock-dot-grid')).not.toBeInTheDocument();
    expect(screen.queryByTestId('mock-dot-ghost')).not.toBeInTheDocument();
  });

  it('减弱动态效果或触屏环境下不启动点阵波纹动画', () => {
    stubMatchMedia({
      '(hover: hover) and (pointer: fine)': true,
      '(prefers-reduced-motion: reduce)': true,
    });
    const reducedView = render(<HomeAsciiRipple />);
    expect(screen.queryByTestId('home-ascii-ripple')).not.toBeInTheDocument();
    reducedView.unmount();

    stubMatchMedia({
      '(hover: hover) and (pointer: fine)': false,
      '(prefers-reduced-motion: reduce)': false,
    });
    render(<HomeAsciiRipple />);
    expect(screen.queryByTestId('home-ascii-ripple')).not.toBeInTheDocument();
  });

  it('默认渲染旗舰模型名且不含 -=+ 噪点符号；传空词表时回退纯符号模式', () => {
    stubMatchMedia({
      '(hover: hover) and (pointer: fine)': true,
      '(prefers-reduced-motion: reduce)': false,
    });
    const { unmount } = render(<HomeAsciiRipple />);

    dispatchPointer('pointerdown', 356, 208, 'mouse');
    advance(100);
    flushOneFrame();

    const defaultGlyphs = ctx.fillText.mock.calls.map(call => call[0] as string);
    expect(defaultGlyphs.some(ch => /[A-Za-z]/.test(ch))).toBe(true);
    expect(defaultGlyphs.some(ch => '-=+'.includes(ch))).toBe(false);
    unmount();

    ctx.fillText.mockClear();
    render(<HomeAsciiRipple words={[]} />);
    dispatchPointer('pointerdown', 356, 208, 'mouse');
    advance(100);
    flushOneFrame();

    const symbolGlyphs = ctx.fillText.mock.calls.map(call => call[0] as string);
    expect(symbolGlyphs.some(ch => '-=+'.includes(ch))).toBe(true);
  });

  it('响应鼠标移动（含双条件节流与触屏过滤）和点击扩散波', () => {
    stubMatchMedia({
      '(hover: hover) and (pointer: fine)': true,
      '(prefers-reduced-motion: reduce)': false,
    });
    render(<HomeAsciiRipple />);

    // 触屏与画布外移动均忽略
    dispatchPointer('pointermove', 200, 150, 'touch');
    dispatchPointer('pointermove', 20, 150, 'mouse'); // left=56 左侧越界
    expect(rafCallbacks.size).toBe(0);

    // 画布内鼠标移动发射轨迹波并启动 rAF
    dispatchPointer('pointermove', 256, 208, 'mouse');
    expect(rafCallbacks.size).toBe(1);

    // 推进 120ms 并画一帧：应调用 fillText
    advance(120);
    flushOneFrame();
    expect(ctx.fillText).toHaveBeenCalled();

    // 节流窗口内微移跳过发射；点击扩散波独立发射
    ctx.fillText.mockClear();
    dispatchPointer('pointermove', 260, 210, 'mouse');
    dispatchPointer('pointerdown', 356, 208, 'mouse');
    advance(TRAIL_MIN_DT);
    flushOneFrame();
    expect(ctx.fillText).toHaveBeenCalled();
    expect(CLICK_SPEED).toBe(128);
    expect(CLICK_WIDTH).toBe(38);
    expect(CLICK_STRENGTH).toBe(0.92);
  });

  it('鼠标静止满 1.8s 后在上 65% 留白区冒泡并显出模型字符', () => {
    stubMatchMedia({
      '(hover: hover) and (pointer: fine)': true,
      '(prefers-reduced-motion: reduce)': false,
    });
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    render(<HomeAsciiRipple />);

    // 未满 1.8s 不冒泡
    advance(IDLE_DELAY_MS - 100);
    expect(rafCallbacks.size).toBe(0);

    // 跨过 1.8s 立刻发射一圈轻涟漪
    advance(150);
    expect(rafCallbacks.size).toBe(1);

    advance(150);
    flushOneFrame();
    expect(ctx.fillText).toHaveBeenCalled();
    const drawnGlyphs = ctx.fillText.mock.calls.map(call => call[0] as string);
    expect(drawnGlyphs.some(ch => /[A-Za-z]/.test(ch))).toBe(true);
    // random=0.5 时空闲波心位于 400 * (0.06 + 0.59 * 0.5) = 142px，严格落在上 65% 留白区
    const ys = ctx.fillText.mock.calls.map(call => call[2] as number);
    const avgY = ys.reduce((sum, y) => sum + y, 0) / ys.length;
    expect(avgY).toBeLessThan(400 * 0.65);
    expect(AMBIENT_LIFE).toBe(2.2);
  });

  it('鼠标重新移动立即重置静止计时并抑制冒泡', () => {
    stubMatchMedia({
      '(hover: hover) and (pointer: fine)': true,
      '(prefers-reduced-motion: reduce)': false,
    });
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    render(<HomeAsciiRipple />);

    // 接近 1.8s 时在画布底部（local y=352）移动鼠标，重置静止计时
    advance(IDLE_DELAY_MS - 100);
    expect(rafCallbacks.size).toBe(0);
    dispatchPointer('pointermove', 256, 360, 'mouse');

    // 越过原本 1.8s 触发点：只应出现底部轨迹波，上 65% 留白区不冒出空闲波
    advance(150);
    flushOneFrame();
    expect(ctx.fillText).toHaveBeenCalled();
    const ys = ctx.fillText.mock.calls.map(call => call[2] as number);
    expect(Math.min(...ys)).toBeGreaterThan(220);
  });

  it('paused 与 document.hidden 时真正 cancelAnimationFrame 停帧，恢复后清理过期波纹并平滑恢复', () => {
    stubMatchMedia({
      '(hover: hover) and (pointer: fine)': true,
      '(prefers-reduced-motion: reduce)': false,
    });
    const { rerender } = render(<HomeAsciiRipple paused={false} />);

    dispatchPointer('pointerdown', 300, 200, 'mouse');
    expect(rafCallbacks.size).toBe(1);

    // 打开大图 paused=true → 立即 cancelAnimationFrame
    rerender(<HomeAsciiRipple paused={true} />);
    expect(cancelRafSpy).toHaveBeenCalled();
    expect(rafCallbacks.size).toBe(0);

    // 暂停超过波纹寿命后恢复 → 过期波纹被清理并清空旧画布，不跳帧重播旧波纹
    advance(5000);
    ctx.clearRect.mockClear();
    rerender(<HomeAsciiRipple paused={false} />);
    expect(ctx.clearRect).toHaveBeenCalled();
    expect(rafCallbacks.size).toBe(0);

    // 新触发点击波后再切后台标签页（document.hidden=true）→ 立即 cancelAnimationFrame
    cancelRafSpy.mockClear();
    dispatchPointer('pointerdown', 320, 200, 'mouse');
    expect(rafCallbacks.size).toBe(1);
    hiddenValue = true;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(cancelRafSpy).toHaveBeenCalled();
    expect(rafCallbacks.size).toBe(0);

    // 短暂切回前台（波纹尚未过期）→ 自动平滑恢复 rAF，无 dt 跳变
    advance(100);
    hiddenValue = false;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(rafCallbacks.size).toBe(1);
  });
});
