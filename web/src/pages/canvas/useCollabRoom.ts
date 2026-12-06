import { useCallback, useEffect, useRef, useState } from 'react';
import { localConnection } from '@/api/connection';
import { notify } from '@/lib/notify';
import type { CanvasConnection, CanvasDocument, CanvasNode, CanvasPoint, JsonValue } from '@/schema/canvas';
import type { CollabMode } from '@/schema/collab';

export type RoomActivityKind =
  | 'dragging'
  | 'resizing'
  | 'connecting'
  | 'editing_text'
  | 'editing_draft'
  | 'annotating'
  | 'inpainting'
  | 'outpainting'
  | 'generating';

export interface RoomActivity {
  kind: RoomActivityKind;
  node_id?: string;
  label?: string;
}

export interface RoomMember {
  client_id: string;
  display_name: string;
  color_index: number;
  role: 'owner' | 'guest';
  selected_node_ids: string[];
  positions: Record<string, CanvasPoint>;
  cursor?: CanvasPoint | null;
  activity?: RoomActivity | null;
  updated_at?: number | null;
}

export interface PresencePatch {
  selected_node_ids?: string[];
  positions?: Record<string, CanvasPoint>;
  cursor?: CanvasPoint | null;
  activity?: RoomActivity | null;
}

const PRESENCE_THROTTLE_MS = 50;

interface DocumentDelta {
  nodes: CanvasNode[]; removed_nodes: string[]; connections: CanvasConnection[]; removed_connections: string[];
  content_versions: CanvasDocument['content_versions']; updated_at: string;
}

function mergeRows<T extends {id: string}>(current: T[], changes: T[], removed: string[]): T[] {
  const updates = new Map(changes.map(row => [row.id, row]));
  const deleted = new Set(removed);
  return [...current.filter(row => !deleted.has(row.id)).map(row => {
    const result = updates.get(row.id);
    updates.delete(row.id);
    return result ?? row;
  }), ...updates.values()];
}

export function applyCollabDelta(doc: CanvasDocument, delta: DocumentDelta, revision: number): CanvasDocument {
  return {...doc, revision, updated_at: delta.updated_at,
    nodes: mergeRows(doc.nodes, delta.nodes, delta.removed_nodes),
    connections: mergeRows(doc.connections, delta.connections, delta.removed_connections),
    content_versions: {...doc.content_versions, ...delta.content_versions}};
}

export type BatchSubOp =
  | {kind:'node_add'; node: CanvasNode; text_versions?: CanvasDocument['content_versions'][string][]}
  | {kind:'node_update' | 'annotation_update' | 'image_edit_update' | 'layer_order_update'; node_id:string; patch:Record<string, unknown>; text_versions?: CanvasDocument['content_versions'][string][]; base_version_id?: string | null}
  | {kind:'plugin_payload_update'; node_id:string; base_payload:JsonValue; patch:Record<string, unknown>}
  | {kind:'node_move_batch'; positions:Record<string,CanvasPoint>}
  | {kind:'node_delete'; node_ids:string[]}
  | {kind:'connection_add'; connection:CanvasConnection}
  | {kind:'connection_delete'; connection_id:string}
  | {kind:'connection_update'; connection_id:string; annotated?: boolean | null; annotation_delivery?: 'markup' | 'composite' | null};

type OpAction =
  | BatchSubOp
  | {kind:'batch'; ops: BatchSubOp[]}
  | {kind:'restore'; undo_of:string};

interface HistoryEntry { opId: string; revision: number; touched: string[] }
type Stack = 'past' | 'future';
interface Settle { resolve: (revision: number) => void; reject: (error: Error) => void }
interface PendingOp { stack: Stack | null; entry?: HistoryEntry; settle?: Settle }

/** 等房主确认一次操作的上限；超时按失败处理，调用方保留弹窗内容。 */
const OP_ACK_TIMEOUT_MS = 10_000;

/** Inverses live on the host, including incident edges and original authorship. */
export class PerUserUndoStack {
  past: HistoryEntry[] = [];
  future: HistoryEntry[] = [];
  private edited = new Map<string, number>();
  changed(ids: string[], revision: number) {
    ids.forEach(id => this.edited.set(id, revision));
  }
  available(stack: Stack) { return this[stack].length > 0; }
  take(stack: Stack) {
    const entry = this[stack].pop();
    if (entry?.touched.some(id => (this.edited.get(id) ?? 0) > entry.revision)) {
      throw new Error('该节点已被他人修改，无法撤回');
    }
    return entry;
  }
  applied(entry: HistoryEntry, stack: Stack | null) {
    if (!stack) this.future.length = 0;
    const dest = stack === 'past' ? this.future : this.past;
    dest.push(entry);
    if (dest.length > 200) dest.shift();
  }
}

export function useCollabRoom(path: string | null, onRevision?: (revision:number) => void) {
  const [document, setDocument] = useState<CanvasDocument | null>(null);
  /** 房主直接锁定的节点（协作消息顶层 locked_node_ids）；null = 这条连接还没收到过（旧房主不发）。 */
  const [lockedNodeIds, setLockedNodeIds] = useState<string[] | null>(null);
  const [members, setMembers] = useState<RoomMember[]>([]);
  const [clientId, setClientId] = useState('');
  const [mode, setMode] = useState<CollabMode>('view');
  const [borrow, setBorrow] = useState(false);
  const [connected, setConnected] = useState(false);
  const [closed, setClosed] = useState('');
  const [reconnecting, setReconnecting] = useState(false);
  const ws = useRef<WebSocket | null>(null);
  const latest = useRef<CanvasDocument | null>(null);
  const [,setHistoryTick] = useState(0);
  const history = useRef(new PerUserUndoStack());
  const pending = useRef(new Map<string, PendingOp>());
  /** 已确认的 op_id → revision：迟到回执与幂等重试的回执只进一次撤销栈，重试直接拿已有结果。 */
  const confirmed = useRef(new Map<string, number>());
  const presence = useRef<{
    selected_node_ids: string[];
    positions: Record<string, CanvasPoint>;
    cursor: CanvasPoint | null;
    activity: RoomActivity | null;
  }>({ selected_node_ids: [], positions: {}, cursor: null, activity: null });
  const presenceTimer = useRef<number>();
  const onUpdate = useRef(onRevision);
  onUpdate.current = onRevision;

  useEffect(() => {
    presence.current = { ...presence.current, positions: {}, cursor: null, activity: null };
    if (!path) { setConnected(false); setMembers([]); setDocument(null); setClosed(''); setReconnecting(false); return; }
    let active = true;
    let retry: number;
    let socket: WebSocket;
    let self = '';
    let tries = 0;
    let roomClosed = false;
    history.current = new PerUserUndoStack();
    confirmed.current = new Map();
    const confirmedOps = confirmed.current;
    latest.current = null;
    setDocument(null);
    setLockedNodeIds(null);
    setClosed('');
    setReconnecting(false);
    const pendingOps = pending.current;
    function dropPending() {
      pendingOps.forEach(item => item.settle?.reject(new Error('连接已断开，重连后再保存')));
      pendingOps.clear();
    }
    function connect() {
      if (!active || !path) return;
      const url = new URL(path, window.location.origin);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      socket = new WebSocket(url);
      ws.current = socket;
      socket.onopen = () => socket.send(JSON.stringify({type:'auth', client_id:localConnection.clientId}));
      socket.onmessage = ({data}) => {
        if (!active) return;
        const event = JSON.parse(data);
        if (Array.isArray(event.locked_node_ids)) setLockedNodeIds(event.locked_node_ids);
        if (event.type === 'locks_changed') return;
        if (event.type === 'hello_snapshot') {
          tries = 0;
          self = event.client_id;
          setClientId(self); setMode(event.mode); setBorrow(event.allow_borrow_provider);
          roomClosed = false;
          setConnected(true); setClosed(''); setReconnecting(false); setMembers(event.members);
          latest.current = event.document;
          setDocument(event.document);
          socket.send(JSON.stringify({type:'presence_update', ...presence.current}));
        } else if (event.type === 'presence_state') setMembers(event.members);
        else if (event.type === 'room_policy_changed') { setMode(event.mode); setBorrow(event.allow_borrow_provider); }
        else if (event.type === 'room_closed') { roomClosed = true; setClosed(event.reason); setReconnecting(false); setConnected(false); }
        else if (event.type === 'conflict_notice') notify.info(`该节点已由 ${event.by} 更新`);
        else if (event.type === 'op_rejected') {
          const item = pendingOps.get(event.op_id);
          pendingOps.delete(event.op_id);
          if (item?.entry && item.stack && !String(event.detail).includes('他人')) history.current[item.stack].push(item.entry);
          // 等结果的调用方（弹窗）在原处显示原因，不再另弹提示。
          if (item?.settle) item.settle.reject(new Error(String(event.detail)));
          else notify.error(String(event.detail));
        } else if (event.type === 'op_applied' || event.type === 'document_sync') {
          const before = latest.current;
          let next: CanvasDocument;
          if (event.document) next = event.document;
          else if (before && event.delta && before.revision === event.base_revision)
            next = applyCollabDelta(before, event.delta, event.revision);
          else { socket.close(); return; }
          if (event.client_id === self) {
            const item = pendingOps.get(event.op_id);
            if (item && !confirmedOps.has(event.op_id)) {
              history.current.applied({opId:event.op_id, revision:event.revision, touched:event.touched_node_ids}, item.stack);
              confirmedOps.set(event.op_id, event.revision);
              if (confirmedOps.size > 200) confirmedOps.delete(confirmedOps.keys().next().value!);
            }
            item?.settle?.resolve(confirmedOps.get(event.op_id) ?? event.revision);
            pendingOps.delete(event.op_id);
          } else if (event.touched_node_ids) history.current.changed(event.touched_node_ids, event.revision);
          else if (before) {
            const old = new Map(before.nodes.map(node=>[node.id,JSON.stringify(node)]));
            const changed = next.nodes.filter(node=>old.get(node.id) !== JSON.stringify(node)).map(node=>node.id);
            const ids = new Set(next.nodes.map(node=>node.id));
            history.current.changed([...changed,...before.nodes.filter(node=>!ids.has(node.id)).map(node=>node.id)],event.revision);
          }
          latest.current = next;
          setDocument(next);
          onUpdate.current?.(next.revision);
        }
      };
      socket.onclose = () => {
        if (!active) return;
        ws.current = null;
        setConnected(false); setMembers([]);
        // 只有房主明确关房才说离线；其余断线都在重连，界面只降为不可编辑。
        if (!roomClosed) setReconnecting(true);
        dropPending();
        retry = window.setTimeout(connect, Math.min(1000 * 2 ** tries++, 8000));
      };
    }
    connect();
    return () => {
      active = false;
      window.clearTimeout(retry); window.clearTimeout(presenceTimer.current);
      presenceTimer.current = undefined;
      ws.current = null;
      // 换房间或重新鉴权（path 变空）时，等结果的弹窗要收到失败，不能一直「保存中…」。
      dropPending();
      socket?.close();
    };
  }, [path]);

  const send = useCallback((op: OpAction, baseRevision?:number, stack:Stack | null = null, entry?:HistoryEntry, settle?:Settle,
    reuseOpId?:string) => {
    const socket = ws.current;
    if (!socket || socket.readyState !== WebSocket.OPEN || !latest.current || !connected || mode !== 'edit') return null;
    const opId = reuseOpId ?? crypto.randomUUID();
    pending.current.set(opId, {stack, entry, settle});
    socket.send(JSON.stringify({type:'submit_op', op:{...op, op_id:opId, base_revision:baseRevision ?? latest.current.revision}}));
    return opId;
  }, [connected, mode]);
  const submit = useCallback((op: OpAction, baseRevision?:number, stack:Stack | null = null, entry?:HistoryEntry) =>
    send(op, baseRevision, stack, entry) !== null, [send]);
  /** 提交并等房主确认：applied 时 resolve；被拒、断线或超时 reject，调用方据此保留编辑内容。
   *  opId：同一份草稿重试时传上次的 op_id 与原样的提交体——房主已落盘就按幂等回同一结果，不会写出第二份。 */
  const submitAndWait = useCallback((op: OpAction, baseRevision?:number, opId:string = crypto.randomUUID()) =>
    new Promise<{opId:string; revision:number}>((resolve, reject) => {
      let timer = 0;
      const settle: Settle = {
        resolve: revision => { window.clearTimeout(timer); resolve({opId, revision}); },
        reject: error => { window.clearTimeout(timer); reject(error); },
      };
      const known = confirmed.current.get(opId);
      if (known !== undefined) { resolve({opId, revision:known}); return; }
      if (!send(op, baseRevision, null, undefined, settle, opId)) { reject(new Error('连接已断开，重连后再保存')); return; }
      timer = window.setTimeout(() => {
        // 记录留着：迟到的确认照样进撤销栈，只是不再回调。
        const item = pending.current.get(opId);
        if (!item) return;
        item.settle = undefined;
        reject(new Error('房主未响应，请重试'));
      }, OP_ACK_TIMEOUT_MS);
    }), [send]);

  const restore = (stack:Stack) => {
    if (!connected || mode !== 'edit') return;
    try {
      const entry = history.current.take(stack);
      if (entry && !submit({kind:'restore', undo_of:entry.opId}, undefined, stack, entry)) history.current[stack].push(entry);
    } catch (error) { notify.info((error as Error).message); }
  };
  const updatePresence = useCallback((patch: PresencePatch) => {
    const next = { ...presence.current };
    if (patch.selected_node_ids !== undefined) next.selected_node_ids = patch.selected_node_ids;
    if (patch.positions !== undefined) next.positions = patch.positions;
    if (patch.cursor !== undefined) next.cursor = patch.cursor;
    if (patch.activity !== undefined) next.activity = patch.activity;
    presence.current = next;
    if (presenceTimer.current !== undefined) return;
    presenceTimer.current = window.setTimeout(() => {
      presenceTimer.current = undefined;
      if (ws.current?.readyState === WebSocket.OPEN) {
        ws.current.send(JSON.stringify({ type: 'presence_update', ...presence.current }));
      }
    }, PRESENCE_THROTTLE_MS);
  }, []);
  function recordCommand(result:{op_id:string; revision:number; touched_node_ids:string[]}) {
    history.current.applied({opId:result.op_id,revision:result.revision,touched:result.touched_node_ids},null);
    setHistoryTick(value=>value+1);
  }
  return {recordCommand,document, lockedNodeIds, members, clientId, mode, allowBorrow:borrow, connected, closed, reconnecting, submit, submitAndWait, updatePresence,
    undo:() => restore('past'), redo:() => restore('future'), canUndo:history.current.available('past'),
    /** 撤销栈顶那一步的 op_id：撤销提示据此判断「撤销」还指不指向它那一次。 */
    undoTop:history.current.past.at(-1)?.opId ?? null,
    canRedo:history.current.available('future')};
}

export type CollabRoom = ReturnType<typeof useCollabRoom>;
