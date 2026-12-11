import { normalizedModelId } from './modelFamily';

export type ModelBrand = 'openai' | 'gemini' | 'bytedance' | 'midjourney' | 'flux' | 'kling' | 'minimax' | 'alibaba' | 'anthropic' | 'deepseek' | 'moonshot' | 'zhipu'
  | 'google' | 'tencent' | 'runway' | 'xai' | 'mistral' | 'hunyuan' | 'suno' | 'vidu' | 'tripo' | 'meshy' | 'pixverse'
  | 'luma' | 'pika' | 'ideogram' | 'recraft' | 'stability' | 'krea' | 'topazlabs' | 'udio' | 'meta';
/** family：所属家族（见 families），供应商详情页模型区按「家族 → 系列 → 变体」归组；不设的条目单独成行。 */
interface CatalogEntry { key: string; family?: string; name: string; brand?: ModelBrand; description: string; match: RegExp }
export interface ModelFamily { key: string; name: string; brand?: ModelBrand }
// 家族只在这里定义，不按名字猜。
const families: ModelFamily[] = [
  { key: 'gpt-image-2.6', name: 'GPT Image 2.6', brand: 'openai' },
  { key: 'gpt-image-2.5', name: 'GPT Image 2.5', brand: 'openai' },
  { key: 'nano-banana', name: 'Nano Banana', brand: 'gemini' },
  { key: 'seedream', name: 'Seedream', brand: 'bytedance' },
  { key: 'seedance', name: 'Seedance', brand: 'bytedance' },
  { key: 'kling', name: 'Kling', brand: 'kling' },
  { key: 'vidu-q4', name: 'Vidu Q4', brand: 'vidu' },
  { key: 'vidu-q3', name: 'Vidu Q3', brand: 'vidu' },
  { key: 'happywan', name: 'HappyWan', brand: 'alibaba' },
  { key: 'happyhorse', name: 'HappyHorse', brand: 'alibaba' },
  { key: 'minimax-speech', name: 'MiniMax Speech', brand: 'minimax' },
  { key: 'openai-tts', name: 'OpenAI TTS', brand: 'openai' },
];
export function modelFamily(key: string | undefined): ModelFamily | undefined {
  return key === undefined ? undefined : families.find(family => family.key === key);
}
// Order is display popularity only; it never changes automatic routing priority.
// description 显示在创作台、画布模型菜单和供应商详情页：中文短句，不写特定中转的措辞。
const catalog: CatalogEntry[] = [
  { key: 'grok-imagine-image-2.0', name: 'Grok Imagine Image 2.0', brand: 'xai', description: '文生图与单张参考图编辑。', match: /^grok-imagine-image-2\.0$/ },
  { key: 'grok-imagine-video-1.5', name: 'Grok Imagine Video 1.5', brand: 'xai', description: '生成 1–15 秒视频，可指定首帧和尾帧。', match: /^grok-imagine-video-1\.5$/ },
  { key: 'grok-imagine-video-1.5-lite', name: 'Grok Imagine Video 1.5 Lite', brand: 'xai', description: '生成 1–15 秒视频，可指定首帧。', match: /^grok-imagine-video-1\.5-lite$/ },
  { key: 'agnes-image-2.5-flash', name: 'Agnes Image 2.5 Flash', description: '文字出图、多图参考和编辑，最高 4K。', match: /^agnes-image-2\.5-flash$/ },
  { key: 'agnes-video-2.5', name: 'Agnes Video 2.5', description: '按分辨率和秒数计价，最高 2K。', match: /^agnes-video-2\.5$/ },
  { key: 'agnes-video-2.5-flash', name: 'Agnes Video 2.5 Flash', description: '生成 4–12 秒视频，可指定首尾帧或参考图、音频。', match: /^agnes-video-2\.5-flash$/ },
  { key: 'agnes-3.0-flash', name: 'Agnes 3.0 Flash', description: '文本对话。', match: /^agnes-3\.0-flash$/ },
  { key: 'Qwen/Qwen-Image', name: 'Qwen-Image', brand: 'alibaba', description: '文字出图，可叠加 LoRA。', match: /^qwen-image$/i },
  { key: 'Tongyi-MAI/Z-Image-Turbo', name: 'Z-Image-Turbo', brand: 'alibaba', description: '快速文生图。', match: /^z-image-turbo$/i },
  { key: 'black-forest-labs/FLUX.2-klein-4B', name: 'FLUX.2 Klein 4B', brand: 'flux', description: '文字出图与参考图编辑。', match: /^flux\.2-klein-4b$/i },
  { key: 'Qwen/Qwen3.5-35B-A3B', name: 'Qwen3.5-35B-A3B', brand: 'alibaba', description: '支持图片输入的对话模型。', match: /^qwen3\.5-35b-a3b$/i },
  { key: 'gpt-image-2.6-sunburst', family: 'gpt-image-2.6', name: 'GPT Image 2.6 Sunburst', brand: 'openai', description: '细节最丰富，多轮编辑保持一致，可出 GIF。', match: /^gpt-image-2\.6-sunburst$/ },
  { key: 'gpt-image-2.6-flare', family: 'gpt-image-2.6', name: 'GPT Image 2.6 Flare', brand: 'openai', description: 'OpenAI 最快的图片模型，低质量档约 6 秒，可出 GIF。', match: /^gpt-image-2\.6-flare$/ },
  { key: 'gpt-image-2.6', family: 'gpt-image-2.6', name: 'GPT Image 2.6', brand: 'openai', description: 'GPT Image 2.6 的网关别名，固定 1K 档。', match: /^gpt-image-2\.6(-1k)?$/ },
  { key: 'gpt-image-2.5-sunburst', family: 'gpt-image-2.5', name: 'GPT Image 2.5 Sunburst', brand: 'openai', description: '画质最高，多轮编辑可控。', match: /^gpt-image-2\.5-sunburst$/ },
  { key: 'gpt-image-2.5-flare', family: 'gpt-image-2.5', name: 'GPT Image 2.5 Flare', brand: 'openai', description: '快速默认档，比 GPT Image 2 更好，耗时减半。', match: /^gpt-image-2\.5-flare$/ },
  { key: 'gpt-image-2.5', family: 'gpt-image-2.5', name: 'GPT Image 2.5', brand: 'openai', description: 'OpenAI 第 2.5 代图片模型。', match: /^gpt-image-2\.5$/ },
  { key: 'gpt-image-2', name: 'GPT Image 2', brand: 'openai', description: '稳定的全能型，文字渲染强。', match: /^gpt-image-2$/ },
  { key: 'nano-banana-3', family: 'nano-banana', name: 'Nano Banana 3', brand: 'gemini', description: '支持透明背景、8K、精确蒙版编辑与图层拆分。', match: /^(gemini-)?nano-banana-3$/ },
  { key: 'nano-banana-2.1', family: 'nano-banana', name: 'Nano Banana 2.1', brand: 'gemini', description: 'Flash 速度的 Gemini 模型，文字和一致性更好。', match: /^(gemini-)?nano-banana-2\.1$/ },
  { key: 'nano-banana-pro', family: 'nano-banana', name: 'Nano Banana Pro', brand: 'gemini', description: 'Gemini 专业版，细节丰富、还原度高。', match: /^(nano-banana(-pro)?|gemini-3-pro-image(-preview)?)$/ },
  { key: 'nano-banana-2', family: 'nano-banana', name: 'Nano Banana 2', brand: 'gemini', description: '快速、低价的 Gemini 生成与编辑。', match: /^(nano-banana-2|gemini-3\.1-flash-image)$/ },
  { key: 'gemini-3.1-flash-lite-image', family: 'nano-banana', name: 'Nano Banana 2 Lite', brand: 'gemini', description: '生成 1K 图片，支持单图编辑。', match: /^gemini-3\.1-flash-lite-image$/ },
  { key: 'gemini-2.5-flash-image', family: 'nano-banana', name: 'Gemini 2.5 Flash Image', brand: 'gemini', description: '生成和编辑 1K 图片。', match: /^gemini-2\.5-flash-image$/ },
  { key: 'gemini-omni-1.2-flash', name: 'Gemini Omni 1.2 Flash', brand: 'gemini', description: '生成 3–15 秒视频，支持首尾帧。', match: /^gemini-omni-1\.2-flash$/ },
  { key: 'seedream-5.5', family: 'seedream', name: 'Seedream 5.5', brand: 'bytedance', description: '最新的 Seedream：多轮编辑更稳，支持透明 PNG。', match: /^(doubao-)?seedream-5[.-]5(-\d+)?$/ },
  { key: 'seedream-5.0-pro', family: 'seedream', name: 'Seedream 5.0 Pro', brand: 'bytedance', description: '字节旗舰，擅长设计、排版和精确编辑。', match: /^(doubao-)?seedream-5[.-]0-pro(-\d+)?$/ },
  { key: 'seedream-5.0-lite', family: 'seedream', name: 'Seedream 5.0 Lite', brand: 'bytedance', description: '更轻更快的 Seedream 5.0。', match: /^(doubao-)?seedream-5[.-]0(-lite)?(-\d+)?$/ },
  { key: 'midjourney', name: 'Midjourney', brand: 'midjourney', description: '风格鲜明的艺术化出图。', match: /^(mj-|midjourney|niji)/ },
  { key: 'qwen-image-3.0', name: 'Qwen Image 3.0', brand: 'alibaba', description: '支持文生图与参考图编辑。', match: /^qwen-image-3\.0$/ },
  { key: 'qwen-image-3.0-pro', name: 'Qwen Image 3.0 Pro', brand: 'alibaba', description: '支持文字渲染与多参考图编辑。', match: /^qwen-image-3\.0-pro$/ },
  { key: 'wan2.7-image', name: '万相 2.7 Image', brand: 'alibaba', description: '支持文生图与多参考图编辑。', match: /^wan2\.7-image$/ },
  { key: 'qwen-audio-3.1-tts-flash', name: 'Qwen Audio 3.1 TTS Flash', brand: 'alibaba', description: '使用系统音色朗读文本。', match: /^qwen-audio-3\.1-tts-flash$/ },
  { key: 'cosyvoice-v3.5-flash', name: 'CosyVoice 3.5 Flash', brand: 'alibaba', description: '使用已在百炼创建的音色朗读文本。', match: /^cosyvoice-v3\.5-flash$/ },
  { key: 'flux-3-image', name: 'FLUX.3 Image', brand: 'flux', description: 'Black Forest Labs 最新的写实模型。', match: /^flux[.-]3-image$/ },
  { key: 'flux-2-pro', name: 'FLUX.2 Pro', brand: 'flux', description: '写实细节清晰，贴合提示词。', match: /^flux[.-]2-pro$/ },
  { key: 'seedream-4.5', family: 'seedream', name: 'Seedream 4.5', brand: 'bytedance', description: '上一代 Seedream，写实感强。', match: /^(doubao-)?seedream-4[.-]5(-\d+)?$/ },
  { key: 'seedance-2.5', family: 'seedance', name: 'Seedance 2.5', brand: 'bytedance', description: '多镜头视频，原生音频，可用多种参考素材。', match: /^(doubao-)?seedance-2[.-]5(-\d+)?$/ },
  { key: 'seedance-2.0', family: 'seedance', name: 'Seedance 2.0', brand: 'bytedance', description: '字节以参考素材驱动的视频模型。', match: /^(doubao-)?seedance-2[.-]0(-\d+)?$/ },
  { key: 'seedance-2.0-fast', family: 'seedance', name: 'Seedance 2.0 Fast', brand: 'bytedance', description: '更快、更便宜的 Seedance 2.0。', match: /^(doubao-)?seedance-2[.-]0-fast(-\d+)?$/ },
  { key: 'veo-3.1', name: 'Veo 3.1', brand: 'gemini', description: 'Google 的电影感视频，带声音。', match: /^veo-3\.1(-.*)?$/ },
  { key: 'sora-2-pro', name: 'Sora 2 Pro', brand: 'openai', description: 'OpenAI 的高保真视频，带音频。', match: /^sora-2-pro$/ },
  { key: 'kling-4.0', family: 'kling', name: 'Kling 4.0', brand: 'kling', description: '最长 30 秒，原生音频，多参考控制。', match: /^kling-v?4(?:[.-]0)?(?:-(?:text|image|reference)-to-video)?$/ },
  { key: 'kling-4.0-flash', family: 'kling', name: 'Kling 4.0 Flash', brand: 'kling', description: '更快、更便宜的可灵 4.0，720p。', match: /^kling-v?4(?:[.-]0)?-flash(?:-(?:text|image|reference)-to-video)?$/ },
  { key: 'kling-3.0', family: 'kling', name: 'Kling 3.0', brand: 'kling', description: '动作真实，最高 4K。', match: /^kling-v?3(?:[.-]0)?(?:-(?:std|pro|text-to-video|image-to-video))?$/ },
  { key: 'kling-3.0-omni', family: 'kling', name: 'Kling 3.0 Omni', brand: 'kling', description: '以参考图驱动的可灵 3.0。', match: /^(?:kling-v?3(?:[.-]0)?-omni|kling-o3)(?:-(?:text|image|reference)-to-video)?$/ },
  { key: 'kling-3.0-turbo', family: 'kling', name: 'Kling 3.0 Turbo', brand: 'kling', description: '更快、成本更低的可灵 3.0。', match: /^kling-v?3(?:[.-]0)?-turbo(?:-(?:text|image)-to-video)?$/ },
  { key: 'minimax-h3-image', name: 'MiniMax H3 Image', brand: 'minimax', description: '文生图与多图编辑，支持最多 16 张参考图。', match: /^minimax-h3-image$/ },
  { key: 'minimax-h3-image-highspeed', name: 'MiniMax H3 Image Highspeed', brand: 'minimax', description: '快速图片生成与编辑。', match: /^minimax-h3-image-highspeed$/ },
  { key: 'minimax-h3-lite', name: 'MiniMax H3 Lite', brand: 'minimax', description: '支持 480p 和 768p 的轻量视频模型。', match: /^minimax-h3-lite$/ },
  { key: 'minimax-h3-highspeed', name: 'MiniMax H3 Highspeed', brand: 'minimax', description: '生成 4–15 秒视频。', match: /^minimax-h3-highspeed$/ },
  { key: 'minimax-h3-max', name: 'MiniMax H3 Max', brand: 'minimax', description: '生成 5–15 秒视频。', match: /^minimax-h3-max$/ },
  { key: 'minimax-h3', name: 'MiniMax H3', brand: 'minimax', description: '生成 4–15 秒视频，最高支持 2K。', match: /^minimax-h3$/ },
  { key: 'viduq4-preview', family: 'vidu-q4', name: 'Vidu Q4 Preview', description: '最高 4K，可用 15 张参考图和 3 段参考音频。', match: /^viduq4-preview$/ },
  { key: 'viduq3-pro', family: 'vidu-q3', name: 'Vidu Q3 Pro', description: 'Vidu Q3 旗舰，原生音频，支持首尾帧。', match: /^viduq3-pro$/ },
  { key: 'viduq3-pro-fast', family: 'vidu-q3', name: 'Vidu Q3 Pro Fast', description: '更快的 Vidu Q3 Pro，用于图生和首尾帧视频。', match: /^viduq3-pro-fast$/ },
  { key: 'viduq3-turbo', family: 'vidu-q3', name: 'Vidu Q3 Turbo', description: '快速的 Vidu Q3，支持文生、首尾帧和参考图。', match: /^viduq3-turbo$/ },
  { key: 'viduq3-drama', family: 'vidu-q3', name: 'Vidu Q3 Drama', description: '参考生视频，针对多角色对话场景调过。', match: /^viduq3-drama$/ },
  { key: 'viduq3-ad', family: 'vidu-q3', name: 'Vidu Q3 Ad', description: '参考生视频，针对短广告的节奏调过。', match: /^viduq3-ad$/ },
  { key: 'viduq3-mix', family: 'vidu-q3', name: 'Vidu Q3 Mix', description: '均衡的通用 Vidu Q3 参考生视频。', match: /^viduq3-mix$/ },
  { key: 'viduq3', family: 'vidu-q3', name: 'Vidu Q3', description: '多镜头一致的参考生视频，原生音频。', match: /^viduq3$/ },
  { key: 'happywan-prime', family: 'happywan', name: 'HappyWan Prime', brand: 'alibaba', description: '阿里 HappyWan 旗舰优速版，2–45 秒，支持首尾帧、全模态参考、视频编辑与延长。', match: /^happywan(?:-(?:1\.0|global))?-prime(?:-(?:text-to-video|image-to-video|reference-video|video-edit|video-extend|t2v|i2v|r2v))?$/ },
  { key: 'happywan', family: 'happywan', name: 'HappyWan', brand: 'alibaba', description: '阿里全能视频模型，2–45 秒，支持独立尾帧、50 图多模态参考、视频编辑与延长。', match: /^happywan(?:-(?:1\.0|standard|global-standard))?(?:-(?:text-to-video|image-to-video|reference-video|video-edit|video-extend|t2v|i2v|r2v))?$/ },
  { key: 'happyhorse-1.1', family: 'happyhorse', name: 'HappyHorse 1.1', brand: 'alibaba', description: '阿里的视频模型，支持文生、图生和参考生。', match: /^happyhorse-1\.1(-.*)?$/ },
  { key: 'magi-2', name: 'MAGI-2', description: 'Sand.ai 1080p 视频模型，4–30 秒，原生音频与全模态参考。', match: /^magi-2(?:-global|-(?:text|image|reference)-to-video)?$/ },
  { key: 'seedance-2.0-mini', family: 'seedance', name: 'Seedance 2.0 Mini', brand: 'bytedance', description: '轻量 Seedance，适合快速出草稿。', match: /^(doubao-)?seedance-2[.-]0-mini(-\d+)?$/ },
  { key: 'happyhorse-1.0', family: 'happyhorse', name: 'HappyHorse 1.0', brand: 'alibaba', description: '较早的 HappyHorse 版本。', match: /^happyhorse-1\.0(-.*)?$/ },
  // Speech. `-hd` is stripped as a size variant before matching, so the HD id lands on the base pattern.
  { key: 'seed-audio-1.5', name: 'Seed Audio 1.5', brand: 'bytedance', description: '对白、音效、配乐一次生成，最长 6 分钟，可拆分音轨。', match: /^(doubao-|dola-)?seed-audio-1[.-]5(?:-\d+|-(?:video-voice-over|video-dubbing|separation))?$/ },
  { key: 'minimax-speech-2.8-turbo', family: 'minimax-speech', name: 'MiniMax Speech 2.8 Turbo', brand: 'minimax', description: '快速、低价的语音，中文音色多。', match: /^(?:minimax-)?speech-2[.-]8-turbo$/ },
  { key: 'minimax-speech-2.8-hd', family: 'minimax-speech', name: 'MiniMax Speech 2.8 HD', brand: 'minimax', description: '表现力最强的 MiniMax 语音，支持停顿和叹气标记。', match: /^(?:minimax-speech-2[.-]8|speech-2[.-]8-hd)$/ },
  { key: 'seed-tts-2.0', name: 'Seed TTS 2.0', brand: 'bytedance', description: '豆包语音，中文音色和方言表现力强。', match: /^(doubao-)?seed-tts-2[.-]0$/ },
  { key: 'gpt-4o-mini-tts', family: 'openai-tts', name: 'GPT-4o mini TTS', brand: 'openai', description: 'OpenAI 语音，可用口语指令调整语气。', match: /^gpt-4o-mini-tts(-\d{4}-\d{2}-\d{2})?$/ },
  { key: 'tts-1', family: 'openai-tts', name: 'TTS-1', brand: 'openai', description: 'OpenAI 经典文字转语音，HD 版音质更高。', match: /^tts-1(-hd)?(-\d+)?$/ },
];

function identity(id: string) {
  // Video automatic route ids can carry a protocol prefix; :save is a suffix.
  return normalizedModelId(id).replace(/^[^:]+:(?=.+:|(?:seedance|veo|sora|kling|happyhorse|happywan|magi|minimax|doubao)-)/, '');
}
// 尺寸 / 档位后缀与 modelVariants 的 SUFFIXES 一致：-1k、-2k、-4k、-hd、-vip、:save。
function baseId(id: string) { return identity(id).replace(/(?:(?:-(?:1k|2k|4k|hd|vip))|:save)+$/g, ''); }
export function modelCatalog(id: string) {
  const rank = catalog.findIndex(entry => entry.match.test(baseId(id)));
  return rank < 0 ? undefined : { ...catalog[rank], rank };
}

// 按模型名认厂商，图片、视频、音频、对话都走这一张表；聚合商的厂商前缀（tencent/hy4-flash）看 vendorBrands。
const brandRules: [RegExp, ModelBrand][] = [
  [/^(seed|doubao|dola-|jimeng)/, 'bytedance'],
  [/^claude/, 'anthropic'],
  [/^(gpt|o[134](-|$)|chatgpt|dall-?e|sora|tts-1|whisper|text-(embedding|davinci|curie|babbage|ada)|davinci|babbage)/, 'openai'],
  [/^(gemini|gemma|nano-banana)/, 'gemini'],
  [/^(veo|imagen)/, 'google'],
  [/^deepseek/, 'deepseek'],
  [/^(qwen|qwq|wan(x|-?\d)|happyhorse|happywan|tongyi)/, 'alibaba'],
  [/^(kimi|moonshot)/, 'moonshot'],
  [/^(glm|chatglm|cogview|cogvideo)/, 'zhipu'],
  [/^(minimax|minmax|hailuo|abab)/, 'minimax'],
  [/^kling/, 'kling'],
  [/^(mj-|midjourney|niji)/, 'midjourney'],
  [/^flux/, 'flux'],
  [/^(hunyuan|hy\d)/, 'hunyuan'],
  [/^vidu/, 'vidu'],
  [/^suno/, 'suno'],
  [/^udio/, 'udio'],
  [/^tripo/, 'tripo'],
  [/^meshy/, 'meshy'],
  [/^pixverse/, 'pixverse'],
  [/^luma/, 'luma'],
  [/^pika/, 'pika'],
  [/^ideogram/, 'ideogram'],
  [/^recraft/, 'recraft'],
  [/^(stable-|stability|sd3|sdxl)/, 'stability'],
  [/^krea/, 'krea'],
  [/^topaz/, 'topazlabs'],
  [/^grok/, 'xai'],
  [/^(mistral|mixtral|codestral|magistral|pixtral|devstral)/, 'mistral'],
  [/^runway/, 'runway'],
  [/^llama/, 'meta'],
];
const vendorBrands: Record<string, ModelBrand> = {
  tencent: 'tencent', google: 'google', 'x-ai': 'xai', xai: 'xai', mistralai: 'mistral', moonshotai: 'moonshot',
  'meta-llama': 'meta', anthropic: 'anthropic', openai: 'openai', deepseek: 'deepseek', bytedance: 'bytedance', qwen: 'alibaba', minimax: 'minimax',
};

/** Brand inference is independent of catalog names and display ordering. */
export function modelBrand(id: string | undefined): ModelBrand | undefined {
  if (!id) return undefined;
  const tail = normalizedModelId(id);
  const vendor = id.includes('/') ? id.split('/')[0].toLowerCase() : '';
  return modelCatalog(id)?.brand
    ?? brandRules.find(([prefix]) => prefix.test(tail))?.[1]
    ?? vendorBrands[vendor];
}
function variantRank(id: string) {
  const value = identity(id);
  const size = /-2k/.test(value) ? 1 : /-4k/.test(value) ? 2 : /-hd/.test(value) ? 3 : 0;
  return size * 4 + (value.includes(':save') ? 1 : 0) + (value.endsWith('-vip') ? 2 : 0);
}
export function sortModels<T extends { id: string }>(models: readonly T[]): T[] {
  return [...models].sort((a, b) => {
    const first = modelCatalog(a.id), second = modelCatalog(b.id);
    return (first?.rank ?? Infinity) - (second?.rank ?? Infinity)
      || (first && second ? variantRank(a.id) - variantRank(b.id) : 0);
  });
}

/** 菜单与按钮上的模型名：品牌图标已表明厂商，去掉配置名里的「厂商: 」前缀；没起名（名称就是 id）时用目录名。 */
export function modelDisplayName(model: { id: string; name?: string | null }): string {
  // 去掉前缀后若只剩通用词开头（词元跳动的「Kling: Video 4.0」），保留品牌名。
  const rawName = model.name?.trim() ?? '';
  const bareId = (model.id ?? '').replace(/^models\//, '');
  const isUneditedId = !rawName || rawName === model.id || rawName.replace(/^models\//, '') === bareId;
  const named = !isUneditedId
    ? rawName.replace(/^([^:]{2,40}):\s+(?=((?:Video|Image)\b)?)/,
      (_match, vendor: string, generic?: string) => (generic ? `${vendor} ` : ''))
    : '';
  return named || modelCatalog(model.id)?.name || bareId;
}
