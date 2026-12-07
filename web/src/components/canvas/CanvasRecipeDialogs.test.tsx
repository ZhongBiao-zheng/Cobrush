import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { captureRecipe, listRecipes, type CanvasRecipe } from '@/api/recipes';
import { listTemplates } from '@/api/templates';
import { TemplatesPanel } from '@/components/assets/TemplatesPanel';
import { CanvasRecipeApplyDialog } from './CanvasRecipeApplyDialog';
import { CanvasRecipeCaptureDialog } from './CanvasRecipeCaptureDialog';

vi.mock('@/lib/uiPrefs', () => ({ loadUiPrefs: async () => ({}), saveUiPref: vi.fn() }));
vi.mock('@/api/templates', async original => ({
  ...await original<typeof import('@/api/templates')>(),
  listTemplates: vi.fn(),
}));
vi.mock('@/api/recipes', async original => ({
  ...await original<typeof import('@/api/recipes')>(),
  captureRecipe: vi.fn(),
  listRecipes: vi.fn(),
}));

const SAMPLE_RECIPE: CanvasRecipe = {
  schema_version: 1,
  id: 'rcp_0123456789abcdef01234567',
  name: '多镜角色配方',
  description: '角色母版到分镜',
  created_at: '2026-12-07T00:00:00Z',
  updated_at: '2026-12-07T00:00:00Z',
  node_count: 3,
  connection_count: 2,
  stripped_count: 1,
  params: [
    { name: 'subject', label: '角色描述', type: 'string', default: '银发少女' },
    { name: 'steps', label: '步数', type: 'number', default: 24 },
    { name: 'upscale', label: '开启高清', type: 'boolean', default: true },
  ],
  ops: [
    { op: 'add_text', as: 'n0', title: '角色设定', text: '${subject}', offset: { x: 0, y: 0 } },
    { op: 'add_surface', as: 'n1', kind: 'image', title: '主图', offset: { x: 400, y: 0 } },
    { op: 'connect', source_node_id: '$n0', target_node_id: '$n1', slot: null },
  ],
};

describe('CanvasRecipe dialogs & panel integration', () => {
  it('captures selected nodes with literal-to-param replacements', async () => {
    vi.mocked(captureRecipe).mockResolvedValue(SAMPLE_RECIPE);
    const onCaptured = vi.fn();
    const onClose = vi.fn();
    const onBeforeCapture = vi.fn(async () => {});

    render(
      <CanvasRecipeCaptureDialog
        projectId="proj-1"
        nodeIds={['n1', 'n2', 'n3']}
        initialName="分镜配方"
        onBeforeCapture={onBeforeCapture}
        onCaptured={onCaptured}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '添加参数' }));
    fireEvent.change(screen.getByLabelText('参数 1 替换原文'), { target: { value: '银发少女' } });
    fireEvent.change(screen.getByLabelText('参数 1 标识'), { target: { value: 'subject' } });
    fireEvent.change(screen.getByLabelText('参数 1 标签'), { target: { value: '角色描述' } });

    fireEvent.click(screen.getByRole('button', { name: '保存配方' }));

    await waitFor(() => expect(captureRecipe).toHaveBeenCalledTimes(1));
    expect(onBeforeCapture).toHaveBeenCalledTimes(1);
    expect(captureRecipe).toHaveBeenCalledWith({
      project_id: 'proj-1',
      node_ids: ['n1', 'n2', 'n3'],
      name: '分镜配方',
      description: '',
      params: [{ name: 'subject', label: '角色描述', type: 'string', default: '银发少女' }],
      replacements: [{ find: '银发少女', param: 'subject' }],
    });
    expect(onCaptured).toHaveBeenCalledWith(SAMPLE_RECIPE);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('validates and parses typed param values before applying recipe', async () => {
    const onApply = vi.fn(async () => {});
    const onClose = vi.fn();

    render(<CanvasRecipeApplyDialog recipe={SAMPLE_RECIPE} onApply={onApply} onClose={onClose} />);

    fireEvent.change(screen.getByLabelText('角色描述'), { target: { value: '红发剑士' } });
    fireEvent.change(screen.getByLabelText('步数'), { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: '应用到画布' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('合法数字');
    expect(onApply).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('步数'), { target: { value: '32' } });
    fireEvent.click(screen.getByRole('switch', { name: '开启高清' }));
    fireEvent.click(screen.getByRole('button', { name: '应用到画布' }));

    await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
    expect(onApply).toHaveBeenCalledWith(SAMPLE_RECIPE.id, {
      subject: '红发剑士',
      steps: 32,
      upscale: false,
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('lists recipes in TemplatesPanel and opens inline detail apply view on canvas', async () => {
    vi.mocked(listTemplates).mockResolvedValue({ items: [] });
    vi.mocked(listRecipes).mockResolvedValue({ items: [SAMPLE_RECIPE] });
    const onApplyRecipe = vi.fn(async () => {});

    render(<TemplatesPanel onApplyRecipe={onApplyRecipe} />);

    const region = await screen.findByRole('region', { name: '参数化配方' });
    const row = within(region).getByRole('group', { name: '多镜角色配方' });
    expect(within(row).getByText('3 个节点 · 3 个参数')).toBeVisible();

    fireEvent.click(within(row).getByRole('button', { name: '应用' }));
    expect(await screen.findByRole('button', { name: '全部模板' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '添加到当前画布' }));

    await waitFor(() => expect(onApplyRecipe).toHaveBeenCalledWith(SAMPLE_RECIPE.id, {
      subject: '银发少女',
      steps: 24,
      upscale: true,
    }));
  });
});
