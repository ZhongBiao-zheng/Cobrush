/**
 * 设计漂移守卫 —— DESIGN.md 的硬约束执行层。
 *
 * 扫描 web/src 下所有非测试 tsx，按规则红灯。
 * 每条规则对应 DESIGN.md 的一个章节；改样式前先读 DESIGN.md。
 * 合理例外走 ALLOWLIST 逐条登记，不许扩大正则。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

declare const process: { cwd: () => string };

// Vitest stubs CSS imports, including ?raw; read CSS files to keep this guard effective.
const CSS_SOURCES = Object.fromEntries(
  Object.keys(import.meta.glob('../**/*.css')).map(path => [
    path, readFileSync(`${process.cwd()}/src/${path.slice(3)}`, 'utf-8'),
  ]),
);
const tokens = CSS_SOURCES['../styles/tokens.css'];

// Vite 在 transform 期把全部非测试 tsx 以纯文本内联进来——不依赖 node API，
// tsconfig 只需 vite/client 类型（src/vite-env.d.ts）。
const RAW_SOURCES = import.meta.glob(['../**/*.tsx', '../../../plugins/*/ui/**/*.tsx', '../../../plugins/*/host/**/*.tsx'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

interface AllowEntry {
  file: string; // 相对 src/ 的路径
  pattern: string; // 命中行需包含的片段
  reason: string;
}

const ALLOWLIST: AllowEntry[] = [
  {
    file: 'components/AppShell.tsx',
    pattern: 'brand-wordmark font-display text-2xl',
    reason: '品牌字标 "Cobrush" 固定 24px serif —— 唯一介于 base 与 display 之间的例外',
  },
  {
    file: 'components/reactbits/DotField.tsx',
    pattern: "gradientFrom = '#",
    reason: 'React Bits 官方组件原样引入的默认值；首页调用时传主题色（.home-dot-grid-palette）',
  },
  {
    file: 'components/reactbits/DotField.tsx',
    pattern: "gradientTo = '#",
    reason: 'React Bits 官方组件原样引入的默认值；首页调用时传主题色（.home-dot-grid-palette）',
  },
  {
    file: 'components/reactbits/DotField.tsx',
    pattern: "glowColor = '#",
    reason: 'React Bits 官方组件原样引入的默认值；首页调用时传主题色（.home-dot-grid-palette）',
  },
  {
    file: 'components/ui/icons.tsx',
    pattern: "from '@hugeicons/",
    reason: '图标注册表是图标库的唯一入口',
  },
];

const FILES = Object.entries(RAW_SOURCES)
  .filter(([path]) => !path.endsWith('.test.tsx'))
  .map(([path, content]) => ({
    rel: path.replace(/^\.\.\//, ''),
    lines: content.split('\n'),
  }));

function findViolations(rule: RegExp): string[] {
  const hits: string[] = [];
  for (const { rel, lines } of FILES) {
    lines.forEach((line: string, i: number) => {
      const m = line.match(rule);
      if (!m) return;
      const allowed = ALLOWLIST.some(
        (a) => a.file === rel && line.includes(a.pattern),
      );
      if (allowed) return;
      hits.push(`${rel}:${i + 1}  ${line.trim().slice(0, 120)}`);
    });
  }
  return hits;
}

function assertClean(rule: RegExp, designRef: string) {
  const hits = findViolations(rule);
  expect(
    hits,
    `${hits.length} 处违反 ${designRef}：\n${hits.join('\n')}`,
  ).toEqual([]);
}

describe('设计漂移守卫（DESIGN.md 硬约束）', () => {
  it('字体必须本地打包，不依赖 Google Fonts CDN', () => {
    expect(tokens).toContain('--font-sans:');
    const violations = Object.entries({ ...RAW_SOURCES, ...CSS_SOURCES })
      .filter(([path]) => !path.endsWith('.test.tsx'))
      .filter(([, source]) => /fonts\.(?:googleapis|gstatic)\.com/.test(source))
      .map(([path]) => path);
    expect(violations).toEqual([]);
  });

  it('正文优先使用 Inter 与 Noto Sans SC，确保中英字体跨平台一致', () => {
    const families = tokens.match(/--font-sans:\s*([^;]+);/)?.[1]
      .split(',').map(family => family.trim().replace(/["']/g, ''));
    expect(families?.slice(0, 2)).toEqual(['Inter Variable', 'Noto Sans SC Variable']);
  });

  it('扫描器覆盖全部组件源码（glob 失效会让守卫静默空转）', () => {
    expect(FILES.length).toBeGreaterThanOrEqual(30);
  });

  it('禁硬编码 hex 色 —— 颜色必须走 token（DESIGN.md § Color）', () => {
    assertClean(
      /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})\b/,
      'DESIGN.md § Color（语义 token，无裸 hex）',
    );
  });

  it('禁裸 rgba()/rgb() —— 玻璃/遮罩走 --glass/--scrim（DESIGN.md § Elevation）', () => {
    assertClean(/\brgba?\(/, 'DESIGN.md § Elevation（bg-glass / bg-scrim / border token）');
  });

  it('禁任意值字号 text-[Npx]（DESIGN.md § Typography 字阶四档）', () => {
    assertClean(/text-\[\d+(?:\.\d+)?px\]/, 'DESIGN.md § Typography（xs/sm/base/display 四档）');
  });

  it('禁 text-lg/xl/2xl/3xl/4xl —— 唯一大跳跃是 text-display（DESIGN.md § Typography）', () => {
    assertClean(
      /\btext-(?:lg|xl|2xl|3xl|4xl)\b/,
      'DESIGN.md § Typography（区块标题用 text-base font-medium，hero 用 text-display）',
    );
  });

  it('禁 shadow-* —— 深度靠玻璃不靠阴影（DESIGN.md § Elevation）', () => {
    assertClean(/\bshadow-(?!none\b)/, 'DESIGN.md § Elevation（阴影全禁，浮层用玻璃配方）');
  });

  it('禁 rounded-[…] 与 bg-gradient（DESIGN.md § Layout / 反 AI Slop）', () => {
    assertClean(
      /rounded-\[|bg-gradient/,
      'DESIGN.md § Layout（圆角 6/10/16/20/full 层级）+ 反 AI Slop（无渐变）',
    );
  });

  it('禁杂牌 backdrop-blur —— 只许 backdrop-blur-glass（DESIGN.md § Elevation）', () => {
    assertClean(
      /backdrop-blur-(?:xs|sm|md|lg|xl|2xl|3xl)\b/,
      'DESIGN.md § Elevation（统一 28px 玻璃模糊）',
    );
  });

  it('动效只用 motion：不引其他动画库（DESIGN.md § Motion）', () => {
    assertClean(/from ['"](?:gsap|@gsap\/|framer-motion|react-spring|@react-spring\/)/, 'DESIGN.md § Motion（JS 动画只走 lib/motion 与 motion/react）');
  });

  it('禁 transition-all 与内联 CSS transition —— 只过渡要动的属性（DESIGN.md § Motion）', () => {
    assertClean(/\btransition-all\b|transition:\s*['"`]/, 'DESIGN.md § Motion（写具体属性，时长曲线走 token）');
  });

  it('过渡时长只走三档，曲线只走 token（DESIGN.md § Motion）', () => {
    assertClean(
      /\bduration-(?!150\b|200\b|300\b|0\b)|\bease-\[|\bease-in(?!-out)\b/,
      'DESIGN.md § Motion（duration-150/200/300；ease-out / ease-in-out / 默认 subtle，不用 ease-in）',
    );
  });

  it('图标只从 components/ui/icons 导入（DESIGN.md § 图标）', () => {
    assertClean(/from ['"](?:lucide-react|@hugeicons\/)/, 'DESIGN.md § 图标（语义注册表是唯一入口）');
  });

  it('图标尺寸只走 size 四档，不写尺寸类、数字尺寸与描边（DESIGN.md § 图标）', () => {
    assertClean(
      /<(?:[A-Za-z_]\w*\.)?(?:[A-Z]\w*)?(?:Icon|icon)\b(?<!HugeiconsIcon)(?<!RatioIcon)(?<!SwapIcon)[^>]*(?:className=[^>]*?[\s"'`{](?:size|h|w)-[\d.]+(?=[\s"'`}])|strokeWidth=|\bsize=\{\d)/,
      'DESIGN.md § 图标（size="sm|md|lg|xl"，描边由注册表固定）',
    );
  });
});
