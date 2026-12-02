import { useCallback, useEffect, useRef, useState } from 'react';
import { deleteQuote, quoteGeneration, refreshQuote, type Quote } from '@/api/jimengCli';
import { ApiError } from '@/api/http';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { errorText } from '@/lib/errorText';

interface Approval {
  quotes: Quote[];
  message: string;
  busy: boolean;
  submitting: boolean;
  retry: boolean;
  confirm: () => void;
  cancel: () => void;
}

const QUOTING = '正在报价…';
const SLOW_QUOTING = '正在向即梦报价，通常需要 10 秒左右';
const SLOW_QUOTE_MS = 3000;

export function useJimengApproval() {
  const active = useRef<Approval | null>(null);
  const [view, setView] = useState<Approval | null>(null);
  useEffect(() => () => { active.current?.cancel(); }, []);

  // 显示本机参考图上传阶段，用户关闭后这次提交不得继续拿报价。
  const beginPreparation = useCallback(() => {
    if (active.current) return () => false;
    const finish = () => {
      if (active.current !== preparing) return false;
      active.current = null;
      setView(null);
      return true;
    };
    const preparing: Approval = {
      quotes: [], message: QUOTING, busy: true, submitting: false, retry: false,
      confirm: () => {}, cancel: finish,
    };
    active.current = preparing;
    setView(preparing);
    return finish;
  }, []);

  const approve = useCallback(<T,>(bodies: object[], submit: (ids: string[]) => Promise<T>): Promise<T | null> => {
    if (active.current) return Promise.reject(new Error('请先完成当前积分确认'));
    return new Promise((resolve, reject) => {
      const current: Approval = {
        quotes: [], message: QUOTING, busy: true, submitting: false, retry: false,
        confirm: () => {}, cancel: () => {
          if (!alive() || current.submitting) return;
          close();
          discard(current.quotes);
          resolve(null);
        },
      };
      const alive = () => active.current === current;
      const update = () => { if (alive()) setView({ ...current }); };
      const close = () => { active.current = null; setView(null); };
      const discard = (quotes: Quote[]) => { for (const quote of quotes) void deleteQuote(quote.quote_id).catch(() => {}); };
      const showPrice = (updated = false) => {
        const total = current.quotes.reduce((sum, q) => sum + q.credits, 0);
        current.message = (updated ? '报价已更新：' : '') + (bodies.length === 1 ? '将消耗 ' : bodies.length + ' 个节点，共 ') + total + ' 积分';
        current.busy = false;
        current.retry = false;
        update();
      };
      const failure = (e: unknown, retry: () => void) => {
        current.message = e instanceof ApiError && e.reason ? e.reason : errorText(e);
        current.busy = false;
        current.retry = true;
        current.confirm = retry;
        update();
      };
      async function price() {
        current.busy = true;
        current.message = QUOTING;
        update();
        discard(current.quotes);
        current.quotes = [];
        try {
          for (const body of bodies) {
            const quote = await quoteGeneration(body);
            if (!alive()) { discard([quote]); return; }
            current.quotes.push(quote);
          }
          current.confirm = () => void generate();
          showPrice();
        } catch (e) { failure(e, () => void price()); }
      }
      async function generate(force = false) {
        if (!alive() || current.busy) return;
        current.busy = true;
        update();
        if (force || current.quotes.some(q => Date.now() / 1000 - q.quoted_at >= 600)) {
          try {
            const next = await Promise.all(current.quotes.map(q => refreshQuote(q.quote_id)));
            if (!alive()) return;
            const changed = next.some((q, i) => q.credits !== current.quotes[i].credits);
            current.quotes = next;
            current.confirm = () => void generate();
            const balance = available(next);
            if (changed || (balance != null && balance < next.reduce((n, q) => n + q.credits, 0))) {
              showPrice(changed); return;
            }
          } catch (e) { failure(e, () => void generate(true)); return; }
        }
        current.submitting = true;
        update();
        try {
          const result = await submit(current.quotes.map(q => q.quote_id));
          close(); resolve(result);
        } catch (e) {
          current.submitting = false;
          if (e instanceof ApiError && e.code === 'jimeng_quote_stale' && !force) {
            current.busy = false; void generate(true); return;
          }
          close(); reject(e);
        }
      }
      active.current = current;
      void price();
    });
  }, []);
  // 报价要建即梦节点再报价，两次往返实测各 4–5 秒：超过 3 秒给出具体预期，不只转圈。
  const quoting = Boolean(view?.busy && view.message === QUOTING);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!quoting) return;
    const timer = window.setTimeout(() => setSlow(true), SLOW_QUOTE_MS);
    return () => window.clearTimeout(timer);
  }, [quoting]);
  const total = view?.quotes.reduce((n, q) => n + q.credits, 0) ?? 0;
  const balance = view && !view.retry && !view.busy ? available(view.quotes) : null;
  const insufficient = balance != null && total > balance;
  const dialog = view && <ConfirmDialog open title="消耗即梦积分" message={quoting && slow ? SLOW_QUOTING : view.message}
    detail={balance == null ? undefined : (insufficient ? '积分不足，' : '') + '当前余额 ' + balance + ' 积分'}
    loading={view.busy} disabled={view.busy} unavailable={!view.busy && insufficient} cancelDisabled={view.submitting}
    confirmText={!view.busy && view.retry ? '重试' : '生成'} onConfirm={view.confirm} onCancel={view.cancel} />;
  return { approve, beginPreparation, dialog };
}

function available(quotes: Quote[]) {
  const balances = quotes.flatMap(q => q.balance == null ? [] : [q.balance]);
  return balances.length ? Math.min(...balances) : null;
}
