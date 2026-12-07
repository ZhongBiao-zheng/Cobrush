import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { CanvasAgentAttachmentUpload } from '@/schema/canvas';

const agentState = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('@/components/agent/useWorkspaceAgent', () => ({ useCanvasAgent: () => agentState.current }));

import { CanvasAgentPanel } from './CanvasAgentPanel';

function makeAgent(status: string, overrides: Record<string, unknown> = {}) {
  return {
    session: {
      session_id: 's1',
      title: '对话',
      status,
      messages: [],
      pending_approvals: [],
      model: 'gpt-5',
      model_alias: 'openai',
    },
    streaming: '',
    tool: null,
    loading: false,
    outgoing: null,
    pending: false,
    waitingForSession: false,
    error: null,
    draft: {},
    models: { models: [{ alias: 'openai', model: 'gpt-5', label: 'GPT-5', reasoning: true }], refresh_pending: false },
    generationModels: [],
    usage: null,
    plan: null,
    sessions: [],
    skills: [],
    confirmAbove: null,
    clearError: vi.fn(),
    decide: vi.fn(),
    newSession: vi.fn(),
    reloadSkills: vi.fn(),
    selectSession: vi.fn(),
    send: vi.fn().mockResolvedValue({ session_id: 's1', status: 'running' }),
    uploadAttachment: vi.fn(),
    stop: vi.fn(),
    updateConfirmAbove: vi.fn(),
    updateSettings: vi.fn(),
    ...overrides,
  };
}

it('拖入带 ComfyUI 元数据的图片拆包成图片和配方两项，删掉配方后只发送图片', async () => {
  const send = vi.fn().mockResolvedValue({ session_id: 's1', status: 'running' });
  const uploadAttachment = vi.fn().mockResolvedValue({
    sessionId: 's1',
    upload: {
      attachment_id: 'a'.repeat(32) + '.png',
      kind: 'image',
      title: 'comfy-hero.png',
      metadata: {
        source: 'comfyui',
        title: 'ComfyUI 配方',
        summary: 'model: flux · steps 20',
        raw_text: 'source: comfyui\nprompt: cyberpunk hero',
      },
    } satisfies CanvasAgentAttachmentUpload,
  });
  agentState.current = makeAgent('idle', { send, uploadAttachment });
  render(
    <CanvasAgentPanel
      projectId="p1"
      selectedNodes={[]}
      onClose={vi.fn()}
      onUpload={vi.fn()}
      onOpenKeySettings={vi.fn()}
    />,
  );

  const textbox = screen.getByRole('textbox', { name: '给 Agent 的消息' });
  const png = new File(['fake'], 'comfy-hero.png', { type: 'image/png' });
  fireEvent.drop(textbox.parentElement!, {
    dataTransfer: { types: ['Files'], files: [png] },
  });

  expect(await screen.findByTestId('agent-tray-image-chip')).toBeInTheDocument();
  expect(screen.getByTestId('agent-tray-recipe-chip')).toBeInTheDocument();

  // 删掉配方项，仅保留图片
  fireEvent.click(screen.getByRole('button', { name: '移除配方 ComfyUI 配方' }));
  expect(screen.queryByTestId('agent-tray-recipe-chip')).toBeNull();
  expect(screen.getByTestId('agent-tray-image-chip')).toBeInTheDocument();

  fireEvent.change(textbox, { target: { value: '参考这张图的构图' } });
  fireEvent.click(screen.getByRole('button', { name: '发送' }));

  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send).toHaveBeenCalledWith(
    '参考这张图的构图',
    [],
    null,
    expect.objectContaining({
      attachmentIds: ['a'.repeat(32) + '.png'],
      recipeContexts: [],
    }),
  );
});

it('运行期间连续发送 2 条消息进入排队，取出第 1 条编辑重排并在结束后按序发送', async () => {
  const send = vi.fn().mockResolvedValue({ session_id: 's1', status: 'running' });
  agentState.current = makeAgent('running', { send });
  const { rerender } = render(
    <CanvasAgentPanel
      projectId="p1"
      selectedNodes={[]}
      onClose={vi.fn()}
      onUpload={vi.fn()}
      onOpenKeySettings={vi.fn()}
    />,
  );

  const textbox = screen.getByRole('textbox', { name: '给 Agent 的消息' });
  fireEvent.change(textbox, { target: { value: '第一条排队' } });
  fireEvent.click(screen.getByRole('button', { name: '加入排队' }));

  fireEvent.change(textbox, { target: { value: '第二条排队' } });
  fireEvent.click(screen.getByRole('button', { name: '加入排队' }));

  expect(send).not.toHaveBeenCalled();
  expect(screen.getByText('2 条排队中')).toBeInTheDocument();

  // 取出第 1 条编辑并放回原位
  fireEvent.click(screen.getByRole('button', { name: '编辑排队消息 1' }));
  expect(textbox).toHaveValue('第一条排队');
  fireEvent.change(textbox, { target: { value: '第一条排队（已改）' } });
  fireEvent.click(screen.getByRole('button', { name: '加入排队' }));
  expect(screen.getByText('2 条排队中')).toBeInTheDocument();

  // 模拟上一轮结束 -> 自动按序发出第 1 条（已改）
  agentState.current = makeAgent('idle', { send });
  rerender(
    <CanvasAgentPanel
      projectId="p1"
      selectedNodes={[]}
      onClose={vi.fn()}
      onUpload={vi.fn()}
      onOpenKeySettings={vi.fn()}
    />,
  );
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send.mock.calls[0][0]).toBe('第一条排队（已改）');
});

it('输入 @ 唤起三类引用菜单，选择其他画布只读引用并随消息发送', async () => {
  const send = vi.fn().mockResolvedValue({ session_id: 's1', status: 'running' });
  agentState.current = makeAgent('idle', { send });
  render(
    <CanvasAgentPanel
      projectId="p1"
      selectedNodes={[]}
      allNodes={[{ id: 'n1', title: '角色草图', type: 'image', versionId: 'v1' }]}
      otherCanvases={[{ project_id: 'p2', title: '旧版立绘项目' }]}
      onClose={vi.fn()}
      onUpload={vi.fn()}
      onOpenKeySettings={vi.fn()}
    />,
  );

  const textbox = screen.getByRole('textbox', { name: '给 Agent 的消息' }) as HTMLTextAreaElement;
  fireEvent.change(textbox, { target: { value: '对比 @', selectionStart: 4 } });

  const listbox = await screen.findByRole('listbox', { name: '@ 引用菜单' });
  expect(listbox).toBeInTheDocument();
  const canvasOption = screen.getByRole('option', { name: /旧版立绘项目/ });
  fireEvent.mouseDown(canvasOption);

  expect(screen.getByTestId('agent-ref-canvas-chip')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '发送' }));

  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send).toHaveBeenCalledWith(
    expect.stringContaining('旧版立绘项目'),
    [],
    null,
    expect.objectContaining({
      referencedProjectIds: ['p2'],
    }),
  );
});
