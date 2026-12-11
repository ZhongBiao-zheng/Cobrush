import { useEffect, useMemo, useState } from 'react';

const TYPING_MS = 64;
const DELETING_MS = 30;
const HOLD_MS = 2200;
const NEXT_PHRASE_MS = 320;

export interface StudioPlaceholderSpec {
  phrases: readonly string[];
  animated: boolean;
}

const AGENT_PHRASES: readonly string[] = [
  '输入想法或上传参考，和 Agent 一起创作',
  '上传一张角色立绘，一键拆成透明图层再进 PS 精修',
  '拖入商品图，生成三套不同光影风格的电商主图',
  '写一段分镜想法，批量出图并串成动态短视频',
  '放两张参考图融合画风，保持主角一致性出多角度设定',
];

const IMAGE_PHRASES: readonly string[] = [
  '描述你想生成的画面，试试主体、材质与光影细节',
  '赛博霓虹雨夜街景，电影广角镜头，水面倒影与体积雾',
  '日系二次元角色三视图，清晰线稿、配色表与纯白背景',
  '极简工业风陶瓷咖啡杯，柔和棚拍侧逆光与微距质感',
];

const IMAGE_MENTION_PHRASES: readonly string[] = [
  '描述你想生成的画面，输入 @ 引用参考素材',
  '保留 @参考图 的角色造型，换到雪夜街头并加强电影逆光',
  '参考 @参考图 的色彩与笔触，延展成一张宽屏宣传海报',
];

const VIDEO_PHRASES: readonly string[] = [
  '描述画面主体、运镜与氛围，让静态画面动起来',
  '镜头缓慢推近林间木屋，晨雾穿过松林，温暖逆光',
  '角色转身挥手并微笑，发丝与衣角随微风自然飘动',
  '一镜到底航拍海崖公路，日落金光洒在翻涌海面',
];

const VIDEO_MENTION_PHRASES: readonly string[] = [
  '描述画面主体、运镜与氛围，输入 @ 引用参考素材',
  '让 @参考图 中的角色缓缓转头看向镜头，背景光线流动',
  '以 @参考图 为开场，镜头环绕拉远展现完整场景纵深',
];

const AUDIO_MUSIC_PHRASES: readonly string[] = [
  '描述风格、情绪、节奏与配器，生成原创配乐',
  '温暖轻快的 Lo-Fi 钢琴与轻爵士鼓点，适合工作专注',
  '史诗交响弦乐与低沉战鼓，渐强推向高潮的游戏开场曲',
];

const AUDIO_SEPARATE_PHRASES: readonly string[] = [
  '描述怎么分轨，例如人声一轨、背景音乐一轨',
  '提取干净的人声清唱，同时保留鼓点与贝斯伴奏',
];

const AUDIO_MIXED_PHRASES: readonly string[] = [
  '写清台词、说话人、音效与配乐，一次合成完整音轨',
  '雨声渐起，轻声旁白配舒缓大提琴，营造电影开场感',
];

const AUDIO_SPEECH_PHRASES: readonly string[] = [
  '输入需要朗读的台词或旁白，挑选音色一键配音',
  '欢迎来到 Cobrush，今天想把哪一个灵感变成作品？',
];

export function resolveStudioPlaceholder(input: {
  isAgent: boolean;
  noWorkflowPrompt: boolean;
  isAudio: boolean;
  isAudioDubbing: boolean;
  audioFamily?: string | null;
  audioTask?: string | null;
  audioSupportsSeparate?: boolean;
  isVideo: boolean;
  hasMentionableRefs: boolean;
}): StudioPlaceholderSpec {
  if (input.isAgent) return { phrases: AGENT_PHRASES, animated: true };
  if (input.noWorkflowPrompt) return { phrases: ['此工作流无需提示词'], animated: false };
  if (input.isAudio) {
    if (input.audioFamily === 'music') return { phrases: AUDIO_MUSIC_PHRASES, animated: true };
    if (input.isAudioDubbing) return { phrases: ['翻配不需要提示词'], animated: false };
    if (input.audioTask === 'separate') return { phrases: AUDIO_SEPARATE_PHRASES, animated: true };
    if (input.audioSupportsSeparate) return { phrases: AUDIO_MIXED_PHRASES, animated: true };
    return { phrases: AUDIO_SPEECH_PHRASES, animated: true };
  }
  if (input.isVideo) {
    return { phrases: input.hasMentionableRefs ? VIDEO_MENTION_PHRASES : VIDEO_PHRASES, animated: true };
  }
  return { phrases: input.hasMentionableRefs ? IMAGE_MENTION_PHRASES : IMAGE_PHRASES, animated: true };
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

type Phase = 'typing' | 'holding' | 'deleting' | 'next';

interface TypewriterState {
  phraseIndex: number;
  charCount: number;
  phase: Phase;
}

/**
 * 逐字打字机占位文案：从左到右逐字打出 → 停留 → 从右到左逐字删回 → 切换下一句。
 * 尊重系统 `prefers-reduced-motion: reduce` 并在页面隐藏时暂停定时器。
 */
export function TypewriterPlaceholder({
  phrases,
  animated = true,
  className,
}: {
  phrases: readonly string[];
  animated?: boolean;
  className?: string;
}) {
  const phraseKey = phrases.join('\u0000');
  const charLists = useMemo(() => phrases.map(text => Array.from(text)), [phraseKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const [reducedMotion, setReducedMotion] = useState(prefersReducedMotion);
  const [hidden, setHidden] = useState(() => typeof document !== 'undefined' && document.hidden);
  const [state, setState] = useState<TypewriterState>({ phraseIndex: 0, charCount: 0, phase: 'typing' });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => setReducedMotion(mq.matches);
    sync();
    mq.addEventListener?.('change', sync);
    return () => mq.removeEventListener?.('change', sync);
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const sync = () => setHidden(document.hidden);
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, []);

  // 切换模式 / 词表时立即从第一条第一个字重新打出。
  useEffect(() => {
    setState({ phraseIndex: 0, charCount: 0, phase: 'typing' });
  }, [phraseKey]);

  const shouldAnimate = animated && !reducedMotion && !hidden && charLists.length > 0;

  useEffect(() => {
    if (!shouldAnimate) return;
    const delay = state.phase === 'typing'
      ? TYPING_MS
      : state.phase === 'holding'
        ? HOLD_MS
        : state.phase === 'deleting'
          ? DELETING_MS
          : NEXT_PHRASE_MS;

    const timer = window.setTimeout(() => {
      setState(current => {
        const idx = current.phraseIndex % charLists.length;
        const chars = charLists[idx] ?? [];
        if (current.phase === 'typing') {
          const nextCount = current.charCount + 1;
          if (nextCount >= chars.length) {
            return { phraseIndex: idx, charCount: chars.length, phase: 'holding' };
          }
          return { phraseIndex: idx, charCount: nextCount, phase: 'typing' };
        }
        if (current.phase === 'holding') {
          if (charLists.length <= 1) return current;
          return { phraseIndex: idx, charCount: chars.length, phase: 'deleting' };
        }
        if (current.phase === 'deleting') {
          const nextCount = current.charCount - 1;
          if (nextCount <= 0) {
            return { phraseIndex: idx, charCount: 0, phase: 'next' };
          }
          return { phraseIndex: idx, charCount: nextCount, phase: 'deleting' };
        }
        return { phraseIndex: (idx + 1) % charLists.length, charCount: 0, phase: 'typing' };
      });
    }, delay);

    return () => window.clearTimeout(timer);
  }, [shouldAnimate, state, charLists]);

  const fallback = phrases[0] ?? '';
  const visibleText = !animated || reducedMotion
    ? fallback
    : (charLists[state.phraseIndex % Math.max(1, charLists.length)] ?? []).slice(0, state.charCount).join('');

  return (
    <span aria-hidden data-testid="prompt-placeholder" className={className}>
      {visibleText}
      {animated && !reducedMotion && (
        <span
          aria-hidden
          data-active={state.phase === 'typing' || state.phase === 'deleting' ? 'true' : undefined}
          className="typewriter-caret"
        />
      )}
    </span>
  );
}
