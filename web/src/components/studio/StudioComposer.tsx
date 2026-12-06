import { useCallback, useEffect, useRef, useState, type ComponentProps } from 'react';
import { useLocation, useSearch } from 'wouter';
import { CanvasAgentModeMenu } from '@/components/agent/CanvasAgentModeMenu';
import { CanvasAgentModelPicker } from '@/components/agent/CanvasAgentModelPicker';
import { CanvasAgentPermissionMenu } from '@/components/agent/CanvasAgentPermissionMenu';
import { CanvasAgentPreferencePicker } from '@/components/agent/CanvasAgentPreferencePicker';
import { CanvasAgentSkillPicker } from '@/components/agent/CanvasAgentSkillPicker';
import { useWorkspaceAgent } from '@/components/agent/useWorkspaceAgent';
import { readStudioView, updateStudioView, type StudioInputMode } from '@/pages/studioDraft';
import { studioControlClass } from './ControlButton';
import { PromptInput } from './PromptInput';
import { Collapse } from '@/components/ui/collapse';
import { Button } from '@/components/ui/button';
import { ErrorIcon } from '@/components/ui/icons';
import { canvasAgentSetupNotice } from '@/components/agent/canvasAgentSetupNotice';
import { shakeOnError, useAnimateOnChange } from '@/lib/motion';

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
      // 记录区是 col-reverse，scrollTop 0 就是底部；回到底部不要滚动过程（飙哥指定）。
      document.querySelector<HTMLElement>('[data-studio-history-scroll]')?.scrollTo?.({ top: 0, behavior: 'auto' });
      const sent = await agent.sendStudio(prompt, sentFiles.slice(0, AGENT_MAX_REFS), [], sentSkill, messageId.current);
      if (!sent) {
        const current = input.read();
        if (!current.text) input.setText(sentText);
        if (current.files.length === 0) input.setFiles(sentFiles);
        setSkill(currentSkill => currentSkill ?? sentSkill);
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

  const agentProps = state.mode === 'agent' ? {
    onSubmit: (prompt: string) => state.send(prompt, {
      read: () => latestInput.current,
      setText,
      setFiles,
    }),
    onSavePromptAsset: undefined, estimateLabel: null,
    disabled: props.disabled || !ready || (busy && !detachable) || agent.waitingForSession,
    onStop: running && !(detachable && text.trim()) ? agent.stop : undefined, agentControls: controls,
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
