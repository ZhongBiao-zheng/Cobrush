import pluginManifest from '../../../.claude-plugin/plugin.json';

export const CURRENT_VERSION = pluginManifest.version;
export const PROJECT_GITHUB_URL = pluginManifest.homepage;

export type ChangeKind = 'feat' | 'fix';
export const CHANGE_KIND_LABEL: Record<ChangeKind, string> = {
  feat: '新增',
  fix: '修复',
};

/** 是否有没读过的更新。
 *
 * 首次使用（没有任何记录）**不算未读** —— 新用户不该一进来就被历史更新日志拦住，
 * 调用方会静默把当前版本写成已读。只有「读过旧版本、之后升级了」才提示。
 */
export function hasUnreadChangelog(seen: string | null): boolean {
  return seen !== null && seen !== CURRENT_VERSION;
}
