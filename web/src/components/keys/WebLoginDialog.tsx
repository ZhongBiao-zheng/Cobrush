import { useEffect, useRef, useState } from 'react';
import { endWebLogin, sendWebLoginInput, startWebLogin, webLoginFramesUrl, type WebLoginInput, type WebLoginSession, type WebLoginStatus } from '@/api/webLogin';
import { Textarea } from '@/components/ui/textarea';
import { errorText } from '@/lib/errorText';
import { EmbeddedLoginDialog, type EmbeddedLoginPhase } from './EmbeddedLoginDialog';

const LOGGED_IN_HOLD_MS = 1200;
const MOVE_INTERVAL_MS = 80;
/** 这些键交给网页处理（Esc 留给关闭弹窗）；可打印字符走文字输入，输入法和粘贴都从那里来。 */
const FORWARD_KEYS = new Set(['Enter', 'Backspace', 'Delete', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']);

function modifiers(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

/** 在 Cobrush 里登录网站：服务端无头浏览器的画面画在 canvas 上，鼠标键盘转发回去。登录成功后自动关闭。 */
export function WebLoginDialog({ site, title, provider, open, onOpenChange, onLoggedIn }: {
  site: string;
  title: string;
  provider: Parameters<typeof EmbeddedLoginDialog>[0]['provider'];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onLoggedIn?: () => void;
}) {
  const [session, setSession] = useState<WebLoginSession>();
  const [status, setStatus] = useState<WebLoginStatus>();
  const [startError, setStartError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [hasFrame, setHasFrame] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const lastMove = useRef(0);
  const moving = useRef(false);
  const onLoggedInRef = useRef(onLoggedIn);
  onLoggedInRef.current = onLoggedIn;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  // 打开时建会话，关闭时结束；刷新 = 结束后重建。
  useEffect(() => {
    if (!open) return;
    let active = true;
    let id: string | undefined;
    setSession(undefined); setStatus(undefined); setStartError(''); setHasFrame(false);
    startWebLogin(site).then(next => {
      id = next.id;
      if (active) { setSession(next); setStatus({ phase: next.phase, host: next.host }); } else void endWebLogin(next.id).catch(() => {});
    }).catch(e => { if (active) setStartError(errorText(e)); });
    return () => { active = false; if (id) void endWebLogin(id).catch(() => {}); };
  }, [open, site, attempt]);

  // 画面与状态：SSE。帧按顺序解码绘制。
  useEffect(() => {
    if (!session) return;
    const events = new EventSource(webLoginFramesUrl(session.id));
    let drawing = Promise.resolve();
    events.addEventListener('status', e => setStatus(JSON.parse((e as MessageEvent).data)));
    events.addEventListener('frame', e => {
      const { jpeg } = JSON.parse((e as MessageEvent).data) as { jpeg: string };
      drawing = drawing.then(async () => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const image = new Image();
        image.src = `data:image/jpeg;base64,${jpeg}`;
        try { await image.decode(); } catch { return; }
        // 画布按画面的实际像素走（服务端按 2 倍出图），高分屏上不再放大变糊。
        if (canvas.width !== image.naturalWidth) canvas.width = image.naturalWidth;
        if (canvas.height !== image.naturalHeight) canvas.height = image.naturalHeight;
        canvas.getContext('2d')?.drawImage(image, 0, 0);
        setHasFrame(true);
      });
    });
    return () => events.close();
  }, [session]);

  const phase = status?.phase;
  useEffect(() => {
    if (phase !== 'logged_in') return;
    onLoggedInRef.current?.();
    const timer = window.setTimeout(() => onOpenChangeRef.current(false), LOGGED_IN_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [phase]);

  // 滚轮要 preventDefault，React 的 onWheel 是被动监听。
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !session) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const [x, y] = point(e);
      send({ type: 'wheel', x, y, dx: Math.round(e.deltaX), dy: Math.round(e.deltaY) });
    };
    canvas.addEventListener('wheel', wheel, { passive: false });
    return () => canvas.removeEventListener('wheel', wheel);
  });

  function send(input: WebLoginInput) {
    if (session) void sendWebLoginInput(session.id, input).catch(() => {});
  }
  // 输入坐标按页面尺寸（session.width × height），和画面像素数无关。
  function point(e: { clientX: number; clientY: number }): [number, number] {
    const rect = canvasRef.current!.getBoundingClientRect();
    const width = session?.width ?? 1280;
    const height = session?.height ?? 800;
    const x = Math.round(((e.clientX - rect.left) / rect.width) * width);
    const y = Math.round(((e.clientY - rect.top) / rect.height) * height);
    return [Math.min(width, Math.max(0, x)), Math.min(height, Math.max(0, y))];
  }
  function mouse(action: 'down' | 'up' | 'move', e: React.PointerEvent) {
    const [x, y] = point(e);
    const button = action === 'move' ? (e.buttons & 1 ? 'left' : 'none') : e.button === 2 ? 'right' : 'left';
    send({ type: 'mouse', action, x, y, button });
  }
  function flushText() {
    const box = textRef.current;
    if (!box || composing.current || !box.value) return;
    send({ type: 'text', text: box.value.slice(0, 2000) });
    box.value = '';
  }

  const shown: EmbeddedLoginPhase = startError || phase === 'error' ? 'error'
    : phase === 'logged_in' ? 'logged_in' : phase === 'ready' && hasFrame ? 'ready' : 'loading';
  return <EmbeddedLoginDialog open={open} onOpenChange={onOpenChange} title={title} provider={provider}
    host={status?.host ?? session?.host ?? ''} phase={shown} error={startError || status?.error}
    onReload={() => setAttempt(n => n + 1)}>
    <canvas ref={canvasRef}
      className="absolute inset-0 size-full cursor-default touch-none" aria-label={title}
      onContextMenu={e => e.preventDefault()}
      onPointerDown={e => { e.preventDefault(); textRef.current?.focus(); e.currentTarget.setPointerCapture(e.pointerId); mouse('down', e); }}
      onPointerUp={e => mouse('up', e)}
      onPointerMove={e => {
        // 拖动每一下都发；悬停只在网页就绪后发，并且上一条没回来就丢掉，免得页面忙时请求越堆越多。
        if (e.buttons & 1) { mouse('move', e); return; }
        const now = performance.now();
        if (!session || phase !== 'ready' || moving.current || now - lastMove.current < MOVE_INTERVAL_MS) return;
        lastMove.current = now;
        moving.current = true;
        const [x, y] = point(e);
        void sendWebLoginInput(session.id, { type: 'mouse', action: 'move', x, y, button: 'none' })
          .catch(() => {}).finally(() => { moving.current = false; });
      }} />
    {/* 键盘与输入法的落点：拼音、粘贴都先进这里，提交后整段转发。 */}
    <Textarea ref={textRef} aria-label="输入" autoFocus
      className="pointer-events-none absolute bottom-0 left-0 size-px min-h-0 resize-none p-0 opacity-0"
      onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={() => { composing.current = false; flushText(); }}
      onInput={flushText}
      onKeyDown={e => {
        if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
        const combo = e.ctrlKey || e.metaKey;
        if (!FORWARD_KEYS.has(e.key) && !(combo && e.key.length === 1 && e.key.toLowerCase() !== 'v')) return;
        e.preventDefault();
        send({ type: 'key', action: 'down', key: e.key, code: e.code, modifiers: modifiers(e) });
        send({ type: 'key', action: 'up', key: e.key, code: e.code, modifiers: modifiers(e) });
      }} />
  </EmbeddedLoginDialog>;
}
