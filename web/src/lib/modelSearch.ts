import { modelBrand, modelCatalog, type ModelBrand } from './modelCatalog';
import { modelPickerName } from './modelVariants';
import { selectionImageCaps } from './modelRoutes';
import { supportsGptImage26 } from './imageControlCaps';
import type { KeyModel, KeyView } from '@/api/keys';
import { keyName } from './providerLabels';

/** 品牌中英文常用别名（只放厂商/品牌名本身，不放具体子产品线名，避免搜 sedance 串出 Seedream 或搜 sora 串出 GPT Image）。 */
const BRAND_ALIASES: Partial<Record<ModelBrand, string[]>> = {
  openai: ['openai'],
  gemini: ['gemini', 'google', '谷歌'],
  google: ['google', '谷歌'],
  bytedance: ['bytedance', '字节', '豆包', '即梦', 'doubao', 'jimeng'],
  kling: ['kling', '可灵', '快手'],
  midjourney: ['midjourney', 'mj', 'niji'],
  alibaba: ['alibaba', '阿里', '通义', '千问', '万相', '百炼', 'qwen', 'wan', 'wanx'],
  minimax: ['minimax', '海螺', 'hailuo'],
  flux: ['flux', 'bfl', 'black forest'],
  vidu: ['vidu', '生数'],
  xai: ['xai'],
  anthropic: ['anthropic', 'claude'],
  deepseek: ['deepseek', '深度求索'],
  moonshot: ['moonshot', 'kimi', '月之暗面'],
  zhipu: ['zhipu', '智谱', 'glm'],
  hunyuan: ['hunyuan', '混元', '腾讯', 'tencent'],
  tencent: ['tencent', '腾讯', '混元'],
  runway: ['runway'],
  luma: ['luma'],
  pika: ['pika'],
  ideogram: ['ideogram'],
  recraft: ['recraft'],
  suno: ['suno'],
  udio: ['udio'],
  meta: ['meta'],
};

/** 特定模型族的中文口语别名（按模型 ID 精确挂接，不污染同厂其他模型）。 */
const MODEL_ID_ALIASES: [RegExp, string[]][] = [
  [/nano-banana|gemini-.*-image/i, ['香蕉', '纳米香蕉', 'banana', 'nano']],
  [/gpt-image|chatgpt/i, ['gpt', 'chatgpt']],
  [/sora/i, ['sora']],
  [/veo/i, ['veo']],
  [/seedream/i, ['seedream']],
  [/seedance/i, ['seedance']],
  [/grok/i, ['grok']],
];

const MODALITY_KEYWORDS: Record<string, string[]> = {
  image: ['图片', '生图', '画图', '文生图', '图生图', 'image', 'img'],
  video: ['视频', '生视频', '文生视频', '图生视频', 'video', 'vid'],
  audio: ['音频', '语音', '音乐', '配音', 'tts', 'audio', 'speech', 'song'],
  text: ['对话', '文本', '聊天', 'text', 'chat', 'llm'],
};

/** 标准 QWERTY 键盘物理坐标（行, 列），用于按错邻键时降低替换代价（如 goy → gpt）。 */
const KEY_ROWS: { chars: string; offset: number }[] = [
  { chars: '1234567890', offset: -0.25 },
  { chars: 'qwertyuiop', offset: 0 },
  { chars: 'asdfghjkl', offset: 0.25 },
  { chars: 'zxcvbnm', offset: 0.75 },
];

const KEY_POS = new Map<string, [number, number]>();
KEY_ROWS.forEach((row, y) => {
  for (let i = 0; i < row.chars.length; i += 1) {
    KEY_POS.set(row.chars[i], [y, i + row.offset]);
  }
});

function substitutionCost(a: string, b: string): number {
  if (a === b) return 0;
  const pa = KEY_POS.get(a);
  const pb = KEY_POS.get(b);
  if (!pa || !pb) return 1;
  const dist = Math.hypot(pa[0] - pb[0], pa[1] - pb[1]);
  if (dist <= 1.15) return 0.42;
  if (dist <= 1.6) return 0.72;
  return 1;
}

/** 结合 QWERTY 邻键距离与重复按键容错的加权 Damerau-Levenshtein 距离。 */
export function keyboardEditDistance(query: string, target: string): number {
  const m = query.length;
  const n = target.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i][0] = i * 0.85;
  for (let j = 0; j <= n; j += 1) dp[0][j] = j * 0.85;

  for (let i = 1; i <= m; i += 1) {
    const qc = query[i - 1];
    for (let j = 1; j <= n; j += 1) {
      const tc = target[j - 1];
      const sub = dp[i - 1][j - 1] + substitutionCost(qc, tc);
      // 连击重字（如 gptt / seeed）或漏双写字母（如 sedance）给更低增删代价。
      const delCost = i > 1 && qc === query[i - 2] ? 0.4 : 0.85;
      const insCost = j > 1 && tc === target[j - 2] ? 0.4 : 0.85;
      let best = Math.min(sub, dp[i - 1][j] + delCost, dp[i][j - 1] + insCost);
      if (i > 1 && j > 1 && qc === target[j - 2] && query[i - 2] === tc) {
        best = Math.min(best, dp[i - 2][j - 2] + 0.45);
      }
      dp[i][j] = best;
    }
  }
  return dp[m][n];
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff.]+/)
    .flatMap(part => {
      if (!part) return [];
      // 同时拆分字母与版本号（如 viduq4 → viduq4 + viduq + 4，seedream5.0 → seedream + 5.0）
      const pieces = [part];
      const dotSplit = part.split('.').filter(Boolean);
      if (dotSplit.length > 1) pieces.push(...dotSplit);
      const alphaNum = part.match(/[a-z]+|[0-9]+(?:\.[0-9]+)?|[\u4e00-\u9fff]+/g);
      if (alphaNum && alphaNum.length > 1) pieces.push(...alphaNum);
      return pieces;
    });
}

function isAsciiLetters(s: string): boolean {
  return /^[a-z]+$/.test(s);
}

function isPureNumeric(s: string): boolean {
  return /^[0-9.]+$/.test(s);
}

/** 有序子序列匹配（要求高紧凑度或命中多个词首，避免无关长串乱匹配）。 */
function subsequenceScore(query: string, words: string[], compact: string): number {
  if (query.length < 2) return 0;
  // 1) 首字母缩写匹配（如 gi → GPT Image, nbp → Nano Banana Pro, sd → Seedream）
  const initials = words.map(w => w[0]).join('');
  if (initials.startsWith(query)) return 0.85;
  if (initials.includes(query)) return 0.78;

  // 2) 紧凑字符子序列，只允许在较短窗口内跨字符，且首字符必须落在某个词首
  let qi = 0;
  let firstIdx = -1;
  let lastIdx = -1;
  let wordBoundaryHits = 0;
  const wordStarts = new Set<number>();
  let cursor = 0;
  for (const w of words) {
    wordStarts.add(cursor);
    cursor += w.length;
  }
  for (let ti = 0; ti < compact.length && qi < query.length; ti += 1) {
    if (compact[ti] === query[qi]) {
      if (qi === 0 && !wordStarts.has(ti)) continue;
      if (firstIdx < 0) firstIdx = ti;
      lastIdx = ti;
      if (wordStarts.has(ti)) wordBoundaryHits += 1;
      qi += 1;
    }
  }
  if (qi < query.length || firstIdx < 0) return 0;
  const span = lastIdx - firstIdx + 1;
  const density = query.length / span;
  // 至少命中 2 个词首，或者跨度非常紧凑（例如 g26 命中 gpt26 / seed5 命中 seedream5）
  if (wordBoundaryHits >= 2 && density >= 0.32) return 0.76 + Math.min(0.08, density * 0.1);
  if (density >= 0.55) return 0.74 + Math.min(0.08, (density - 0.55) * 0.15);
  return 0;
}

/** 单个查询 token 对一组目标词的最高匹配分（0 表示不命中，1 表示完全精确命中）。 */
function scoreTokenAgainstField(token: string, rawText: string, words: string[], allowFuzzy: boolean): number {
  if (!rawText) return 0;
  const lower = rawText.toLowerCase();
  const compact = lower.replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
  const compactToken = token.replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');

  // 1. 精确词与前缀
  let best = 0;
  for (const w of words) {
    if (w === token) return 1;
    if (w.startsWith(token)) {
      const ratio = token.length / w.length;
      best = Math.max(best, 0.9 + ratio * 0.08);
    }
  }
  if (best >= 0.9) return best;

  // 2. 连续子串（含汉字、版本号、连写词如 nanobanana / gptimage）
  if (lower.includes(token)) {
    return Math.max(best, 0.86);
  }
  if (compactToken.length >= 2 && compact.includes(compactToken)) {
    return Math.max(best, 0.84);
  }

  // 3. 缩写与紧凑子序列（仅主字段/品牌别名启用，简介与供应商名不做跨词缩写避免噪声）
  if (allowFuzzy && compactToken.length >= 2 && !isPureNumeric(compactToken)) {
    best = Math.max(best, subsequenceScore(compactToken, words, compact));
  }

  // 4. QWERTY 邻键加权模糊匹配（纯数字与过短词不模糊，防止噪声）
  if (!allowFuzzy || !isAsciiLetters(token) || token.length < 3) return best;

  // 按词长收紧归一化容错阈值：短词支持双邻键（如 goy→gpt=0.28），长词挡住同厂近形串线（如 sedance→seedream=0.33）。
  const maxNorm = token.length === 3 ? 0.32 : token.length <= 5 ? 0.3 : 0.28;

  for (const w of words) {
    if (!isAsciiLetters(w) || w.length < 3) continue;
    // 候选比较对象：完整词 + 当词更长时取等长与 +1 前缀（支持输入前段打错如 sedan → seedance）
    const candidates = [w];
    if (w.length > token.length) {
      candidates.push(w.slice(0, token.length));
      if (w.length > token.length + 1) candidates.push(w.slice(0, token.length + 1));
    }
    for (let ci = 0; ci < candidates.length; ci += 1) {
      const cand = candidates[ci];
      if (Math.abs(cand.length - token.length) > Math.max(1, Math.floor(token.length * 0.4))) continue;
      // 长度 3 时至少有 1 个字符相同，或是极近邻键替换，防止 3 个完全不相关的近邻键凑巧误中
      const dist = keyboardEditDistance(token, cand);
      const denom = Math.max(token.length, cand.length);
      const norm = dist / denom;
      // 长度为 3 且同时错 2 位（dist > 0.6）时，要求首字符匹配（如 goy→gpt），避免首尾双错误伤短词（如 gif→vid）。
      if (token.length === 3 && dist > 0.6 && token[0] !== cand[0]) continue;
      if (norm <= maxNorm) {
        // 完整词匹配略优于截断前缀匹配
        const prefixPenalty = ci === 0 ? 0 : 0.04;
        const fuzzyScore = 0.72 * (1 - norm / (maxNorm + 0.15)) - prefixPenalty;
        best = Math.max(best, fuzzyScore);
      }
    }
  }

  return best;
}

export interface SearchableModelChoice {
  key: KeyView;
  model: KeyModel;
  modality: string;
}

interface SearchDoc {
  primaryText: string;
  primaryWords: string[];
  aliasText: string;
  aliasWords: string[];
  secondaryText: string;
  secondaryWords: string[];
}

function buildDoc(choice: SearchableModelChoice): SearchDoc {
  const entry = modelCatalog(choice.model.id);
  const pickerName = modelPickerName(choice.model, (choice.key.models ?? []).map(m => m.id));
  const brand = modelBrand(choice.model.id);
  const modelAliases = MODEL_ID_ALIASES
    .filter(([pattern]) => pattern.test(choice.model.id))
    .flatMap(([, words]) => words);
  const aliases = [...(brand ? BRAND_ALIASES[brand] ?? [brand] : []), ...modelAliases];
  const modalityWords = MODALITY_KEYWORDS[choice.modality] ?? [];
  const primaryText = [pickerName, choice.model.name, choice.model.id, entry?.name ?? ''].filter(Boolean).join(' ');
  const aliasText = aliases.join(' ');
  const gif = choice.modality === 'image' && supportsGptImage26(choice.model.id)
    && selectionImageCaps(choice.key, choice.model.id).gifOutput;
  const secondaryText = [entry?.description ?? '', gif && 'GIF 动图', keyName(choice.key), ...modalityWords].filter(Boolean).join(' ');
  return {
    primaryText,
    primaryWords: [...new Set(tokenize(primaryText))],
    aliasText,
    aliasWords: [...new Set(tokenize(aliasText))],
    secondaryText,
    secondaryWords: [...new Set(tokenize(secondaryText))],
  };
}

/** 计算模型与搜索串的相关度分（0 表示不匹配）。多词采用全词命中（AND），按主字段/别名/简介加权。 */
export function scoreModelChoice(choice: SearchableModelChoice, rawQuery: string): number {
  const trimmed = rawQuery.trim().toLowerCase();
  if (!trimmed) return 1;

  const queryTokens = trimmed.split(/\s+/).filter(Boolean);
  if (queryTokens.length === 0) return 1;

  const doc = buildDoc(choice);
  let total = 0;

  for (const token of queryTokens) {
    const primary = scoreTokenAgainstField(token, doc.primaryText, doc.primaryWords, true);
    const alias = scoreTokenAgainstField(token, doc.aliasText, doc.aliasWords, true) * 0.88;
    // 简介和供应商名只做精确/子串，避免用模糊编辑距离在长中文简介里产生噪音
    const secondary = scoreTokenAgainstField(token, doc.secondaryText, doc.secondaryWords, false) * 0.72;
    const tokenBest = Math.max(primary, alias, secondary);
    if (tokenBest < 0.25) return 0;
    total += tokenBest;
  }

  // 多词查询额外奖励整串连续命中（如 "gpt image" / "nano banana"）
  let bonus = 0;
  if (queryTokens.length > 1 && doc.primaryText.toLowerCase().includes(trimmed)) {
    bonus = 0.08;
  }
  return total / queryTokens.length + bonus;
}

/** 过滤并按匹配度降序排列；同分保持原始展示顺序。 */
export function filterAndRankModels<T extends SearchableModelChoice>(choices: readonly T[], query: string): T[] {
  const trimmed = query.trim();
  if (!trimmed) return [...choices];
  return choices
    .map((choice, index) => ({ choice, index, score: scoreModelChoice(choice, trimmed) }))
    .filter(item => item.score > 0)
    .sort((a, b) => (b.score - a.score) || (a.index - b.index))
    .map(item => item.choice);
}
