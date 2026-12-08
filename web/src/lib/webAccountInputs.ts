import type { KeyModel } from '@/api/keys';

export function webAccountReferenceError(model: KeyModel | undefined, images: number, kinds: readonly string[] = []): string | null {
  if (model?.protocol !== 'web_account') return null;
  if (images < (model.min_refs ?? 0)) return model.min_refs === 1 ? '需要一张参考图' : `至少需要 ${model.min_refs} 张参考图`;
  if ((images || kinds.includes('image')) && !model.input_modalities?.includes('image')) return '模型不支持图片输入';
  if (kinds.includes('video')) return '模型不支持视频输入';
  if (kinds.includes('audio')) return '模型不支持音频输入';
  return null;
}
