export type JobStatus = 'pending_confirm' | 'pending' | 'done' | 'partial' | 'failed' | 'canceled';
/** 失败分类码（job_runner 写 error 时同时写）— 与 schemas.py `JobErrorCode` 同步。界面按码选文案与动作，见 lib/errorPresentation.ts。 */
export type JobErrorCode =
  | 'insufficient_balance'
  | 'invalid_key'
  | 'model_unavailable'
  | 'content_rejected'
  | 'timeout'
  /** 提交可能已到上游、结局不明（可能已计费），不是普通超时。 */
  | 'submission_unconfirmed'
  | 'network'
  | 'rate_limited'
  | 'bad_endpoint'
  | 'service_unavailable'
  | 'unknown';

// 2026-05-25 重构: 原 JobKind 改名为 AssetSlot

// 新 JobKind: 媒体类型
export type JobKind = 'text' | 'image' | 'video' | 'audio';

/** assist：「AI 帮我配置」的对话调用，只进用量，不进创作台与画布 — 与 schemas.py 同步。 */
export type Namespace = 'studio' | 'canvas' | 'assist';

export interface JobParams {
  jimeng_quote_id?: string | null;
  jimeng_credits?: number | null;
  jimeng_cli?: { project_id: string; node_id: string; rejected?: boolean } | null;
  subjects?: { id: string; name: string; revision: number; item_ids: string[] }[] | null;
  subject_prompt?: string | null;
  collab_guest_name?: string | null;
  collab_guest_client?: string | null;
  collab_borrow_channel?: string | null;
  collab_source_canvas?: string | null;
  runninghub_money?: number;
  runninghub_coins?: number;
  workflow_inputs?: Record<string, string | number | boolean | null>;
  size_mode?: 'auto' | 'ratio' | 'custom';
  custom_size?: string;
  size?: string;
  pippit_options?: Record<string, string | number>;
  agy_effort?: string;
  workbuddy_usage?: Record<string, number>;
  agy_usage?: Record<string, number>;
  web_thread_link?: string;
  loras?: { id: string; weight: number }[];
  loras_sent?: string | Record<string, number>;
  negative_prompt?: string;
  guidance?: number;
  steps?: number;
  cfg_scale?: number;
  vendor?: string;
  n?: number;
  /** Studio 提交时冻结的可核实人民币总价；无法计算时不写。 */
  estimated_cost_cny?: number;
  /** 厂商成功响应返回的实际人民币费用；历史展示优先于预计快照。 */
  actual_cost_cny?: number;
  /** 按字符计费的语音：上游回报的计费字符数（可能与朗读文本字数口径不同）。 */
  billed_characters?: number;
  /** 从创作资产复制提示词时冻结的只读来源名称；不保留可回写引用。 */
  creation_asset_source_title?: string;
  reference_images?: string[];
  /** Canvas 局部编辑的服务端解析 mask 路径；浏览器不直接写入。 */
  mask_image?: string;
  /** 图像任务类型（Nano Banana 3 直连原生超分设为 `upscale`）。 */
  image_task?: 'upscale';
  /** GPT Image 2.6 标注层（官方 edits 的 markup）的服务端解析路径；浏览器不直接写入。 */
  markup_image?: string;
  image_edit?: Record<string, unknown>;
  /** MJ 提交时实际用的协议（`midjourney-v1`）；缺省为 midjourney-proxy，只由服务端写。 */
  mj_protocol?: string | null;
  mj_submission_ids?: string[];
  mj_submit_uncertain?: boolean;
  evolink_state?: Record<string, unknown>;
  /** 即梦智能超清的提交恢复状态，只由服务端 caller 写。 */
  jimeng_state?: Record<string, unknown>;
  comfyui_resume?: Record<string, string> | null;
  /** Canvas 多角度生成的服务端受控相机参数。 */
  angle_horizontal?: number;
  angle_pitch?: number;
  angle_distance?: number;
  angle_wide?: boolean;
  requested_size?: string;
  actual_size?: string;
  /** 图片编辑实际发给厂商的图片（服务端写）。 */
  edit_inputs?: { role: 'source' | 'mask' | 'guide' | 'reference'; path: string }[];
  /** 图片编辑实际发给厂商的完整提示词。 */
  edit_prompt?: string;
  warnings?: string[];
  /** 选「自动」提交时的路由 id；有它才会在确定没执行的失败上换下一家。 */
  route_id?: string;
  /** 已经试过并被换掉的供应商别名。 */
  route_tried?: string[];
  route_order?: string[];
  /** 局域网 Atelier：网关那边实际出图的成员别名。 */
  gateway_member?: string | null;
  /** 局域网 Atelier 接入端：幂等键与请求指纹（服务端写，Web 只读）。 */
  gateway_idempotency_key?: string | null;
  gateway_request_fingerprint?: string | null;
  /** 没从主机拿到终态（提交未确认 / 查询失败 / 下载失败）；服务端写。 */
  gateway_unconfirmed?: boolean | null;
  /** 「再次生成」接回的原失败任务 id；服务端写。 */
  gateway_reattach_of?: string | null;
  /** 停止请求还没送到主机（网关连不上），恢复连接后补发；服务端写。 */
  gateway_cancel_pending?: boolean | null;
  /** 停止后等主机终态回写扣费：pending 等待中，settled 已结算；服务端写。 */
  gateway_settlement?: 'pending' | 'settled' | null;
  /** 同一把幂等键的主机扣费记在了另一条任务上（这条不记金额）；服务端写。 */
  gateway_charged_on?: string | null;
  /** 厂商订单；Web 只读。Tuzi 支持续查，Seedance 留供核对，不自动重提。 */
  provider_task_protocol?: 'tuzi_async' | 'tuzi_images' | 'seedance' | 'evolink' | 'atelier_gateway' | 'yinchao' | 'xai-video' | 'minimax-video' | 'agnes-video' | 'modelscope-image' | 'modelscope-video' | 'runninghub-workflow' | 'runninghub-app' | 'pippit_cli';
  web_site?: string;
  web_sent?: boolean;
  provider_task_ids?: string[];
  video_submission_attempts?: Array<{
    attempt: number;
    method: 'POST';
    url: string;
    started_at: string;
    outcome: 'submitting' | 'response' | 'unconfirmed';
    elapsed_ms?: number | null;
    http_status?: number | null;
    error_type?: string | null;
    request_ids: Record<string, string>;
    /** 连接都没建立、请求确定没发出（outcome 保持 submitting）。 */
    not_sent?: boolean | null;
  }>;
  // 图片参数 —— 与 schemas.py::JobParams 同步（Tuzi GPT 2.5 quality: low|medium|high|xhigh|max）
  ratio?: string;
  quality?: string;
  background?: 'auto' | 'opaque' | 'transparent';
  /** Nano Banana 3 / 2.1（Google 直连 / EvoLink）：思考等级；缺省由上游按默认处理。 */
  thinking_level?: 'minimal' | 'medium' | 'high';
  /** GPT Image 2.6：规划强度（与 quality 独立）与 GIF 输出；caller 只对支持的模型发。 */
  complexity?: 'low' | 'medium' | 'high';
  output_format?: 'gif';
  frame_count?: number;
  frame_duration_ms?: number;
  /** Seedream 5.0 Pro / Flash / 5.5 图层拆分；结果中的 output_index 与 Job.output_paths 对齐。 */
  layer_decomposition?: boolean;
  /** Seedream 5.5 图层拆分的最多输出张数（含底图，2–100）；缺省由厂商默认 30。 */
  layer_max_images?: number | null;
  layer_decomposition_result?: {
    outputs: Array<{
      output_index: number;
      z_index: number;
      size: string;
      output_format: 'png' | 'jpeg';
      name: string;
      description: string;
      bounding_box: {
        absolute: [number, number, number, number];
        normalized: [number, number, number, number];
      } | null;
    }>;
    usage: {
      input_images?: number | null;
      generated_images?: number | null;
      output_tokens?: number | null;
      total_tokens?: number | null;
    } | null;
  };
  // 视频参数（kind=video）—— 与 schemas.py::JobParams 同步
  seed?: number | null;
  duration?: number;
  resolution?: string;
  /** 智能超清细节程度 0–100（即梦 `scale`）。 */
  smart_upscale_detail?: number;
  mode?: string; // kling 生成档位 std|pro（≠ frame_mode）
  frame_mode?: 'auto' | 'first' | 'last' | 'firstlast';
  video_task?: 'generate' | 'edit' | 'extend';
  generate_audio?: boolean;
  watermark?: boolean;
  reference_videos?: string[];
  reference_audios?: string[];
  temperature?: number;
  max_tokens?: number;
  reasoning_effort?: 'auto' | 'low' | 'medium' | 'high' | 'xhigh';
  voice?: string;
  speed?: number;
  response_format?: string;
  audio_task?: 'generate' | 'separate' | 'dub';
  loudness?: number;
  pitch?: number;
  subtitles?: boolean;
  dub_language?: string;
  dub_video?: boolean;
  output_roles?: ('audio' | 'video' | 'subtitle' | 'subtitle_source')[];
  audio_tracks?: { type: string; description: string }[];
  billed_duration_ms?: number;
  instructions?: string;
  /** 音乐：自定义歌词（不填由模型作词）、纯音乐；music_tracks 为厂商返回的每首歌名与歌词，顺序同 output_paths。 */
  lyrics?: string;
  instrumental?: boolean;
  music_tracks?: { title: string; lyric: string }[];
  // B3 UI 页面风格候选来源关系 —— 与 schemas.py::JobParams 同步
  style_variant?: string;
  base_version?: string;
  // Studio 单产物归档到项目资产后的来源快照 —— 与 schemas.py::JobParams 同步
  archived_from_job_id?: string;
  archived_from_path?: string;
  // Midjourney 专属（family=midjourney）—— 与 schemas.py::JobParams 同步。
  // MJ 的 body 没有 size / quality 字段，一切控制都在 prompt 尾部的 flag 里，由 caller 拼接：
  // prompt 保持画师原文，换模型时不残留。比例复用上面的 ratio 字段（拼成 --ar），
  // 速度档复用 mode（MJ: FAST|RELAX|TURBO，与 kling 的 std|pro 各读各的）。
  bot_type?: string; // MID_JOURNEY | NIJI_JOURNEY（niji 走 botType 不走 flag）
  mj_version?: string; // --v 7 / 6.1
  mj_stylize?: number; // --stylize 0-1000
  mj_chaos?: number; // --chaos 0-100
  mj_weird?: number; // --weird 0-3000
  mj_seed?: number; // --seed
  mj_no?: string; // --no 排除词，逗号分隔
  mj_tile?: boolean; // --tile 无缝平铺
  mj_style_raw?: boolean; // --style raw 原始风格
  mj_hd?: boolean; // --hd 高清，目前只支持 niji 8
  mj_iw?: number; // --iw 垫图权重 0-3
  mj_sref_code?: string; // --sref 编号（与图片式 mj_sref 互斥）
  mj_profile?: string; // --profile 个性化 Profile code/ID
  // 三种参考图：本地路径或公网 URL（后端把本地文件经 OSS 转直链）。垫图走 reference_images。
  mj_sref?: string[]; // --sref 风格参考
  mj_sw?: number; // --sw 0-1000
  mj_cref?: string[]; // --cref 角色参考
  mj_cw?: number; // --cw 0-100
  mj_oref?: string[]; // --oref Omni Reference
  mj_ow?: number; // --ow 0-1000
  /** caller 回写：本次真实拼出的 flag 串。只读展示，前端不产生。 */
  mj_flags?: string;
  [key: string]: unknown;
}

export interface CanvasGenerationSnapshot {
  snapshot_version: 1;
  surface_node_id: string;
  result_node_id: string;
  mode: 'text' | 'image' | 'video' | 'audio';
  final_prompt: string;
  draft_prompt?: string | null;
  input_policy: 'all_connected' | 'mentions_only';
  model: string;
  provider: string;
  alias: string | null;
  normalized_params: Record<string, unknown> & { group_run?: { id: string; previous_version_id?: string | null } };
  inputs: Array<{
    order: number;
    annotated?: boolean;
    source: 'implicit_self' | 'explicit_source' | 'input_connection' | 'group_member' | 'mj_sref' | 'mj_cref' | 'mj_oref' | 'first_frame' | 'last_frame';
    node_id: string;
    version_id: string;
    kind: 'text' | 'image' | 'video' | 'audio';
    /** 带标注输入按标注层发送时：version_id 是原图，这里是透明 PNG 标注层。 */
    markup_version_id?: string | null;
  }>;
  mask_version_id: string | null;
  submitted_at: string;
  submitted_by: { kind: 'user' | 'agent' | 'plugin'; actor_id: string | null };
  /** 「改写」任务：以节点当前正文为输入，结果写回同一节点；选区按 Unicode 码点计，缺省 = 全文。 */
  text_revision?: {
    base_version_id: string;
    instruction: string;
    selection_start?: number | null;
    selection_end?: number | null;
  };
  request_fingerprint: string;
}

export interface CanvasJobContext {
  batch?: {
    batch_id: string;
    item_id: string;
    round_index: number;
    step_index: number;
  } | null;
  run_id: string;
  snapshot: CanvasGenerationSnapshot;
  result_node_id: string;
  candidates: Array<{
    candidate_id: string;
    index: number;
    status: 'pending' | 'succeeded' | 'failed' | 'canceled';
    version_id: string | null;
    error: string | null;
    actual_cost_cny?: number | null;
    estimated_cost_cny?: number | null;
    dismissed_at?: string | null;
  }>;
}

export interface Job {
  job_id: string;
  character_id: string;
  prompt: string;
  submitted_at: string;
  model: string;
  params: JobParams;
  output_paths: string[];
  status: JobStatus;
  error: string | null;
  // 2026-11-25: 失败分类码，与 error 同时写、同时清；没有失败或旧任务时缺省 — 与 schemas.py 同步
  error_code?: JobErrorCode | null;
  kind?: JobKind;
  namespace?: Namespace;
  studio_agent_session_id?: string | null;
  studio_agent_turn_id?: string | null;
  source_image?: string | null;
  alias?: string | null;
  provider?: string | null;
  // 2026-06-10: retry-job 克隆 failed job 时指回原 job_id — 与 schemas.py 同步
  retry_of?: string | null;
  // 2026-06-12: 出图进度真实卡点（视频 caller 回写；Web 只读）— 与 schemas.py 同步
  /** waiting_gateway：局域网 Atelier 暂时连不上，在等它恢复。 */
  progress_phase?: 'sent' | 'downloading' | 'waiting_gateway' | `queued:${number}` | null;
  // 2026-07-08: 出图完成时间戳（DONE/FAILED 终态回写；Web 只读）— 与 schemas.py 同步
  completed_at?: string | null;
  runner_started_at?: string | null;
  cancel_requested_at?: string | null;
  // 2026-08-10 (B2): UI 页面 job（namespace='ui'）归项目不归角色；Web 只读 — 与 schemas.py 同步
  // 项目视频 job（namespace='video'）归完整企划；Web 只读 — 与 schemas.py 同步
  // 人工画布 job（namespace='canvas'）归独立画布项目；Web 只读。
  canvas_project_id?: string | null;
  canvas_run?: CanvasJobContext | null;
}

export const WEB_EDITABLE_FIELDS = ['prompt', 'params'] as const;
export type WebEditableField = (typeof WEB_EDITABLE_FIELDS)[number];

export interface WebEditableJobPatch {
  prompt?: string;
  params?: JobParams;
}
