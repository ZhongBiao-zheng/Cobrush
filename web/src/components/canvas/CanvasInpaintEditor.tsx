import { BrushIcon, EraserIcon, RedoIcon, UndoIcon } from '@/components/ui/icons';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { useGenerationEstimate } from '@/lib/useGenerationEstimate';
import { defaultResolution } from '@/lib/studioSize';
import { EditGenerationControls } from './EditGenerationControls';
import { selectionImageCaps } from '@/lib/modelRoutes';
import { MJ_IMAGES_PER_TASK } from '@/lib/imageControlCaps';
import { drawEditStrokes, editMaskBlob, editModelChoices, editSize, type EditPoint, type EditStroke } from './imageEditGeometry';
import { EditorComposer, ImageEditorShell, editorIconButton, isTypingTarget, useEditorViewport,
  type CanvasMaskEditSubmission, type ImageEditorProps } from './ImageEditorShell';
import { Slider } from '@/components/ui/slider';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import type { JobParams } from '@/schema/jobs';

type BrushTool = 'brush' | 'eraser';
const BRUSH_MIN = 8;
const BRUSH_MAX = 200;
const choiceId = (alias: string, model: string) => `${alias}\u0000${model}`;

/** 同一选区编辑器，按模型分流常规蒙版编辑与 MJ 原生重绘。 */
export function CanvasInpaintEditor({ open, title, version, mediaUrl, keys, initialData, saveOnly = false, busy: parentBusy, error,
  onOpenChange, onSave, onSubmit }: ImageEditorProps) {
  const initialDraft = initialData?.generation_draft ?? null;
  const [serializing, setSerializing] = useState(false);
  const busy = parentBusy || serializing;
  const [ready, setReady] = useState(false);
  const [dimensions, setDimensions] = useState({ width: version.width || 1, height: version.height || 1 });
  const [tool, setTool] = useState<BrushTool>('brush');
  const [spacePan, setSpacePan] = useState(false);
  const [brushSize, setBrushSize] = useState(64);
  const [strokes, setStrokes] = useState<EditStroke[]>(initialData?.editor_state.strokes ?? []);
  const undoStack = useRef<EditStroke[][]>([]);
  const [redoStack, setRedoStack] = useState<EditStroke[][]>([]);
  const activeStroke = useRef<EditStroke | null>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const [cursor, setCursor] = useState<EditPoint | null>(null);
  const [prompt, setPrompt] = useState(initialDraft?.prompt ?? '');
  const [localError, setLocalError] = useState<string | null>(null);
  const choices = useMemo(() => editModelChoices(keys), [keys]);
  const [selected, setSelected] = useState(() => {
    const saved = choices.find(item => item.key.alias === initialDraft?.alias && item.model === initialDraft?.model);
    // A missing saved model requires an explicit choice, never a silent channel switch.
    return saved ? choiceId(saved.key.alias, saved.model) : initialDraft?.model ? ''
      : choices[0] ? choiceId(choices[0].key.alias, choices[0].model) : '';
  });
  const choice = choices.find(item => choiceId(item.key.alias, item.model) === selected);
  const mj = Boolean(choice?.mj);
  const workflowInputs = choice?.key.models.find(model => model.id === choice.model)?.workflow_inputs;
  const [workflowValues, setWorkflowValues] = useState<JobParams['workflow_inputs']>(initialDraft?.params.workflow_inputs ?? {});
  const fixedSeed = workflowInputs?.some(input => input.type === 'seed' && workflowValues?.[input.id] != null);
  const noPrompt = workflowInputs != null && !workflowInputs.some(input => input.type === 'prompt');
  const requiredPrompt = workflowInputs?.some(input => input.type === 'prompt' && input.required);
  const [count, setCount] = useState(() => initialDraft?.model === 'mj-v8.2' ? 1
    : Math.min(4, Math.max(1, initialDraft?.params.n ?? 1)));
  const caps = selectionImageCaps(choice?.key, choice?.model ?? '');
  const effectiveCount = Math.min(caps.maxCount ?? 4, Math.max(1, count));
  const candidates = mj ? MJ_IMAGES_PER_TASK : fixedSeed ? 1 : effectiveCount;
  const [qualityChoice, setQualityChoice] = useState(initialDraft?.params.quality);
  const [resolutionChoice, setResolutionChoice] = useState(initialDraft?.params.resolution);
  const quality = caps.qualities?.includes(qualityChoice as never) ? qualityChoice
    : caps.qualities?.includes('low' as never) ? 'low' : caps.qualities?.[0];
  const resolution = !caps.showResolution ? undefined
    : caps.resolutions.includes(resolutionChoice as never) ? resolutionChoice : defaultResolution(caps.resolutions);
  const size = editSize(choice?.key, choice?.model ?? '', dimensions.width, dimensions.height);
  const params: JobParams = workflowInputs ? { workflow_inputs: workflowValues, n: candidates } : mj ? { n: MJ_IMAGES_PER_TASK }
    : { ...size.params, n: effectiveCount, ...(quality ? { quality } : {}), ...(resolution ? { resolution } : {}) };
  const viewport = useEditorViewport(dimensions);
  const { scale, origin } = viewport;
  const fingerprint = JSON.stringify({ strokes, prompt, selected, count, quality, resolution, workflowValues });
  const savedFingerprint = useRef(fingerprint);
  // Workflows run on the local ComfyUI and are always free; skip the estimate round trip.
  const estimate = useGenerationEstimate(choice?.key.alias, choice?.model ?? '',
    { ...params, image_edit: { mode: 'inpaint' } }, open && !workflowInputs);
  const cost = workflowInputs ? 0 : estimate;
  const blocker = !choice ? '请选择可用的编辑模型' : !ready ? '图片加载中…' : initialData?.active_run_id ? '生成中…'
    : size.error ? size.error : !strokes.length ? '先涂抹要修改的区域' : (mj || requiredPrompt) && !prompt.trim() ? '写下要改成什么' : null;

  useEffect(() => { if (overlay.current && ready) drawEditStrokes(overlay.current, strokes); }, [strokes, ready]);

  function initialize(image: HTMLImageElement) {
    if (!image.naturalWidth || !image.naturalHeight) return;
    setDimensions({ width: image.naturalWidth, height: image.naturalHeight });
    if (overlay.current) {
      overlay.current.width = image.naturalWidth; overlay.current.height = image.naturalHeight;
      drawEditStrokes(overlay.current, strokes);
    }
    setReady(true);
  }
  function imagePoint(event: ReactPointerEvent<HTMLCanvasElement>): EditPoint {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: (event.clientX - rect.left) / (rect.width || 1) * dimensions.width,
      y: (event.clientY - rect.top) / (rect.height || 1) * dimensions.height };
  }
  function commit(next: EditStroke[]) {
    undoStack.current.push(strokes); setRedoStack([]); setStrokes(next); setLocalError(null);
  }
  function undo() {
    const last = undoStack.current.pop();
    if (last) { setRedoStack([...redoStack, strokes]); setStrokes(last); }
  }
  function redo() {
    const last = redoStack.at(-1);
    if (last) { undoStack.current.push(strokes); setStrokes(last); setRedoStack(redoStack.slice(0, -1)); }
  }
  function startStroke(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (spacePan || event.button === 1) { viewport.startPan(event); return; }
    if (busy || !ready || event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const point = imagePoint(event);
    activeStroke.current = { tool, size: brushSize / scale, points: [point, { x: point.x + .01, y: point.y + .01 }] };
    drawEditStrokes(event.currentTarget, [...strokes, activeStroke.current]);
  }
  function moveStroke(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (viewport.movePan(event)) return;
    const point = imagePoint(event);
    setCursor({ x: point.x * scale, y: point.y * scale });
    const stroke = activeStroke.current;
    if (!stroke) return;
    stroke.points.push(point);
    drawEditStrokes(event.currentTarget, [...strokes, stroke]);
  }
  function endStroke(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (activeStroke.current) { commit([...strokes, activeStroke.current]); activeStroke.current = null; }
    viewport.endPan();
  }
  function handleKey(event: KeyboardEvent) {
    if (isTypingTarget(event.target)) return;
    const mod = event.metaKey || event.ctrlKey;
    if (event.key === ' ') { event.preventDefault(); setSpacePan(true); }
    else if (mod && event.key.toLowerCase() === 'z') { event.preventDefault(); if (event.shiftKey) redo(); else undo(); }
    else if (mod) return;
    else if (event.key === 'b' || event.key === 'B') setTool('brush');
    else if (event.key === 'e' || event.key === 'E') setTool('eraser');
    else if (event.key === '[') setBrushSize(size => Math.max(BRUSH_MIN, size - 8));
    else if (event.key === ']') setBrushSize(size => Math.min(BRUSH_MAX, size + 8));
  }

  async function submit(generate: boolean): Promise<boolean> {
    if (busy || (generate && blocker)) return false;
    setSerializing(true); setLocalError(null);
    try {
      let mask: Blob | null = null;
      if (strokes.length) {
        try { mask = await editMaskBlob(dimensions.width, dimensions.height, strokes); }
        catch (error) { if (generate) throw error; }
      }
      const submission: CanvasMaskEditSubmission = {
        mask, requestedCount: candidates, options: { mode: 'inpaint' },
        editorState: { strokes, frame: { ...dimensions, x: 0, y: 0 }, frame_ratio: '' },
        referenceNodeId: mj || workflowInputs ? null : initialData?.reference_node_id ?? null,
        referenceVersionId: mj || workflowInputs ? null : initialData?.reference_version_id ?? null,
        draft: { mode: 'image', prompt: noPrompt ? '' : prompt.trim(), input_policy: 'all_connected', alias: choice?.key.alias ?? '',
          model: choice?.model ?? '', params, updated_at: new Date().toISOString() },
      };
      const ok = await (generate ? onSubmit(submission) : onSave(submission));
      if (ok) savedFingerprint.current = fingerprint;
      return ok;
    } catch (error) {
      setLocalError((error as Error).message);
      return false;
    } finally { setSerializing(false); }
  }

  const toolButton = (id: BrushTool, label: string, key: string, Icon: typeof BrushIcon) => (
    <ToggleGroupItem value={id} className="gap-1.5 rounded-lg px-3 font-normal">
      <Icon aria-hidden />{label}<span className="hidden font-mono text-xs text-muted-foreground/80 lg:inline" aria-hidden>{key}</span>
    </ToggleGroupItem>
  );

  return <ImageEditorShell open={open} heading="局部修改" icon={BrushIcon}
    viewport={viewport} busy={busy} dirty={fingerprint !== savedFingerprint.current} onClose={() => onOpenChange(false)}
    onAutoSave={() => submit(false)}
    onKeyDown={handleKey} onKeyUp={event => { if (event.key === ' ') setSpacePan(false); }}
    toolbar={<>
      <ToggleGroup type="single" aria-label="工具" value={tool} onValueChange={value => { if (value) setTool(value as BrushTool); }}>
        {toolButton('brush', '涂抹', 'B', BrushIcon)}
        {toolButton('eraser', '擦除', 'E', EraserIcon)}
      </ToggleGroup>
      <span className="mx-1.5 h-5 w-px bg-border" aria-hidden />
      <Label className="flex items-center gap-2.5 px-2">
        <span className="sr-only">笔刷大小</span>
        <span className="size-1.5 rounded-full bg-muted-foreground" aria-hidden />
        <Slider min={BRUSH_MIN} max={BRUSH_MAX} value={[brushSize]} className="w-28"
          onValueChange={([next]) => setBrushSize(next)} />
        <span className="size-3.5 rounded-full bg-muted-foreground" aria-hidden />
        <span className="w-7 tabular-nums text-xs">{brushSize}</span>
      </Label>
      <span className="mx-1.5 h-5 w-px bg-border" aria-hidden />
      <Button variant="bare" type="button" aria-label="撤销选区" className={editorIconButton} disabled={!undoStack.current.length} onClick={undo}><UndoIcon /></Button>
      <Button variant="bare" type="button" aria-label="重做选区" className={editorIconButton} disabled={!redoStack.length} onClick={redo}><RedoIcon /></Button>
      <Button variant="bare" type="button" disabled={!strokes.length} onClick={() => commit([])}
        className="h-9 shrink-0 whitespace-nowrap rounded-lg px-3 text-sm text-muted-foreground hover:text-foreground disabled:opacity-40">清空</Button>
    </>}
    stage={<div className={`relative size-full ${spacePan ? 'cursor-grab' : ''}`}
      onPointerDown={event => { if (event.target === event.currentTarget) viewport.startPan(event); }}
      onPointerMove={viewport.movePan} onPointerUp={viewport.endPan} onPointerCancel={viewport.endPan}>
      <div className="absolute rounded-sm outline outline-1 outline-border"
        style={{ left: origin.x, top: origin.y, width: dimensions.width * scale, height: dimensions.height * scale }}>
        <img src={mediaUrl} alt={title} draggable={false} className="block size-full select-none"
          onLoad={event => initialize(event.currentTarget)} onError={() => { setReady(false); setLocalError('源图片加载失败'); }} />
        <canvas ref={overlay} width={dimensions.width} height={dimensions.height} aria-label="蒙版绘制区域"
          className={`absolute inset-0 size-full touch-none opacity-60 ${spacePan ? 'cursor-grab' : 'cursor-none'}`}
          onPointerDown={startStroke} onPointerMove={moveStroke} onPointerUp={endStroke} onPointerCancel={endStroke}
          onPointerLeave={() => setCursor(null)} />
        {cursor && !spacePan && <span aria-hidden className="pointer-events-none absolute rounded-full border-[1.5px] border-foreground outline outline-1 outline-background/60"
          style={{ left: cursor.x - brushSize / 2, top: cursor.y - brushSize / 2, width: brushSize, height: brushSize }} />}
      </div>
    </div>}
    composer={<EditorComposer prompt={noPrompt ? '' : prompt} onPrompt={setPrompt} promptDisabled={noPrompt}
      placeholder={noPrompt ? '此工作流无需提示词' : mj || requiredPrompt ? '描述选区要改成什么（必填）' : workflowInputs ? '描述选区要改成什么' : '描述选区要改成什么；留空自然修复'}
      saveOnly={saveOnly} blocker={saveOnly ? ready ? null : '图片加载中…' : blocker} error={error || localError} cost={cost} busy={busy}
      generateLabel={saveOnly ? '保存编辑' : `生成 ${candidates} 张`} onGenerate={() => void submit(!saveOnly)}
      chips={!saveOnly && <EditGenerationControls choices={choices} choice={choice}
        onChoice={next => { setSelected(choiceId(next.key.alias, next.model)); setWorkflowValues({}); }} caps={caps}
        resolution={resolution} onResolution={setResolutionChoice} quality={quality} onQuality={setQualityChoice}
        count={candidates} onCount={setCount} workflowParams={params}
        onWorkflowPatch={patch => { if (patch.workflow_inputs) setWorkflowValues(patch.workflow_inputs); if (patch.n) setCount(patch.n); }} />} />} />;
}
