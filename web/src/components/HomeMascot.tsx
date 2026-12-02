import { useEffect, useRef, useState, type RefObject } from 'react';
import { animate, motion, useMotionTemplate, useMotionValue, useSpring, useTransform } from 'motion/react';
import { MOTION_DURATION, MOTION_EASE, MOTION_SPRING, prefersReducedMotion } from '@/lib/motion';
import { PROMPT_SUBMITTED_EVENT } from '@/lib/promptEvents';

/**
 * 首页标题前的小球：白色球体 + 两只眼睛，像在转头看光标，点它会压扁回弹并笑成 ∩ ∩。
 * 眼睛与表情的比例、眨眼节奏参考 zongzhu-bot 的 eye_model.h / eye_display.h（MIT，Grok Bot 圆屏眼睛）。
 *
 * - 转头：脸是一张贴在球面上的平面，绕球心转（CSS 3D：rotateY/rotateX 后 translateZ 一个半径）。
 *   光标方向决定朝向，离得越远转得越多，320px 外横向转到 42°、纵向 36°——眼睛贴到球边但不出界，靠边时被透视压扁，看着像头转过去了。
 *   用 snappy 弹簧（空间移动的统一曲线），光标离开窗口回正。
 * - 眨眼：上下裁切收成一条线（不用 scaleY，见 blinkClip），合上 70ms、停 30ms、睁开 140ms；五次里有一次连眨两下；每 2.6–6s 一次。点页面别处也眨一下。
 * - 闲着（没有光标：触屏、光标离开窗口）时每 1.2–3.5s 随机瞟一眼，三次里一次回正。
 * - 点球：整球压扁回弹，眼睛换成粗圆头的 ∩（线宽为弧直径的 22%，弧宽 1.37 个眼宽，各向外歪 6°）0.9s，笑时不眨眼。
 * - 打字（watchRef 范围内的输入框）：转头看文字光标，换成「倾听」脸——眼睛略宽、微微上抬、向内歪 4°，
 *   两只眼睛的高度交替轻轻起伏（照 zongzhu-bot 的 Listening）；每个按键不单独做动作。停手 1.5s 回到跟光标。
 *   输入框真正发出提交（PROMPT_SUBMITTED_EVENT）时结束倾听、笑一下（同点球）。
 * - 尺寸按 em：跟标题字号走（球 1.15em）。
 * - 减弱动态效果：朝向直接到位不走弹簧，不眨眼、不瞟、不压扁、倾听不起伏，只换表情。纯装饰：aria-hidden，不进 Tab 顺序。
 */

/** 光标离球多远时转到最大角 */
const REACH_PX = 320;
/** 最大转角（度）：横向、纵向 */
const MAX_TURN = { yaw: 42, pitch: 36 };
const BLINK = { closeMs: 70, holdMs: 30, openMs: 140, gapMs: [2600, 6000] as const, doubleChance: 0.2 };
const GLANCE_MS = [1200, 3500] as const;
const HAPPY_MS = 900;
/** 停手多久后不再「倾听」 */
const LISTEN_IDLE_MS = 1500;
const SPRING = { visualDuration: MOTION_SPRING.snappy.visualDuration, bounce: MOTION_SPRING.snappy.bounce };

const between = ([min, max]: readonly [number, number]) => min + Math.random() * (max - min);

const isTextInput = (target: EventTarget | null): target is HTMLElement =>
  target instanceof HTMLElement
  && (target.isContentEditable || target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement);

/** 文字光标在屏幕上的位置；取不到（空行、原生输入框）就用输入框靠左的中线。 */
function caretPoint(input: HTMLElement): { x: number; y: number } {
  const selection = window.getSelection();
  if (input.isContentEditable && selection?.rangeCount && input.contains(selection.anchorNode)) {
    const range = selection.getRangeAt(0);
    const rect = range.getClientRects()[0] ?? range.getBoundingClientRect();
    if (rect && (rect.width || rect.height)) return { x: rect.left, y: rect.top + rect.height / 2 };
  }
  const box = input.getBoundingClientRect();
  return { x: box.left + Math.min(box.width / 2, 160), y: box.top + box.height / 2 };
}

export function HomeMascot({ watchRef }: { watchRef?: RefObject<HTMLElement | null> }) {
  const ballRef = useRef<HTMLSpanElement>(null);
  const [happy, setHappy] = useState(false);
  const [listening, setListening] = useState(false);
  /** 倾听时眼睛看的点（文字光标）；有值时盖过鼠标 */
  const listenPointRef = useRef<{ x: number; y: number } | null>(null);
  /** 让外部（打字、提交）触发一次转头重算 */
  const regazeRef = useRef<() => void>(() => {});
  const pokeRef = useRef<() => void>(() => {});
  const happyRef = useRef(false);
  happyRef.current = happy;
  const [reduced] = useState(prefersReducedMotion);
  const [hover] = useState(() => window.matchMedia?.('(hover: hover) and (pointer: fine)').matches ?? false);

  const yawTarget = useMotionValue(0);
  const pitchTarget = useMotionValue(0);
  const yaw = useSpring(yawTarget, SPRING);
  const pitch = useSpring(pitchTarget, SPRING);
  const face = useMotionTemplate`rotateY(${yaw}deg) rotateX(${pitch}deg) translateZ(0.575em)`;
  const blink = useMotionValue(1);
  // 眨眼用裁切收窄，不用 scaleY：元素盒子不变、每帧整块重绘。Windows（Chromium + D3D）上 scaleY
  // 落在亚像素位置的眼睛会留下一列没擦掉的旧像素，合眼时左眼边上剩一竖条。
  const blinkClip = useTransform(blink, open => `inset(${((1 - open) * 50).toFixed(2)}% 0 round 9999px)`);
  const squashX = useMotionValue(1);
  const squashY = useMotionValue(1);

  // 转头：跟光标；没有光标时随机瞟
  useEffect(() => {
    let frame = 0;
    let glanceTimer = 0;
    let pointer: { x: number; y: number } | null = null;
    const turn = (ux: number, uy: number, amount: number) => {
      const y = ux * amount * MAX_TURN.yaw;
      const p = -uy * amount * MAX_TURN.pitch;
      if (reduced) {
        yaw.jump(y);
        pitch.jump(p);
      }
      yawTarget.set(y);
      pitchTarget.set(p);
    };
    const glance = () => {
      window.clearTimeout(glanceTimer);
      if (reduced || pointer || listenPointRef.current) return;
      glanceTimer = window.setTimeout(() => {
        if (pointer || listenPointRef.current) return;
        if (Math.random() < 1 / 3) turn(0, 0, 0);
        else turn((Math.random() - 0.5) * 1.4, (Math.random() - 0.5) * 0.8, 0.6);
        glance();
      }, between(GLANCE_MS));
    };
    const update = () => {
      frame = 0;
      const ball = ballRef.current;
      if (!ball) return;
      const look = listenPointRef.current ?? pointer;
      if (!look) {
        turn(0, 0, 0);
        glance();
        return;
      }
      const rect = ball.getBoundingClientRect();
      const dx = look.x - (rect.left + rect.width / 2);
      const dy = look.y - (rect.top + rect.height / 2);
      const dist = Math.hypot(dx, dy);
      if (dist < 1) turn(0, 0, 0);
      else turn(dx / dist, dy / dist, Math.min(1, dist / REACH_PX));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    regazeRef.current = () => {
      window.clearTimeout(glanceTimer);
      schedule();
    };
    const onMove = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      pointer = { x: event.clientX, y: event.clientY };
      window.clearTimeout(glanceTimer);
      schedule();
    };
    const onLeave = () => {
      pointer = null;
      schedule();
    };
    if (hover) {
      window.addEventListener('pointermove', onMove, { passive: true });
      window.addEventListener('scroll', schedule, { passive: true, capture: true });
      document.documentElement.addEventListener('pointerleave', onLeave);
    }
    glance();
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(glanceTimer);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('scroll', schedule, true);
      document.documentElement.removeEventListener('pointerleave', onLeave);
    };
  }, [hover, reduced, yawTarget, pitchTarget, yaw, pitch]);

  // 眨眼：随机间隔，偶尔连眨；点页面别处也眨一下；笑的时候不眨
  useEffect(() => {
    if (reduced) return undefined;
    let timer = 0;
    const total = BLINK.closeMs + BLINK.holdMs + BLINK.openMs;
    const once = () => {
      if (happyRef.current) return;
      const close = BLINK.closeMs / total;
      const hold = (BLINK.closeMs + BLINK.holdMs) / total;
      animate(blink, [1, 0.06, 0.06, 1], { duration: total / 1000, times: [0, close, hold, 1], ease: 'linear' });
    };
    const loop = () => {
      timer = window.setTimeout(() => {
        once();
        if (Math.random() < BLINK.doubleChance) window.setTimeout(once, total + 90);
        loop();
      }, between(BLINK.gapMs));
    };
    loop();
    const onDown = (event: PointerEvent) => {
      if (ballRef.current?.contains(event.target as Node)) return;
      once();
    };
    window.addEventListener('pointerdown', onDown, { passive: true });
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pointerdown', onDown);
    };
  }, [reduced, blink]);

  // 打字：看文字光标 + 倾听脸；停手回到跟鼠标；提交时笑一下
  useEffect(() => {
    const root = watchRef?.current;
    if (!root) return undefined;
    let timer = 0;
    const stop = () => {
      window.clearTimeout(timer);
      listenPointRef.current = null;
      setListening(false);
      regazeRef.current();
    };
    const onInput = (event: Event) => {
      if (!isTextInput(event.target)) return;
      listenPointRef.current = caretPoint(event.target);
      setListening(true);
      regazeRef.current();
      window.clearTimeout(timer);
      timer = window.setTimeout(stop, LISTEN_IDLE_MS);
    };
    const onSubmitted = () => {
      stop();
      pokeRef.current();
    };
    root.addEventListener('input', onInput);
    root.addEventListener(PROMPT_SUBMITTED_EVENT, onSubmitted);
    return () => {
      window.clearTimeout(timer);
      root.removeEventListener('input', onInput);
      root.removeEventListener(PROMPT_SUBMITTED_EVENT, onSubmitted);
    };
  }, [watchRef]);

  // 点球：压扁回弹 + ∩ ∩
  const happyTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(happyTimer.current), []);
  const poke = () => {
    setHappy(true);
    blink.set(1);
    window.clearTimeout(happyTimer.current);
    happyTimer.current = window.setTimeout(() => setHappy(false), HAPPY_MS);
    if (reduced) return;
    const squash = { duration: MOTION_DURATION.slow * 1.4, ease: MOTION_EASE.out, times: [0, 0.25, 1] };
    animate(squashX, [1, 1.14, 1], squash);
    animate(squashY, [1, 0.84, 1], squash);
  };
  pokeRef.current = poke;

  return (
    <motion.span
      ref={ballRef}
      aria-hidden
      className="home-mascot"
      data-listening={listening ? '' : undefined}
      style={{ scaleX: squashX, scaleY: squashY }}
      onPointerDown={poke}
    >
      <motion.span className="home-mascot-face" style={{ transform: face }}>
        {[0, 1].map(i => (
          <span key={i} className="home-mascot-eye" data-side={i ? 'right' : 'left'} data-happy={happy ? '' : undefined}>
            <motion.span className="home-mascot-eye-open" style={{ clipPath: blinkClip }} />
            <svg className="home-mascot-eye-happy" viewBox="0 0 100 60">
              <path d="M 14 50 A 36 36 0 0 1 86 50" />
            </svg>
          </span>
        ))}
      </motion.span>
    </motion.span>
  );
}
