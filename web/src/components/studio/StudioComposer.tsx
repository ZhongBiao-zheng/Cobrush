import { useCallback, useEffect, useRef, useState, type ComponentProps } from 'react';
import { useLocation, useSearch } from 'wouter';
import { AgentMessageQueueBar } from '@/components/agent/AgentMessageQueueBar';
import { CanvasAgentModeMenu } from '@/components/agent/CanvasAgentModeMenu';
import { CanvasAgentModelPicker } from '@/components/agent/CanvasAgentModelPicker';
import { CanvasAgentPermissionMenu } from '@/components/agent/CanvasAgentPermissionMenu';
import { CanvasAgentPreferencePicker } from '@/components/agent/CanvasAgentPreferencePicker';
import { CanvasAgentSkillPicker } from '@/components/agent/CanvasAgentSkillPicker';
import { useAgentMessageQueue } from '@/components/agent/useAgentMessageQueue';
import { useWorkspaceAgent } from '@/components/agent/useWorkspaceAgent';
import { readStudioView, updateStudioView, type StudioInputMode } from '@/pages/studioDraft';
import { studioControlClass } from './ControlButton';
import { PromptInput } from './PromptInput';
import { Collapse } from '@/components/ui/collapse';
import { Button } from '@/components/ui/button';
import { CloseIcon, ErrorIcon, ToolIcon } from '@/components/ui/icons';
import { Hint } from '@/components/ui/tooltip';
import { canvasAgentSetupNotice } from '@/components/agent/canvasAgentSetupNotice';
import { shakeOnError, useAnimateOnChange } from '@/lib/motion';

interface StudioUnpackedRecipe {
  id: string;
  fileKey: string;
  attachmentId: string;
  title: string;
  summary: string;
  rawText: string;
}

interface QueuedStudioTurn {
  prompt: string;
  files: File[];
  skill: string | null;
  recipes: StudioUnpackedRecipe[];
}

function fileSignature(file: File): string {
  return `${file.name}:${file.size}:${file.lastModified}`;
}

/** Agent 模式一次最多带的参考图（与输入框的上限一致）。 */
const AGENT_MAX_REFS = 16;

export function useStudioComposer(home = false) {
  const [location, navigate] = useLocation();
  const search = useSearch();
  const link = home ? null : new URLSearchParams(search).get('session');
  const [mode, setMode] = useState<StudioInputMode>(() => readStudioView().inputMode);
  const agent = useWorkspaceAgent(null, !home || mode === 'agent', home, mode === 'agent', !home);
  const [skill, setSkill] = useState<string | null>(null);
  const messageId = useRef<string | null>(null);
  const sending = useRef(false);
  const editor = useRef<HTMLDivElement>(null);
  const selectSession = agent.selectSession;
  useEffect(() => {
    if (!link) return;
    void selectSession(link);
    const rest = new URLSearchParams(search);
    rest.delete('session');
    navigate(rest.size ? `${location}?${rest}` : location, { replace: true });
  }, [link, location, navigate, search, selectSession]);

  const switchMode = useCallback((next: StudioInputMode) => {
    setMode(next);
    updateStudioView({ inputMode: next });
  }, []);
  /** 发出去立刻清空输入、回到对话底部，消息先以「发送中」出现在对话里；失败时把这次的文字、附件、技能填回去
   *  （输入框里已经重新打了字就不覆盖）。幂等标识留到成功才换，失败重发仍是同一条。 */
  async function send(
    prompt: string,
    input: {
      read: () => { text: string; files: File[] };
      setText: (value: string) => void;
      setFiles: (files: File[]) => void;
    },
    extras?: {
      preuploadedByFileKey?: ReadonlyMap<string, string>;
      recipeContexts?: string[];
      onClearRecipes?: () => void;
      onRestoreRecipes?: () => void;
    },
  ) {
    if (sending.current) return;
    sending.current = true;
    const { text: sentText, files: sentFiles } = input.read();
    const sentSkill = skill;
    try {
      messageId.current ??= crypto.randomUUID();
      input.setText('');
      input.setFiles([]);
      setSkill(null);
      extras?.onClearRecipes?.();
      // 记录区是 col-reverse，scrollTop 0 就是底部；回到底部不要滚动过程（飙哥指定）。
      document.querySelector<HTMLElement>('[data-studio-history-scroll]')?.scrollTo?.({ top: 0, behavior: 'auto' });
      const capped = sentFiles.slice(0, AGENT_MAX_REFS);
      const preuploadedAttachmentIds: string[] = [];
      const filesToUpload: File[] = [];
      for (const file of capped) {
        const existingId = extras?.preuploadedByFileKey?.get(fileSignature(file));
        if (existingId) preuploadedAttachmentIds.push(existingId);
        else filesToUpload.push(file);
      }
      const sent = await agent.sendStudio(prompt, filesToUpload, [], sentSkill, messageId.current, {
        preuploadedAttachmentIds,
        recipeContexts: extras?.recipeContexts,
      });
      if (!sent) {
        const current = input.read();
        if (!current.text) input.setText(sentText);
        if (current.files.length === 0) input.setFiles(sentFiles);
        setSkill(currentSkill => currentSkill ?? sentSkill);
        extras?.onRestoreRecipes?.();
        return;
      }
      messageId.current = null;
      if (home) navigate('/studio');
    } finally {
      sending.current = false;
    }
  }
  return { home, mode, switchMode, agent, skill, setSkill, editor, send };
}

export type StudioComposerState = ReturnType<typeof useStudioComposer>;

export function StudioComposer({ state, onOpenProviders, ...props }: {
  state: StudioComposerState;
  /** Agent 配置提示里的「去设置」。 */
  onOpenProviders?: () => void;
} & ComponentProps<typeof PromptInput>) {
  const { agent, skill, setSkill } = state;
  const settings = agent.session ?? agent.draft;
  const running = agent.session?.status === 'running';
  const busy = agent.pending || running || agent.session?.status === 'awaiting_approval';
  // 这一轮只在等出图：输入框照常可用，发新消息即开下一批；没输入时按钮仍是停止。
  const detachable = running && agent.session?.detachable === true;
  const creation = settings.creation_mode ?? 'all';
  const ready = agent.models?.models.some(item => item.model === settings.model && item.alias === settings.model_alias);
  const agentMode = state.mode === 'agent';
  // 与画布 Agent 面板同一条配置提示：发之前就说清楚缺什么、去哪补。
  const setupNotice = agentMode ? canvasAgentSetupNotice({
    chatModels: agent.models?.models ?? null,
    generationModels: agent.generationModels,
    mode: creation,
    auto: settings.auto_models ?? true,
    preferred: settings.preferred_models ?? [],
  }) : null;
  // 存的对话模型失效、但还有别的可用模型：静默换成第一个，不让发送按钮莫名置灰。
  const fallback = agentMode && agent.models && !agent.models.refresh_pending && !ready && !busy ? agent.models.models[0] : undefined;
  const updateSettings = agent.updateSettings;
  const fallbackTried = useRef<string | null>(null);
  useEffect(() => {
    if (!fallback) return;
    const key = `${settings.model_alias ?? ''}/${settings.model ?? ''}`;
    if (fallbackTried.current === key) return;
    fallbackTried.current = key;
    void updateSettings({ model_alias: fallback.alias, model: fallback.model });
  }, [fallback, settings.model_alias, settings.model, updateSettings]);
  // 设置写入失败：值已退回，抖一下这排设置控件。
  const controlsRef = useRef<HTMLDivElement>(null);
  useAnimateOnChange(agent.settingsFailures, () => shakeOnError(controlsRef.current));
  const triggerClassName = studioControlClass + ' shrink-0 w-auto';
  const menuDirection = props.menuDirection ?? 'up';
  const controls = <div ref={controlsRef} className="flex shrink-0 gap-2">{state.home ? <>
    <CanvasAgentModelPicker triggerClassName={triggerClassName} direction={menuDirection} models={agent.models} alias={settings.model_alias ?? null} model={settings.model ?? null}
            disabled={busy} onSelect={choice => void agent.updateSettings({ model_alias: choice.alias, model: choice.model })} />
    <CanvasAgentPreferencePicker triggerClassName={triggerClassName} direction={menuDirection} label="出图模型" models={agent.generationModels} mode={creation} auto={settings.auto_models ?? true}
            preferred={settings.preferred_models ?? []} disabled={busy || agent.loading} onChange={agent.updateSettings} />
    <CanvasAgentSkillPicker triggerClassName={triggerClassName} direction={menuDirection} label={skill ?? '技能'} skills={agent.skills} selected={skill}
            onSelect={name => setSkill(name === skill ? null : name)} disabled={busy} onChanged={agent.reloadSkills} />
  </> : <>
    <CanvasAgentModelPicker triggerClassName={triggerClassName} direction={menuDirection} models={agent.models} alias={settings.model_alias ?? null} model={settings.model ?? null}
            disabled={busy} onSelect={choice => void agent.updateSettings({ model_alias: choice.alias, model: choice.model })} />
    <CanvasAgentModeMenu triggerClassName={triggerClassName} direction={menuDirection} mode={creation} disabled={busy} onSelect={creation_mode => void agent.updateSettings({ creation_mode })} />
    <CanvasAgentPreferencePicker triggerClassName={triggerClassName} direction={menuDirection} models={agent.generationModels} mode={creation} auto={settings.auto_models ?? true}
            preferred={settings.preferred_models ?? []} disabled={busy || agent.loading} onChange={agent.updateSettings} />
    <CanvasAgentPermissionMenu triggerClassName={triggerClassName} direction={menuDirection} showLabel auto={(settings.permission_mode ?? 'auto') === 'auto'} disabled={busy}
            confirmAbove={agent.confirmAbove} onModeChange={permission_mode => void agent.updateSettings({ permission_mode })}
            onConfirmAboveChange={agent.updateConfirmAbove} />
    <CanvasAgentSkillPicker triggerClassName={triggerClassName} direction={menuDirection} label={skill ?? '技能'} skills={agent.skills} selected={skill}
            onSelect={name => setSkill(name === skill ? null : name)} disabled={busy} onChanged={agent.reloadSkills} />
  </>}</div>;
  // 四种模式（Agent / 图片 / 视频 / 音频）共用同一份输入文本与参考图：父级传入受控 props 时直接复用，
  // 独立挂载（如单测）未传时回退到组件内同一组状态，切模式不丢内容。
  const [fallbackText, setFallbackText] = useState('');
  const [fallbackFiles, setFallbackFiles] = useState<File[]>([]);
  const text = props.value !== undefined && props.onValueChange !== undefined ? props.value : fallbackText;
  const setText = props.value !== undefined && props.onValueChange !== undefined ? props.onValueChange : setFallbackText;
  const files = props.referenceImages !== undefined && props.onReferenceImagesChange !== undefined
    ? props.referenceImages
    : fallbackFiles;
  const setFiles = props.referenceImages !== undefined && props.onReferenceImagesChange !== undefined
    ? props.onReferenceImagesChange
    : setFallbackFiles;
  const latestInput = useRef({ text, files });
  latestInput.current = { text, files };

  // 创作台 Agent 拖入含生成元数据的图片：自动拆包成独立配方标签（可单独点 × 移除）。
  const [unpackedRecipes, setUnpackedRecipes] = useState<StudioUnpackedRecipe[]>([]);
  const preuploadedMapRef = useRef<Map<string, string>>(new Map());
  const inspectedFilesRef = useRef<Set<string>>(new Set());
  const uploadAttachment = agent.uploadAttachment;

  useEffect(() => {
    if (!agentMode || files.length === 0) return;
    let canceled = false;
    for (const file of files.slice(0, AGENT_MAX_REFS)) {
      const sig = fileSignature(file);
      if (inspectedFilesRef.current.has(sig)) continue;
      if (!file.type.startsWith('image/') && !/\.(png|jpe?g|webp|gif)$/i.test(file.name)) continue;
      inspectedFilesRef.current.add(sig);
      void uploadAttachment(file)
        .then(({ upload }) => {
          if (canceled) return;
          preuploadedMapRef.current.set(sig, upload.attachment_id);
          if (upload.metadata?.raw_text) {
            const meta = upload.metadata;
            setUnpackedRecipes(current => current.some(item => item.fileKey === sig)
              ? current
              : [...current, {
                id: `studio-recipe:${upload.attachment_id}`,
                fileKey: sig,
                attachmentId: upload.attachment_id,
                title: meta.title || '生成配方',
                summary: meta.summary,
                rawText: meta.raw_text,
              }]);
          }
        })
        .catch(() => {
          // 预解析失败不阻塞常规发送：发送时会照常走上传路径。
          inspectedFilesRef.current.delete(sig);
        });
    }
    return () => { canceled = true; };
  }, [agentMode, files, uploadAttachment]);

  const queue = useAgentMessageQueue<QueuedStudioTurn>(agent.session?.session_id ?? 'studio-draft');
  const status = agent.session?.status ?? 'idle';
  const awaiting = status === 'awaiting_approval';
  const queueMode = agentMode && running && !detachable;

  const dispatchStudioTurn = useCallback(async (turn: QueuedStudioTurn) => {
    const preuploadedAttachmentIds: string[] = [];
    const filesToUpload: File[] = [];
    for (const file of turn.files.slice(0, AGENT_MAX_REFS)) {
      const existingId = preuploadedMapRef.current.get(fileSignature(file));
      if (existingId) preuploadedAttachmentIds.push(existingId);
      else filesToUpload.push(file);
    }
    return agent.sendStudio(turn.prompt, filesToUpload, [], turn.skill, crypto.randomUUID(), {
      preuploadedAttachmentIds,
      recipeContexts: turn.recipes.map(item => item.rawText),
    });
  }, [agent]);

  const consumingQueue = useRef(false);
  useEffect(() => {
    if (!agentMode || status !== 'idle' || agent.pending || agent.waitingForSession || !ready) return;
    if (queue.editing || queue.items.length === 0 || consumingQueue.current) return;
    const next = queue.shift();
    if (!next) return;
    consumingQueue.current = true;
    void dispatchStudioTurn(next.payload)
      .then(sent => {
        if (!sent) queue.restoreFront(next);
      })
      .finally(() => {
        consumingQueue.current = false;
      });
  }, [agentMode, status, agent.pending, agent.waitingForSession, ready, queue, dispatchStudioTurn]);

  const handlePullQueuedToEdit = (id: string) => {
    const pulled = queue.pullToEdit(id);
    if (!pulled) return;
    setText(pulled.payload.prompt);
    setFiles(pulled.payload.files);
    setSkill(pulled.payload.skill);
    setUnpackedRecipes(pulled.payload.recipes);
    window.requestAnimationFrame(() => state.editor.current?.focus());
  };

  const handleCancelQueueEdit = () => {
    queue.cancelEdit();
    setText('');
    setFiles([]);
    setSkill(null);
    setUnpackedRecipes([]);
  };

  const agentProps = state.mode === 'agent' ? {
    onSubmit: (prompt: string) => {
      if (queueMode) {
        const snapshot = latestInput.current;
        queue.enqueue(
          { prompt, files: [...snapshot.files], skill, recipes: [...unpackedRecipes] },
          prompt,
        );
        setText('');
        setFiles([]);
        setSkill(null);
        setUnpackedRecipes([]);
        return;
      }
      queue.clearEdit();
      const savedRecipes = [...unpackedRecipes];
      return state.send(prompt, {
        read: () => latestInput.current,
        setText,
        setFiles,
      }, {
        preuploadedByFileKey: preuploadedMapRef.current,
        recipeContexts: savedRecipes.map(item => item.rawText),
        onClearRecipes: () => setUnpackedRecipes([]),
        onRestoreRecipes: () => setUnpackedRecipes(current => current.length ? current : savedRecipes),
      });
    },
    onSavePromptAsset: undefined, estimateLabel: null,
    disabled: props.disabled || !ready || awaiting || agent.pending || agent.waitingForSession,
    onStop: running && !text.trim() ? agent.stop : undefined,
    agentControls: controls,
    // 设置写入失败抖的是设置控件，不抖发送按钮。
    submitErrorKey: agent.error !== agent.settingsError ? agent.error : null,
  } : {};
  // 报错行用 Collapse 从上沿展开，收起时保留最后一条文案播完退场。
  const lastError = useRef(agent.error);
  if (agent.error) lastError.current = agent.error;
  const lastNotice = useRef(setupNotice);
  if (setupNotice) lastNotice.current = setupNotice;
  const notice = setupNotice ?? lastNotice.current;
  return <div className="pointer-events-auto mx-auto w-full max-w-[780px]">
    <Collapse open={Boolean(agent.error)} appear>
      <p role={agent.error ? 'alert' : undefined} className="text-xs text-destructive">{agent.error ?? lastError.current}</p>
    </Collapse>
    <Collapse open={Boolean(setupNotice)} appear>
      {notice && <p role="status" className="mb-2 flex items-center gap-2 rounded-md border border-primary/30 bg-card px-2.5 py-1.5 text-xs text-muted-foreground">
        <ErrorIcon size="sm" className="shrink-0 text-primary" />
        <span className="min-w-0 flex-1 break-words">{notice.text}</span>
        <Button variant="link" size="sm" type="button"
          disabled={notice.action === 'auto' && (busy || agent.loading)}
          onClick={() => notice.action === 'settings' ? onOpenProviders?.() : void agent.updateSettings({ auto_models: true })}
          className="h-auto shrink-0 p-0 text-xs text-primary"
        >{notice.action === 'settings' ? '去设置' : '改为自动'}</Button>
      </p>}
    </Collapse>
    {agentMode && (
      <AgentMessageQueueBar
        items={queue.items}
        editing={queue.editing}
        pausedNotice={status === 'failed' || status === 'interrupted' ? '上一轮已中断，排队暂停' : null}
        onPullToEdit={handlePullQueuedToEdit}
        onCancelEdit={handleCancelQueueEdit}
        onRemove={queue.remove}
        onResumeNext={() => {
          const next = queue.shift();
          if (next) void dispatchStudioTurn(next.payload).then(sent => { if (!sent) queue.restoreFront(next); });
        }}
        className="mx-0 mb-2"
      />
    )}
    {agentMode && unpackedRecipes.length > 0 && (
      <div className="mb-2 flex flex-wrap gap-1.5">
        {unpackedRecipes.map(recipe => (
          <Hint key={recipe.id} label={recipe.summary || recipe.rawText.slice(0, 160)}>
            <span
              data-testid="studio-tray-recipe-chip"
              className="flex max-w-60 items-center gap-1 rounded-full border border-primary/40 bg-card py-0.5 pl-2.5 pr-1 text-xs text-primary"
            >
              <ToolIcon size="sm" className="shrink-0" />
              <span className="truncate">{recipe.title}</span>
              <Button
                variant="ghost"
                size="icon"
                type="button"
                aria-label={`移除配方 ${recipe.title}`}
                onClick={() => setUnpackedRecipes(current => current.filter(item => item.id !== recipe.id))}
                className="size-4 rounded-full p-0 text-primary hover:text-foreground"
              >
                <CloseIcon size="sm" />
              </Button>
            </span>
          </Hint>
        ))}
      </div>
    )}
    <PromptInput
      {...props}
      value={text}
      onValueChange={setText}
      referenceImages={files}
      onReferenceImagesChange={setFiles}
      {...agentProps}
      kind={state.mode}
      onKindChange={state.switchMode}
      inputRef={state.editor}
    />
  </div>;
}
