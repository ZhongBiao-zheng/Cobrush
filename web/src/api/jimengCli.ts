import { request, requestJson } from './http';

import type { KeyModel } from './keys';

const ROOT = '/api/jimeng-cli';
export interface CliStatus {
  installed: boolean;
  logged_in: boolean;
  version: string | null;
  account: { membership: string; credits: number; is_vip?: boolean | null } | null;
  error: string | null;
  /** install：CLI 自己要求更新，动作给「安装方法」；其余错误给「重试」。 */
  error_action?: 'install' | null;
}
export interface LoginState {
  state: 'idle' | 'pending' | 'logged_in' | 'expired' | 'denied' | 'failed';
  verification_url?: string;
  user_code?: string;
  error?: string;
}
export interface Quote {
  quote_id: string;
  credits: number;
  quoted_at: number;
  balance: number | null;
}
export type Edition = 'cn' | 'intl';
function editionUrl(path: string, edition: Edition) {
  return ROOT + path + (edition === 'intl' ? (path.includes('?') ? '&' : '?') + 'edition=intl' : '');
}
export const cliStatus = (refresh = false, edition: Edition = 'cn') => requestJson<CliStatus>(
  editionUrl('/status' + (refresh ? '?refresh=1' : ''), edition), '检测 CLI', { cache: 'no-store' });
export const cliLogin = (method = 'GET', edition: Edition = 'cn') => requestJson<LoginState>(
  editionUrl('/login', edition), '授权登录', { method, cache: 'no-store' });
export const refreshModels = (edition: Edition = 'cn') => requestJson<{ models: KeyModel[] }>(
  editionUrl('/models?refresh=1', edition), '刷新模型', { cache: 'no-store' });
export const quoteGeneration = (body: object) => requestJson<Quote>(ROOT + '/quotes', '获取即梦报价', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
export const refreshQuote = (id: string) => requestJson<Quote>(ROOT + '/quotes/' + id + '/refresh', '刷新即梦报价', { method: 'POST' });
export const deleteQuote = (id: string) => request(ROOT + '/quotes/' + id, '取消报价', { method: 'DELETE' });
export type DailyOutcome = 'claimed' | 'already' | 'not_seen' | 'login_required' | 'captcha' | 'failed';
export interface DailyCredits {
  enabled: boolean;
  running: boolean;
  today: DailyOutcome | null;
  last: { date: string; at: string; outcome: DailyOutcome } | null;
}
export const dailyCredits = () => requestJson<DailyCredits>(ROOT + '/daily-credits', '读取每日积分', { cache: 'no-store' });
export const openDailyCreditsWindow = () => requestJson<DailyCredits>(ROOT + '/daily-credits/window', '打开即梦网页', { method: 'POST' });
export const forgetDailyCredits = () => requestJson<DailyCredits>(ROOT + '/daily-credits', '退出即梦网页登录', { method: 'DELETE' });
