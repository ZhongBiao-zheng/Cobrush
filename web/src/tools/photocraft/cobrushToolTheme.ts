import { readTheme, watchTheme } from '@/plugin-host/sandbox';
import type { PluginTheme } from '../../../../plugins/sdk/protocol';

export { watchTheme };

export const PHOTOCRAFT_THEME_STORAGE_KEY = 'cobrush:photocraft-theme-v1';

export interface PhotoCraftHostThemePayload {
  dark: boolean;
  themeJson: string;
  cssVars: Record<string, string>;
}

interface RgbaChannels {
  r: number;
  g: number;
  b: number;
  a: number;
}

const DARK_FALLBACKS = {
  background: '#0a0a0b',
  panel: '#111113',
  card: '#18181b',
  popover: '#1c1c1f',
  secondary: '#26262a',
  foreground: '#ededef',
  mutedForeground: '#8e8e93',
  subtleForeground: '#5c5c61',
  primary: '#d4f53c',
  primaryForeground: '#0a0a0b',
  ring: '#d4f53c',
  destructive: '#e5534b',
  statusRunning: '#f2a33a',
  statusDone: '#52ab69',
  border: 'rgba(255, 255, 255, 0.08)',
  input: 'rgba(255, 255, 255, 0.14)',
  scrim: 'rgba(0, 0, 0, 0.62)',
} as const;

const LIGHT_FALLBACKS = {
  background: '#f2f2f3',
  panel: '#ffffff',
  card: '#ffffff',
  popover: '#ffffff',
  secondary: '#e9e9eb',
  foreground: '#000000',
  mutedForeground: '#595959',
  subtleForeground: '#707075',
  primary: '#667a00',
  primaryForeground: '#ffffff',
  ring: '#667a00',
  destructive: '#b04a4a',
  statusRunning: '#a3742d',
  statusDone: '#4f7c3e',
  border: 'rgba(0, 0, 0, 0.08)',
  input: 'rgba(0, 0, 0, 0.10)',
  scrim: 'rgba(0, 0, 0, 0.45)',
} as const;

let cachedCtx: CanvasRenderingContext2D | null | undefined;

function getColorCanvas(): CanvasRenderingContext2D | null {
  if (cachedCtx !== undefined) return cachedCtx;
  if (typeof document === 'undefined') {
    cachedCtx = null;
    return null;
  }
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    cachedCtx = canvas.getContext('2d', { willReadFrequently: true });
  } catch {
    cachedCtx = null;
  }
  return cachedCtx;
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function toHexByte(n: number): string {
  return clampByte(n).toString(16).padStart(2, '0');
}

function parseHexRgba(raw: string): RgbaChannels | null {
  const s = raw.trim();
  const m = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(s);
  if (!m) return null;
  const hex = m[1];
  if (hex.length === 3 || hex.length === 4) {
    const r = parseInt(hex[0] + hex[0], 16);
    const g = parseInt(hex[1] + hex[1], 16);
    const b = parseInt(hex[2] + hex[2], 16);
    const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
    return { r, g, b, a };
  }
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
  return { r, g, b, a };
}

function parseRgbRgba(raw: string): RgbaChannels | null {
  const s = raw.trim();
  const comma = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+%?))?\s*\)$/i.exec(s);
  if (comma) {
    const alphaRaw = comma[4];
    const a = alphaRaw === undefined
      ? 1
      : alphaRaw.endsWith('%') ? parseFloat(alphaRaw) / 100 : parseFloat(alphaRaw);
    return { r: Number(comma[1]), g: Number(comma[2]), b: Number(comma[3]), a: Number.isFinite(a) ? a : 1 };
  }
  const space = /^rgba?\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/i.exec(s);
  if (space) {
    const alphaRaw = space[4];
    const a = alphaRaw === undefined
      ? 1
      : alphaRaw.endsWith('%') ? parseFloat(alphaRaw) / 100 : parseFloat(alphaRaw);
    return { r: Number(space[1]), g: Number(space[2]), b: Number(space[3]), a: Number.isFinite(a) ? a : 1 };
  }
  const srgb = /^color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/i.exec(s);
  if (srgb) {
    const alphaRaw = srgb[4];
    const a = alphaRaw === undefined
      ? 1
      : alphaRaw.endsWith('%') ? parseFloat(alphaRaw) / 100 : parseFloat(alphaRaw);
    return {
      r: Number(srgb[1]) * 255,
      g: Number(srgb[2]) * 255,
      b: Number(srgb[3]) * 255,
      a: Number.isFinite(a) ? a : 1,
    };
  }
  return null;
}

/** 将任意 CSS 颜色（hex / rgb / rgba / oklch / color-mix）稳定解析为 sRGB RGBA 通道。 */
export function resolveCssColor(value: string | undefined, fallback: string): RgbaChannels {
  const candidate = value?.trim();
  if (candidate) {
    const direct = parseHexRgba(candidate) ?? parseRgbRgba(candidate);
    if (direct) return direct;
    const ctx = getColorCanvas();
    if (ctx) {
      // 清空后以 sentinel 校验输入是否合法，防止无效字符串沿用上一帧色值。
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = '#010203';
      const sentinel = ctx.fillStyle;
      ctx.fillStyle = candidate;
      if (ctx.fillStyle !== sentinel || candidate.toLowerCase() === '#010203') {
        const parsedFill = parseHexRgba(ctx.fillStyle) ?? parseRgbRgba(ctx.fillStyle);
        if (parsedFill) return parsedFill;
        ctx.fillRect(0, 0, 1, 1);
        const px = ctx.getImageData(0, 0, 1, 1).data;
        if (px[3] > 0) {
          return { r: px[0], g: px[1], b: px[2], a: px[3] / 255 };
        }
      }
    }
  }
  return parseHexRgba(fallback) ?? parseRgbRgba(fallback) ?? { r: 10, g: 10, b: 11, a: 1 };
}

function toOpaqueHex(c: RgbaChannels): string {
  return `#${toHexByte(c.r)}${toHexByte(c.g)}${toHexByte(c.b)}`;
}

function toAlphaHex(c: RgbaChannels, alphaOverride?: number): string {
  const a = alphaOverride === undefined ? c.a : alphaOverride;
  return `#${toHexByte(c.r)}${toHexByte(c.g)}${toHexByte(c.b)}${toHexByte(a * 255)}`;
}

/** 将带透明度的前景色合成到不透明底色上，供 craft-theme 要求 100% 不透明的表面/边界 token 使用。 */
function compositeOver(fg: RgbaChannels, bg: RgbaChannels, alphaScale = 1): RgbaChannels {
  const a = Math.max(0, Math.min(1, fg.a * alphaScale));
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

function mixChannels(a: RgbaChannels, b: RgbaChannels, ratioB: number): RgbaChannels {
  const t = Math.max(0, Math.min(1, ratioB));
  return {
    r: a.r * (1 - t) + b.r * t,
    g: a.g * (1 - t) + b.g * t,
    b: a.b * (1 - t) + b.b * t,
    a: 1,
  };
}

/** 基于 Cobrush 当前 PluginTheme 生成 PhotoCraft `craft-design-theme` v1 JSON 与 iframe 启动样式变量。 */
export function buildPhotoCraftThemePayload(theme: PluginTheme = readTheme()): PhotoCraftHostThemePayload {
  const dark = theme.mode === 'dark';
  const fb = dark ? DARK_FALLBACKS : LIGHT_FALLBACKS;
  const t = theme.tokens;

  const background = resolveCssColor(t.background, fb.background);
  const panel = resolveCssColor(t.panel, fb.panel);
  const card = resolveCssColor(t.card, fb.card);
  const popover = resolveCssColor(t.popover, fb.popover);
  const secondary = resolveCssColor(t.secondary, fb.secondary);
  const foreground = resolveCssColor(t.foreground, fb.foreground);
  const mutedFg = resolveCssColor(t['muted-foreground'], fb.mutedForeground);
  const subtleFg = resolveCssColor(t['subtle-foreground'], fb.subtleForeground);
  const primary = resolveCssColor(t.primary, fb.primary);
  const primaryFg = resolveCssColor(t['primary-foreground'], fb.primaryForeground);
  const ring = resolveCssColor(t.ring, fb.ring);
  const destructive = resolveCssColor(t.destructive, fb.destructive);
  const warn = resolveCssColor(t['status-running'], fb.statusRunning);
  const good = resolveCssColor(t['status-done'], fb.statusDone);
  const rawBorder = resolveCssColor(t.border, fb.border);
  const rawInput = resolveCssColor(t.input, fb.input);
  const scrim = resolveCssColor(t.scrim, fb.scrim);

  // 浅色主题下：chrome/dock 跟随 panel(#FFFFFF)/background(#F2F2F3)，画布外围比卡片沉一档，层次与 Cobrush 一致。
  const surfaceCanvas = dark ? background : mixChannels(background, foreground, 0.05);
  const surfaceChrome = panel;
  const surfaceBackground = dark ? panel : background;
  const surfacePanel = card;
  const surfaceRaised = popover;
  const surfaceSunken = dark ? mixChannels(card, background, 0.45) : mixChannels(card, background, 0.55);
  const surfaceCanvasPattern = mixChannels(surfaceCanvas, foreground, dark ? 0.14 : 0.16);

  const lineBorder = compositeOver(rawBorder, surfacePanel, 1.35);
  const lineControlEdge = compositeOver(rawInput, surfacePanel, 1.35);
  const lineDivider = compositeOver(rawBorder, surfaceChrome, 1.15);

  const stateHover = secondary;
  const statePressed = mixChannels(secondary, foreground, dark ? 0.10 : 0.08);
  const accentHover = mixChannels(primary, dark ? { r: 255, g: 255, b: 255, a: 1 } : { r: 0, g: 0, b: 0, a: 1 }, 0.10);
  const accentPressed = mixChannels(primary, dark ? { r: 0, g: 0, b: 0, a: 1 } : { r: 0, g: 0, b: 0, a: 1 }, 0.16);

  const modeKey = dark ? 'dark' : 'light';
  const modeTokens: Record<string, string> = {
    'accent.border': toAlphaHex(primary, 0.48),
    'accent.hover': toOpaqueHex(accentHover),
    'accent.on_soft': toOpaqueHex(foreground),
    'accent.pressed': toOpaqueHex(accentPressed),
    'accent.soft': toAlphaHex(primary, dark ? 0.20 : 0.15),
    'accent.solid': toOpaqueHex(primary),
    'accent.strong': toOpaqueHex(primary),
    'accent.strong_hover': toOpaqueHex(accentHover),
    'accent.strong_pressed': toOpaqueHex(accentPressed),
    'accent.text': toOpaqueHex(primary),
    'caption.close_hover': toOpaqueHex(destructive),
    'caption.close_text': '#ffffff',
    'line.border': toOpaqueHex(lineBorder),
    'line.control_edge': toOpaqueHex(lineControlEdge),
    'line.divider': toOpaqueHex(lineDivider),
    'line.focus': toOpaqueHex(ring),
    'overlay.halo': '#000000cc',
    'overlay.marquee': '#ffffff',
    'state.hover': toOpaqueHex(stateHover),
    'state.pressed': toOpaqueHex(statePressed),
    'state.selected': '{accent.soft}',
    'state.selected_hover': '{accent.soft}',
    'state.text_selection': '{accent.soft}',
    'state.text_selection_ink': toOpaqueHex(foreground),
    'status.bad.fg': toOpaqueHex(destructive),
    'status.bad.solid': toOpaqueHex(destructive),
    'status.good.fg': toOpaqueHex(good),
    'status.good.solid': toOpaqueHex(good),
    'status.info.solid': toOpaqueHex(primary),
    'status.warn.fg': toOpaqueHex(warn),
    'status.warn.solid': toOpaqueHex(warn),
    'surface.background': toOpaqueHex(surfaceBackground),
    'surface.canvas': toOpaqueHex(surfaceCanvas),
    'surface.canvas_pattern': toOpaqueHex(surfaceCanvasPattern),
    'surface.chrome': toOpaqueHex(surfaceChrome),
    'surface.page': toOpaqueHex(surfaceCanvas),
    'surface.panel': toOpaqueHex(surfacePanel),
    'surface.raised': toOpaqueHex(surfaceRaised),
    'surface.scrim': toAlphaHex(scrim),
    'surface.shadow': dark ? '#0000008c' : '#00000024',
    'surface.sunken': toOpaqueHex(surfaceSunken),
    'text.faint': toOpaqueHex(subtleFg),
    'text.muted': toOpaqueHex(mutedFg),
    'text.normal': toOpaqueHex(foreground),
    'text.on_accent': toOpaqueHex(primaryFg),
    'text.on_selected': toOpaqueHex(foreground),
    'text.on_strong': toOpaqueHex(primaryFg),
  };

  const themeDef = {
    schema: 'craft-design-theme',
    schema_version: 1,
    id: 'cobrush',
    name: 'Cobrush',
    version: 1,
    variants: modeKey,
    contrast_intent: 'standard',
    seeds: {
      accent: toOpaqueHex(primary),
      neutral: toOpaqueHex(surfacePanel),
      status: {
        bad: toOpaqueHex(destructive),
        good: toOpaqueHex(good),
        info: toOpaqueHex(primary),
        warn: toOpaqueHex(warn),
      },
    },
    shape: {
      radius: {
        control: 6.0,
        surface: 12.0,
        window: 16.0,
        panel: 8.0,
        button: 6.0,
        pill: 'full',
      },
    },
    [modeKey]: modeTokens,
  };

  const cssVars: Record<string, string> = {
    '--cobrush-bg': toOpaqueHex(surfaceCanvas),
    '--cobrush-panel': toOpaqueHex(surfacePanel),
    '--cobrush-fg': toOpaqueHex(foreground),
    '--cobrush-muted': toOpaqueHex(mutedFg),
    '--cobrush-subtle': toOpaqueHex(subtleFg),
    '--cobrush-border': toOpaqueHex(lineBorder),
    '--cobrush-primary': toOpaqueHex(primary),
    '--cobrush-primary-fg': toOpaqueHex(primaryFg),
    '--cobrush-scrim': toAlphaHex(scrim),
    '--cobrush-font-sans': t['font-sans'] || 'system-ui, sans-serif',
    '--cobrush-font-mono': t['font-mono'] || 'ui-monospace, monospace',
  };

  const payload: PhotoCraftHostThemePayload = {
    dark,
    themeJson: JSON.stringify(themeDef),
    cssVars,
  };

  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.setItem(PHOTOCRAFT_THEME_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // 隐私模式或存储受限时忽略。
    }
  }

  return payload;
}
