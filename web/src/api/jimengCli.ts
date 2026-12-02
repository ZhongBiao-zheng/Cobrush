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
export const cliStatus = (refresh = false) => requestJson<CliStatus>(ROOT + '/status' + (refresh ? '?refresh=1' : ''), '检测即梦 CLI', { cache: 'no-store' });
export const cliLogin = (method = 'GET') => requestJson<LoginState>(ROOT + '/login', '授权登录', { method, cache: 'no-store' });
export const refreshModels = () => requestJson<{ models: KeyModel[] }>(ROOT + '/models?refresh=1', '刷新即梦模型', { cache: 'no-store' });
export const quoteGeneration = (body: object) => requestJson<Quote>(ROOT + '/quotes', '获取即梦报价', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
export const refreshQuote = (id: string) => requestJson<Quote>(ROOT + '/quotes/' + id + '/refresh', '刷新即梦报价', { method: 'POST' });
export const deleteQuote = (id: string) => request(ROOT + '/quotes/' + id, '取消报价', { method: 'DELETE' });
