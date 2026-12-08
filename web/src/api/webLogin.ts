import { request, requestJson } from './http';

const ROOT = '/api/web-login';

export type WebLoginPhase = 'loading' | 'ready' | 'logged_in' | 'error';
export interface WebLoginSession {
  id: string;
  site: string;
  host: string;
  width: number;
  height: number;
  phase: WebLoginPhase;
}
export interface WebLoginStatus { phase: WebLoginPhase; host: string; error?: string }

export type WebLoginInput =
  | { type: 'mouse'; action: 'down' | 'up' | 'move'; x: number; y: number; button: 'left' | 'right' | 'none' }
  | { type: 'wheel'; x: number; y: number; dx: number; dy: number }
  | { type: 'key'; action: 'down' | 'up'; key: string; code: string; modifiers: number }
  | { type: 'text'; text: string };

export const startWebLogin = (site: string) =>
  requestJson<WebLoginSession>(`${ROOT}/${encodeURIComponent(site)}`, '打开登录网页', { method: 'POST' });
export const webLoginFramesUrl = (id: string) => `${ROOT}/${encodeURIComponent(id)}/frames`;
export const sendWebLoginInput = (id: string, input: WebLoginInput) =>
  request(`${ROOT}/${encodeURIComponent(id)}/input`, '发送操作', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
export const endWebLogin = (id: string) =>
  request(`${ROOT}/${encodeURIComponent(id)}`, '关闭登录网页', { method: 'DELETE' });
