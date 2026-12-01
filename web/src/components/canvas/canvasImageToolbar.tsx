import { AngleIcon, CropIcon, CutIcon, DownloadIcon, GridIcon, LockIcon, ShowIcon, UpscaleIcon, type AppIcon } from '@/components/ui/icons';

import type { CanvasImageQuickToolId, CanvasUiPreferences } from '@/schema/canvas';

export interface CanvasImageToolDefinition {
  id: CanvasImageQuickToolId;
  label: string;
  icon: AppIcon;
  defaultVisible: boolean;
}

/** 工具条上直接露出的快捷工具数（另有固定的「局部修改」「保存到资产」）；排在后面的收进「更多」。
 *  谁排前面由「自定义工具条」的顺序决定。 */
export const IMAGE_TOOLBAR_INLINE_LIMIT = 5;

export const CANVAS_IMAGE_TOOLS: CanvasImageToolDefinition[] = [
  { id: 'upscale', label: '智能超清', icon: UpscaleIcon, defaultVisible: true },
  { id: 'removeBackground', label: '抠图', icon: CutIcon, defaultVisible: true },
  { id: 'split', label: '切分', icon: GridIcon, defaultVisible: true },
  { id: 'download', label: '下载', icon: DownloadIcon, defaultVisible: true },
  { id: 'info', label: '查看', icon: ShowIcon, defaultVisible: true },
  { id: 'crop', label: '裁剪', icon: CropIcon, defaultVisible: true },
  { id: 'resize', label: '比例缩放', icon: LockIcon, defaultVisible: false },
  { id: 'angle', label: '多角度', icon: AngleIcon, defaultVisible: false },
];

/** 保存 / 分享的统一叫法：工具条提示与菜单项同名，与创作台一致（5.142.0 名称统一）。 */
export const CANVAS_SAVE_ASSET_TEXT = '保存到资产';
export const CANVAS_SHARE_TEXT = '分享到团队库';

export const DEFAULT_CANVAS_IMAGE_TOOL_IDS = CANVAS_IMAGE_TOOLS
  .filter(tool => tool.defaultVisible)
  .map(tool => tool.id);

export const DEFAULT_CANVAS_UI_PREFERENCES: CanvasUiPreferences = {
  schema_version: 2,
  revision: 0,
  image_toolbar: {
    tool_ids: DEFAULT_CANVAS_IMAGE_TOOL_IDS,
  },
  generation_defaults: {
    text: { selection: null, params: {} },
    image: { selection: null, params: {} },
    video: { selection: null, params: {} },
    audio: { selection: null, params: {} },
    music: { selection: null, params: {} },
  },
  updated_at: null,
};

export function orderedCanvasImageTools(ids: CanvasImageQuickToolId[]) {
  const byId = new Map(CANVAS_IMAGE_TOOLS.map(tool => [tool.id, tool]));
  return ids.flatMap(id => {
    const tool = byId.get(id);
    return tool ? [tool] : [];
  });
}
