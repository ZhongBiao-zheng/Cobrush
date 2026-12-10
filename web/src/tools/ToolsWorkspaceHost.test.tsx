import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';
import { AssetPanelProvider } from '@/components/assets/AssetPanelContext';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ToolChromeProvider, useToolChrome } from './ToolChromeContext';
import { ToolsWorkspaceHost } from './ToolsWorkspaceHost';
import { enqueueToolHandoff, getToolsWorkspaceState, resetToolsWorkspaceStateForTests } from './handoff';

const fetchBuiltinToolsStatusMock = vi.fn();
const listCanvasProjectsMock = vi.fn();
const importCanvasPsdMock = vi.fn();
const replaceImageOnCanvasNodeMock = vi.fn();
const addImageFileToCanvasProjectMock = vi.fn();
const markUnsavedChangesMock = vi.fn();
const setSharedStudioInputMock = vi.fn();

vi.mock('@/api/tools', () => ({
  fetchBuiltinToolsStatus: (...args: unknown[]) => fetchBuiltinToolsStatusMock(...args),
  importCanvasPsd: (...args: unknown[]) => importCanvasPsdMock(...args),
}));

vi.mock('@/tools/canvasTransfer', () => ({
  replaceImageOnCanvasNode: (...args: unknown[]) => replaceImageOnCanvasNodeMock(...args),
  addImageFileToCanvasProject: (...args: unknown[]) => addImageFileToCanvasProjectMock(...args),
}));

vi.mock('@/api/canvas', () => ({
  listCanvasProjects: (...args: unknown[]) => listCanvasProjectsMock(...args),
}));

vi.mock('@/api/connection', () => ({
  markUnsavedChanges: (...args: unknown[]) => markUnsavedChangesMock(...args),
}));

vi.mock('@/pages/sharedStudioInput', () => ({
  setSharedStudioInput: (...args: unknown[]) => setSharedStudioInputMock(...args),
}));

vi.mock('@/lib/notify', () => ({
  notify: {
    error: vi.fn(),
    info: vi.fn(),
  },
}));

function ToolChromeProbe() {
  const chrome = useToolChrome();
  if (!chrome) return null;
  return (
    <div data-testid="tool-chrome-probe" data-tool-id={chrome.toolId}>
      <span>{chrome.title}</span>
      {chrome.actions.map(action => (
        <span key={action.id}>{action.label}</span>
      ))}
      {(chrome.menuItems ?? []).map(item => (
        <button key={item.id} type="button" onClick={item.onSelect}>
          {item.label}
        </button>
      ))}
    </div>
  );
}

function renderHost(initialPath: string) {
  const loc = memoryLocation({ path: initialPath, record: true });
  const view = render(
    <TooltipProvider>
      <AssetPanelProvider>
        <ToolChromeProvider>
          <Router hook={loc.hook}>
            <ToolChromeProbe />
            <ToolsWorkspaceHost location={initialPath} />
          </Router>
        </ToolChromeProvider>
      </AssetPanelProvider>
    </TooltipProvider>,
  );
  const rerenderPath = (path: string) => {
    act(() => { loc.navigate(path); });
    view.rerender(
      <TooltipProvider>
        <AssetPanelProvider>
          <ToolChromeProvider>
            <Router hook={loc.hook}>
              <ToolChromeProbe />
              <ToolsWorkspaceHost location={path} />
            </Router>
          </ToolChromeProvider>
        </AssetPanelProvider>
      </TooltipProvider>,
    );
  };
  return { ...view, loc, rerenderPath };
}

beforeEach(() => {
  resetToolsWorkspaceStateForTests();
  fetchBuiltinToolsStatusMock.mockReset().mockResolvedValue({
    tools: { photocraft: { ready: true, version: '0.24.4', missing_reason: null } },
  });
  listCanvasProjectsMock.mockReset().mockResolvedValue([
    { project_id: 'proj-1', name: '角色概念画布', created_at: '2026-12-10T00:00:00Z', updated_at: '2026-12-10T00:00:00Z' },
  ]);
  importCanvasPsdMock.mockReset().mockResolvedValue({ document: {}, node: {} });
  replaceImageOnCanvasNodeMock.mockReset().mockResolvedValue({});
  addImageFileToCanvasProjectMock.mockReset().mockResolvedValue({ document: {}, node: {} });
  markUnsavedChangesMock.mockReset();
  setSharedStudioInputMock.mockReset();
});

afterEach(() => {
  resetToolsWorkspaceStateForTests();
});

describe('ToolsWorkspaceHost', () => {
  it('lazily mounts PhotoCraft and keeps the iframe DOM node alive across route switches', async () => {
    const { rerenderPath } = renderHost('/tools');
    expect(screen.getByTestId('tools-index-page')).toBeInTheDocument();
    expect(screen.queryByTitle('PhotoCraft')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '打开' }));
    rerenderPath('/tools/photocraft');

    const iframe = await screen.findByTitle('PhotoCraft');
    const keepalive = screen.getByTestId('tool-keepalive-photocraft');
    expect(keepalive).toHaveAttribute('data-tool-visible', 'true');
    expect(keepalive).not.toHaveAttribute('inert');

    // Navigate away to Canvas: iframe stays mounted, hidden via visibility + inert.
    rerenderPath('/canvas');
    expect(screen.getByTitle('PhotoCraft')).toBe(iframe);
    expect(keepalive).toHaveAttribute('data-tool-visible', 'false');
    expect(keepalive).toHaveAttribute('inert');

    // Navigate back to /tools/photocraft: exact same iframe instance becomes visible again.
    rerenderPath('/tools/photocraft');
    expect(screen.getByTitle('PhotoCraft')).toBe(iframe);
    expect(keepalive).toHaveAttribute('data-tool-visible', 'true');
    expect(keepalive).not.toHaveAttribute('inert');
  });

  it('delivers queued handoff file bytes after ready and captures outbound PNG/PSD exports', async () => {
    const sampleBytes = new Uint8Array([137, 80, 78, 71]).buffer;
    enqueueToolHandoff('photocraft', {
      mode: 'open',
      filename: 'hero.png',
      mime: 'image/png',
      origin: { kind: 'canvas-image', projectId: 'proj-1', nodeId: 'node-1', title: '主角立绘' },
      loadBytes: async () => sampleBytes,
    });

    renderHost('/tools/photocraft');
    const iframe = (await screen.findByTitle('PhotoCraft')) as HTMLIFrameElement;
    const postMessageSpy = vi.fn();
    const fakeFrameWindow = { postMessage: postMessageSpy } as unknown as Window;
    Object.defineProperty(iframe, 'contentWindow', { value: fakeFrameWindow, configurable: true });

    // Simulate photocraft:ready from the iframe.
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: { type: 'photocraft:ready' },
      }));
    });

    await waitFor(() => {
      expect(postMessageSpy).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'cobrush:open-file', mode: 'open', name: 'hero.png', mime: 'image/png' }),
        window.location.origin,
        expect.any(Array),
      );
    });
    // Authoritative session-state drives unsaved protection rather than heuristic click/open assumptions.
    expect(markUnsavedChangesMock).not.toHaveBeenCalledWith('tool:photocraft', true);
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: { type: 'photocraft:session-state', docCount: 1, hasUnsaved: true },
      }));
    });
    expect(markUnsavedChangesMock).toHaveBeenCalledWith('tool:photocraft', true);

    // Simulate an intercepted PNG export back from PhotoCraft.
    const exportBytes = new Uint8Array([137, 80, 78, 71, 13, 10]).buffer;
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: { type: 'photocraft:export', name: 'hero_retouched.png', mime: 'image/png', size: 6, bytes: exportBytes },
      }));
    });

    expect(await screen.findByTestId('photocraft-export-bar')).toBeInTheDocument();
    expect(screen.getByText('hero_retouched.png')).toBeInTheDocument();

    // Replace origin canvas image node directly.
    fireEvent.click(screen.getByRole('button', { name: /替换原节点/ }));
    await waitFor(() => {
      expect(replaceImageOnCanvasNodeMock).toHaveBeenCalledWith('proj-1', 'node-1', expect.any(File));
    });

    // Simulate an intercepted PSD export back from PhotoCraft.
    const psdBytes = new Uint8Array([56, 66, 80, 83]).buffer;
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: { type: 'photocraft:export', name: 'layers.psd', mime: 'image/vnd.adobe.photoshop', size: 4, bytes: psdBytes },
      }));
    });
    expect(await screen.findByText('layers.psd')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /发到画布（图层）/ })).toBeInTheDocument();
  });

  it('shows recovery overlay when PhotoCraft bundle is missing', async () => {
    fetchBuiltinToolsStatusMock.mockResolvedValueOnce({
      tools: { photocraft: { ready: false, version: '0.24.4', missing_reason: '缺少 index.html' } },
    });
    renderHost('/tools/photocraft');
    expect(await screen.findByText('内置 PhotoCraft 资源尚未就绪')).toBeInTheDocument();
    expect(screen.getByText('缺少 index.html')).toBeInTheDocument();
  });

  it('preserves existing active document origin when placing an overlay layer', () => {
    const sampleBytes = new Uint8Array([1, 2, 3]).buffer;
    enqueueToolHandoff('photocraft', {
      mode: 'open',
      filename: 'base.png',
      mime: 'image/png',
      origin: { kind: 'canvas-image', projectId: 'proj-1', nodeId: 'node-base', title: '主图' },
      loadBytes: async () => sampleBytes,
    });
    enqueueToolHandoff('photocraft', {
      mode: 'place',
      filename: 'decal.png',
      mime: 'image/png',
      origin: { kind: 'canvas-image', projectId: 'proj-1', nodeId: 'node-decal', title: '贴纸' },
      loadBytes: async () => sampleBytes,
    });
    expect(getToolsWorkspaceState().originByTool.photocraft).toEqual({
      kind: 'canvas-image',
      projectId: 'proj-1',
      nodeId: 'node-base',
      title: '主图',
    });
  });

  it('registers sidebar chrome, embeds with embed=cobrush, and broadcasts live cobrush:set-theme updates', async () => {
    const { rerenderPath } = renderHost('/tools/photocraft');
    const iframe = (await screen.findByTitle('PhotoCraft')) as HTMLIFrameElement;
    expect(iframe.getAttribute('src')).toContain('embed=cobrush');

    const probe = screen.getByTestId('tool-chrome-probe');
    expect(probe).toHaveAttribute('data-tool-id', 'photocraft');
    expect(probe.textContent).toContain('全部工具');
    expect(probe.textContent).toContain('导出到 Cobrush');

    const postMessageSpy = vi.fn();
    const fakeFrameWindow = { postMessage: postMessageSpy } as unknown as Window;
    Object.defineProperty(iframe, 'contentWindow', { value: fakeFrameWindow, configurable: true });

    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: { type: 'photocraft:ready' },
      }));
    });

    await waitFor(() => {
      expect(postMessageSpy).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'cobrush:set-theme', dark: true, themeJson: expect.any(String) }),
        window.location.origin,
      );
    });

    postMessageSpy.mockClear();
    act(() => {
      document.documentElement.classList.add('light');
    });

    await waitFor(() => {
      expect(postMessageSpy).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'cobrush:set-theme', dark: false, themeJson: expect.any(String) }),
        window.location.origin,
      );
    });

    // Leaving /tools/photocraft clears the contextual sidebar tool chrome cleanly.
    rerenderPath('/canvas');
    expect(screen.queryByTestId('tool-chrome-probe')).toBeNull();
    document.documentElement.classList.remove('light');
  });

  it('keeps idle PhotoCraft mounted without running badge or unsaved guard until a document is opened', async () => {
    const { rerenderPath } = renderHost('/tools/photocraft');
    const iframe = (await screen.findByTitle('PhotoCraft')) as HTMLIFrameElement;
    const fakeFrameWindow = { postMessage: vi.fn() } as unknown as Window;
    Object.defineProperty(iframe, 'contentWindow', { value: fakeFrameWindow, configurable: true });

    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: { type: 'photocraft:session-state', docCount: 0, hasUnsaved: false },
      }));
    });
    expect(markUnsavedChangesMock).not.toHaveBeenCalledWith('tool:photocraft', true);

    // Return to /tools catalog with 0 documents: iframe stays mounted for 0ms re-entry, no "运行中" badge, no auto-redirect.
    rerenderPath('/tools');
    expect(screen.getByTestId('tools-index-page')).toBeInTheDocument();
    expect(screen.getByTitle('PhotoCraft')).toBe(iframe);
    expect(screen.queryByText('运行中')).toBeNull();
    expect(screen.getByRole('button', { name: '打开' })).toBeInTheDocument();

    // Open a document and edit it: "运行中" appears and unsaved guard activates.
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: { type: 'photocraft:session-state', docCount: 1, hasUnsaved: true },
      }));
    });
    expect(screen.getByText('运行中')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '继续编辑' })).toBeInTheDocument();
    expect(markUnsavedChangesMock).toHaveBeenCalledWith('tool:photocraft', true);

    // Closing all documents returns to idle immediately and clears unsaved protection.
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: { type: 'photocraft:session-state', docCount: 0, hasUnsaved: false },
      }));
    });
    expect(screen.queryByText('运行中')).toBeNull();
    expect(markUnsavedChangesMock).toHaveBeenLastCalledWith('tool:photocraft', false);
  });

  it('exposes Web shortcut guide & fullscreen action only outside desktop shell', async () => {
    delete document.documentElement.dataset.shell;
    const view = renderHost('/tools/photocraft');
    await screen.findByTitle('PhotoCraft');

    const guideTrigger = screen.getByRole('button', { name: '快捷键冲突说明' });
    expect(screen.getByRole('button', { name: '进入全屏模式' })).toBeInTheDocument();
    fireEvent.click(guideTrigger);
    expect(await screen.findByTestId('photocraft-shortcut-guide')).toBeInTheDocument();
    expect(screen.getByText('浏览器快捷键说明')).toBeInTheDocument();
    view.unmount();

    // Inside Electron desktop shell, browser shortcut guide is omitted.
    document.documentElement.dataset.shell = 'electron';
    try {
      renderHost('/tools/photocraft');
      await screen.findByTitle('PhotoCraft');
      expect(screen.queryByRole('button', { name: '快捷键冲突说明' })).toBeNull();
      expect(screen.queryByRole('button', { name: '进入全屏模式' })).toBeNull();
    } finally {
      delete document.documentElement.dataset.shell;
    }
  });

  it('shows empty-canvas quick-start overlay when ready with 0 docs, yields on user interact, and hides when a doc opens', async () => {
    renderHost('/tools/photocraft');
    const iframe = (await screen.findByTitle('PhotoCraft')) as HTMLIFrameElement;
    const postMessageSpy = vi.fn();
    const fakeFrameWindow = { postMessage: postMessageSpy } as unknown as Window;
    Object.defineProperty(iframe, 'contentWindow', { value: fakeFrameWindow, configurable: true });

    // Before ready, quick-start overlay is not shown.
    expect(screen.queryByTestId('photocraft-quick-start')).toBeNull();

    // Once ready with 0 docs, quick-start card appears.
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: { type: 'photocraft:ready' },
      }));
    });
    expect(await screen.findByTestId('photocraft-quick-start')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '新建画布' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '打开本地文件' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '1920×1080' })).toBeInTheDocument();

    // Clicking inside PhotoCraft yields centered card to compact bottom pill so native dialogs are never blocked.
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: { type: 'photocraft:user-interact' },
      }));
    });
    expect(screen.queryByTestId('photocraft-quick-start')).toBeNull();
    expect(screen.getByTestId('photocraft-quick-pill')).toBeInTheDocument();

    // Opening a document removes quick-start completely; closing back to 0 docs restores centered card.
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: { type: 'photocraft:session-state', docCount: 1, hasUnsaved: false },
      }));
    });
    expect(screen.queryByTestId('photocraft-quick-pill')).toBeNull();
    expect(screen.queryByTestId('photocraft-quick-start')).toBeNull();

    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: { type: 'photocraft:session-state', docCount: 0, hasUnsaved: false },
      }));
    });
    expect(screen.getByTestId('photocraft-quick-start')).toBeInTheDocument();
  });
});
