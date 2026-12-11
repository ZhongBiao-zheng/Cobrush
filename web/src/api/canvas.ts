import { downloadResponse } from '@/lib/downloadResponse';
import { request, requestJson } from './http';
import type { Job } from '@/schema/jobs';
import type {
  CanvasAgentApprovalDecision,
  CanvasAgentAttachmentUpload,
  CanvasAgentBatchItems,
  CanvasAgentChatModelList,
  CanvasAgentGenerationModel,
  CanvasAgentPlan,
  CanvasAgentSession,
  CanvasAgentSessionList,
  StudioAgentSession,
  StudioAgentSessionSummary,
  CanvasAgentSessionUpdate,
  CanvasAgentSessionUsage,
  CanvasAgentSettings,
  CanvasAgentSkill,
  CanvasAgentSkillDetail,
  CanvasAgentSkillsResponse,
  CanvasAgentTurnCreate,
  CanvasConnection,
  CanvasDocument,
  CanvasImageEditNode,
  CanvasMattingModelStatus,
  CanvasMediaOperation,
  CanvasMediaOperationResult,
  CanvasNode,
  CanvasPackageImport,
  CanvasPackageInspection,
  CanvasProject,
  CanvasPoint,
  CanvasProjectSummary,
  CanvasReproduceResponse,
  CanvasRun,
  CanvasUpload,
  CanvasUpscaleEngine,
  CanvasUpscaleTarget,
} from '@/schema/canvas';

export function listCanvasProjects(lightweight: true): Promise<CanvasProject[]>;
export function listCanvasProjects(lightweight?: false): Promise<CanvasProjectSummary[]>;
export async function listCanvasProjects(
  lightweight = false,
): Promise<CanvasProject[] | CanvasProjectSummary[]> {
  if (lightweight) {
    return requestJson<CanvasProject[]>('/api/canvas/project-options', '读取画布项目选项');
  }
  const data = await requestJson<{ projects: CanvasProjectSummary[] }>(
    '/api/canvas/projects',
    '读取画布项目',
  );
  return data.projects;
}

export function createCanvasProject(name: string): Promise<CanvasProject> {
  return requestJson<CanvasProject>('/api/canvas/projects', '创建画布项目', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  });
}

export function renameCanvasProject(projectId: string, name: string): Promise<CanvasProject> {
  return requestJson<CanvasProject>(`/api/canvas/projects/${encodeURIComponent(projectId)}`, '重命名画布项目', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  });
}

export type WorkspaceSession<P extends string | null> = P extends null ? StudioAgentSession : CanvasAgentSession;

function agentSessionsPath(projectId: string | null) {
  return projectId === null ? '/api/studio/agent/sessions' : `/api/canvas/projects/${encodeURIComponent(projectId)}/agent/sessions`;
}

type WorkspaceSessionList<P extends string | null> = P extends null ? { sessions: StudioAgentSessionSummary[] } : CanvasAgentSessionList;

export function listCanvasAgentSessions<P extends string | null>(projectId: P): Promise<WorkspaceSessionList<P>> {
  return requestJson<WorkspaceSessionList<P>>(
    agentSessionsPath(projectId),
    '读取Agent 会话',
  );
}

export function createCanvasAgentSession<P extends string | null>(
  projectId: P,
  title: string,
  settings?: CanvasAgentSessionUpdate,
): Promise<WorkspaceSession<P>> {
  return requestJson<WorkspaceSession<P>>(
    agentSessionsPath(projectId),
    '创建Agent 会话',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title, ...settings }),
    },
  );
}

export function getCanvasAgentSession<P extends string | null>(
  projectId: P,
  sessionId: string,
): Promise<WorkspaceSession<P>> {
  return requestJson<WorkspaceSession<P>>(
    `${agentSessionsPath(projectId)}/${encodeURIComponent(sessionId)}`,
    '读取Agent 会话',
  );
}

/** 删除对话：进回收站时返回 trash_id（撤销 toast 用它还原）；服务端直接删的（204）返回 null。 */
export async function deleteCanvasAgentSession(
  projectId: string | null,
  sessionId: string,
  revision: number,
): Promise<string | null> {
  const response = await request(
    `${agentSessionsPath(projectId)}/${encodeURIComponent(sessionId)}`,
    '删除对话',
    { method: 'DELETE', headers: { 'If-Match': String(revision) } },
  );
  if (response.status === 204) return null;
  const body = await response.json().catch(() => null) as { trash_id?: unknown } | null;
  return typeof body?.trash_id === 'string' ? body.trash_id : null;
}

export function agentSessionPath(projectId: string | null, sessionId: string): string {
  return `${agentSessionsPath(projectId)}/${encodeURIComponent(sessionId)}`;
}

function sendAgentJson<T>(path: string, label: string, body: unknown, method = 'POST'): Promise<T> {
  return requestJson<T>(path, label, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function updateCanvasAgentSession<P extends string | null>(
  projectId: P,
  sessionId: string,
  update: CanvasAgentSessionUpdate,
): Promise<WorkspaceSession<P>> {
  return sendAgentJson(agentSessionPath(projectId, sessionId), '修改 Agent 会话设置', update, 'PATCH');
}

export function sendCanvasAgentMessage(
  projectId: string | null,
  sessionId: string,
  turn: CanvasAgentTurnCreate,
): Promise<CanvasAgentSession> {
  return sendAgentJson(`${agentSessionPath(projectId, sessionId)}/messages`, '发送消息', turn);
}

export function decideCanvasAgentApprovals<P extends string | null>(
  projectId: P,
  sessionId: string,
  decisions: CanvasAgentApprovalDecision[],
): Promise<WorkspaceSession<P>> {
  return sendAgentJson(`${agentSessionPath(projectId, sessionId)}/approvals`, '确认 Agent 操作', { decisions });
}

export function getCanvasAgentBatchItems(
  projectId: string | null,
  sessionId: string,
  callId: string,
): Promise<CanvasAgentBatchItems> {
  return requestJson<CanvasAgentBatchItems>(
    `${agentSessionPath(projectId, sessionId)}/approvals/${encodeURIComponent(callId)}/items`, '读取批量生成明细');
}

/** 没写过待办或文件读不出时为 null。 */
export function getCanvasAgentPlan(projectId: string | null, sessionId: string): Promise<CanvasAgentPlan | null> {
  return requestJson<CanvasAgentPlan | null>(`${agentSessionPath(projectId, sessionId)}/plan`, '读取 Agent 待办');
}

export function getCanvasAgentSessionUsage(projectId: string | null, sessionId: string): Promise<CanvasAgentSessionUsage> {
  return requestJson<CanvasAgentSessionUsage>(`${agentSessionPath(projectId, sessionId)}/usage`, '读取 Agent 用量');
}

export function getCanvasAgentSettings(): Promise<CanvasAgentSettings> {
  return requestJson<CanvasAgentSettings>('/api/canvas/agent/settings', '读取 Agent 设置');
}

export function updateCanvasAgentSettings(settings: CanvasAgentSettings): Promise<CanvasAgentSettings> {
  return sendAgentJson('/api/canvas/agent/settings', '修改 Agent 设置', settings, 'PUT');
}

export function cancelCanvasAgentTurn<P extends string | null>(projectId: P, sessionId: string): Promise<WorkspaceSession<P>> {
  return sendAgentJson(`${agentSessionPath(projectId, sessionId)}/cancel`, '停止 Agent', {});
}

export function listCanvasAgentChatModels(wait = false): Promise<CanvasAgentChatModelList> {
  return requestJson<CanvasAgentChatModelList>(wait ? '/api/canvas/agent/models?wait=true' : '/api/canvas/agent/models', '读取对话模型');
}

export function listCanvasAgentGenerationModels(): Promise<{ models: CanvasAgentGenerationModel[] }> {
  return requestJson<{ models: CanvasAgentGenerationModel[] }>('/api/canvas/agent/generation-models', '读取生成模型');
}

export function listCanvasAgentSkills(): Promise<CanvasAgentSkillsResponse> {
  return requestJson<CanvasAgentSkillsResponse>('/api/canvas/agent/skills', '读取 Skill');
}

export function getCanvasAgentSkill(name: string): Promise<CanvasAgentSkillDetail> {
  return requestJson<CanvasAgentSkillDetail>(
    `/api/canvas/agent/skills/${encodeURIComponent(name)}`,
    '读取 Skill 详情',
  );
}

export function saveCanvasAgentSkill(
  name: string,
  payload: { description: string; body: string },
): Promise<CanvasAgentSkill> {
  return requestJson<CanvasAgentSkill>(
    `/api/canvas/agent/skills/${encodeURIComponent(name)}`,
    '保存 Skill',
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    },
  );
}

/** zip：传一个 .zip；文件夹：files 与 paths（相对路径）一一对应；也可只传一个 SKILL.md。 */
export function importCanvasAgentSkill(
  files: File[],
  paths: string[],
  replace = false,
): Promise<CanvasAgentSkill> {
  const form = new FormData();
  files.forEach((file, index) => {
    form.append('files', file);
    if (paths.length) form.append('paths', paths[index]);
  });
  form.append('replace', String(replace));
  return requestJson<CanvasAgentSkill>('/api/canvas/agent/skills/import', '导入 Skill', {
    method: 'POST', body: form,
  });
}

export function deleteCanvasAgentSkill(name: string): Promise<void> {
  return request(`/api/canvas/agent/skills/${encodeURIComponent(name)}`, '删除 Skill', {
    method: 'DELETE',
  }).then(() => undefined);
}

export async function exportCanvasProjects(projectIds: string[]): Promise<void> {
  const response = await request('/api/canvas/projects/export', '导出画布项目', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project_ids: projectIds }),
  });
  await downloadResponse(response, '画布项目.game-atelier-canvas.zip');
}

export type CanvasLayerExportFormat = 'zip' | 'psd' | 'png';

export async function downloadCanvasLayers(
  projectId: string,
  nodeId: string,
  format: CanvasLayerExportFormat = 'zip',
  keys?: readonly string[],
): Promise<void> {
  const params = new URLSearchParams({ format });
  if (keys && keys.length > 0) params.set('keys', keys.join(','));
  const action = format === 'psd'
    ? '导出 PSD'
    : format === 'png'
      ? '导出图层'
      : keys && keys.length > 0
        ? '导出已选图层'
        : '下载全部图层';
  const fallbackName = format === 'psd' ? '图层.psd' : format === 'png' ? '图层.png' : '全部图层.zip';
  const response = await request(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/nodes/${encodeURIComponent(nodeId)}/layers/download?${params.toString()}`,
    action,
  );
  await downloadResponse(response, fallbackName);
}


export function inspectCanvasPackage(file: File): Promise<CanvasPackageInspection> {
  const form = new FormData();
  form.append('file', file);
  return requestJson<CanvasPackageInspection>(
    '/api/canvas/projects/import/inspect',
    '校验 Canvas 项目包',
    { method: 'POST', body: form },
  );
}

export function commitCanvasPackage(token: string): Promise<CanvasPackageImport> {
  return requestJson<CanvasPackageImport>(
    '/api/canvas/projects/import/commit',
    '导入 Canvas 项目包',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    },
  );
}

/** 删除项目：移进回收站（30 天内可还原），返回回收站条目 id。 */
export function deleteCanvasProject(
  projectId: string,
  expectedRevision: number,
): Promise<string> {
  return requestJson<{ trash_id: string }>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}`,
    '删除画布项目',
    {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expected_revision: expectedRevision }),
    },
  ).then(body => body.trash_id);
}

/** 「新建项目」建出来、什么都没做就离开的空项目直接清掉；服务端只在项目确实为空时才删。 */
export function discardEmptyCanvasProject(projectId: string): Promise<boolean> {
  return requestJson<{ discarded?: boolean }>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}?if_empty=true`,
    '清理空项目',
    {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expected_revision: 0 }),
    },
  ).then(body => body.discarded === true);
}

export function getCanvasDocument(projectId: string): Promise<CanvasDocument> {
  return requestJson<CanvasDocument>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/document`,
    '读取画布',
  );
}

export function saveCanvasDocument(projectId: string, document: CanvasDocument): Promise<CanvasDocument> {
  return requestJson<CanvasDocument>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/document`,
    '保存画布',
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'If-Match': String(document.revision) },
      body: JSON.stringify(document),
    },
  );
}

export interface CanvasLockState {
  node_ids: string[];
  revision: number;
}

/** 直接锁定的节点（locks.json，已过滤孤儿 id）。锁定状态不在画布文档里。 */
export function getCanvasLocks(projectId: string): Promise<CanvasLockState> {
  return requestJson<CanvasLockState>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/locks`,
    '读取锁定',
  );
}

export function updateCanvasLocks(
  projectId: string,
  action: 'lock' | 'unlock',
  nodeIds: readonly string[],
): Promise<CanvasLockState> {
  return requestJson<CanvasLockState>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/locks`,
    action === 'lock' ? '锁定' : '解锁',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, node_ids: [...new Set(nodeIds)] }),
    },
  );
}

export async function uploadCanvasMedia(
  projectId: string,
  file: File,
  expectedRevision: number,
): Promise<CanvasUpload> {
  const form = new FormData();
  form.append('file', file);
  form.append('expected_revision', String(expectedRevision));
  return requestJson<CanvasUpload>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/uploads`,
    '上传画布资源',
    { method: 'POST', body: form },
  );
}

export async function replaceCanvasNodeMedia(
  projectId: string,
  nodeId: string,
  file: File,
  expectedRevision: number,
): Promise<CanvasUpload> {
  const form = new FormData();
  form.append('file', file);
  form.append('expected_revision', String(expectedRevision));
  return requestJson<CanvasUpload>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/nodes/${encodeURIComponent(nodeId)}/replace`,
    '上传或替换画布媒体',
    { method: 'POST', body: form },
  );
}

/** 与后端 `canvas_thumbnails.CANVAS_THUMBNAIL_WIDTHS` 同一组档位。
 *
 *  两边都取档是有原因的：服务端取档是为了不让调用方无限往磁盘写派生文件；客户端取档是为了
 *  让 URL 只有这几个取值——否则拖动节点边框时每一帧都是一个新 URL，浏览器会把同一张图重新
 *  拉几十遍。真值在服务端，这份副本漂了也只是档位选大一档，不会改变看到的内容。 */
const CANVAS_THUMBNAIL_WIDTHS = [256, 512, 1024, 2048];

/** 把「这张图会显示成多宽」换算成要向服务端申请的位图宽度；超过最大档位返回 null＝要原图。 */
export function canvasThumbnailWidth(displayWidth: number): number | null {
  const ratio = typeof window === 'undefined' ? 1 : Math.min(window.devicePixelRatio || 1, 2);
  const needed = displayWidth * ratio;
  return CANVAS_THUMBNAIL_WIDTHS.find(candidate => needed <= candidate) ?? null;
}

/** displayWidth 传的是 CSS 像素下的显示宽度，不是想要的位图尺寸——设备像素比和档位都由这里算。
 *  不传＝要原图（全屏预览、蒙版编辑、下载这类地方）。 */
export function canvasMediaUrl(
  projectId: string,
  versionId: string,
  displayWidth?: number,
): string {
  const base = `/api/canvas/projects/${encodeURIComponent(projectId)}/versions/${encodeURIComponent(versionId)}/media`;
  if (displayWidth === undefined || displayWidth <= 0) return base;
  return canvasMediaUrlAtWidth(projectId, versionId, canvasThumbnailWidth(displayWidth));
}

/** 已经取好档的位图宽度（canvasThumbnailWidth 的返回值）直接拼 URL；null＝原图。 */
export function canvasMediaUrlAtWidth(
  projectId: string,
  versionId: string,
  bitmapWidth: number | null,
): string {
  const base = `/api/canvas/projects/${encodeURIComponent(projectId)}/versions/${encodeURIComponent(versionId)}/media`;
  return bitmapWidth === null ? base : `${base}?w=${bitmapWidth}`;
}

/** 先建包拿一次性 token，再交给浏览器原生下载：整包不经 Blob 进页面内存。 */
export async function downloadCanvasMediaArchive(projectId: string, versionIds: string[]): Promise<void> {
  const base = `/api/canvas/projects/${encodeURIComponent(projectId)}/media/archive`;
  const { token } = await requestJson<{ token: string }>(base, '下载', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version_ids: versionIds }),
  });
  const anchor = document.createElement('a');
  anchor.href = `${base}/${encodeURIComponent(token)}`;
  anchor.download = '';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

export function canvasDownloadUrl(
  projectId: string,
  versionId: string,
): string {
  return `/api/canvas/projects/${encodeURIComponent(projectId)}/versions/${encodeURIComponent(versionId)}/download`;
}

export function runCanvasMediaOperation(
  projectId: string,
  sourceNodeId: string,
  sourceVersionId: string,
  expectedRevision: number,
  operation: CanvasMediaOperation,
): Promise<CanvasMediaOperationResult> {
  return requestJson<CanvasMediaOperationResult>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/media-operations`,
    '处理画布图片',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        expected_revision: expectedRevision,
        source_node_id: sourceNodeId,
        source_version_id: sourceVersionId,
        operation,
      }),
    },
  );
}

export function getCanvasMattingModel(): Promise<CanvasMattingModelStatus> {
  return requestJson<CanvasMattingModelStatus>('/api/canvas/matting-model', '读取抠图模型状态');
}

export function downloadCanvasMattingModel(): Promise<CanvasMattingModelStatus> {
  return requestJson<CanvasMattingModelStatus>('/api/canvas/matting-model', '下载抠图模型', { method: 'POST' });
}

/** 画布复刻：服务端一次锁内按生成资产的配方建输入节点、配置节点与连线，不自动 Run。
 *  model / alias 为 null = 本机没有配方里的模型，配置节点模型位留空。 */
export function reproduceIntoCanvas(input: {
  projectId: string;
  assetId: string;
  position: CanvasPoint;
  alias: string | null;
  model: string | null;
  documentRevision: number;
}): Promise<CanvasReproduceResponse> {
  return requestJson<CanvasReproduceResponse>(
    `/api/canvas/projects/${encodeURIComponent(input.projectId)}/creation-assets/${encodeURIComponent(input.assetId)}/reproduce`,
    '复刻到画布',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'If-Match': String(input.documentRevision) },
      body: JSON.stringify({ position: input.position, alias: input.alias, model: input.model }),
    },
  );
}

/** 跨画布粘贴：服务端把源画布的媒体复制进目标画布、改写节点里的版本引用，一次锁内落节点与连线。
 *  节点 id 由前端预先换新，与同画布粘贴共用一套 idMap。 */
export function pasteIntoCanvas(input: {
  projectId: string;
  sourceProjectId: string;
  nodes: CanvasNode[];
  connections: CanvasConnection[];
  documentRevision: number;
}): Promise<CanvasDocument> {
  return requestJson<CanvasDocument>(
    `/api/canvas/projects/${encodeURIComponent(input.projectId)}/paste`,
    '粘贴到画布',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'If-Match': String(input.documentRevision) },
      body: JSON.stringify({
        source_project_id: input.sourceProjectId, nodes: input.nodes, connections: input.connections,
      }),
    },
  );
}

export function listCanvasJobs(projectId: string): Promise<Job[]> {
  return requestJson<Job[]>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/jobs`,
    '读取画布生成任务',
  );
}

export function submitCanvasRun(
  projectId: string,
  surfaceNodeId: string,
  expectedRevision: number,
  requestedCount: number,
  jimengQuoteId?: string,
): Promise<CanvasRun> {
  return requestJson<CanvasRun>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/runs`,
    '提交画布生成',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        surface_node_id: surfaceNodeId,
        expected_revision: expectedRevision,
        requested_count: requestedCount,
        ...(jimengQuoteId ? { jimeng_quote_id: jimengQuoteId } : {}),
      }),
    },
  );
}

export function submitCanvasReversePrompt(
  projectId: string,
  surfaceNodeId: string,
  expectedRevision: number,
): Promise<CanvasRun> {
  return requestJson<CanvasRun>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/runs/reverse-prompt`,
    '反推图片提示词',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        surface_node_id: surfaceNodeId,
        expected_revision: expectedRevision,
      }),
    },
  );
}

export interface CanvasTextRevisionRequest {
  instruction: string;
  /** Unicode 码点下标（不是 JS 的 UTF-16 下标）；缺省 = 改全文。 */
  selection: { start: number; end: number } | null;
  alias: string | null;
  model: string;
}

export function submitCanvasTextRevision(
  projectId: string,
  surfaceNodeId: string,
  expectedRevision: number,
  request: CanvasTextRevisionRequest,
): Promise<CanvasRun> {
  return requestJson<CanvasRun>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/runs/text-revision`,
    '改写文本',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        surface_node_id: surfaceNodeId,
        expected_revision: expectedRevision,
        instruction: request.instruction,
        selection_start: request.selection?.start ?? null,
        selection_end: request.selection?.end ?? null,
        alias: request.alias,
        model: request.model,
      }),
    },
  );
}

export function submitCanvasLayerDecomposition(
  projectId: string,
  surfaceNodeId: string,
  expectedRevision: number,
  selection: { alias: string; model: string },
): Promise<CanvasRun> {
  return requestJson<CanvasRun>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/runs/layer-decomposition`,
    '拆分图片图层',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        surface_node_id: surfaceNodeId,
        expected_revision: expectedRevision,
        alias: selection.alias,
        model: selection.model,
      }),
    },
  );
}

export type CanvasImageEditSavePayload = Pick<CanvasImageEditNode['data'],
  'generation_draft' | 'options' | 'editor_state' | 'reference_node_id' | 'reference_version_id'> & {
    expected_revision: number;
    node_id?: string;
    source_node_id?: string | null;
    source_version_id?: string;
  };

export function saveCanvasImageEdit(
  projectId: string,
  payload: CanvasImageEditSavePayload,
  mask: Blob | null,
): Promise<{ document: CanvasDocument; node_id: string }> {
  const form = new FormData();
  form.append('payload', JSON.stringify(payload));
  if (mask) form.append('mask_file', mask, 'mask.png');
  return requestJson(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/image-edits`,
    '保存图片编辑',
    { method: 'POST', body: form },
  );
}

export function submitCanvasImageEdit(projectId: string, surfaceNodeId: string,
  expectedRevision: number, requestedCount: number): Promise<CanvasRun> {
  return requestJson(`/api/canvas/projects/${encodeURIComponent(projectId)}/runs/image-edit`,
    '提交图片编辑', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ surface_node_id: surfaceNodeId, expected_revision: expectedRevision,
        requested_count: requestedCount }) });
}

export interface CanvasAngleRunPayload {
  surface_node_id: string;
  expected_revision: number;
  requested_count: number;
  horizontal_angle: number;
  pitch_angle: number;
  camera_distance: number;
  wide_angle: boolean;
}

export function submitCanvasAngleRun(
  projectId: string,
  payload: CanvasAngleRunPayload,
): Promise<CanvasRun> {
  return requestJson<CanvasRun>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/runs/angle`,
    '提交多角度生成',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  );
}

export interface CanvasUpscaleRunPayload {
  surface_node_id: string;
  expected_revision: number;
  target: CanvasUpscaleTarget;
  /** 细节程度 0–100（仅即梦智能超清生效）。 */
  detail: number;
  /** 超清引擎；缺省为即梦智能超清。 */
  engine?: CanvasUpscaleEngine;
  /** 使用 Nano Banana 3 超清时指定的供应商别名。 */
  alias?: string;
}

export function submitCanvasUpscaleRun(
  projectId: string,
  payload: CanvasUpscaleRunPayload,
): Promise<CanvasRun> {
  return requestJson<CanvasRun>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/runs/upscale`,
    '提交智能超清',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  );
}

export function resumeCanvasMjEdit(projectId: string, runId: string, expectedRevision: number): Promise<CanvasRun> {
  return requestJson<CanvasRun>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/resume-mj-edit`,
    '继续查询 MJ 原任务',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expected_revision: expectedRevision }) },
  );
}

export function createCanvasReversePromptConfig(
  projectId: string,
  runId: string,
  expectedRevision: number,
): Promise<CanvasDocument> {
  return requestJson<CanvasDocument>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/reverse-prompt-config`,
    '创建反推图片配置',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expected_revision: expectedRevision }),
    },
  );
}

export function cancelCanvasRun(projectId: string, runId: string): Promise<Job> {
  return requestJson<Job>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/cancel`,
    '停止画布生成',
    { method: 'POST' },
  );
}

export function dismissCanvasCandidate(
  projectId: string,
  runId: string,
  candidateId: string,
  expectedRevision: number,
): Promise<CanvasRun> {
  return requestJson<CanvasRun>(
    `/api/canvas/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/candidates/${encodeURIComponent(candidateId)}/dismiss`,
    '删除候选槽位',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expected_revision: expectedRevision }),
    },
  );
}

export function updateCanvasCategories(projectId: string, categories: string[]): Promise<CanvasProject> {
  return requestJson<CanvasProject>(`/api/canvas/projects/${encodeURIComponent(projectId)}/categories`, '保存类别', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ categories }),
  });
}

export interface CanvasSpecs { project: string; categories: Record<string, string> }
export interface CanvasLessons { pending: string[]; adopted: string[] }
export function getCanvasSpecs(projectId: string): Promise<CanvasSpecs> {
  return requestJson(`/api/canvas/projects/${encodeURIComponent(projectId)}/specs`, '读取项目规范');
}
export function saveCanvasSpec(projectId: string, text: string, category?: string): Promise<{saved: boolean}> {
  const target = category === undefined ? 'project' : `categories/${encodeURIComponent(category)}`;
  return requestJson(`/api/canvas/projects/${encodeURIComponent(projectId)}/specs/${target}`, '保存项目规范', {
    method: 'PUT', headers: {'content-type': 'application/json'}, body: JSON.stringify({text}),
  });
}
export function getCanvasLessons(projectId: string): Promise<CanvasLessons> {
  return requestJson(`/api/canvas/projects/${encodeURIComponent(projectId)}/lessons`, '读取项目经验');
}
export function reviewCanvasLesson(projectId: string, index: number, adopt: boolean): Promise<CanvasLessons> {
  return requestJson(`/api/canvas/projects/${encodeURIComponent(projectId)}/lessons/${index}${adopt ? '/adopt' : ''}`, '处理项目经验', {
    method: adopt ? 'POST' : 'DELETE',
  });
}

export function uploadCanvasAgentAttachment(
  projectId: string,
  sessionId: string,
  file: File,
): Promise<CanvasAgentAttachmentUpload> {
  const form = new FormData();
  form.append('file', file);
  return requestJson<CanvasAgentAttachmentUpload>(
    `${agentSessionPath(projectId, sessionId)}/attachments`,
    '上传对话参考图',
    { method: 'POST', body: form },
  );
}

export function canvasAgentAttachmentUrl(
  projectId: string,
  sessionId: string,
  attachmentId: string,
): string {
  return `${agentSessionPath(projectId, sessionId)}/attachments/${encodeURIComponent(attachmentId)}`;
}

export function uploadStudioAgentAttachment(sessionId: string, file: File): Promise<CanvasAgentAttachmentUpload> {
  const form = new FormData();
  form.append('file', file);
  return requestJson<CanvasAgentAttachmentUpload>(agentSessionPath(null, sessionId) + '/attachments',
    '上传对话参考图', { method: 'POST', body: form });
}

export function sendStudioAgentMessage(sessionId: string, message: {
  text: string;
  skill: string | null;
  asset_ids: string[];
  attachment_ids: string[];
  client_message_id: string;
  referenced_project_ids?: string[];
  recipe_contexts?: string[];
}) {
  return sendAgentJson<StudioAgentSession>(agentSessionPath(null, sessionId) + '/messages', '发送消息', message);
}

export function listStudioAgentJobs(sessionId: string) {
  return requestJson<{ jobs: Job[] }>(agentSessionPath(null, sessionId) + '/jobs', '读取对话结果');
}
