import table from '../../../src/character_workflow/data/jimeng_model_caps.json';
import type { KeyView } from '@/api/keys';

const names = new Map<string, string>();
export function rememberJimengModels(keys: KeyView[]) {
  names.clear();
  for (const key of keys) if (key.provider === 'jimeng_cli') {
    for (const model of key.models) names.set((key.cli_edition ?? 'cn') + ':' + model.id, model.name);
  }
}
interface Caps {
  resolutions: string[];
  ratios?: string[];
  min_count?: number;
  max_count?: number;
  max_frames?: number;
  multimodal?: boolean;
  min_duration?: number;
  max_duration?: number;
  /** 多模态参考（m2v）各类型上限，来自 model ls 的 references。 */
  m2v_refs?: { image?: number; video?: number; audio?: number; total: number };
  /** 需要即梦会员的分辨率（model ls 的 vipResolutions）。 */
  vip_resolutions?: string[];
}
export function jimengCaps(kind: 'image' | 'video', id?: string | null, edition?: string | null): Caps | undefined {
  const name = names.get((edition ?? 'cn') + ':' + (id ?? ''));
  return name ? (table[kind] as Record<string, Caps>)[name] : undefined;
}
