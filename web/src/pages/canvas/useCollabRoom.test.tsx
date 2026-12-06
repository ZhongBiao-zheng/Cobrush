import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { CanvasDocument, CanvasImageNode } from '@/schema/canvas';
import { ReactFlowProvider } from '@xyflow/react';
import { SharedCanvasView } from './SharedCanvasView';
import { remoteCanvasTransport } from './canvasTransport';
import { cloneSharedSelection } from './sharedGraph';
import { RoomPresence, RoomPresenceOverlay, focusPointForMember } from './RoomPresence';
import { useCollabRoom, type RoomMember } from './useCollabRoom';

const doc: CanvasDocument = {
  schema_version:2,revision:2,project_id:'p',updated_at:'now',nodes:[],connections:[],content_versions:{},
  settings:{background:'dots',show_minimap:true,show_image_info:true},viewport:{x:0,y:0,zoom:1},
};
class TestSocket {
  static OPEN = 1;
  static sockets:TestSocket[] = [];
  readyState = TestSocket.OPEN;
  send = vi.fn();
  onopen?:()=>void;
  onclose?:()=>void;
  onmessage?:(event:{data:string})=>void;
  constructor() {TestSocket.sockets.push(this);}
  message(data:unknown) {this.onmessage?.({data:JSON.stringify(data)});}
  close() {this.readyState = 3;this.onclose?.();}
}
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();TestSocket.sockets=[];});
it('keeps the last snapshot read-only while offline and resumes only after a fresh authorized hello',()=>{
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket',TestSocket);
  const {result,unmount} = renderHook(()=>useCollabRoom('/api/collab/test/ws'));
  const hello={type:'hello_snapshot',mode:'edit',document:doc,members:[],client_id:'me',allow_borrow_provider:false};
  const first=TestSocket.sockets[0];
  act(()=>{first.onopen?.();first.message(hello);});
  expect(result.current.connected).toBe(true);
  expect(result.current.submit({kind:'node_delete',node_ids:['n']})).toBe(true);
  act(()=>first.close());
  expect(result.current.connected).toBe(false);
  expect(result.current.reconnecting).toBe(true);
  expect(result.current.document?.revision).toBe(2);
  expect(result.current.submit({kind:'node_delete',node_ids:['n']})).toBe(false);
  act(()=>{vi.advanceTimersByTime(1000);});
  const second=TestSocket.sockets[1];
  act(()=>{second.onopen?.();second.message({...hello,mode:'view'});});
  expect(result.current.connected).toBe(true);
  expect(result.current.submit({kind:'node_delete',node_ids:['n']})).toBe(false);
  act(()=>{second.message({type:'room_policy_changed',mode:'edit',allow_borrow_provider:true});});
  expect(result.current.submit({kind:'node_delete',node_ids:['n']})).toBe(true);
  unmount();
});

it('lists all online members while limiting the visible avatar row to four',()=>{
  render(<RoomPresence members={Array.from({length:6},(_,i)=>({
    client_id:String(i),display_name:'成员'+i,color_index:i,role:i===0 ? 'owner' : 'guest',selected_node_ids:[],positions:{},
  }))}/>);
  expect(screen.getByLabelText(/在线成员：成员0、成员1、成员2、成员3、成员4、成员5/)).toBeTruthy();
  expect(screen.getByText('+2')).toBeTruthy();
});

it('falls back to role label when owner display_name is blank', () => {
  render(<RoomPresence members={[{
    client_id: 'owner-1', display_name: '  ', color_index: 0, role: 'owner', selected_node_ids: [], positions: {},
  }]}/>);
  expect(screen.getByLabelText('在线成员：房主')).toBeTruthy();
  expect(screen.getByText('房')).toBeTruthy();
});

it('shows editing controls only while the host authorizes edits and stays connected',async()=>{
  const image = (id:string):CanvasImageNode => ({
    id,type:'image',title:id,position:{x:0,y:0},z_index:0,
    data:{current_version_id:null,active_run_id:null,generation_draft:null,display:{fit:'contain',free_resize:false}},
  });
  const cover = image('cover');
  cover.data.result_stack = {run_id:'run',member_node_ids:['candidate']};
  const graph = {...doc,nodes:[cover,image('candidate')]};
  vi.stubGlobal('WebSocket',TestSocket);
  vi.stubGlobal('fetch',vi.fn(async(url:string)=>{
    const result = url === '/api/profile' ? {display_name:'访客'} : url === '/api/collab/peers'
      ? {shares:[{peer_key:'host',project_id:'p',protocol_version:1,authenticated:true}]}
      : url.endsWith('/document') ? {document:graph,name:'项目',owner_display_name:'房主',mode:'edit',protocol_version:1}
      : {plugins:[]};
    return new Response(JSON.stringify(result));
  }));
  const {unmount} = render(<ReactFlowProvider><SharedCanvasView projectId="p" transport={remoteCanvasTransport('host')}
    onBack={()=>{}} zoomDock={null}/></ReactFlowProvider>);
  await waitFor(()=>expect(TestSocket.sockets).toHaveLength(1));
  const ws=TestSocket.sockets[0];
  act(()=>{ws.onopen?.();ws.message({type:'hello_snapshot',document:graph,members:[],mode:'view',client_id:'me'});});
  expect(screen.getByText('房主 · 仅查看')).toBeInTheDocument();
  expect(screen.queryByTestId('rf__node-candidate')).not.toBeInTheDocument();
  fireEvent.click(await screen.findByLabelText('展开 2 张结果'));
  await waitFor(()=>expect(screen.getByTestId('rf__node-candidate')).toBeInTheDocument());
  fireEvent.click(screen.getByLabelText('收起 2 张结果'));
  await waitFor(()=>expect(screen.queryByTestId('rf__node-candidate')).not.toBeInTheDocument());
  expect(ws.send.mock.calls.map(([message])=>JSON.parse(message).type)).not.toContain('submit_op');
  expect(screen.queryByRole('button',{name:'上传素材'})).not.toBeInTheDocument();
  act(()=>ws.message({type:'room_policy_changed',mode:'edit',allow_borrow_provider:false}));
  expect(screen.getByRole('button',{name:'上传素材'})).toBeEnabled();
  expect(screen.getByRole('button',{name:'添加节点'})).toBeEnabled();
  expect(screen.getByRole('button',{name:'画布菜单'})).toBeEnabled();
  expect(screen.getByRole('button',{name:'选择工具'})).toBeEnabled();
  act(()=>ws.close());
  expect(screen.getByRole('button',{name:'上传素材'})).toBeDisabled();
  expect(screen.getByRole('button',{name:'返回共享画布'})).toBeEnabled();
  unmount();
});

it('clones selected shared nodes and internal edges into atomic batch sub-ops', () => {
  const n1: CanvasImageNode = {
    id: 'img-1', type: 'image', title: '图1', position: { x: 10, y: 20 }, z_index: 1,
    created_by: 'Maya', created_by_client: 'g1',
    data: { current_version_id: 'v1', active_run_id: 'old-run', generation_draft: null, display: { fit: 'contain', free_resize: false } },
  };
  const n2: CanvasImageNode = {
    id: 'img-2', type: 'image', title: '图2', position: { x: 400, y: 20 }, z_index: 2,
    data: { current_version_id: 'v2', active_run_id: null, generation_draft: null, display: { fit: 'contain', free_resize: false } },
  };
  const graph: CanvasDocument = {
    ...doc,
    nodes: [n1, n2],
    connections: [{ id: 'e1', role: 'input', source_node_id: 'img-1', target_node_id: 'img-2', slot: null }],
  };
  const { ops, nodeIds } = cloneSharedSelection(graph, [n1, n2], graph.connections, { x: 50, y: 60 });
  expect(nodeIds).toHaveLength(2);
  expect(ops).toHaveLength(3);
  expect(ops[0].kind).toBe('node_add');
  expect(ops[1].kind).toBe('node_add');
  expect(ops[2].kind).toBe('connection_add');
  if (ops[0].kind === 'node_add') {
    expect(ops[0].node.position).toEqual({ x: 60, y: 80 });
    expect(ops[0].node.created_by_client).toBeUndefined();
    expect('active_run_id' in ops[0].node.data && ops[0].node.data.active_run_id).toBeNull();
  }
  if (ops[2].kind === 'connection_add') {
    expect(ops[2].connection.source_node_id).toBe(nodeIds[0]);
    expect(ops[2].connection.target_node_id).toBe(nodeIds[1]);
  }
});

it('merges partial presence updates and throttles pointer broadcasts cleanly', () => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', TestSocket);
  const { result, unmount } = renderHook(() => useCollabRoom('/api/collab/test/ws'));
  const ws = TestSocket.sockets[0];
  act(() => {
    ws.onopen?.();
    ws.message({ type: 'hello_snapshot', mode: 'edit', document: doc, members: [], client_id: 'me', allow_borrow_provider: false });
  });
  ws.send.mockClear();

  act(() => {
    result.current.updatePresence({ selected_node_ids: ['n1'] });
    result.current.updatePresence({ cursor: { x: 120, y: 80 } });
    result.current.updatePresence({ activity: { kind: 'editing_text', node_id: 'n1' } });
    vi.advanceTimersByTime(60);
  });

  const presenceFrames = ws.send.mock.calls
    .map(([raw]) => JSON.parse(raw))
    .filter(frame => frame.type === 'presence_update');
  expect(presenceFrames).toHaveLength(1);
  expect(presenceFrames[0]).toMatchObject({
    selected_node_ids: ['n1'],
    cursor: { x: 120, y: 80 },
    activity: { kind: 'editing_text', node_id: 'n1' },
  });
  unmount();
});

it('renders semantic telepointers, suppresses duplicate node badge near cursor, shows AI pill and fades idle cursors', () => {
  vi.useFakeTimers();
  const node: CanvasImageNode = {
    id: 'n1',
    type: 'image',
    title: '草图',
    position: { x: 100, y: 100 },
    size: { width: 200, height: 200 },
    z_index: 0,
    collab_run: {
      run_id: 'run-1',
      source_node_id: 'src-1',
      model: 'gpt-image-2',
      status: 'pending',
      mode: 'image',
      execution_mode: 'guest',
      initiated_by: 'Maya',
      started_at: '2026-12-06T00:00:00Z',
    },
    data: { current_version_id: null, active_run_id: null, generation_draft: null, display: { fit: 'contain', free_resize: false } },
  };
  const graph: CanvasDocument = { ...doc, nodes: [node] };
  const nearMember: RoomMember = {
    client_id: 'g1',
    display_name: 'Maya',
    color_index: 0,
    role: 'guest',
    selected_node_ids: ['n1'],
    positions: {},
    cursor: { x: 150, y: 150 },
    activity: { kind: 'editing_text', node_id: 'n1' },
  };
  const farMember: RoomMember = {
    client_id: 'g2',
    display_name: 'Henry',
    color_index: 1,
    role: 'guest',
    selected_node_ids: ['n1'],
    positions: {},
    cursor: { x: 900, y: 900 },
    activity: null,
  };

  const { rerender, unmount } = render(
    <ReactFlowProvider>
      <RoomPresenceOverlay members={[nearMember, farMember]} document={graph} />
    </ReactFlowProvider>,
  );

  // 指针胶囊包含姓名与操作语义；指针在节点附近时不重复画节点角标
  expect(screen.getByTestId('remote-cursor-g1')).toHaveTextContent('Maya · 编辑文本');
  expect(screen.queryByTestId('remote-selection-badge-g1-n1')).not.toBeInTheDocument();
  // 指针远离节点时，节点角标正常显示
  expect(screen.getByTestId('remote-cursor-g2')).toHaveTextContent('Henry');
  expect(screen.getByTestId('remote-selection-badge-g2-n1')).toHaveTextContent('Henry');
  // 节点有进行中的 collab_run 时显示 AI 胶囊
  expect(screen.getByTestId('room-ai-presence-n1')).toHaveTextContent('AI · 生成中');
  expect(screen.getByTestId('room-ai-presence-n1')).toHaveTextContent('Maya');

  // 超过 6s 无操作时，无 activity 的指针淡出，有 activity 的保持常亮
  act(() => { vi.advanceTimersByTime(7000); });
  expect(screen.getByTestId('remote-cursor-g2')).toHaveAttribute('data-idle', 'true');
  expect(screen.getByTestId('remote-cursor-g1')).toHaveAttribute('data-idle', 'false');

  // 点击在线成员头像可定位到其他成员（优先游标，其次选中节点中心）
  const onFocus = vi.fn();
  rerender(
    <ReactFlowProvider>
      <RoomPresence members={[nearMember, farMember]} selfClientId="g1" onFocusMember={onFocus} />
    </ReactFlowProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: '定位到 Henry' }));
  expect(onFocus).toHaveBeenCalledWith(farMember);
  expect(focusPointForMember(nearMember, graph)).toEqual({ x: 150, y: 150 });
  expect(focusPointForMember({ ...nearMember, cursor: null }, graph)).toEqual({ x: 200, y: 200 });
  unmount();
});
