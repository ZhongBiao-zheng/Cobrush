import { requestJson } from './http';

export interface WebSite {
  site: string;
  name: string;
  verified: boolean;
  capabilities: ('text' | 'image' | 'video')[];
  alias: string | null;
  profile_exists: boolean;
  running: boolean;
  connected: boolean;
  error: string | null;
  error_code: string | null;
}
interface Catalog { browser: string | null; show_unverified: boolean; sites: WebSite[] }
export interface CheckItem { step: string; ok: boolean; detail: string }

function json(method: string, body: object): RequestInit {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

export const listWebAccounts = () => requestJson<Catalog>('/api/web-accounts', '读取网页账号');
export const saveBrowser = (path: string) => requestJson<Catalog>('/api/web-accounts/browser', '保存浏览器',
  json('PUT', { path: path.trim() || null }));
export const showUnverified = (value: boolean) => requestJson('/api/ui-prefs/web_accounts_show_unverified',
  '保存网页账号设置', json('PUT', { value }));
export const createWebAccount = (site: string, alias: string) => requestJson<{ alias: string }>('/api/keys',
  '添加网页账号', json('POST', { provider: 'web_account', web_site: site, alias }));
export const openWindow = (site: string) => requestJson('/api/web-accounts/' + encodeURIComponent(site) + '/window',
  '打开窗口', { method: 'POST' });
export const checkWebAccount = (site: string) => requestJson<{ items: CheckItem[] }>(
  '/api/web-accounts/' + encodeURIComponent(site) + '/check', '网页账号自检', { method: 'POST' });
