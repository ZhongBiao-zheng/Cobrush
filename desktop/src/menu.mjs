// The macOS menu bar. Clipboard and window items use system roles, so they act on the focused text
// field exactly as in any Mac app; the page sees key presses first and keeps its own shortcuts.
// Windows has no menu bar (docs/contracts/desktop-shell.md 「菜单与图标」).
import { Menu } from 'electron';
import { buildMenuTemplate } from './menu-template.mjs';

export { buildMenuTemplate };

export function buildMenu(name, actions, options = {}) {
  return Menu.buildFromTemplate(buildMenuTemplate(name, actions, options));
}
