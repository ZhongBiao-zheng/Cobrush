export type PhotoCraftMenuNode =
  | { kind: 'separator' }
  | { kind: 'heading'; label: string }
  | {
      kind: 'item';
      id: string;
      label: string;
      enabled: boolean;
      checked?: boolean;
      shortcut?: string;
      params?: unknown;
    }
  | {
      kind: 'submenu';
      label: string;
      enabled: boolean;
      children: PhotoCraftMenuNode[];
    };

export interface PhotoCraftTopMenu {
  title: string;
  english: string;
  children: PhotoCraftMenuNode[];
}

export interface PhotoCraftSessionState {
  docCount: number;
  hasUnsaved: boolean;
  modalOpen: boolean;
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
  activeDocName: string | null;
}

export const EMPTY_PHOTOCRAFT_SESSION: PhotoCraftSessionState = {
  docCount: 0,
  hasUnsaved: false,
  modalOpen: false,
  canUndo: false,
  canRedo: false,
  undoLabel: null,
  redoLabel: null,
  activeDocName: null,
};

/** WASM 尚未推来首帧菜单树时的占位一级标题，保证 40px 顶栏零跳动。 */
export const DEFAULT_PHOTOCRAFT_MENUS: readonly PhotoCraftTopMenu[] = [
  { title: '文件', english: 'File', children: [] },
  { title: '编辑', english: 'Edit', children: [] },
  { title: '图像', english: 'Image', children: [] },
  { title: '图层', english: 'Layer', children: [] },
  { title: '文字', english: 'Type', children: [] },
  { title: '选择', english: 'Select', children: [] },
  { title: '滤镜', english: 'Filter', children: [] },
  { title: '视图', english: 'View', children: [] },
  { title: '窗口', english: 'Window', children: [] },
  { title: '帮助', english: 'Help', children: [] },
];

export interface PhotoCraftRpcResult {
  ok: boolean;
  error?: string;
  name?: string;
  mime?: string;
  size?: number;
  bytes?: ArrayBuffer;
}

function parseMenuNodes(raw: unknown): PhotoCraftMenuNode[] {
  if (!Array.isArray(raw)) return [];
  const out: PhotoCraftMenuNode[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const kind = rec.kind;
    if (kind === 'separator') {
      out.push({ kind: 'separator' });
    } else if (kind === 'heading' && typeof rec.label === 'string') {
      out.push({ kind: 'heading', label: rec.label });
    } else if (kind === 'item' && typeof rec.id === 'string' && typeof rec.label === 'string') {
      out.push({
        kind: 'item',
        id: rec.id,
        label: rec.label,
        enabled: Boolean(rec.enabled),
        checked: typeof rec.checked === 'boolean' ? rec.checked : undefined,
        shortcut: typeof rec.shortcut === 'string' && rec.shortcut ? rec.shortcut : undefined,
        params: rec.params,
      });
    } else if (kind === 'submenu' && typeof rec.label === 'string') {
      const children = parseMenuNodes(rec.children);
      if (children.length > 0) {
        out.push({
          kind: 'submenu',
          label: rec.label,
          enabled: Boolean(rec.enabled),
          children,
        });
      }
    }
  }
  return out;
}

export function parseMenuTreeJson(raw: unknown): PhotoCraftTopMenu[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const menus: PhotoCraftTopMenu[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      if (typeof rec.title !== 'string') continue;
      menus.push({
        title: rec.title,
        english: typeof rec.english === 'string' ? rec.english : rec.title,
        children: parseMenuNodes(rec.children),
      });
    }
    return menus;
  } catch {
    return [];
  }
}

export function parseSessionState(data: Record<string, unknown>): PhotoCraftSessionState {
  const docCount = typeof data.docCount === 'number' && Number.isFinite(data.docCount)
    ? Math.max(0, Math.floor(data.docCount))
    : 0;
  return {
    docCount,
    hasUnsaved: Boolean(data.hasUnsaved),
    modalOpen: Boolean(data.modalOpen),
    canUndo: Boolean(data.canUndo),
    canRedo: Boolean(data.canRedo),
    undoLabel: typeof data.undoLabel === 'string' && data.undoLabel.trim() ? data.undoLabel.trim() : null,
    redoLabel: typeof data.redoLabel === 'string' && data.redoLabel.trim() ? data.redoLabel.trim() : null,
    activeDocName: typeof data.activeDocName === 'string' && data.activeDocName.trim() ? data.activeDocName.trim() : null,
  };
}

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || '');
}

const MAC_KEY_SYMBOLS: Record<string, string> = {
  mod: '⌘',
  cmd: '⌘',
  command: '⌘',
  meta: '⌘',
  super: '⌘',
  ctrl: '⌃',
  control: '⌃',
  alt: '⌥',
  option: '⌥',
  shift: '⇧',
  backspace: '⌫',
  delete: '⌦',
  enter: '↵',
  return: '↵',
  escape: '⎋',
  esc: '⎋',
  tab: '⇥',
  space: 'Space',
  up: '↑',
  down: '↓',
  left: '←',
  right: '→',
  arrowup: '↑',
  arrowdown: '↓',
  arrowleft: '←',
  arrowright: '→',
};

const WIN_KEY_LABELS: Record<string, string> = {
  mod: 'Ctrl',
  cmd: 'Ctrl',
  command: 'Ctrl',
  meta: 'Ctrl',
  ctrl: 'Ctrl',
  control: 'Ctrl',
  alt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
  backspace: 'Backspace',
  delete: 'Del',
  enter: 'Enter',
  return: 'Enter',
  escape: 'Esc',
  esc: 'Esc',
  tab: 'Tab',
  space: 'Space',
  up: '↑',
  down: '↓',
  left: '←',
  right: '→',
  arrowup: '↑',
  arrowdown: '↓',
  arrowleft: '←',
  arrowright: '→',
};

/** 将 PhotoCraft portable 快捷键（如 `Mod+Shift+Z`）格式化为当前平台惯用展示。 */
export function formatShortcutForPlatform(
  portable: string | undefined,
  mac: boolean = isMacPlatform(),
): string | null {
  if (!portable || !portable.trim()) return null;
  const parts = portable.split('+').map(part => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  if (mac) {
    return parts
      .map(part => {
        const mapped = MAC_KEY_SYMBOLS[part.toLowerCase()];
        return mapped ?? (part.length === 1 ? part.toUpperCase() : part);
      })
      .join('');
  }
  return parts
    .map(part => {
      const mapped = WIN_KEY_LABELS[part.toLowerCase()];
      return mapped ?? (part.length === 1 ? part.toUpperCase() : part);
    })
    .join('+');
}
