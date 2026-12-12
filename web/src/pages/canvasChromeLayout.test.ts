import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

import canvasEditorSource from './CanvasEditor.tsx?raw';
import { canvasFitViewport } from './canvas/CanvasEditorChrome';
import { canvasChromeInsetBounds } from '@/components/canvas/CanvasEditorViews';

declare const process: { cwd: () => string };

const tokenSource = readFileSync(`${process.cwd()}/src/styles/tokens.css`, 'utf-8');
const libraryPanelSource = readFileSync(
  `${process.cwd()}/src/components/assets/AssetPanel.tsx`,
  'utf-8',
);

describe('canvas chrome spatial hierarchy', () => {
  it('窄屏按可见工具栏避让，隐藏的桌面缩放条不会占完整个高度', () => {
    const surface = document.createElement('section');
    surface.getBoundingClientRect = () => new DOMRect(0, 0, 390, 844);
    for (const [name, box] of [
      ['canvas-editor-top', new DOMRect(0, 0, 390, 66)],
      ['canvas-mobile-rail', new DOMRect(12, 300, 54, 243)],
      ['canvas-tool-dock', new DOMRect()],
      ['canvas-zoom-dock', new DOMRect()],
    ] as const) {
      const control = document.createElement('div');
      control.className = name;
      control.getBoundingClientRect = () => box;
      surface.append(control);
    }
    expect(canvasChromeInsetBounds(surface)).toMatchObject({ left: 66, top: 66, width: 324, height: 778 });
  });

  it('缩放已到下限且组间空白占满窄屏时，至少能看到一个结果组', () => {
    const xPositions = [560, 2467, 3937, 11697, 12455];
    const nodes = xPositions.map(x => ({ position: { x, y: 0 }, width: 320, height: 180 }));
    const area = { width: 390, height: 844 };
    const bounds = { x: 560, y: 0, width: 12215, height: 180 };
    const view = canvasFitViewport(bounds, area, nodes);
    expect(view.zoom).toBe(0.08);
    expect(xPositions.some(x => view.x + x * view.zoom >= 88 && view.x + (x + 320) * view.zoom <= 358)).toBe(true);
    const middle = { position: { x: 6600, y: 0 }, width: 320, height: 180 };
    expect(canvasFitViewport(bounds, area, [...nodes, middle])).toEqual(canvasFitViewport(bounds, area));
  });

  it('fits the nodes between the open side panels as they move, resize and hide', () => {
    const surface = document.createElement('section');
    surface.className = 'canvas-editor-region';
    surface.getBoundingClientRect = () => new DOMRect(64, 0, 1366, 840);
    const domNode = document.createElement('div');
    surface.append(domNode);
    const area = { width: 1366, height: 840, domNode };
    const nodes = { x: -200, y: 45, width: 1160, height: 450 };
    const fit = () => {
      const { x, zoom } = canvasFitViewport(nodes, area);
      const left = 64 + x + nodes.x * zoom;
      return { left, right: left + nodes.width * zoom, zoom };
    };
    const full = fit();
    const agent = document.createElement('aside');
    agent.className = 'canvas-library-panel';
    agent.getBoundingClientRect = () => new DOMRect(1014, 96, 400, 668);
    surface.append(agent);
    expect(fit().right).toBeLessThan(1014);
    agent.getBoundingClientRect = () => new DOMRect(929, 96, 485, 668);
    expect(fit().right).toBeLessThan(929);
    const assets = document.createElement('aside');
    assets.className = 'canvas-library-panel canvas-library-panel-left';
    assets.getBoundingClientRect = () => new DOMRect(144, 96, 400, 668);
    surface.prepend(assets);
    expect(fit().left).toBeGreaterThan(544);
    expect(fit().right).toBeLessThan(929);
    assets.remove();
    agent.setAttribute('inert', '');
    expect(fit()).toEqual(full);
  });

  it('keeps project state on top and the primary tools in a left vertical rail', () => {
    expect(canvasEditorSource).toContain('canvas-editor-top');
    expect(canvasEditorSource).toContain('canvas-tool-dock contents md:absolute');
    expect(canvasEditorSource).toContain('canvas-mobile-rail absolute left-3 top-1/2');
    // 桌面主工具条是左侧竖排，不是底部居中。
    expect(tokenSource).toMatch(
      /@media \(min-width: 48rem\) \{[\s\S]*?\.canvas-tool-dock \{[\s\S]*?left: max\(1rem, env\(safe-area-inset-left\)\)/,
    );
    expect(tokenSource).toMatch(/\.canvas-tool-dock \{[\s\S]*?transform: translateY\(-50%\)/);
  });

  it('leaves the bottom-left media controls clear of the minimap', () => {
    const surface = document.createElement('section');
    surface.className = 'canvas-editor-region';
    surface.getBoundingClientRect = () => new DOMRect(0, 0, 1366, 840);
    const domNode = document.createElement('div');
    const minimap = document.createElement('div');
    minimap.className = 'canvas-minimap';
    minimap.getBoundingClientRect = () => new DOMRect(30, 629, 192, 120);
    surface.append(domNode, minimap);
    const { x, y, zoom } = canvasFitViewport({ x: 0, y: 0, width: 1160, height: 511 }, { width: 1366, height: 840, domNode });
    expect(x > 222 || y + 511 * zoom < 629).toBe(true);
  });

  it('keeps direct desktop creation actions and a compact medium/mobile add entry', () => {
    for (const label of [
      '添加节点',
      '添加文本节点',
      '添加图片节点',
      '添加视频节点',
      '添加语音节点',
      '添加音乐节点',
      '上传素材',
    ]) {
      expect(canvasEditorSource).toContain(`label="${label}"`);
    }
    // 文本节点与生成配置合并后不再有独立的 LLM 节点入口。
    expect(canvasEditorSource).not.toContain('添加 LLM 节点');
    for (const label of ['添加生成配置节点', '撤销', '重做']) {
      expect(canvasEditorSource).not.toContain(`label="${label}"`);
    }
    expect(canvasEditorSource).toContain('hidden xl:contents');
    expect(canvasEditorSource).toContain('xl:hidden');
  });

  it('anchors docks, add menu, and library panel to safe areas without collisions', () => {
    expect(tokenSource).toContain('.canvas-mobile-rail');
    expect(tokenSource).toContain('.canvas-tool-dock');
    expect(tokenSource).toContain('.canvas-add-menu');
    expect(tokenSource).toContain('.canvas-zoom-dock');
    expect(tokenSource).toContain('.canvas-library-panel');
    expect(tokenSource).toContain('.canvas-flow .react-flow__minimap.canvas-minimap');
    expect(tokenSource).toContain('left: max(15px, env(safe-area-inset-left)) !important');
    // 添加菜单贴着左侧工具条右缘展开，不压住 rail。
    expect(tokenSource).toMatch(
      /\.canvas-add-menu \{[\s\S]*?left: calc\(max\(1rem, env\(safe-area-inset-left\)\) \+ 3\.75rem\)/,
    );
    // 飙哥 2026-10-12：画布设置留左下、缩放移到右下，左右各一组；创作库停靠右侧并按断点上抬避让。
    expect(tokenSource).toMatch(
      /\.canvas-config-dock \{\s*left: max\(0\.75rem, env\(safe-area-inset-left\)\)/,
    );
    expect(tokenSource).toMatch(
      /\.canvas-zoom-dock \{\s*right: max\(0\.75rem, env\(safe-area-inset-right\)\)/,
    );
    expect(tokenSource).toMatch(
      /@media \(min-width: 48rem\) \{[\s\S]*?\.canvas-library-panel \{[\s\S]*?right: max\(1rem, env\(safe-area-inset-right\)\)[\s\S]*?\+ 4rem/,
    );
    expect(tokenSource).toMatch(
      /@media \(min-width: 48rem\) and \(max-width: 63\.999rem\) \{[\s\S]*?\.canvas-library-panel \{[\s\S]*?\+ 8\.125rem/,
    );
    expect(libraryPanelSource).toContain("useAssetPanelBounds");
    expect(libraryPanelSource).toContain("'fixed right-4 z-40");
    expect(tokenSource).toMatch(/\.canvas-editor-region \{[\s\S]*?overscroll-behavior: none/);
    // 已删除的遗留类名不得回流。
    expect(tokenSource).not.toContain('.canvas-tool-rail');
  });
});
