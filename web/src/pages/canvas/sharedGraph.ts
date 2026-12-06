import type { CanvasConnection, CanvasDocument, CanvasNode, CanvasPoint, CanvasTextVersion } from '@/schema/canvas';
import { resultStackMembers } from '@/lib/canvasResultStacks';
import { canvasNodeRenderedSize, placeCanvasNodeWithoutOverlap } from '../canvasEditorModel';

export const sharedNodeNames = {text:'文本',image:'图片',audio:'音频',video:'视频',compare:'对比'} as const;
export type SharedNodeKind = keyof typeof sharedNodeNames;
export function newSharedNode(
  type: SharedNodeKind,
  doc: CanvasDocument,
  center: CanvasPoint,
  options?: { audioTask?: 'speech' | 'music'; title?: string },
): CanvasNode {
  const size = type === 'text' ? {width:288,height:180} : {width:320,height:320};
  const position = placeCanvasNodeWithoutOverlap({x:center.x-size.width/2,y:center.y-size.height/2},doc.nodes,size);
  const title = options?.title ?? (type === 'audio' && options?.audioTask === 'music' ? '音乐' : type === 'audio' && options?.audioTask === 'speech' ? '语音' : sharedNodeNames[type]);
  const base = {id:type+'-'+crypto.randomUUID(),title,position,size,z_index:0};
  const content = {current_version_id:null,generation_draft:null,active_run_id:null};
  if (type === 'compare') return {...base,type,data:{}};
  if (type === 'text') return {...base,type,data:{...content,display:{scale:'sm'}}};
  if (type === 'audio') return { ...base, type: 'audio', data: content };
  return {...base,type,data:{...content,display:{fit:'contain',free_resize:false}}};
}

/** 在当前共享画布内克隆一组节点及它们之间的连线，生成原子 batch 子操作。 */
export function cloneSharedSelection(
  doc: CanvasDocument,
  sourceNodes: readonly CanvasNode[],
  sourceConnections: readonly CanvasConnection[],
  offset: CanvasPoint = { x: 40, y: 40 },
): {
  ops: Array<
    | { kind: 'node_add'; node: CanvasNode; text_versions?: CanvasTextVersion[] }
    | { kind: 'connection_add'; connection: CanvasConnection }
  >;
  nodeIds: string[];
} {
  const idMap = new Map<string, string>();
  for (const node of sourceNodes) {
    idMap.set(node.id, `${node.type}-${crypto.randomUUID()}`);
  }
  const now = new Date().toISOString();
  const maxZ = doc.nodes.reduce((best, item) => Math.max(best, item.z_index), 0);
  const ops: Array<
    | { kind: 'node_add'; node: CanvasNode; text_versions?: CanvasTextVersion[] }
    | { kind: 'connection_add'; connection: CanvasConnection }
  > = [];

  sourceNodes.forEach((source, index) => {
    const id = idMap.get(source.id)!;
    const cloned = structuredClone(source) as CanvasNode;
    delete cloned.created_by;
    delete cloned.created_by_client;
    delete cloned.collab_run;
    cloned.id = id;
    cloned.position = { x: source.position.x + offset.x, y: source.position.y + offset.y };
    cloned.z_index = maxZ + index + 1;
    const textVersions: CanvasTextVersion[] = [];

    if (cloned.type === 'text') {
      cloned.data.active_run_id = null;
      const version = cloned.data.current_version_id
        ? doc.content_versions[cloned.data.current_version_id]
        : undefined;
      if (version?.kind === 'text') {
        const nextVersionId = `version-${crypto.randomUUID()}`;
        textVersions.push({
          kind: 'text',
          version_id: nextVersionId,
          text: version.text,
          sha256: version.sha256,
          created_at: now,
          origin: { kind: 'user_edit' },
        });
        cloned.data.current_version_id = nextVersionId;
      }
    } else if (cloned.type === 'image' || cloned.type === 'video' || cloned.type === 'audio') {
      cloned.data.active_run_id = null;
      if (cloned.type === 'image' && cloned.data.result_stack) {
        const mappedMembers = cloned.data.result_stack.member_node_ids.flatMap(mid => idMap.get(mid) ?? []);
        cloned.data.result_stack = mappedMembers.length
          ? { ...cloned.data.result_stack, member_node_ids: mappedMembers }
          : null;
      }
    } else if (cloned.type === 'group') {
      cloned.data.member_node_ids = cloned.data.member_node_ids.flatMap(mid => idMap.get(mid) ?? []);
    } else if (cloned.type === 'image_edit') {
      cloned.data.active_run_id = null;
      cloned.data.source_node_id = idMap.get(cloned.data.source_node_id ?? '') ?? cloned.data.source_node_id;
      cloned.data.reference_node_id = idMap.get(cloned.data.reference_node_id ?? '') ?? cloned.data.reference_node_id;
    } else if (cloned.type === 'layer_stack') {
      cloned.data.active_run_id = null;
      cloned.data.error = null;
      cloned.data.base_material_node_id = idMap.get(cloned.data.base_material_node_id ?? '') ?? null;
      cloned.data.layers = cloned.data.layers.map(layer => ({
        ...layer,
        material_node_id: idMap.get(layer.material_node_id ?? '') ?? null,
      }));
    }

    if ('generation_draft' in cloned.data && cloned.data.generation_draft) {
      cloned.data.generation_draft = {
        ...cloned.data.generation_draft,
        alias: null,
        prompt: cloned.data.generation_draft.prompt.replace(/@\[node:([^\]]+)\]/g, (_m, nid: string) => {
          const mapped = idMap.get(nid);
          return mapped ? `@[node:${mapped}]` : '';
        }),
        updated_at: now,
      };
    }

    ops.push({
      kind: 'node_add',
      node: cloned,
      ...(textVersions.length ? { text_versions: textVersions } : {}),
    });
  });

  for (const edge of sourceConnections) {
    const source = idMap.get(edge.source_node_id);
    const target = idMap.get(edge.target_node_id);
    if (!source || !target) continue;
    ops.push({
      kind: 'connection_add',
      connection: {
        ...structuredClone(edge),
        id: `edge-${crypto.randomUUID()}`,
        source_node_id: source,
        target_node_id: target,
      },
    });
  }

  return { ops, nodeIds: [...idMap.values()] };
}

export function groupSharedNodes(doc:CanvasDocument, ids:string[]):CanvasNode {
  const members = doc.nodes.filter(node => ids.includes(node.id));
  const existing = new Set(doc.nodes.flatMap(node => node.type === 'group' ? node.data.member_node_ids : []));
  if (!members.length || members.some(node => node.type === 'group' || existing.has(node.id))) {
    throw new Error('一个节点只能属于一个分组，请先解散原分组');
  }
  const x = Math.min(...members.map(node => node.position.x)) - 24;
  const y = Math.min(...members.map(node => node.position.y)) - 40;
  const right = Math.max(...members.map(node => node.position.x + canvasNodeRenderedSize(node,doc.content_versions).width)) + 24;
  const bottom = Math.max(...members.map(node => node.position.y + canvasNodeRenderedSize(node,doc.content_versions).height)) + 24;
  return {id:'group-'+crypto.randomUUID(),type:'group',title:'分组',position:{x,y},size:{width:right-x,height:bottom-y},z_index:0,
    data:{member_node_ids:members.sort((a,b) => a.position.y-b.position.y || a.position.x-b.position.x).map(node=>node.id)}};
}

/** 拖动的节点加上跟着走的成员；immovable（房主锁定的）不带上，否则整批会被房主拒绝。 */
export function dragPositions(doc:CanvasDocument, moved:{id:string;position:CanvasPoint}[], immovable?:ReadonlySet<string>) {
  const positions:Record<string,CanvasPoint> = Object.fromEntries(moved.map(node => [node.id,node.position]));
  for (const group of doc.nodes) {
    if (group.type !== 'group' || !positions[group.id]) continue;
    const end = positions[group.id];
    for (const id of group.data.member_node_ids) {
      const member = doc.nodes.find(node => node.id === id);
      if (member && !positions[id] && !immovable?.has(id)) positions[id] = {x:member.position.x+end.x-group.position.x,y:member.position.y+end.y-group.position.y};
    }
  }
  for (const cover of doc.nodes) {
    if (cover.type !== 'image' || !cover.data.result_stack || !positions[cover.id]) continue;
    const dx = positions[cover.id].x - cover.position.x;
    const dy = positions[cover.id].y - cover.position.y;
    for (const member of resultStackMembers(doc,cover)) {
      if (immovable?.has(member.id)) continue;
      positions[member.id] = {x:member.position.x + dx, y:member.position.y + dy};
    }
  }
  immovable?.forEach(id => { delete positions[id]; });
  return positions;
}
