/* Source: LobeHub lobe-icons (Volcengine / OpenRouter), https://github.com/lobehub/lobe-icons
MIT License

Copyright (c) 2023 LobeHub

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
import { useState } from 'react';
import { providerIconUrl } from '@/api/providerIcons';
import { AllModelsIcon, ICON_PX, ProviderIcon, type IconSize } from '@/components/ui/icons';
import { providerPresetId } from '@/pages/settings/providerPresets';
import type { ModelBrand } from '@/lib/modelCatalog';
import { ModelBrandIcon } from './ModelBrandIcon';
import { BrandGlyph, brandOfIcon, type ProviderBrand } from './providerBrands';
import tokendance from '@/assets/providers/tokendance.svg';
import tuzi from '@/assets/providers/tuzi.png';
import openaiHk from '@/assets/providers/openai-hk.png';
import evolink from '@/assets/providers/evolink.svg';

const masks: Record<string, string> = { tokendance, tuzi, 'openai-hk': openaiHk, evolink };
// 预置与按域名识别出的供应商沿用品牌图标；硅基流动的图标在 I1 补上。
const PRESET_BRANDS: Record<string, ProviderBrand> = {
  openai: 'openai', chatgpt: 'openai', anthropic: 'anthropic', seedream: 'volcengine', openrouter: 'openrouter',
  gemini: 'gemini', deepseek: 'deepseek', kimi: 'moonshot', zhipu: 'zhipu', qwen: 'alibaba', siliconflow: 'siliconcloud',
  jimeng_cli: 'jimeng',
  'dreamina-intl': 'jimeng',
  // 小云雀是字节跳动的产品，lobe-icons 没有它的图标。
  pippit_cli: 'bytedance',
  agy_cli: 'antigravity',
  'workbuddy-key': 'tencent', 'workbuddy-account': 'tencent',
  agnes: 'agnesai', 'doubao-speech': 'doubao', ollama: 'ollama', comfyui: 'comfyui',
  modelscope: 'modelscope', 'modelscope-global': 'modelscope', '302ai': 'ai302', together: 'together',
  ppio: 'ppio', giteeai: 'giteeai', 'dashscope-intl': 'alibaba',
  // 网页账号按站点出品方。
  'web-chatgpt': 'openai', 'web-gemini': 'gemini', 'web-grok': 'xai', 'web-deepseek': 'deepseek',
  'web-doubao': 'doubao', 'web-meta': 'meta', 'web-google_flow': 'google',
  // 12-03 扩充的预置：模型品牌里已有的图标直接复用（Black Forest Labs 用 FLUX）。
  kling: 'kling', vidu: 'vidu', minimax: 'minimax', xai: 'xai', hunyuan: 'hunyuan', runway: 'runway', luma: 'luma',
  pixverse: 'pixverse', ideogram: 'ideogram', recraft: 'recraft', bfl: 'flux', fal: 'fal', replicate: 'replicate',
};

type ProviderLike = { provider?: string; base_url?: string | null; alias?: string; icon?: string | null; web_site?: string | null };

/** 模型图标：认得出模型品牌用品牌图标，认不出用所属供应商的图标，不留通用占位。 */
export function ModelLogo({ brand, provider, size = 'lg' }: { brand?: ModelBrand; provider?: ProviderLike | null; size?: IconSize }) {
  return brand || !provider ? <ModelBrandIcon brand={brand} size={size} /> : <ProviderBrandIcon provider={provider} size={size} />;
}

/** 名称首字母：拉丁字母转大写，中文取第一个字。 */
export function providerInitial(alias: string | undefined): string {
  const first = Array.from(alias?.trim() ?? '')[0];
  return first ? first.toLocaleUpperCase() : '';
}

/** 显示优先级：上传的图片 → 用户选的内置品牌 → 预置 / 域名规则 → 名称首字母 → 通用图标。
 * 图片按原色显示；文件不在（拷贝了 keys.json、清理竞态）时退回后面的规则。 */
export function ProviderBrandIcon({ provider, size = 'lg' }: {
  provider?: ProviderLike | null;
  size?: IconSize;
}) {
  const px = ICON_PX[size];
  const [broken, setBroken] = useState<string | null>(null);
  if (provider?.provider === 'auto') return <AllModelsIcon size={size} className="shrink-0" aria-hidden="true" />;
  const image = providerIconUrl(provider?.icon);
  if (image && image !== broken) {
    return <img src={image} alt="" aria-hidden="true" width={px} height={px} className="shrink-0 object-contain" style={{ width: px, height: px }} onError={() => setBroken(image)} />;
  }
  const chosen = brandOfIcon(provider?.icon);
  if (chosen) return <BrandGlyph brand={chosen} size={size} />;
  const id = providerPresetId(provider);
  const brand = PRESET_BRANDS[id];
  if (brand) return <BrandGlyph brand={brand} size={size} />;
  if (masks[id]) return <span aria-hidden="true" className="shrink-0 bg-current" style={{ width: px, height: px, maskImage: `url("${masks[id]}")`, maskSize: 'contain', maskRepeat: 'no-repeat' }} />;
  const initial = providerInitial(provider?.alias);
  if (initial) {
    return <span aria-hidden="true" data-icon="initial" className="inline-flex shrink-0 select-none items-center justify-center font-medium leading-none" style={{ width: px, height: px, fontSize: Math.round(px * 0.75) }}>{initial}</span>;
  }
  return <ProviderIcon size={size} className="shrink-0" aria-hidden="true" />;
}
