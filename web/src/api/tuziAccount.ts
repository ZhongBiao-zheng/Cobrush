import { requestJson } from './http';

export interface TuziAccountStatus {
  logged_in: boolean;
  pending: boolean;
  authorize_url: string | null;
  username: string | null;
  error: string | null;
}

export const fetchTuziAccountStatus = () =>
  requestJson<TuziAccountStatus>('/api/tuzi-account/status', '读取兔子账号状态', { cache: 'no-store' });

export const startTuziAccountLogin = () =>
  requestJson<TuziAccountStatus>('/api/tuzi-account/login', '发起兔子账号登录', { method: 'POST', cache: 'no-store' });

export const cancelTuziAccountLogin = () =>
  requestJson<TuziAccountStatus>('/api/tuzi-account/login', '取消兔子账号登录', { method: 'DELETE', cache: 'no-store' });

export const logoutTuziAccount = () =>
  requestJson<TuziAccountStatus>('/api/tuzi-account', '退出兔子账号', { method: 'DELETE', cache: 'no-store' });
