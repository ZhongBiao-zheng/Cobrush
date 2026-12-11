import type { CanvasLayerStackLayer, CanvasLayerStackNode } from '@/schema/canvas';

export interface LayerStackPart {
  key: string;
  layer: CanvasLayerStackLayer | null;
  versionId: string;
  zIndex: number;
  name: string;
  visible: boolean;
  locked: boolean;
  offsetX: number;
  offsetY: number;
  rotation: number;
  flipX: boolean;
  flipY: boolean;
}

export interface LayerStackPartPatch {
  visible?: boolean;
  locked?: boolean;
  offsetX?: number;
  offsetY?: number;
  rotation?: number;
  flipX?: boolean;
  flipY?: boolean;
}

export function normalizeLayerRotation(angle: number): number {
  if (!Number.isFinite(angle)) return 0;
  let normalized = angle % 360;
  if (normalized > 180) normalized -= 360;
  if (normalized <= -180) normalized += 360;
  return Math.round(normalized * 10) / 10;
}

export function hasLayerTransform(part: Pick<LayerStackPart, 'offsetX' | 'offsetY' | 'rotation' | 'flipX' | 'flipY'>): boolean {
  return part.offsetX !== 0 || part.offsetY !== 0 || (part.rotation % 360) !== 0 || part.flipX || part.flipY;
}

export function hasLayerPixelTransform(part: Pick<LayerStackPart, 'rotation' | 'flipX' | 'flipY'>): boolean {
  return (part.rotation % 360) !== 0 || part.flipX || part.flipY;
}

/** Painter order: low to high. The layer panel presents its reverse. */
export function orderedLayerStackParts(node: CanvasLayerStackNode): LayerStackPart[] {
  const base: LayerStackPart[] = node.data.base_version_id ? [{
    key: 'base',
    layer: null,
    versionId: node.data.base_version_id,
    zIndex: node.data.base_z_index ?? 0,
    name: '背景',
    visible: node.data.base_visible,
    locked: Boolean(node.data.base_locked),
    offsetX: node.data.base_offset_x ?? 0,
    offsetY: node.data.base_offset_y ?? 0,
    rotation: node.data.base_rotation ?? 0,
    flipX: Boolean(node.data.base_flip_x),
    flipY: Boolean(node.data.base_flip_y),
  }] : [];
  return [...base, ...node.data.layers.map(layer => ({
    key: `layer:${layer.id}`,
    layer,
    versionId: layer.version_id,
    zIndex: layer.z_index,
    name: layer.name || `图层 ${layer.z_index}`,
    visible: layer.visible,
    locked: Boolean(layer.locked),
    offsetX: layer.offset_x ?? 0,
    offsetY: layer.offset_y ?? 0,
    rotation: layer.rotation ?? 0,
    flipX: Boolean(layer.flip_x),
    flipY: Boolean(layer.flip_y),
  }))].sort((a, b) => a.zIndex - b.zIndex);
}

export function updateLayerStackPart(
  node: CanvasLayerStackNode,
  partKey: string,
  patch: LayerStackPartPatch,
): CanvasLayerStackNode {
  if (partKey === 'base') {
    const nextData = { ...node.data };
    if (patch.visible !== undefined) nextData.base_visible = patch.visible;
    if (patch.locked !== undefined) nextData.base_locked = patch.locked;
    if (patch.offsetX !== undefined) nextData.base_offset_x = Math.round(patch.offsetX * 10) / 10;
    if (patch.offsetY !== undefined) nextData.base_offset_y = Math.round(patch.offsetY * 10) / 10;
    if (patch.rotation !== undefined) nextData.base_rotation = normalizeLayerRotation(patch.rotation);
    if (patch.flipX !== undefined) nextData.base_flip_x = patch.flipX;
    if (patch.flipY !== undefined) nextData.base_flip_y = patch.flipY;
    return { ...node, data: nextData };
  }
  const layerId = partKey.startsWith('layer:') ? partKey.slice('layer:'.length) : partKey;
  let changed = false;
  const layers = node.data.layers.map(layer => {
    if (layer.id !== layerId) return layer;
    changed = true;
    const next = { ...layer };
    if (patch.visible !== undefined) next.visible = patch.visible;
    if (patch.locked !== undefined) next.locked = patch.locked;
    if (patch.offsetX !== undefined) next.offset_x = Math.round(patch.offsetX * 10) / 10;
    if (patch.offsetY !== undefined) next.offset_y = Math.round(patch.offsetY * 10) / 10;
    if (patch.rotation !== undefined) next.rotation = normalizeLayerRotation(patch.rotation);
    if (patch.flipX !== undefined) next.flip_x = patch.flipX;
    if (patch.flipY !== undefined) next.flip_y = patch.flipY;
    return next;
  });
  return changed ? { ...node, data: { ...node.data, layers } } : node;
}

export function resetLayerStackPartTransform(
  node: CanvasLayerStackNode,
  partKey: string,
): CanvasLayerStackNode {
  return updateLayerStackPart(node, partKey, {
    offsetX: 0,
    offsetY: 0,
    rotation: 0,
    flipX: false,
    flipY: false,
  });
}

export function moveLayerStackPart(
  node: CanvasLayerStackNode, sourceKey: string, targetKey: string, after: boolean,
): CanvasLayerStackNode {
  const ordered = orderedLayerStackParts(node).reverse();
  const source = ordered.find(part => part.key === sourceKey);
  if (!source || sourceKey === targetKey || !ordered.some(part => part.key === targetKey)) return node;
  const next = ordered.filter(part => part !== source);
  next.splice(next.findIndex(part => part.key === targetKey) + Number(after), 0, source);
  if (next.every((part, index) => part === ordered[index])) return node;
  const zByKey = new Map(next.reverse().map((part, z) => [part.key, z]));
  return { ...node, data: { ...node.data,
    base_z_index: zByKey.get('base') ?? 0,
    layers: node.data.layers.map(layer => ({ ...layer, z_index: zByKey.get(`layer:${layer.id}`)! })),
  } };
}
