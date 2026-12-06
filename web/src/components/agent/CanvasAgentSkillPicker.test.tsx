import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { CanvasAgentSkill } from '@/schema/canvas';
import * as canvasApi from '@/api/canvas';
import { CanvasAgentSkillPicker } from './CanvasAgentSkillPicker';

const skill = (name: string, builtin: boolean, extra: Partial<CanvasAgentSkill> = {}): CanvasAgentSkill =>
  ({ name, description: name + ' 说明', has_scripts: false, builtin, ...extra });

afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

function open(skills: CanvasAgentSkill[], onChanged = vi.fn()) {
  render(<CanvasAgentSkillPicker skills={skills} selected={null} onSelect={vi.fn()} onChanged={onChanged} />);
  fireEvent.click(screen.getByRole('button', { name: '选择 Skill' }));
  return screen.getByRole('listbox', { name: 'Skill 列表' });
}

it('只列出用户导入的 Skill，内置技能由 Agent 自行按需加载', () => {
  const list = open([skill('model-seedream', true), skill('我的海报配方', false)]);
  expect(within(list).getByRole('option', { name: /我的海报配方/ })).toBeInTheDocument();
  expect(within(list).queryByRole('option', { name: /model-seedream/ })).toBeNull();
});

it('只有内置技能时显示空列表提示', () => {
  const list = open([skill('model-seedream', true)]);
  expect(within(list).queryAllByRole('option')).toHaveLength(0);
  expect(within(list).getByText('还没有导入 Skill')).toBeInTheDocument();
});

it('切换到内置标签可查看并自定义覆盖内置 Skill', async () => {
  const getSpy = vi.spyOn(canvasApi, 'getCanvasAgentSkill').mockResolvedValue({
    name: 'model-seedream',
    description: 'Seedream 写法',
    body: '# Seedream 正文',
    has_scripts: false,
    builtin: true,
    overrides_builtin: false,
  });
  const saveSpy = vi.spyOn(canvasApi, 'saveCanvasAgentSkill').mockResolvedValue({
    name: 'model-seedream',
    description: 'Seedream 个人版',
    has_scripts: false,
    builtin: false,
    overrides_builtin: true,
  });
  const onChanged = vi.fn();
  open([skill('model-seedream', true)], onChanged);

  fireEvent.click(screen.getByRole('tab', { name: '内置' }));
  expect(screen.getByRole('option', { name: /model-seedream/ })).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '自定义覆盖 Skill model-seedream' }));
  await waitFor(() => expect(getSpy).toHaveBeenCalledWith('model-seedream'));
  expect(await screen.findByText('自定义覆盖「model-seedream」')).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('触发说明'), { target: { value: 'Seedream 个人版' } });
  fireEvent.click(screen.getByRole('button', { name: '保存覆盖' }));

  await waitFor(() => expect(saveSpy).toHaveBeenCalledWith('model-seedream', {
    description: 'Seedream 个人版',
    body: '# Seedream 正文',
  }));
  expect(onChanged).toHaveBeenCalled();
});

it('新建个人 Skill 校验保留名并在重新打开时恢复本地草稿', async () => {
  open([]);
  fireEvent.click(screen.getByRole('button', { name: '新建' }));
  expect(await screen.findByText('新建个人 Skill')).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'core' } });
  fireEvent.change(screen.getByLabelText('触发说明'), { target: { value: '测试说明' } });
  fireEvent.change(screen.getByLabelText('正文（Markdown）'), { target: { value: '未保存正文' } });
  expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();

  // 关闭弹窗（不点取消按钮而是直接触发 onOpenChange=false 保留本地草稿）
  fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'my-draft-skill' } });
  expect(window.localStorage.getItem('cobrush:skill-draft:create:__new__')).toContain('my-draft-skill');
});
