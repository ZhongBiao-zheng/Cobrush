import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';
import { Studio } from './Studio';
import * as connection from '@/api/connection';
import { createTestEventStream } from '@/test/eventStream';
import { clearStudioDraft, DEFAULT_STUDIO_SESSION_ID, readStudioView, updateStudioView } from './studioDraft';

const base = '/api/studio/agent/sessions';
const ordinary = 'session-mixed-studio';
const created = 'session-first-submit';

function session(id: string, title: string, running = false) {
  const mixed = id === ordinary;
  return { session_id: id, title, revision: 1, status: running ? 'running' : 'idle', created_at: '2026-01-01',
    model: 'chat', model_alias: 'local', pending_approvals: [], permission_mode: 'auto',
    turns: mixed ? [{ turn_id: 'turn-art', status: running ? 'running' : 'idle', attachment_ids: [], asset_ids: [], steps: [] }] : [],
    messages: mixed ? ['配个背景', '适合松绿\n→ 再试落日'].map((text, i) => ({
      role: i ? 'assistant' : 'user', created_at: new Date(Date.now() - 60000).toISOString(), text, message_id: 'm' + i, turn_id: 'turn-art',
    })) : [],
  };
}

function job(id: string, prompt: string, sid?: string, turn?: string) {
  return { job_id: id, kind: 'image', namespace: 'studio', status: 'done', prompt, model: 'gpt-image-2', alias: 'local',
    submitted_at: '2025-01-02T00:00:00Z', params: {}, output_paths: ['studio/' + id + '/v1.png'],
    studio_agent_session_id: sid, studio_agent_turn_id: turn };
}

function server(running = false) {
  const sessions = [session(DEFAULT_STUDIO_SESSION_ID, '默认会话'), session(ordinary, '山色', running)];
  let finish!: () => void;
  const post = new Promise<void>(resolve => { finish = resolve; });
  const requests = vi.fn(async (url: string, init?: RequestInit) => {
    let data: unknown = {};
    if (url === base && init?.method === 'POST') {
      const next = session(created, JSON.parse(String(init.body)).title);
      sessions.push(next);
      data = next;
    } else if (url === base) data = { sessions };
    else if (url === base + '/' + ordinary + '/jobs') data = { jobs: [
      job('manual', '第一幅草图', ordinary), job('art', '林间版画', ordinary, 'turn-art'),
    ] };
    else if (url === base + '/' + DEFAULT_STUDIO_SESSION_ID + '/jobs') data = { jobs: [job('legacy', '无归属字段的旧图')] };
    else if (url.endsWith('/jobs') && url.startsWith(base)) data = { jobs: [] };
    else if (sessions.some(item => url === base + '/' + item.session_id)) data = sessions.find(item => url.endsWith(item.session_id));
    else if (url.endsWith('/cancel')) data = session(ordinary, '山色');
    else if (url.endsWith('/usage')) data = { requests: 0 };
    else if (url.endsWith('/keys')) data = { keys: [{ alias: 'local', provider: 'openai', models: [{ id: 'gpt-image-2', name: 'GPT Image 2' }] }] };
    else if (url.endsWith('/agent/models')) data = { models: [{ alias: 'local', model: 'chat', name: 'Chat' }], errors: [] };
    else if (url.endsWith('/models') || url.endsWith('/generation-models')) data = { models: [] };
    else if (url.endsWith('/skills')) data = { skills: [] };
    else if (url.endsWith('/favorites')) data = { paths: ['studio/art/v1.png'] };
    else if (url.endsWith('/hidden')) data = { paths: [] };
    else if (url === '/api/studio/jobs') {
      await post;
      const body = JSON.parse(String(init?.body));
      data = { ...job('new', body.prompt, body.studio_agent_session_id), status: 'pending', submitted_at: new Date().toISOString(), output_paths: [] };
    }
    return new Response(JSON.stringify(data));
  });
  vi.stubGlobal('fetch', requests);
  return { requests, finish };
}

function mount(compact = false) {
  const loc = memoryLocation({ path: compact ? '/' : '/studio', record: true });
  render(<Router hook={loc.hook}><Studio compact={compact} /></Router>);
  return loc;
}
function enter(text: string) {
  const el = screen.getByRole('textbox', { name: '图片提示词' });
  el.textContent = text;
  fireEvent.input(el);
}
function choose(mode: string) {
  fireEvent.click(screen.getByLabelText('选择生成模式'));
  fireEvent.click(screen.getByRole('option', { name: mode }));
}
beforeEach(() => {
  localStorage.clear(); sessionStorage.clear(); clearStudioDraft();
  // 这些用例覆盖手动生成；新用户默认 Agent 另有用例。
  updateStudioView({ inputMode: 'image' });
});
afterEach(() => vi.unstubAllGlobals());

it.each([false, true])('音乐输入保留本轮歌词，偏好与纯音乐任务不携带文本（紧凑模式 %s）', async compact => {
  updateStudioView({ inputMode: 'audio' });
  localStorage.setItem('studio:selection', JSON.stringify({ audioParams: { n: 2, lyrics: '上次歌词', instructions: '上次配音' } }));
  const { requests, finish } = server();
  const respond = requests.getMockImplementation()!;
  requests.mockImplementation((url, init) => url === '/api/keys'
    ? Promise.resolve(Response.json({ keys: [{ alias: 'td', provider: 'tokendance', models: [
      { id: 'yc-song-4.0', name: 'Song', modality: 'audio', protocol: 'yinchao-song' },
    ] }] }))
    : respond(url, init));
  mount(compact);
  const settings = await screen.findByRole('button', { name: '音乐设置' });
  expect(settings).toHaveTextContent('歌曲 · 2 首');
  fireEvent.click(settings);
  const lyrics = () => screen.getByLabelText('歌词');
  expect(lyrics()).toHaveValue('');
  fireEvent.change(lyrics(), { target: { value: '雨停了' } });
  fireEvent.blur(lyrics());
  fireEvent.click(screen.getByRole('radio', { name: '纯音乐' }));
  fireEvent.click(screen.getByRole('radio', { name: '歌曲' }));
  expect(lyrics()).toHaveValue('雨停了');
  expect(JSON.parse(localStorage.getItem('studio:selection')!).audioParams).toEqual({ instrumental: false, n: 2 });
  if (!compact) {
    fireEvent.click(settings);
    fireEvent.click(screen.getByLabelText('新对话'));
    fireEvent.click(settings);
    expect(lyrics()).toHaveValue('');
    fireEvent.click(settings);
    fireEvent.click(screen.getByLabelText('切换对话'));
    fireEvent.click(await screen.findByRole('button', { name: '默认对话' }));
    await waitFor(() => expect(settings).toHaveTextContent('自定义歌词'));
    fireEvent.click(settings);
    expect(lyrics()).toHaveValue('雨停了');
  }
  fireEvent.click(screen.getByRole('radio', { name: '纯音乐' }));
  fireEvent.click(settings);
  const prompt = screen.getByLabelText('音频提示词');
  prompt.textContent = '雨滴木琴';
  fireEvent.input(prompt);
  fireEvent.click(screen.getByLabelText('生成'));
  const submission = () => requests.mock.calls.find(([url]) => url === '/api/studio/jobs')?.[1];
  await waitFor(() => expect(submission()).toBeDefined());
  expect(JSON.parse(String(submission()?.body)).params).toEqual({ instrumental: true, n: 2 });
  await act(async () => finish());
});

it('切换会话隔离历史；列表固定默认项，标出运行并可在统一输入框停止', async () => {
  const { requests } = server(true);
  mount();
  expect(await screen.findByText('无归属字段的旧图')).toBeVisible();
  fireEvent.click(screen.getByLabelText('切换对话'));
  const menu = within(screen.getByLabelText('对话列表'));
  expect(menu.getAllByRole('button').slice(0, 2).map(b => b.textContent)).toEqual(['新对话', '默认对话']);
  expect(menu.queryByLabelText('删除对话 默认会话')).toBeNull();
  expect(menu.getByLabelText('运行中')).toBeVisible();
  fireEvent.click(menu.getByText('山色'));
  expect(await screen.findByText('配个背景')).toBeVisible();
  expect(screen.queryByText('无归属字段的旧图')).toBeNull();
  choose('Agent');
  fireEvent.click(await screen.findByRole('button', { name: '停止当前回复' }));
  expect(await screen.findByRole('button', { name: '发送' })).toBeVisible();
  expect(requests.mock.calls.some(([url]) => url === base + '/' + ordinary + '/cancel')).toBe(true);
});

it('手动与 Agent 按提交时间混排；搜索、追问回填和乐观手动轮次共享时间线', async () => {
  const { finish } = server();
  updateStudioView({ activeSessionId: ordinary });
  mount();
  const suggestion = await screen.findByRole('button', { name: '再试落日' });
  expect(screen.getByText('第一幅草图').compareDocumentPosition(screen.getByText('配个背景')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(screen.getByLabelText('搜索'));
  const search = screen.getByLabelText('按提示词搜索生成记录');
  fireEvent.change(search, { target: { value: '松绿' } });
  expect(screen.getByText('配个背景')).toBeVisible();
  expect(screen.queryByText('第一幅草图')).toBeNull();
  expect(suggestion).not.toBeInTheDocument();
  fireEvent.change(search, { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: '再试落日' }));
  expect(screen.getByLabelText('Agent 消息')).toHaveTextContent('再试落日');
  expect(screen.getByLabelText('Agent 消息')).toHaveFocus();
  choose('图片');
  enter('等待提交的手动轮次');
  fireEvent.click(screen.getByLabelText('生成'));
  expect(await screen.findByText('等待提交的手动轮次')).toBeVisible();
  expect(screen.queryByText('继续探索')).toBeNull();
  await act(async () => finish());
  expect(screen.queryByText('继续探索')).toBeNull();
});

it('空草稿首次手动生成先用提示词前 40 字建会话，随后携带 ID 发任务', async () => {
  const { requests, finish } = server();
  mount();
  await screen.findByText('无归属字段的旧图');
  fireEvent.click(screen.getByLabelText('新对话'));
  expect(screen.getByText('今天想一起创作什么？')).toBeVisible();
  const posts = () => requests.mock.calls.filter(([, init]) => init?.method === 'POST');
  expect(posts().some(([url]) => url === base)).toBe(false);
  enter('山🌄'.repeat(25));
  fireEvent.click(screen.getByLabelText('生成'));
  await waitFor(() => expect(posts().map(([url]) => url)).toEqual([base, '/api/studio/jobs']));
  expect(JSON.parse(String(posts()[0][1]?.body)).title).toBe('山🌄'.repeat(20));
  expect(JSON.parse(String(posts()[1][1]?.body)).studio_agent_session_id).toBe(created);
  await act(async () => finish());
});

it('从首页手动提交后返回默认会话', async () => {
  const { requests, finish } = server();
  updateStudioView({ activeSessionId: ordinary });
  const loc = mount(true);
  enter('首页参考图');
  await waitFor(() => expect(screen.getByLabelText('生成')).toBeEnabled());
  fireEvent.click(screen.getByLabelText('生成'));
  await act(async () => finish());
  const call = requests.mock.calls.find(([url]) => url === '/api/studio/jobs');
  expect(JSON.parse(String(call?.[1]?.body)).studio_agent_session_id).toBe(DEFAULT_STUDIO_SESSION_ID);
  expect(readStudioView().activeSessionId).toBe(DEFAULT_STUDIO_SESSION_ID);
  expect(loc.history?.at(-1)).toBe('/studio');
});

it('时间、生成模式、喜欢和任务提示词均以整轮为筛选单位', async () => {
  server();
  updateStudioView({ activeSessionId: ordinary });
  mount();
  await screen.findByText('继续探索');
  const turn = () => screen.queryByText('配个背景');
  const manual = () => screen.queryByText('第一幅草图');
  const toggle = (label: string) => fireEvent.click(screen.getByLabelText(label, { exact: true }));
  const pick = (label: string) => fireEvent.click(screen.getByRole('option', { name: label }));
  const pickTime = (label: string) => fireEvent.click(screen.getByRole('radio', { name: label }));
  toggle('筛选');
  pickTime('最近一周');
  expect(turn()).toBeVisible();
  expect(manual()).toBeNull();
  pickTime('全部');
  pick('图片');
  expect(turn()).toBeNull();
  expect(manual()).toBeVisible();
  pick('Agent');
  expect(turn()).toBeVisible();
  expect(manual()).toBeVisible();
  pick('图片');
  pick('Agent');
  pick('喜欢');
  expect(turn()).toBeVisible();
  expect(manual()).toBeNull();
  expect(screen.queryByText('继续探索')).toBeNull();
  pick('喜欢');
  toggle('筛选');
  toggle('搜索');
  fireEvent.change(screen.getByLabelText('按提示词搜索生成记录'), { target: { value: '林间版画' } });
  expect(turn()).toBeVisible();
  expect(manual()).toBeNull();
});

it('旧会话的慢响应不能替换已切换到的会话任务', async () => {
  const { requests } = server();
  const respond = requests.getMockImplementation()!;
  let resolveOld!: (response: Response) => void;
  const slow = new Promise<Response>(resolve => { resolveOld = resolve; });
  requests.mockImplementation((url, init) => url === base + '/' + DEFAULT_STUDIO_SESSION_ID + '/jobs' ? slow : respond(url, init));
  mount();
  fireEvent.click(await screen.findByLabelText('切换对话'));
  fireEvent.click(await screen.findByRole('button', { name: '山色' }));
  expect(await screen.findByText('第一幅草图')).toBeVisible();
  await act(async () => resolveOld(new Response(JSON.stringify({ jobs: [job('late', '旧会话慢响应')] }))));
  expect(screen.queryByText('旧会话慢响应')).toBeNull();
  expect(screen.getByText('第一幅草图')).toBeVisible();
});

it('切换会话读取失败时整体退回原会话，记录与提交仍归原会话', async () => {
  const { requests, finish } = server();
  const respond = requests.getMockImplementation()!;
  requests.mockImplementation((url, init) => url === base + '/' + ordinary
    ? Promise.resolve(Response.json({ detail: '会话不存在' }, { status: 404 }))
    : respond(url, init));
  updateStudioView({ activeSessionId: DEFAULT_STUDIO_SESSION_ID });
  mount();
  await screen.findByText('无归属字段的旧图');
  fireEvent.click(screen.getByLabelText('切换对话'));
  fireEvent.click(await screen.findByRole('button', { name: '山色' }));
  await waitFor(() => expect(requests.mock.calls.some(([url]) => url === base + '/' + ordinary)).toBe(true));
  await act(async () => {});
  expect(readStudioView().activeSessionId).toBe(DEFAULT_STUDIO_SESSION_ID);
  expect(screen.getByText('无归属字段的旧图')).toBeVisible();
  expect(screen.queryByText('第一幅草图')).toBeNull();
  enter('失败后提交');
  await waitFor(() => expect(screen.getByLabelText('生成')).toBeEnabled());
  fireEvent.click(screen.getByLabelText('生成'));
  await act(async () => finish());
  const call = requests.mock.calls.find(([url]) => url === '/api/studio/jobs');
  expect(JSON.parse(String(call?.[1]?.body)).studio_agent_session_id).toBe(DEFAULT_STUDIO_SESSION_ID);
});

it('待审会话重开后为短屏确认卡留出空间，切回普通会话恢复输入区', async () => {
  const { requests } = server();
  const respond = requests.getMockImplementation()!;
  requests.mockImplementation(async (url, init) => {
    const response = await respond(url, init);
    if (url !== base + '/' + ordinary) return response;
    const details = await response.json();
    details.status = details.turns[0].status = 'awaiting_approval';
    details.pending_approvals = [{ call_id: 'quote', tool: 'run_generation', summary: '预计 0.23 元' }];
    return Response.json(details);
  });
  mount();
  await screen.findByText('无归属字段的旧图');
  const studio = screen.getByLabelText('生图沙箱');
  expect(studio).not.toHaveAttribute('data-studio-awaiting');
  fireEvent.click(screen.getByLabelText('切换对话'));
  fireEvent.click(await screen.findByRole('button', { name: '山色' }));
  expect(await screen.findByRole('group', { name: '待确认的操作' })).toHaveTextContent('预计 0.23 元');
  expect(studio).toHaveAttribute('data-studio-awaiting');
  fireEvent.click(screen.getByLabelText('切换对话'));
  fireEvent.click(await screen.findByRole('button', { name: '默认对话' }));
  await waitFor(() => expect(studio).not.toHaveAttribute('data-studio-awaiting'));
});

it('滚动时保留实际输入焦点，已卸载的弹窗焦点不会持续撑开输入壳', async () => {
  server();
  mount();
  await screen.findByText('无归属字段的旧图');
  const scroll = screen.getByTestId('studio-history-scroll');
  const editor = screen.getByLabelText('图片提示词');
  const shell = screen.getByTestId('studio-prompt-shell');
  scroll.scrollTop = -200;
  act(() => editor.focus());
  fireEvent.scroll(scroll);
  expect(shell).toHaveAttribute('data-state', 'expanded');
  act(() => editor.blur());
  // 临时按钮代表随弹窗卸载的焦点目标，移除 DOM 节点不会触发 React 的 blur。
  const temporaryButton = document.createElement('button');
  shell.appendChild(temporaryButton);
  act(() => temporaryButton.focus());
  temporaryButton.remove();
  expect(document.activeElement).toBe(document.body);
  fireEvent.scroll(scroll);
  expect(shell).toHaveAttribute('data-state', 'collapsed');
});

it('首屏与切换各拉一次任务，普通会话更新不拉；生成完成与 SSE 重连补查', async () => {
  const ready = { phase: 'ready' as const, generation: 1, editing: true, message: null };
  const state = vi.spyOn(connection, 'useConnectionState').mockReturnValue(ready);
  try {
    const { requests } = server();
    const events = createTestEventStream();
    const respond = requests.getMockImplementation()!;
    let revision = 1;
    let completed = 1;
    requests.mockImplementation(async (url, init) => {
      if (url === '/events') return events.open();
      const response = await respond(url, init);
      if (url !== base + '/' + ordinary) return response;
      const details = await response.json();
      details.revision = revision;
      details.turns[0].steps = Array.from({ length: completed }, (_, i) => ({
        step_id: 'gen-' + i, tool: 'run_generations', summary: '提交生成', status: 'completed',
      }));
      return Response.json(details);
    });
    const count = (id: string) => requests.mock.calls.filter(([url]) => url === base + '/' + id + '/jobs').length;
    mount();
    await screen.findByText('无归属字段的旧图');
    await act(async () => {});
    expect(count(DEFAULT_STUDIO_SESSION_ID)).toBe(1);
    fireEvent.click(screen.getByLabelText('切换对话'));
    fireEvent.click(await screen.findByRole('button', { name: '山色' }));
    await screen.findByText('配个背景');
    expect(count(ordinary)).toBe(1);

    const update = () => act(async () => events.emit('studio-agent', { kind: 'session', session_id: ordinary }));
    revision++;
    await update();
    expect(count(ordinary)).toBe(1);
    revision++;
    completed++;
    await update();
    expect(count(ordinary)).toBe(2);

    ready.generation++;
    // Studio itself rerenders on a session update and reconnects to the new generation.
    await update();
    await waitFor(() => expect(count(ordinary)).toBe(3));
    expect(count(DEFAULT_STUDIO_SESSION_ID)).toBe(1);
  } finally {
    state.mockRestore();
  }
});

it('同一回合的多个任务共用缩略图组，详情跟随当前图片', async () => {
  const { requests } = server();
  const respond = requests.getMockImplementation()!;
  requests.mockImplementation((url, init) => url === base + '/' + ordinary + '/jobs'
    ? Promise.resolve(Response.json({ jobs: ['近景', '远景'].map((prompt, i) => job('batch-' + i, prompt, ordinary, 'turn-art')) }))
    : respond(url, init));
  updateStudioView({ activeSessionId: ordinary });
  mount();
  const batch = await screen.findByTestId('agent-multi-job-batch');
  const images = batch.querySelectorAll('figure');
  expect(images).toHaveLength(2);
  expect(within(batch).getAllByTestId('studio-round-list')).toHaveLength(1);
  expect(batch).not.toHaveTextContent(/近景|远景|再次生成|重新编辑/);
  fireEvent.click(images[1].querySelector('img')!);
  expect(await screen.findByText('远景')).toBeVisible();
  expect(screen.getByTestId('media-detail-dialog')).toBeVisible();
});

it('支持重命名当前对话（含默认对话与普通对话）', async () => {
  const { requests } = server();
  const respond = requests.getMockImplementation()!;
  requests.mockImplementation(async (url, init) => {
    if (url === base + '/' + ordinary && init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body));
      return Response.json({ ...session(ordinary, body.title), revision: 2 });
    }
    return respond(url, init);
  });
  updateStudioView({ activeSessionId: ordinary });
  mount();
  await screen.findByText('配个背景');
  fireEvent.click(screen.getByRole('button', { name: '重命名当前对话' }));
  const input = screen.getByRole('textbox', { name: '编辑对话名称' });
  fireEvent.change(input, { target: { value: '角色立绘探索' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(await screen.findByText('角色立绘探索')).toBeVisible();
  expect(requests).toHaveBeenCalledWith(
    base + '/' + ordinary,
    expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ title: '角色立绘探索' }) }),
  );
});

it('Agent 单次产出 8 张图时按编号网格排版，点图进统一详情页', async () => {
  const { requests } = server();
  const respond = requests.getMockImplementation()!;
  requests.mockImplementation((url, init) => url === base + '/' + ordinary + '/jobs'
    ? Promise.resolve(Response.json({
      jobs: Array.from({ length: 8 }, (_, i) => job(`many-${i}`, `方案提示词 ${i + 1}`, ordinary, 'turn-art')),
    }))
    : respond(url, init));
  updateStudioView({ activeSessionId: ordinary });
  mount();
  const batch = await screen.findByTestId('agent-multi-job-batch');
  expect(within(batch).getByText('共 8 张作品')).toBeVisible();
  expect(within(batch).getByText('#1')).toBeVisible();
  expect(within(batch).getByText('#8')).toBeVisible();
  const images = batch.querySelectorAll('figure');
  expect(images).toHaveLength(8);
  fireEvent.click(images[7].querySelector('img')!);
  const detail = await screen.findByTestId('media-detail-dialog');
  expect(within(detail).getByText('方案提示词 8')).toBeVisible();
  expect(within(detail).getByText('8 / 8')).toBeVisible();
});

it('首页 Agent 输入在切换图片/音频模式与切到创作台后保持统一', async () => {
  server();
  updateStudioView({ inputMode: 'agent' });
  const home = render(<Router hook={memoryLocation({ path: '/', record: true }).hook}><Studio compact /></Router>);
  const agentBox = screen.getByRole('textbox', { name: 'Agent 消息' });
  agentBox.textContent = '你好呀';
  fireEvent.input(agentBox);
  choose('图片');
  expect(screen.getByRole('textbox', { name: '图片提示词' })).toHaveTextContent('你好呀');
  choose('音频');
  expect(screen.getByRole('textbox', { name: '音频提示词' })).toHaveTextContent('你好呀');
  choose('Agent');
  expect(screen.getByRole('textbox', { name: 'Agent 消息' })).toHaveTextContent('你好呀');
  home.unmount();

  mount();
  expect(await screen.findByRole('textbox', { name: 'Agent 消息' })).toHaveTextContent('你好呀');
  choose('图片');
  expect(screen.getByRole('textbox', { name: '图片提示词' })).toHaveTextContent('你好呀');
});
