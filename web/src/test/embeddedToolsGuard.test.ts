/**
 * 嵌入式工具 UI 契约守卫 —— docs/design/embedded-tools.md 的自动化执行层。
 *
 * 确保当前与未来所有接入 `/tools` 工作区的原生/嵌入工具都声明布局与主题协议，
 * 遵循专注侧边全屏壳规范，并实时消费 Cobrush 主题 token（零外链字体、零遗漏主题桥接）。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { TOOL_REGISTRY, focusedToolForLocation } from '@/tools/registry';
import { buildPhotoCraftThemePayload } from '@/tools/photocraft/cobrushToolTheme';

declare const process: { cwd: () => string };

const REPO_ROOT = `${process.cwd()}/..`;

const TOOL_TSX_SOURCES = import.meta.glob('../tools/**/*.tsx', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

const VALID_LAYOUTS = new Set(['focused', 'standard']);
const VALID_THEME_PROTOCOLS = new Set(['native', 'plugin-theme', 'cobrush-bridge']);

describe('嵌入式工具 UI 接入守卫（docs/design/embedded-tools.md）', () => {
  it('每个注册工具都显式声明合法的 layout 与 themeProtocol', () => {
    expect(TOOL_REGISTRY.length).toBeGreaterThanOrEqual(1);
    for (const tool of TOOL_REGISTRY) {
      expect(VALID_LAYOUTS.has(tool.layout), `${tool.id} 缺少合法 layout`).toBe(true);
      expect(VALID_THEME_PROTOCOLS.has(tool.themeProtocol), `${tool.id} 缺少合法 themeProtocol`).toBe(true);
      if (tool.runtime === 'embedded-web') {
        expect(tool.entryPath, `${tool.id} 必须声明 entryPath`).toMatch(/^\/builtin-tools\/[a-z0-9-]+\/$/);
        expect(tool.themeProtocol, `${tool.id} 为嵌入网页工具，不可使用 native 主题协议`).not.toBe('native');
      } else {
        expect(tool.themeProtocol, `${tool.id} 为原生工具，应使用 native 主题协议`).toBe('native');
      }
    }
  });

  it('focusedToolForLocation 仅在专注布局工具子路由上返回工具定义', () => {
    expect(focusedToolForLocation('/tools/photocraft')?.id).toBe('photocraft');
    expect(focusedToolForLocation('/tools')).toBeNull();
    expect(focusedToolForLocation('/tools/unknown-tool')).toBeNull();
    expect(focusedToolForLocation('/canvas')).toBeNull();
  });

  it('工具工作区源码全部消费语义 token，不含裸 hex / rgba / 外部字体 CDN', () => {
    const entries = Object.entries(TOOL_TSX_SOURCES).filter(([p]) => !p.endsWith('.test.tsx'));
    expect(entries.length).toBeGreaterThanOrEqual(3);
    for (const [path, source] of entries) {
      expect(source, `${path} 不得出现裸 hex 色值`).not.toMatch(/#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/);
      expect(source, `${path} 不得出现裸 rgb()/rgba()`).not.toMatch(/\brgba?\(/);
      expect(source, `${path} 不得引用外部字体 CDN`).not.toMatch(/fonts\.(?:googleapis|gstatic)\.com/);
    }
  });

  it('PhotoCraft 专注工作台以 40px 原生 React 顶栏一对一替换内部菜单栏，走双向 RPC 与文档/弹窗驱动生命周期', () => {
    const workbench = TOOL_TSX_SOURCES['../tools/photocraft/PhotoCraftWorkbench.tsx'];
    expect(workbench).toBeDefined();
    expect(workbench).toContain('useRegisterToolChrome');
    expect(workbench).toContain('PhotoCraftMenuBar');
    expect(workbench).toContain('buildPhotoCraftThemePayload');
    expect(workbench).toContain('watchTheme');
    expect(workbench).toContain('cobrush:set-theme');
    expect(workbench).toContain('cobrush:rpc');
    expect(workbench).toContain('cobrush:focus-canvas');
    expect(workbench).toContain('photocraft:session-state');
    expect(workbench).toContain('photocraft:menu-tree');
    expect(workbench).not.toContain('photocraft:activity');
    expect(workbench).not.toContain('photocraft:user-interact');
    expect(workbench).toContain('PhotoCraftShortcutGuideDialog');
    expect(workbench).toContain("embed: 'cobrush'");
    expect(workbench).toContain("host_menu: '1'");
    expect(workbench).not.toContain('flex h-11 shrink-0 items-center justify-between');
  });

  it('cobrush-bridge 后端路由注入主题样式与桥接脚本，支持焦点回交且不含启发式点击逻辑与外部 CDN', () => {
    const routesPy = readFileSync(`${REPO_ROOT}/src/viewer_server/builtin_tool_routes.py`, 'utf-8');
    expect(routesPy).toContain('./cobrush-bridge.js');
    expect(routesPy).toContain('./cobrush-theme.css');
    expect(routesPy).toContain('/builtin-tools/photocraft/cobrush-theme.css');

    const themeCss = readFileSync(`${REPO_ROOT}/src/viewer_server/static_bridges/photocraft_theme.css`, 'utf-8');
    expect(themeCss).toContain('--cobrush-bg');
    expect(themeCss).not.toMatch(/fonts\.(?:googleapis|gstatic)\.com/);

    const bridgeJs = readFileSync(`${REPO_ROOT}/src/viewer_server/static_bridges/photocraft_bridge.js`, 'utf-8');
    expect(bridgeJs).toContain('cobrush:set-theme');
    expect(bridgeJs).toContain('cobrush:focus-canvas');
    expect(bridgeJs).toContain('__cobrushInitialTheme');
    expect(bridgeJs).toContain('autoShowHomeScreen');
    expect(bridgeJs).toContain('TIER_B_MOD_KEYS');
    expect(bridgeJs).not.toContain('photocraft:activity');
    expect(bridgeJs).not.toContain('photocraft:user-interact');
  });

  it('buildPhotoCraftThemePayload 在深/浅主题与动态主色下输出合法 craft-design-theme v1 JSON', () => {
    const opaqueSurfaceKeys = [
      'surface.background',
      'surface.canvas',
      'surface.chrome',
      'surface.page',
      'surface.panel',
      'surface.raised',
      'surface.sunken',
    ] as const;

    for (const mode of ['dark', 'light'] as const) {
      const customPrimary = mode === 'dark' ? '#ff6b4a' : '#2d5bff';
      const payload = buildPhotoCraftThemePayload({
        mode,
        tokens: {
          background: mode === 'dark' ? '#0a0a0b' : '#f2f2f3',
          panel: mode === 'dark' ? '#111113' : '#ffffff',
          card: mode === 'dark' ? '#18181b' : '#ffffff',
          popover: mode === 'dark' ? '#1c1c1f' : '#ffffff',
          secondary: mode === 'dark' ? '#26262a' : '#e9e9eb',
          foreground: mode === 'dark' ? '#ededef' : '#000000',
          'muted-foreground': mode === 'dark' ? '#8e8e93' : '#595959',
          'subtle-foreground': mode === 'dark' ? '#5c5c61' : '#707075',
          primary: customPrimary,
          'primary-foreground': mode === 'dark' ? '#0a0a0b' : '#ffffff',
          ring: customPrimary,
          destructive: '#e5534b',
          'status-running': '#f2a33a',
          'status-done': '#52ab69',
          border: mode === 'dark' ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.08)',
          input: mode === 'dark' ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.10)',
          scrim: 'rgba(0, 0, 0, 0.5)',
        },
      });

      expect(payload.dark).toBe(mode === 'dark');
      const parsed = JSON.parse(payload.themeJson) as Record<string, unknown>;
      expect(parsed.schema).toBe('craft-design-theme');
      expect(parsed.schema_version).toBe(1);
      expect(parsed.id).toBe('cobrush');
      expect(parsed.variants).toBe(mode);

      const bucket = parsed[mode] as Record<string, string>;
      expect(bucket).toBeDefined();
      expect(bucket['accent.solid']).toBe(customPrimary);
      expect(bucket['accent.strong']).toBe(customPrimary);
      expect(bucket['overlay.marquee']).toBe('#ffffff');
      expect(bucket['overlay.halo']).toMatch(/^#[0-9a-f]{8}$/);
      for (const key of opaqueSurfaceKeys) {
        // craft-theme validate.rs 严格要求非透明表面为 6 位不透明 hex。
        expect(bucket[key], `${mode}.${key} 必须为 6 位不透明 hex`).toMatch(/^#[0-9a-f]{6}$/);
      }
      const shape = parsed.shape as { radius?: Record<string, unknown> } | undefined;
      expect(shape?.radius).toEqual({
        control: 6,
        surface: 12,
        window: 16,
        panel: 8,
        button: 6,
        pill: 'full',
      });
      expect(payload.cssVars['--cobrush-primary']).toBe(customPrimary);
    }
  });
});
