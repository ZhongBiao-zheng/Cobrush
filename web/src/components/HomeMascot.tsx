import { useEffect, useRef, useState } from 'react';
import { animate, motion, useMotionValue, useSpring } from 'motion/react';
import { MOTION_DURATION, MOTION_EASE, MOTION_SPRING, prefersReducedMotion } from '@/lib/motion';

/**
 * 首页标题前的小球：白色球体 + 两只眼睛，眼睛跟着光标看，点它会压扁回弹并眯眼笑。
 *
 * - 跟随：眼睛朝光标方向偏，离得越远偏得越多（300px 外到顶）；用 snappy 弹簧（空间移动的统一曲线），
 *   光标离开窗口眼睛回正。每次指针移动只读一次球的位置，rAF 合并。
 * - 眨眼：2.5–6s 随机眨一次（160ms 合上再睁开）；在页面别处点一下也会眨一下，像被吓到。
 * - 点球：整球压扁再弹回，眼睛换成 ^ ^ 0.7s。
 * - 尺寸按 em：跟标题字号走（约 1.15 个字高）。
 * - 触屏（没有悬停）眼睛居中不跟随，点球照样有反馈。减弱动态效果：眼睛直接到位不走弹簧、不眨眼、不压扁，只换表情。
 * - 纯装饰：aria-hidden，不进 Tab 顺序。
 */

/** 光标离球多远时眼睛偏到最大 */
const REACH_PX = 300;
/** 眼睛最大偏移（em，相对标题字号；球宽 = BALL_EM） */
const MAX_SHIFT = { x: 0.2, y: 0.15 };
const BALL_EM = 1.15;
const BLINK_GAP_MS: [number, number] = [2500, 6000];
const BLINK_S = 0.16;
const HAPPY_MS = 700;
const SPRING = { visualDuration: MOTION_SPRING.snappy.visualDuration, bounce: MOTION_SPRING.snappy.bounce };

export function HomeMascot() {
  const ballRef = useRef<HTMLSpanElement>(null);
  const [happy, setHappy] = useState(false);
  const [reduced] = useState(prefersReducedMotion);
  const [hover] = useState(() => window.matchMedia?.('(hover: hover) and (pointer: fine)').matches ?? false);

  const targetX = useMotionValue(0);
  const targetY = useMotionValue(0);
  const eyeX = useSpring(targetX, SPRING);
  const eyeY = useSpring(targetY, SPRING);
  const blink = useMotionValue(1);
  const squashX = useMotionValue(1);
  const squashY = useMotionValue(1);

  // 眼睛跟随光标
  useEffect(() => {
    if (!hover) return undefined;
    let frame = 0;
    let pointer: { x: number; y: number } | null = null;
    const set = (x: number, y: number) => {
      if (reduced) {
        eyeX.jump(x);
        eyeY.jump(y);
      }
      targetX.set(x);
      targetY.set(y);
    };
    const update = () => {
      frame = 0;
      const ball = ballRef.current;
      if (!ball) return;
      if (!pointer) {
        set(0, 0);
        return;
      }
      const rect = ball.getBoundingClientRect();
      const dx = pointer.x - (rect.left + rect.width / 2);
      const dy = pointer.y - (rect.top + rect.height / 2);
      const dist = Math.hypot(dx, dy);
      if (dist < 1) {
        set(0, 0);
        return;
      }
      const reach = Math.min(1, dist / REACH_PX);
      const em = rect.width / BALL_EM;
      set((dx / dist) * reach * MAX_SHIFT.x * em, (dy / dist) * reach * MAX_SHIFT.y * em);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    const onMove = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      pointer = { x: event.clientX, y: event.clientY };
      schedule();
    };
    const onLeave = () => {
      pointer = null;
      schedule();
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('scroll', schedule, { passive: true, capture: true });
    document.documentElement.addEventListener('pointerleave', onLeave);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('scroll', schedule, true);
      document.documentElement.removeEventListener('pointerleave', onLeave);
    };
  }, [hover, reduced, targetX, targetY, eyeX, eyeY]);

  // 随机眨眼；点页面别处也眨一下
  useEffect(() => {
    if (reduced) return undefined;
    let timer = 0;
    const doBlink = () => {
      animate(blink, [1, 0.08, 1], { duration: BLINK_S, ease: MOTION_EASE.subtle });
    };
    const loop = () => {
      const [min, max] = BLINK_GAP_MS;
      timer = window.setTimeout(() => {
        doBlink();
        loop();
      }, min + Math.random() * (max - min));
    };
    loop();
    const onDown = (event: PointerEvent) => {
      if (ballRef.current?.contains(event.target as Node)) return;
      doBlink();
    };
    window.addEventListener('pointerdown', onDown, { passive: true });
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pointerdown', onDown);
    };
  }, [reduced, blink]);

  // 点球：压扁回弹 + ^ ^
  const happyTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(happyTimer.current), []);
  const poke = () => {
    setHappy(true);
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
      <motion.span className="home-mascot-eyes" style={{ x: eyeX, y: eyeY }}>
        {[0, 1].map(i => (
          <span key={i} className="home-mascot-eye" data-happy={happy ? '' : undefined}>
            <motion.span className="home-mascot-eye-open" style={{ scaleY: blink }} />
            <span className="home-mascot-eye-happy" />
          </span>
        ))}
      </motion.span>
    </motion.span>
  );
}
