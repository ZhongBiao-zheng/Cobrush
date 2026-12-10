import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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

  it('registers sidebar chrome, embeds with embed=cobrush&host_menu=1, and broadcasts live cobrush:set-theme updates', async () => {
    const { rerenderPath } = renderHost('/tools/photocraft');
    const iframe = (await screen.findByTitle('PhotoCraft')) as HTMLIFrameElement;
    expect(iframe.getAttribute('src')).toContain('embed=cobrush');
    expect(iframe.getAttribute('src')).toContain('host_menu=1');
    expect(screen.getByTestId('photocraft-menubar')).toBeInTheDocument();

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

  it('shows minimal two-button empty-canvas overlay (Option A) and syncs visibility with modalOpen and docCount', async () => {
    renderHost('/tools/photocraft');
    const iframe = (await screen.findByTitle('PhotoCraft')) as HTMLIFrameElement;
    const postMessageSpy = vi.fn();
    const fakeFrameWindow = { postMessage: postMessageSpy } as unknown as Window;
    Object.defineProperty(iframe, 'contentWindow', { value: fakeFrameWindow, configurable: true });

    // Before ready, quick-start overlay is not shown.
    expect(screen.queryByTestId('photocraft-quick-start')).toBeNull();

    // Once ready with 0 docs, only the two centered buttons appear (no preset card or bottom pill).
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: { type: 'photocraft:ready' },
      }));
    });
    expect(await screen.findByTestId('photocraft-quick-start')).toBeInTheDocument();
    const newDocBtn = screen.getByRole('button', { name: /新建文档/ });
    expect(newDocBtn).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /打开文件 \/ 资产/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '1920×1080' })).toBeNull();

    // Clicking "+ 新建文档…" invokes PhotoCraft native file.new dialog via RPC and returns canvas focus.
    postMessageSpy.mockClear();
    fireEvent.click(newDocBtn);
    expect(postMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'cobrush:rpc', action: 'run-command', id: 'file.new' }),
      window.location.origin,
    );
    expect(postMessageSpy).toHaveBeenCalledWith(
      { type: 'cobrush:focus-canvas' },
      window.location.origin,
    );

    // Authoritative modalOpen=true hides the overlay cleanly so it never occludes PhotoCraft's native dialog.
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: { type: 'photocraft:session-state', docCount: 0, hasUnsaved: false, modalOpen: true },
      }));
    });
    expect(screen.queryByTestId('photocraft-quick-start')).toBeNull();

    // Canceling the dialog restores the two buttons.
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: { type: 'photocraft:session-state', docCount: 0, hasUnsaved: false, modalOpen: false },
      }));
    });
    expect(screen.getByTestId('photocraft-quick-start')).toBeInTheDocument();

    // Opening a document removes quick-start completely; closing back to 0 docs restores it.
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: { type: 'photocraft:session-state', docCount: 1, hasUnsaved: false, modalOpen: false },
      }));
    });
    expect(screen.queryByTestId('photocraft-quick-start')).toBeNull();

    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: { type: 'photocraft:session-state', docCount: 0, hasUnsaved: false, modalOpen: false },
      }));
    });
    expect(screen.getByTestId('photocraft-quick-start')).toBeInTheDocument();
  });

  it('wires topbar undo/redo, one-click save back to origin canvas node, and direct PSD export via RPC', async () => {
    enqueueToolHandoff('photocraft', {
      mode: 'open',
      filename: 'portrait.png',
      mime: 'image/png',
      origin: { kind: 'canvas-image', projectId: 'proj-1', nodeId: 'node-9', title: '人物立绘' },
      loadBytes: async () => new Uint8Array([137, 80, 78, 71]).buffer,
    });

    renderHost('/tools/photocraft');
    const iframe = (await screen.findByTitle('PhotoCraft')) as HTMLIFrameElement;
    const postMessageSpy = vi.fn((msg: Record<string, unknown>) => {
      if (msg?.type === 'cobrush:rpc' && msg.action === 'export-snapshot') {
        const bytes = new Uint8Array([137, 80, 78, 71, 13, 10]).buffer;
        window.dispatchEvent(new MessageEvent('message', {
          origin: window.location.origin,
          source: fakeFrameWindow,
          data: {
            type: 'photocraft:rpc-result',
            requestId: msg.requestId,
            ok: true,
            name: 'portrait.png',
            mime: 'image/png',
            size: 6,
            bytes,
          },
        }));
      }
      if (msg?.type === 'cobrush:rpc' && msg.action === 'export-psd') {
        const bytes = new Uint8Array([56, 66, 80, 83]).buffer;
        window.dispatchEvent(new MessageEvent('message', {
          origin: window.location.origin,
          source: fakeFrameWindow,
          data: {
            type: 'photocraft:rpc-result',
            requestId: msg.requestId,
            ok: true,
            name: 'portrait.psd',
            mime: 'image/vnd.adobe.photoshop',
            size: 4,
            bytes,
          },
        }));
      }
    });
    const fakeFrameWindow = { postMessage: postMessageSpy } as unknown as Window;
    Object.defineProperty(iframe, 'contentWindow', { value: fakeFrameWindow, configurable: true });

    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: { type: 'photocraft:ready' },
      }));
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: {
          type: 'photocraft:session-state',
          docCount: 1,
          hasUnsaved: true,
          modalOpen: false,
          canUndo: true,
          canRedo: false,
          undoLabel: '画笔工具',
          activeDocName: 'portrait',
        },
      }));
    });

    const undoBtn = screen.getByRole('button', { name: '撤销' });
    const redoBtn = screen.getByRole('button', { name: '重做' });
    expect(undoBtn).not.toBeDisabled();
    expect(redoBtn).toBeDisabled();

    fireEvent.click(undoBtn);
    expect(postMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'cobrush:rpc', action: 'run-command', id: 'edit.undo' }),
      window.location.origin,
    );

    // One-click "保存到画布" calls export-snapshot RPC and replaces the origin canvas node.
    const saveBtn = screen.getByRole('button', { name: /保存到画布/ });
    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(replaceImageOnCanvasNodeMock).toHaveBeenCalledWith('proj-1', 'node-9', expect.any(File));
    });

    // Direct PSD export button calls export-psd RPC.
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:mock-psd');
    URL.revokeObjectURL = vi.fn();
    try {
      fireEvent.click(screen.getByRole('button', { name: /PSD/ }));
      await waitFor(() => {
        expect(postMessageSpy).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'cobrush:rpc', action: 'export-psd' }),
          window.location.origin,
        );
      });
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it('renders dynamic menu tree pushed by PhotoCraft and returns focus to canvas on command click', async () => {
    renderHost('/tools/photocraft');
    const iframe = (await screen.findByTitle('PhotoCraft')) as HTMLIFrameElement;
    const postMessageSpy = vi.fn();
    const fakeFrameWindow = { postMessage: postMessageSpy } as unknown as Window;
    Object.defineProperty(iframe, 'contentWindow', { value: fakeFrameWindow, configurable: true });

    const menusJson = JSON.stringify([
      {
        title: '文件',
        english: 'File',
        children: [
          { kind: 'item', id: 'file.new', label: '新建…', enabled: true, shortcut: 'Mod+N' },
          { kind: 'item', id: 'file.save', label: '存储', enabled: false, shortcut: 'Mod+S' },
        ],
      },
      {
        title: '编辑',
        english: 'Edit',
        children: [
          { kind: 'item', id: 'edit.undo', label: '撤销', enabled: false, shortcut: 'Mod+Z' },
        ],
      },
    ]);

    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: { type: 'photocraft:ready' },
      }));
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        source: fakeFrameWindow,
        data: { type: 'photocraft:menu-tree', menusJson },
      }));
    });

    const user = userEvent.setup();
    const fileMenuBtn = screen.getByRole('menuitem', { name: '文件' });
    expect(fileMenuBtn).not.toBeDisabled();
    await user.click(fileMenuBtn);

    const newItem = await screen.findByRole('menuitem', { name: /新建…/ });
    const saveItem = screen.getByRole('menuitem', { name: /存储/ });
    expect(saveItem).toHaveAttribute('data-disabled');

    postMessageSpy.mockClear();
    await user.click(newItem);
    expect(postMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'cobrush:rpc', action: 'run-command', id: 'file.new' }),
      window.location.origin,
    );
    expect(postMessageSpy).toHaveBeenCalledWith(
      { type: 'cobrush:focus-canvas' },
      window.location.origin,
    );
  });
});
