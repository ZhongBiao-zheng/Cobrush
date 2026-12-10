import { describe, expect, it } from 'vitest';
import {
  formatShortcutForPlatform,
  parseMenuTreeJson,
  parseSessionState,
} from './photocraftProtocol';

describe('photocraftProtocol', () => {
  it('parses dynamic menu tree JSON including items, checkboxes, submenus, headings, and separators', () => {
    const json = JSON.stringify([
      {
        title: '文件',
        english: 'File',
        children: [
          { kind: 'item', id: 'file.new', label: '新建…', enabled: true, shortcut: 'Mod+N' },
          { kind: 'separator' },
          { kind: 'heading', label: '导入与导出' },
          {
            kind: 'submenu',
            label: '导出',
            enabled: true,
            children: [
              { kind: 'item', id: 'file.export', label: '导出为…', enabled: false, checked: true },
            ],
          },
          { kind: 'submenu', label: '空子菜单', enabled: true, children: [] },
        ],
      },
    ]);

    const menus = parseMenuTreeJson(json);
    expect(menus).toHaveLength(1);
    expect(menus[0].title).toBe('文件');
    expect(menus[0].children).toHaveLength(4);
    expect(menus[0].children[0]).toEqual({
      kind: 'item',
      id: 'file.new',
      label: '新建…',
      enabled: true,
      checked: undefined,
      shortcut: 'Mod+N',
      params: undefined,
    });
    expect(menus[0].children[3]).toMatchObject({
      kind: 'submenu',
      label: '导出',
      enabled: true,
    });
  });

  it('returns empty array on malformed menu JSON', () => {
    expect(parseMenuTreeJson('{broken')).toEqual([]);
    expect(parseMenuTreeJson(null)).toEqual([]);
  });

  it('parses authoritative session state with modal, undo/redo, and active doc name', () => {
    expect(
      parseSessionState({
        docCount: 2.8,
        hasUnsaved: true,
        modalOpen: true,
        canUndo: true,
        canRedo: false,
        undoLabel: '  画笔  ',
        redoLabel: '',
        activeDocName: 'hero.psd',
      }),
    ).toEqual({
      docCount: 2,
      hasUnsaved: true,
      modalOpen: true,
      canUndo: true,
      canRedo: false,
      undoLabel: '画笔',
      redoLabel: null,
      activeDocName: 'hero.psd',
    });
  });

  it('formats portable shortcuts cleanly for macOS and Windows', () => {
    expect(formatShortcutForPlatform('Mod+Shift+Z', true)).toBe('⌘⇧Z');
    expect(formatShortcutForPlatform('Mod+Shift+Z', false)).toBe('Ctrl+Shift+Z');
    expect(formatShortcutForPlatform('Alt+Backspace', true)).toBe('⌥⌫');
    expect(formatShortcutForPlatform('Alt+Backspace', false)).toBe('Alt+Backspace');
    expect(formatShortcutForPlatform(undefined, true)).toBeNull();
  });
});
