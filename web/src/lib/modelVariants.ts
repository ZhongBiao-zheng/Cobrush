import { modelBrand, modelCatalog, type ModelBrand } from './modelCatalog';

/** 供应商详情页模型区：把一个供应商的模型 id 归成「系列 + 变体」。规则见供应商改版 SPEC B3。 */
export interface ModelVariant { id: string; label: string; isDefault: boolean }
export interface ModelSeries {
  key: string;
  name: string;
  brand?: ModelBrand;
  description?: string;
  /** `modelCatalog` 排名；未命中目录为 undefined。 */
  rank?: number;
  variants: ModelVariant[];
}

// 顺序即同一系列里变体的排序优先级；`-video-edit` 要排在 `-edit` 前面先匹配。
const SUFFIXES: [string, string][] = [
  ['-1k', '1K'], ['-2k', '2K'], ['-4k', '4K'], ['-hd', 'HD'], ['-vip', 'VIP'], [':save', 'save'],
  ['-t2v', '文生'], ['-i2v', '图生'], ['-r2v', '参考图'], ['-t2i', '文生'], ['-i2i', '图生'],
  ['-video-edit', '编辑'], ['-edit', '编辑'],
];

interface Parsed { id: string; stem: string; suffixes: number[] }

/** 从末尾反复剥离已知后缀，返回剥离后的 id 和按出现顺序排列的后缀下标。 */
function parse(id: string): Parsed {
  let stem = id;
  const found: number[] = [];
  for (;;) {
    const lower = stem.toLowerCase();
    const index = SUFFIXES.findIndex(([suffix]) => lower.endsWith(suffix) && lower.length > suffix.length);
    if (index < 0) break;
    found.unshift(index);
    stem = stem.slice(0, -SUFFIXES[index][0].length);
  }
  return { id, stem, suffixes: found };
}

function compareSuffixes(a: number[], b: number[]) {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

/** 默认变体：无后缀的标准版 > `-latest` / `-preview` > 字典序第一个。 */
function defaultScore(variant: Parsed) {
  if (variant.suffixes.length) return 2;
  return /-(?:latest|preview)$/i.test(variant.stem) ? 1 : 0;
}

/** 同一目录条目下的 id 可能主体不同（kling-v3-std / kling-v3-pro）：非默认主体的变体标签带上与默认主体相差的部分。 */
function stemLabel(stem: string, defaultStem: string) {
  if (stem === defaultStem) return '';
  const tokens = stem.split('-'), base = defaultStem.split('-');
  let shared = 0;
  while (shared < Math.min(tokens.length, base.length) && tokens[shared] === base[shared]) shared += 1;
  return tokens.slice(shared).join('-') || stem;
}

function buildSeries(key: string, members: Parsed[]): ModelSeries {
  const ordered = [...members].sort((a, b) => defaultScore(a) - defaultScore(b) || a.id.localeCompare(b.id));
  const head = ordered[0];
  const rest = ordered.slice(1).sort((a, b) => compareSuffixes(a.suffixes, b.suffixes) || a.id.localeCompare(b.id));
  const catalog = modelCatalog(head.id) ?? modelCatalog(head.stem);
  const variants = [head, ...rest].map(variant => {
    const parts = [stemLabel(variant.stem, head.stem), ...variant.suffixes.map(i => SUFFIXES[i][1])].filter(Boolean);
    return { id: variant.id, label: parts.join(' · ') || '默认', isDefault: variant === head };
  });
  return {
    key,
    name: catalog?.name ?? head.stem,
    brand: catalog?.brand ?? modelBrand(head.stem),
    description: catalog?.description,
    rank: catalog?.rank,
    variants,
  };
}

/** 先按 `modelCatalog` 归组，未命中的按剥离后缀后的 id 归组；目录系列按排名在前，其余按名称排序。 */
export function groupModelVariants(ids: readonly string[]): ModelSeries[] {
  const groups = new Map<string, Parsed[]>();
  for (const id of new Set(ids)) {
    const parsed = parse(id);
    const key = (modelCatalog(id) ?? modelCatalog(parsed.stem))?.key ?? parsed.stem;
    groups.set(key, [...(groups.get(key) ?? []), parsed]);
  }
  return [...groups].map(([key, members]) => buildSeries(key, members)).sort((a, b) =>
    (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.name.localeCompare(b.name));
}
