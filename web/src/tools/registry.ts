import type { ComponentType } from 'react';
import { LayersIcon, ToolsIcon, type AppIcon } from '@/components/ui/icons';

export type ToolRuntimeKind = 'embedded-web' | 'native';
export type ToolMediaKind = 'image' | 'psd' | 'layer_stack' | 'video' | 'audio';

export type ToolHandoffOrigin =
  | { kind: 'canvas-image'; projectId: string; nodeId: string; title: string }
  | { kind: 'canvas-layer-stack'; projectId: string; nodeId: string; title: string; hasSourcePsd?: boolean }
  | { kind: 'studio'; title: string }
  | { kind: 'library'; itemId: string; title: string }
  | { kind: 'local'; title?: string };

export interface ToolHandoffPayload {
  id: string;
  mode: 'open' | 'place';
  filename: string;
  mime: string;
  origin: ToolHandoffOrigin;
  loadBytes: () => Promise<ArrayBuffer>;
}

export interface BuiltinToolDefinition {
  id: string;
  name: string;
  summary: string;
  icon: AppIcon;
  runtime: ToolRuntimeKind;
  keepAlive: boolean;
  accepts: readonly ToolMediaKind[];
  produces: readonly ToolMediaKind[];
  entryPath?: string;
  Component?: ComponentType<{ active: boolean }>;
}

/** 可扩展内置工具注册表：后续新增独立版图层拆分、动作迁移等工具直接在此追加。 */
export const TOOL_REGISTRY: readonly BuiltinToolDefinition[] = [
  {
    id: 'photocraft',
    name: 'PhotoCraft',
    summary: '图层、蒙版、调色与 PSD 精修',
    icon: LayersIcon,
    runtime: 'embedded-web',
    keepAlive: true,
    accepts: ['image', 'psd', 'layer_stack'],
    produces: ['image', 'psd'],
    entryPath: '/builtin-tools/photocraft/',
  },
];

export const DEFAULT_TOOL_ID = TOOL_REGISTRY[0]?.id ?? 'photocraft';
export const TOOLS_NAV_ICON = ToolsIcon;

export function findTool(toolId: string | null | undefined): BuiltinToolDefinition | undefined {
  if (!toolId) return undefined;
  return TOOL_REGISTRY.find(tool => tool.id === toolId);
}

export function toolsAccepting(kind: ToolMediaKind): BuiltinToolDefinition[] {
  return TOOL_REGISTRY.filter(tool => tool.accepts.includes(kind));
}
