import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DESKTOP_NAVIGATE_EVENT, desktopNavigatePath, syncShellTheme } from './desktopShell';

declare const process: { cwd: () => string };

const navigate = (path: unknown) => new CustomEvent(DESKTOP_NAVIGATE_EVENT, { detail: { path } });

afterEach(() => {
  delete document.documentElement.dataset.shell;
  delete (window as unknown as { atelierShell?: unknown }).atelierShell;
});

describe('desktop shell bridge', () => {
  it('only follows in-app paths', () => {
    expect(desktopNavigatePath(navigate('/settings/providers'))).toBe('/settings/providers');
    expect(desktopNavigatePath(navigate('//evil.example/x'))).toBeNull();
    expect(desktopNavigatePath(navigate('https://evil.example/'))).toBeNull();
    expect(desktopNavigatePath(navigate(42))).toBeNull();
  });

  it('does nothing in a browser', () => {
    const setTheme = vi.fn();
    (window as unknown as { atelierShell: unknown }).atelierShell = { setTheme };
    syncShellTheme('light');
    expect(setTheme).not.toHaveBeenCalled();
  });

  it('tells the shell the resolved theme inside the desktop app', () => {
    const setTheme = vi.fn();
    (window as unknown as { atelierShell: unknown }).atelierShell = { setTheme };
    document.documentElement.dataset.shell = 'macos';
    syncShellTheme('light');
    expect(setTheme).toHaveBeenCalledWith('light');
  });

  it('declares an app-region on the root, so a page without a top bar still resets the drag regions', () => {
    const css = readFileSync(`${process.cwd()}/src/styles/tokens.css`, 'utf-8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).toMatch(/:root\[data-titlebar='overlay'\]\s*\{\s*app-region:\s*no-drag;\s*\}/);
  });

  it('on Windows the top bars leave room for both the window buttons and the drag handle beside them', () => {
    const css = readFileSync(`${process.cwd()}/src/styles/tokens.css`, 'utf-8').replace(/\/\*[\s\S]*?\*\//g, '');
    // The handle sits just left of the window buttons; reserving only the buttons put it over the theme and settings buttons.
    expect(css).toMatch(/\[data-shell='windows'\]\[data-titlebar='overlay'\] :is\(\.app-titlebar, \.canvas-editor-top\)\s*\{\s*padding-right:\s*calc\(var\(--titlebar-inset-right\) \+ var\(--titlebar-inset\)\);/);
    expect(css).toMatch(/\[data-shell='windows'\]\[data-titlebar='overlay'\] \.desktop-window-handle\s*\{\s*right:\s*var\(--titlebar-inset-right\);/);
  });

  it('moves full-window overlays only inside the desktop shell', () => {
    const css = readFileSync(`${process.cwd()}/src/styles/tokens.css`, 'utf-8').replace(/\/\*[\s\S]*?\*\//g, '');
    // The variable is only defined under data-titlebar, so in a browser the margin falls back to 0.
    expect(css).toMatch(/\.desktop-clear-top\s*\{\s*margin-top:\s*var\(--titlebar-safe-top,\s*0px\);\s*\}/);
    const definitions = [...css.matchAll(/([^{}]+)\{[^{}]*--titlebar-safe-top:[^{}]*\}/g)].map((m) => m[1].trim());
    expect(definitions.length).toBeGreaterThan(0);
    for (const selector of definitions) expect(selector).toMatch(/^:root\[data-(titlebar|shell)/);
  });

  it('keeps every window-drag rule behind the shell attributes, so browsers never see one', () => {
    const css = readFileSync(`${process.cwd()}/src/styles/tokens.css`, 'utf-8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [...css.matchAll(/([^{}]+)\{[^{}]*app-region[^{}]*\}/g)].map((m) => m[1].trim());
    expect(rules.length).toBeGreaterThan(0);
    for (const selectors of rules) {
      for (const selector of selectors.split(/,(?![^(]*\))/)) {
        expect(selector.trim(), selector).toMatch(/^:root\[data-(titlebar|shell)/);
      }
    }
  });

  it('in sidebar overlay mode, hides the standalone drag handle and removes redundant canvas-editor-top insets', () => {
    const css = readFileSync(`${process.cwd()}/src/styles/tokens.css`, 'utf-8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).toMatch(/:root\[data-titlebar='overlay'\]\[data-nav-mode='sidebar'\]\s*\{\s*--app-top-height:\s*2\.5rem;\s*\}/);
    expect(css).toMatch(/:root\[data-titlebar='overlay'\]\[data-nav-mode='sidebar'\] \.desktop-window-handle\s*\{\s*display:\s*none;\s*\}/);
    expect(css).toMatch(/:root\[data-shell='macos'\]\[data-titlebar='overlay'\]\[data-nav-mode='sidebar'\] \.canvas-editor-top\s*\{\s*padding-left:\s*max\(1rem, env\(safe-area-inset-left\)\);\s*\}/);
    expect(css).toMatch(/:root\[data-shell='windows'\]\[data-titlebar='overlay'\]\[data-nav-mode='sidebar'\] \.canvas-editor-top\s*\{\s*padding-right:\s*max\(1rem, env\(safe-area-inset-right\)\);\s*\}/);
  });
});
