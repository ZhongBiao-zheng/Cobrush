import { useEffect, useRef, useState } from 'react';
import { animate, motion, useMotionTemplate, useMotionValue, useSpring } from 'motion/react';
import { MOTION_DURATION, MOTION_EASE, MOTION_SPRING, prefersReducedMotion } from '@/lib/motion';

/**
 * 首页标题前的小球：白色球体 + 两只眼睛，像在转头看光标，点它会压扁回弹并笑成 ∩ ∩。
 * 眼睛与表情的比例、眨眼节奏参考 zongzhu-bot 的 eye_model.h / eye_display.h（MIT，Grok Bot 圆屏眼睛）。
 *
 * - 转头：脸是一张贴在球面上的平面，绕球心转（CSS 3D：rotateY/rotateX 后 translateZ 一个半径）。
 *   光标方向决定朝向，离得越远转得越多，320px 外横向转到 42°、纵向 36°——眼睛贴到球边但不出界，靠边时被透视压扁，看着像头转过去了。
 *   用 snappy 弹簧（空间移动的统一曲线），光标离开窗口回正。
 * - 眨眼：合上 70ms、停 30ms、睁开 140ms；五次里有一次连眨两下；每 2.6–6s 一次。点页面别处也眨一下。
 * - 闲着（没有光标：触屏、光标离开窗口）时每 1.2–3.5s 随机瞟一眼，三次里一次回正。
 * - 点球：整球压扁回弹，眼睛换成粗圆头的 ∩（线宽为弧直径的 22%，弧宽 1.37 个眼宽，各向外歪 6°）0.9s，笑时不眨眼。
 * - 尺寸按 em：跟标题字号走（球 1.15em）。
 * - 减弱动态效果：朝向直接到位不走弹簧，不眨眼、不瞟、不压扁，只换表情。纯装饰：aria-hidden，不进 Tab 顺序。
 */

/** 光标离球多远时转到最大角 */
const REACH_PX = 320;
/** 最大转角（度）：横向、纵向 */
const MAX_TURN = { yaw: 42, pitch: 36 };
const BLINK = { closeMs: 70, holdMs: 30, openMs: 140, gapMs: [2600, 6000] as const, doubleChance: 0.2 };
const GLANCE_MS = [1200, 3500] as const;
const HAPPY_MS = 900;
const SPRING = { visualDuration: MOTION_SPRING.snappy.visualDuration, bounce: MOTION_SPRING.snappy.bounce };

const between = ([min, max]: readonly [number, number]) => min + Math.random() * (max - min);

export function HomeMascot() {
  const ballRef = useRef<HTMLSpanElement>(null);
  const [happy, setHappy] = useState(false);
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
      if (reduced || pointer) return;
      glanceTimer = window.setTimeout(() => {
        if (pointer) return;
        if (Math.random() < 1 / 3) turn(0, 0, 0);
        else turn((Math.random() - 0.5) * 1.4, (Math.random() - 0.5) * 0.8, 0.6);
        glance();
      }, between(GLANCE_MS));
    };
    const update = () => {
      frame = 0;
      const ball = ballRef.current;
      if (!ball) return;
      if (!pointer) {
        turn(0, 0, 0);
        glance();
        return;
      }
      const rect = ball.getBoundingClientRect();
      const dx = pointer.x - (rect.left + rect.width / 2);
      const dy = pointer.y - (rect.top + rect.height / 2);
      const dist = Math.hypot(dx, dy);
      if (dist < 1) turn(0, 0, 0);
      else turn(dx / dist, dy / dist, Math.min(1, dist / REACH_PX));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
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

  return (
    <motion.span
      ref={ballRef}
      aria-hidden
      className="home-mascot"
      style={{ scaleX: squashX, scaleY: squashY }}
      onPointerDown={poke}
    >
      <motion.span className="home-mascot-face" style={{ transform: face }}>
        {[0, 1].map(i => (
          <span key={i} className="home-mascot-eye" data-side={i ? 'right' : 'left'} data-happy={happy ? '' : undefined}>
            <motion.span className="home-mascot-eye-open" style={{ scaleY: blink }} />
            <svg className="home-mascot-eye-happy" viewBox="0 0 100 60">
              <path d="M 14 50 A 36 36 0 0 1 86 50" />
            </svg>
          </span>
        ))}
      </motion.span>
    </motion.span>
  );
}
