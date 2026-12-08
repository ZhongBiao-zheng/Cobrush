/** 厂商 provider → 官方中文/品牌名。未知 provider 回退到 alias。 */
export const PROVIDER_LABELS: Record<string, string> = {
  openai: 'OpenAI',
  comfyui: 'ComfyUI',
  agy_cli: 'Gemini CLI（Antigravity）',
  pippit_cli: '小云雀 CLI',
  jimeng_cli: '即梦 CLI',
  workbuddy: 'WorkBuddy',
  chatgpt: 'ChatGPT（Codex 登录）',
  seedream: 'Volcengine Ark',
  tokendance: 'TokenDance',
  openrouter: 'OpenRouter',
  evolink: 'EvoLink',
  auto: '智能路由',
  atelier: '团队网关',
};

export function providerLabel(provider?: string | null, alias?: string | null): string {
  if (provider && PROVIDER_LABELS[provider]) return PROVIDER_LABELS[provider];
  return alias || provider || '未知厂商';
}

/** 供应商在界面上的名字：用户改过显示名就用它，否则用 alias。 */
export function keyName(key: { alias: string; display_name?: string | null }): string {
  return key.display_name?.trim() || key.alias;
}
