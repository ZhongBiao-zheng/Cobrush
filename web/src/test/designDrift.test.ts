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

const RAW_TS_SOURCES = import.meta.glob(['../**/*.ts', '../**/*.tsx'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

// 棘轮基线（2026-12-09 消融反复失败模式转守卫）：只减不增
const DUPLICATE_IMPORT_BASELINE = 8;
const PROCESS_ZHENGZAI_BASELINE = 11;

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
    file: 'components/reactbits/DotGrid.tsx',
    pattern: "baseColor = '#",
    reason: 'React Bits 官方组件原样引入的默认值；首页调用时传主题色（.home-dot-grid-palette）',
  },
  {
    file: 'components/reactbits/DotGrid.tsx',
    pattern: "activeColor = '#",
    reason: 'React Bits 官方组件原样引入的默认值；首页调用时传主题色（.home-dot-grid-palette）',
  },
  {
    file: 'components/ui/icons.tsx',
    pattern: "from '@hugeicons/",
    reason: '图标注册表是图标库的唯一入口',
  },
  {
    file: 'components/ui/sonner.tsx',
    pattern: "from 'sonner'",
    reason: 'Toaster 封装层是 sonner 唯一组件入口',
  },
  {
    file: 'components/Changelog.tsx',
    pattern: 'aria-hidden className="text-xs text-muted-foreground/40"',
    reason: '纯装饰性分隔符（aria-hidden），非可读正文',
  },
  {
    file: 'pages/settings/providers/RunningHub.tsx',
    pattern: 'API Key',
    reason: 'RunningHub 官方专有凭证区分名（存量基线）',
  },
  {
    file: 'pages/settings/providers/WebAccounts.tsx',
    pattern: 'API Key',
    reason: '网页版免密钥说明（存量基线）',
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

  it('禁 dark:/light: 分支类 —— 深浅主题由 tokens.css 语义 token 统一切换', () => {
    assertClean(
      /\b(?:dark|light):[a-zA-Z0-9[!_-]/,
      '语义 token 主题规范（禁止组件内 dark:/light: 变体）',
    );
  });

  it('页面不直接导入 sonner —— 统一经 lib/notify.ts 发送提示', () => {
    assertClean(
      /from ['"]sonner['"]/,
      '通知单入口规范（页面调用 lib/notify.ts，不直接导入 sonner）',
    );
  });

  it('12px 正文不得使用 text-muted-foreground/70 及更低透明度（确保 AA 对比度）', () => {
    assertClean(
      /\btext-xs\b[^\n]*\btext-muted-foreground\/(?:[1-6]\d|70)\b|\btext-muted-foreground\/(?:[1-6]\d|70)\b[^\n]*\btext-xs\b/,
      '文字透明度下限（12px 可读文字禁 <=70% 透明度）',
    );
  });

  it('中文小帽标签不加 tracking-label（0.18em 字距仅用于拉丁文案）', () => {
    assertClean(
      /tracking-label[^\n]*[\u4e00-\u9fff]/,
      '字距规范（中文标签禁用 tracking-label）',
    );
  });

  it('界面文案不泄露内部技术术语（Base URL / data root / viewer-server / 本地服务端 / API Key）', () => {
    const hits: string[] = [];
    const rule = /\b(?:Base URL|data root|viewer-server|API Key)\b|本地服务端/;
    for (const { rel, lines } of FILES) {
      lines.forEach((line: string, i: number) => {
        const trimmed = line.trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('{/*')) return;
        if (!rule.test(line)) return;
        const allowed = ALLOWLIST.some((a) => a.file === rel && line.includes(a.pattern));
        if (allowed) return;
        hits.push(`${rel}:${i + 1}  ${trimmed.slice(0, 120)}`);
      });
    }
    expect(
      hits,
      `${hits.length} 处违反界面用语规范（用「请求地址 / 数据目录 / Cobrush 服务 / 密钥」）：\n${hits.join('\n')}`,
    ).toEqual([]);
  });

  it('API 层（web/src/api/**）禁止反向导入 UI 组件或页面层（防循环依赖）', () => {
    const hits: string[] = [];
    const rule = /^\s*import\b.*from\s+['"](?:@\/(?:components|pages)\/|\.\.\/(?:components|pages)\/)/;
    for (const [path, content] of Object.entries(RAW_TS_SOURCES)) {
      const rel = path.replace(/^\.\.\//, '');
      if (!rel.startsWith('api/') || rel.includes('.test.')) continue;
      content.split('\n').forEach((line, i) => {
        if (rule.test(line)) hits.push(`${rel}:${i + 1}  ${line.trim().slice(0, 120)}`);
      });
    }
    expect(hits, `API 层反向依赖 UI 层（请将共享类型放回 api/ 或 schema/）：\n${hits.join('\n')}`).toEqual([]);
  });

  it('非测试源码中同一模块不重复 import（棘轮：只减不增）', () => {
    const hits: string[] = [];
    const importPat = /^\s*import\s+(type\s+)?.*?\s+from\s+['"]([^'"]+)['"]/;
    for (const [path, content] of Object.entries(RAW_TS_SOURCES)) {
      const rel = path.replace(/^\.\.\//, '');
      if (rel.includes('.test.')) continue;
      const seen = new Map<string, number>();
      content.split('\n').forEach((line, i) => {
        const m = line.match(importPat);
        if (!m) return;
        const key = `${m[1] ? 'type:' : 'val:'}${m[2]}`;
        if (seen.has(key)) {
          hits.push(`${rel}:${i + 1} 重复导入 ${m[2]}（首次在 L${seen.get(key)}）`);
        } else {
          seen.set(key, i + 1);
        }
      });
    }
    expect(
      hits.length,
      `重复 import 新增了 ${hits.length - DUPLICATE_IMPORT_BASELINE} 处：\n${hits.join('\n')}`,
    ).toBeLessThanOrEqual(DUPLICATE_IMPORT_BASELINE);
    expect(
      hits.length,
      `重复 import 已减少到 ${hits.length}，请把 DUPLICATE_IMPORT_BASELINE 改成 ${hits.length}`,
    ).toBe(DUPLICATE_IMPORT_BASELINE);
  });

  it('界面进程文案不用「正在X」，统一用「X中…」（棘轮：只减不增）', () => {
    const hits: string[] = [];
    const rule = /正在(?:导出|加载|保存|生成|上传|下载|检查|校验|处理|删除|导入|同步|复制|发送|提交|启动|重启|恢复|读取|检测)/;
    for (const { rel, lines } of FILES) {
      lines.forEach((line, i) => {
        const trimmed = line.trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('{/*')) return;
        if (rule.test(line)) hits.push(`${rel}:${i + 1}  ${trimmed.slice(0, 120)}`);
      });
    }
    expect(
      hits.length,
      `进程文案「正在X」新增了 ${hits.length - PROCESS_ZHENGZAI_BASELINE} 处（改用「X中…」）：\n${hits.join('\n')}`,
    ).toBeLessThanOrEqual(PROCESS_ZHENGZAI_BASELINE);
    expect(
      hits.length,
      `进程文案「正在X」已减少到 ${hits.length}，请把 PROCESS_ZHENGZAI_BASELINE 改成 ${hits.length}`,
    ).toBe(PROCESS_ZHENGZAI_BASELINE);
  });
});
