import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { AudioFileIcon, ImageFileIcon, TextFileIcon, VideoFileIcon } from '@/components/ui/icons';
import { focusEmptyVariable, syncVariableInput, variableInput, variablePromptNodes } from '@/lib/promptVariableEditor';
import { hasPromptVariableContent, readablePromptVariables } from '@/lib/promptVariables';

import {
  canvasMentionMatches,
  canvasMentionToken,
  mentionKindLabel,
  type CanvasMentionReference,
} from '@/lib/canvasMentions';
import { clamp, cn } from '@/lib/utils';
import { editorText } from '@/lib/editorText';
import { useImeGuard } from '@/lib/ime';
import { animate, clearOnFinish, MOTION_DURATION, MOTION_EASE, motionAvailable, prefersReducedMotion } from '@/lib/motion';
import {
  CanvasMaterialHoverDetail,
  type CanvasMaterialHoverState,
} from '@/components/canvas/CanvasMaterialHoverDetail';
import { MentionTabs, SubjectFeedback, subjectToken, useSubjects, withSubjectChips } from '@/components/assets/SubjectMentions';
import { itemThumb, type LibrarySubject } from '@/api/library';
import { Button } from '@/components/ui/button';

type EditorReference = CanvasMentionReference & { subject?: LibrarySubject };

interface MentionState {
  query: string;
  rect: DOMRect | null;
  start: number;
  end: number;
}

interface CanvasPromptInputProps {
  disabled?: boolean;
  value: string;
  references: readonly CanvasMentionReference[];
  mentionsEnabled?: boolean;
  subjectModel?: string;
  subjectMode?: string;
  subjectFrameMode?: string;
  disabledMentionHint?: string;
  onChange: (value: string) => void;
  /** ⌘↵ / Ctrl+↵ 提交（D5）；Enter 仍是换行，输入法组合期间的 Enter 不处理。 */
  onSubmit?: () => void;
  onFocus?: () => void;
  /** 编辑会话开始 / 结束：焦点进来算开始；焦点去了本页别处才算结束，整个窗口失焦不算。 */
  onEditingChange?: (editing: boolean) => void;
  onPreviewReference?: (reference: CanvasMentionReference) => void;
  placeholder?: string;
  className?: string;
  autoFocusVariables?: boolean;
}

export function CanvasPromptInput({
  disabled = false,
  value,
  references,
  mentionsEnabled = true,
  subjectModel,
  subjectMode,
  subjectFrameMode,
  disabledMentionHint,
  onChange,
  onSubmit,
  onFocus,
  onEditingChange,
  onPreviewReference,
  placeholder,
  className,
  autoFocusVariables = true,
}: CanvasPromptInputProps) {
  const editorRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const ime = useImeGuard();
  // 组合期间编辑器里已有拼音字母，但 value 要到 compositionend 才同步；占位文字靠它先藏起来。
  const [composing, setComposing] = useState(false);
  // 拖动中的 chip 按「引用哪个节点 + 同一节点的第几个」记：拖动期间编辑器可能重建 DOM，不能攥着元素本身。
  const draggedChipRef = useRef<{ nodeId: string; ordinal: number } | null>(null);
  const lastEmittedRef = useRef(value);
  const lastReferenceSignatureRef = useRef('');
  const initializedRef = useRef(false);
  const focusEnabledRef = useRef(false);
  const previewRef = useRef(onPreviewReference);
  const editingRef = useRef(false);
  const editingChangeRef = useRef(onEditingChange);
  const [mention, setMention] = useState<MentionState | null>(null);
  const [tab, setTab] = useState('all');
  const subjects = useSubjects(subjectModel != null && (!!mention || value.includes('@[subject:')));
  const [activeIndex, setActiveIndex] = useState(0);
  const [hoveredReference, setHoveredReference] = useState<CanvasMaterialHoverState | null>(null);
  const showDisabledMentionHint = Boolean(
    !mentionsEnabled && disabledMentionHint && value.includes('@'),
  );
  const availableReferences = useMemo(
    () => mentionsEnabled ? references : [],
    [mentionsEnabled, references],
  );
  const referenceById = useMemo(
    () => new Map(availableReferences.map(reference => [reference.nodeId, reference])),
    [availableReferences],
  );
  const referenceSignature = availableReferences
    .map(reference => `${reference.nodeId}:${reference.versionId}:${reference.label}:${reference.title}`)
    .join('|') + subjects.map(s => s.id + s.revision).join('|');
  const candidates = useMemo(() => {
    if (!mention) return [];
    const query = mention.query.trim().toLocaleLowerCase();
    const rows: EditorReference[] = subjects.map(s => ({ subject: s, nodeId: s.id, versionId: s.id, kind: 'image',
      title: '@' + s.handle, label: s.name, previewUrl: s.cover_item_id ? itemThumb(s.cover_item_id) : undefined }));
    if (tab === 'all') rows.unshift(...availableReferences);
    if (!query) return rows;
    return rows.filter(reference => (
      `${reference.label} ${reference.title} ${mentionKindLabel(reference.kind)} ${reference.text ?? ''}`
        .toLocaleLowerCase()
        .includes(query)
    ));
  }, [availableReferences, mention, subjects, tab]);

  useEffect(() => {
    previewRef.current = onPreviewReference;
  }, [onPreviewReference]);

  useEffect(() => {
    editingChangeRef.current = onEditingChange;
  }, [onEditingChange]);

  // 卸载时结束会话：宿主靠它解除「编辑中不保存」的挂起。
  useEffect(() => () => {
    if (!editingRef.current) return;
    editingRef.current = false;
    editingChangeRef.current?.(false);
  }, []);

  function setEditing(editing: boolean) {
    if (editingRef.current === editing) return;
    editingRef.current = editing;
    editingChangeRef.current?.(editing);
  }

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const focusVariables = autoFocusVariables && (!focusEnabledRef.current || !initializedRef.current || value !== lastEmittedRef.current);
    focusEnabledRef.current = autoFocusVariables;
    initializedRef.current = true;
    if (
      editor.contains(document.activeElement)
      && value === lastEmittedRef.current
      && referenceSignature === lastReferenceSignatureRef.current
    ) return;
    setHoveredReference(null);
    editor.replaceChildren(...promptNodes(value, referenceById, mentionsEnabled, subjects));
    lastEmittedRef.current = value;
    lastReferenceSignatureRef.current = referenceSignature;
    if (!focusVariables) return;
    // React Flow initially hides new nodes while measuring them. Keep the explicit
    // insertion request alive until its input is focusable; cancel on unmount/change.
    let frame: number | undefined;
    const focusWhenVisible = () => {
      const empty = [...editor.querySelectorAll<HTMLInputElement>('input[data-variable-name]')]
        .find(input => !hasPromptVariableContent(input.value));
      if (!empty) return;
      focusEmptyVariable(editor);
      if (document.activeElement !== empty) frame = requestAnimationFrame(focusWhenVisible);
    };
    focusWhenVisible();
    return () => { if (frame !== undefined) cancelAnimationFrame(frame); };
  }, [autoFocusVariables, mentionsEnabled, referenceById, referenceSignature, value, subjects]);

  useEffect(() => {
    if (!mentionsEnabled && subjectModel == null) closeMention();
  }, [mentionsEnabled, subjectModel]);

  function closeMention() {
    setMention(null);
    setTab('all');
    setActiveIndex(0);
  }

  function syncMention() {
    const editor = editorRef.current;
    if (!editor || variableInput(document.activeElement) || (subjectModel == null && (!mentionsEnabled || !availableReferences.length))) {
      closeMention();
      return;
    }
    const before = textBeforeCaret(editor);
    const match = /@([^\s@]*)$/.exec(before);
    if (!match) {
      closeMention();
      return;
    }
    const serializedBefore = serializedPromptBeforeCaret(editor);
    setMention({
      query: match[1] ?? '',
      rect: caretRect(editor),
      start: Math.max(0, serializedBefore.length - match[0].length),
      end: serializedBefore.length,
    });
    setActiveIndex(0);
  }

  function emit(next: string) {
    lastEmittedRef.current = next;
    onChange(next);
  }

  function showReferenceDetail(target: HTMLElement) {
    const nodeId = target.dataset.canvasMentionId;
    const reference = nodeId ? referenceById.get(nodeId) : undefined;
    if (!reference) return;
    const bounds = target.getBoundingClientRect();
    setHoveredReference({
      reference,
      left: bounds.left + bounds.width / 2,
      top: bounds.top - 8,
    });
  }

  function syncFromEditor() {
    const editor = editorRef.current;
    if (!editor) return;
    emit(serializePromptEditor(editor));
    syncMention();
  }

  function insertReference(reference: EditorReference) {
    const editor = editorRef.current;
    if (!editor || !mention) return;
    const current = serializePromptEditor(editor);
    const token = `${reference.subject ? subjectToken(reference.subject) : canvasMentionToken(reference.nodeId)} `;
    const next = `${current.slice(0, mention.start)}${token}${current.slice(mention.end)}`;
    const caretOffset = mention.start + token.length;
    const marked = `${next.slice(0, caretOffset)}\uFEFF${next.slice(caretOffset)}`;
    editor.replaceChildren(...promptNodes(marked, referenceById, mentionsEnabled, subjects));
    placeCaretAtMarker(editor);
    closeMention();
    emit(next);
  }

  return (
    <div className="relative min-w-0">
      {!value && !composing && placeholder && (
        <span className="pointer-events-none absolute left-3 top-3 text-sm leading-relaxed text-muted-foreground">
          {placeholder}
        </span>
      )}
      <div
        ref={editorRef}
        contentEditable={!disabled}
      aria-disabled={disabled}
        suppressContentEditableWarning
        role="combobox"
        aria-label="提示词"
        aria-autocomplete="list"
        aria-expanded={Boolean(mention && candidates.length)}
        aria-controls={mention && candidates.length ? menuId : undefined}
        aria-activedescendant={mention && candidates.length
          ? `${menuId}-option-${Math.min(activeIndex, candidates.length - 1)}`
          : undefined}
        className={cn(
          'min-h-28 w-full overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-transparent px-3 py-3 text-sm leading-relaxed text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring',
          showDisabledMentionHint && 'pb-11',
          className,
        )}
        onFocus={() => {
          setEditing(true);
          onFocus?.();
        }}
        onInput={event => {
          if (ime.composing()) return;
          syncVariableInput(event.currentTarget, event.target);
          syncFromEditor();
        }}
        onCompositionStart={() => {
          ime.compositionProps.onCompositionStart();
          setComposing(true);
        }}
        onCompositionEnd={event => {
          ime.compositionProps.onCompositionEnd();
          setComposing(false);
          syncVariableInput(event.currentTarget, event.target);
          syncFromEditor();
        }}
        onDragStart={event => {
          const chip = event.target instanceof Element
            ? event.target.closest<HTMLElement>('[data-canvas-mention-id]')
            : null;
          const nodeId = chip?.dataset.canvasMentionId;
          if (!chip || !nodeId) return;
          const sameNode = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-canvas-mention-id]')]
            .filter(element => element.dataset.canvasMentionId === nodeId);
          draggedChipRef.current = { nodeId, ordinal: sameNode.indexOf(chip) };
          setHoveredReference(null);
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', '');
        }}
        onDragOver={event => {
          if (!draggedChipRef.current) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
        }}
        onDrop={event => {
          const dragged = draggedChipRef.current;
          if (!dragged) return;
          // 浏览器默认的 drop 会把 chip 的 HTML 再复制一份进来；这里改成在文本层面挪 token。
          event.preventDefault();
          draggedChipRef.current = null;
          const editor = event.currentTarget;
          // 按下拖动时焦点落在 chip 上（它有 tabIndex）；先把焦点收回编辑器，否则删 chip 时
          // 同步触发的 blur 会重建整棵 DOM，落点和 chip 都失效。
          editor.focus({ preventScroll: true });
          const chip = [...editor.querySelectorAll<HTMLElement>('[data-canvas-mention-id]')]
            .filter(element => element.dataset.canvasMentionId === dragged.nodeId)[dragged.ordinal];
          const range = dropRangeAt(editor, event.clientX, event.clientY);
          if (!chip || !range) return;
          range.insertNode(document.createTextNode(DROP_MARKER));
          chip.remove();
          const token = canvasMentionToken(dragged.nodeId);
          const [before, after = ''] = serializePromptEditor(editor).split(DROP_MARKER);
          const next = `${before}${token}${after}`;
          editor.replaceChildren(...promptNodes(`${before}${token}\uFEFF${after}`, referenceById, mentionsEnabled));
          placeCaretAtMarker(editor);
          emit(next);
        }}
        onDragEnd={() => { draggedChipRef.current = null; }}
        onCopy={event => {
          if (variableInput(event.target)) return;
          const selection = window.getSelection();
          if (!selection?.rangeCount) return;
          const fragment = document.createElement('div');
          fragment.append(selection.getRangeAt(0).cloneContents());
          event.clipboardData.setData('text/plain', readablePromptVariables(serializePromptEditor(fragment)));
          event.preventDefault();
        }}
        onPaste={event => {
          if (variableInput(event.target)) return;
          event.preventDefault();
          const text = event.clipboardData.getData('text/plain');
          if (typeof document.execCommand === 'function') {
            document.execCommand('insertText', false, text);
          } else {
            const selection = window.getSelection();
            if (!selection?.rangeCount) return;
            const range = selection.getRangeAt(0);
            if (!event.currentTarget.contains(range.commonAncestorContainer)) return;
            range.deleteContents();
            const node = document.createTextNode(text);
            range.insertNode(node);
            range.setStartAfter(node);
            range.collapse(true);
          }
          syncFromEditor();
        }}
        onClick={event => {
          const target = event.target instanceof Element
            ? event.target.closest<HTMLElement>('[data-canvas-mention-id]')
            : null;
          const reference = target?.dataset.canvasMentionId
            ? referenceById.get(target.dataset.canvasMentionId)
            : undefined;
          if (!reference || reference.kind === 'text') return;
          event.preventDefault();
          event.stopPropagation();
          previewRef.current?.(reference);
        }}
        onMouseOver={event => {
          const target = event.target instanceof Element
            ? event.target.closest<HTMLElement>('[data-canvas-mention-id]')
            : null;
          if (target) showReferenceDetail(target);
        }}
        onMouseOut={event => {
          const target = event.target instanceof Element
            ? event.target.closest<HTMLElement>('[data-canvas-mention-id]')
            : null;
          if (!target) return;
          if (event.relatedTarget instanceof Node && target.contains(event.relatedTarget)) return;
          setHoveredReference(null);
        }}
        onFocusCapture={event => {
          const target = event.target instanceof Element
            ? event.target.closest<HTMLElement>('[data-canvas-mention-id]')
            : null;
          if (target) showReferenceDetail(target);
        }}
        onBlurCapture={event => {
          const target = event.target instanceof Element
            ? event.target.closest<HTMLElement>('[data-canvas-mention-id]')
            : null;
          if (target) setHoveredReference(null);
        }}
        onScroll={() => setHoveredReference(null)}
        onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
          event.stopPropagation();
          if (variableInput(event.target)) return;
          // 输入法确认候选的 Enter、取消拼音的 Esc 都不是命令。
          if (ime.isComposing(event)) return;
          if (mention && candidates.length) {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setActiveIndex(index => (index + 1) % candidates.length);
              return;
            }
            if (event.key === 'ArrowUp') {
              event.preventDefault();
              setActiveIndex(index => (index - 1 + candidates.length) % candidates.length);
              return;
            }
            if (event.key === 'Enter') {
              event.preventDefault();
              insertReference(candidates[Math.min(activeIndex, candidates.length - 1)]);
              return;
            }
            if (event.key === 'Escape') {
              event.preventDefault();
              closeMention();
              return;
            }
          }
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && onSubmit) {
            event.preventDefault();
            onSubmit();
            return;
          }
          if (
            (event.key === 'Backspace' || event.key === 'Delete')
            && deleteAdjacentMention(event.key)
          ) {
            event.preventDefault();
            requestAnimationFrame(syncFromEditor);
          }
        }}
        onKeyUp={event => {
          // 拼音字母要到 compositionend 才同步，组合期间不按半成品过滤 @ 候选。
          if (variableInput(event.target) || ime.isComposing(event)) return;
          if (
            mentionsEnabled
            && (event.key.length === 1 || event.key === 'Backspace' || event.key === 'Delete')
          ) {
            syncMention();
          }
        }}
        onBlur={event => {
          if (
            event.relatedTarget instanceof Node
            && event.currentTarget.contains(event.relatedTarget)
          ) return;
          setHoveredReference(null);
          // 切应用、切标签、输入法候选窗都会让编辑器失焦，但整个 document 也没有焦点。
          // 那不是编辑结束：既不重建 DOM（会删掉光标所在节点、丢掉组合中的文字），也不结束会话。
          if (!window.document.hasFocus()) return;
          const editor = editorRef.current;
          if (editor) {
            editor.replaceChildren(...promptNodes(
              lastEmittedRef.current,
              referenceById,
              mentionsEnabled, subjects,
            ));
          }
          window.setTimeout(closeMention, 120);
          setEditing(false);
        }}
      />
      {subjectModel != null && <SubjectFeedback prompt={value} model={subjectModel} mode={subjectMode} frameMode={subjectFrameMode} explicit={references.filter(r => r.kind === 'image').length} rows={subjects} />}
      {showDisabledMentionHint && (
        <span className="pointer-events-none absolute bottom-2 left-3 rounded-md bg-secondary px-2 py-1 text-xs text-muted-foreground">
          {disabledMentionHint}
        </span>
      )}
      {mention && (candidates.length > 0 || subjects.length > 0) && (
        <CanvasMentionMenu
          tabs={subjectModel != null && <MentionTabs value={tab} change={v => { setTab(v); setActiveIndex(0); }} />}
          anchor={mention.rect}
          menuId={menuId}
          references={candidates}
          activeIndex={Math.min(activeIndex, candidates.length - 1)}
          onSelect={insertReference}
        />
      )}
      {hoveredReference && <CanvasMaterialHoverDetail {...hoveredReference} />}
    </div>
  );
}

function CanvasMentionMenu({
  tabs,
  anchor,
  menuId,
  references,
  activeIndex,
  onSelect,
}: {
  tabs: React.ReactNode;
  anchor: DOMRect | null;
  menuId: string;
  references: readonly CanvasMentionReference[];
  activeIndex: number;
  onSelect: (reference: CanvasMentionReference) => void;
}) {
  const selectedRef = useRef(false);
  const activeRef = useRef<HTMLButtonElement>(null);
  const fallback = new DOMRect(16, 16, 0, 0);
  const rect = anchor ?? fallback;
  const width = 288;
  const height = Math.min(240, references.length * 52 + 8);
  const gap = 8;
  const left = clamp(rect.left, 8, Math.max(8, window.innerWidth - width - 8));
  const above = rect.bottom + gap + height > window.innerHeight && rect.top > height + gap;
  const top = above ? rect.top - gap - height : rect.bottom + gap;

  useEffect(() => {
    activeRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex]);

  // 出现时从输入光标一侧 4px 淡入（150ms）；选中后直接收起，不拖慢插入。
  // 只在挂载时播：之后候选变化、位置变化都原地更新。
  const menuRef = useRef<HTMLDivElement>(null);
  const openedAbove = useRef(above);
  useLayoutEffect(() => {
    const element = menuRef.current;
    if (!element || !motionAvailable()) return;
    const offset = prefersReducedMotion() ? 0 : openedAbove.current ? 4 : -4;
    clearOnFinish(
      animate(element, { opacity: [0, 1], y: [offset, 0] }, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle }),
      element,
    );
  }, []);

  function select(reference: CanvasMentionReference) {
    if (selectedRef.current) return;
    selectedRef.current = true;
    onSelect(reference);
  }

  return createPortal(
    <div
      ref={menuRef}
      data-canvas-prompt-menu="true"
      className="fixed z-50 max-h-60 w-72 overflow-y-auto rounded-xl border border-border bg-card p-1"
      style={{ left, top }}
      onPointerDown={(event: PointerEvent<HTMLDivElement>) => event.stopPropagation()}
    >
      {tabs}
      <div
        id={menuId}
        role="listbox"
        aria-label="引用已连接内容"
        data-canvas-mention-menu="true"
        className="grid gap-y-1 rounded-lg bg-popover"
      >
        {references.map((reference, index) => (
          <Button variant="bare"
            id={`${menuId}-option-${index}`}
            key={reference.nodeId}
            ref={index === activeIndex ? activeRef : undefined}
            type="button"
            tabIndex={-1}
            role="option"
            aria-selected={index === activeIndex}
            aria-label={`${reference.label} ${reference.title}`}
            className="flex h-12 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-xs text-foreground transition-colors hover:bg-secondary/60 aria-selected:bg-secondary aria-selected:ring-1 aria-selected:ring-primary/60"
            onPointerDown={event => {
              event.preventDefault();
              event.stopPropagation();
              select(reference);
            }}
          >
            <MentionPreview reference={reference} />
            <span className="min-w-0 flex-1">
              <span className="block font-medium">{reference.label}</span>
              <span className="block truncate text-muted-foreground">{reference.text || reference.title}</span>
            </span>
          </Button>
        ))}
      </div>
    </div>,
    document.body,
  );
}

function MentionPreview({ reference }: { reference: CanvasMentionReference }) {
  if (reference.kind === 'image' && reference.previewUrl) {
    return <img src={reference.previewUrl} alt="" className="size-9 shrink-0 rounded-md object-cover" />;
  }
  if (reference.kind === 'video' && reference.previewUrl) {
    return <video src={reference.previewUrl} className="size-9 shrink-0 rounded-md bg-black object-cover" muted preload="metadata" />;
  }
  const Icon = reference.kind === 'audio'
    ? AudioFileIcon
    : reference.kind === 'video'
      ? VideoFileIcon
      : reference.kind === 'image'
        ? ImageFileIcon
        : TextFileIcon;
  return (
    <span className="grid size-9 shrink-0 place-items-center rounded-md bg-secondary text-muted-foreground">
      <Icon aria-hidden="true" />
    </span>
  );
}

function promptNodes(
  value: string,
  references: ReadonlyMap<string, CanvasMentionReference>,
  mentionsEnabled = true,
  subjects: LibrarySubject[] = [],
): Node[] {
  return variablePromptNodes(value, text => withSubjectChips(text, subjects, 'canvas', part => mentionNodes(part, references, mentionsEnabled)));
}

function mentionNodes(value: string, references: ReadonlyMap<string, CanvasMentionReference>, mentionsEnabled: boolean): Node[] {
  if (!mentionsEnabled) return [document.createTextNode(value)];
  const nodes: Node[] = [];
  let lastIndex = 0;
  for (const match of canvasMentionMatches(value)) {
    if (match.index > lastIndex) nodes.push(document.createTextNode(value.slice(lastIndex, match.index)));
    const reference = references.get(match.nodeId);
    if (reference) nodes.push(mentionChip(reference));
    lastIndex = match.index + match.token.length;
  }
  if (lastIndex < value.length) nodes.push(document.createTextNode(value.slice(lastIndex)));
  return nodes.length ? nodes : [document.createTextNode('')];
}

function mentionChip(reference: CanvasMentionReference): HTMLElement {
  const id = reference.nodeId;
  const wrapper = document.createElement('span');
  wrapper.setAttribute('contenteditable', 'false');
  wrapper.draggable = true;
  wrapper.tabIndex = 0;
  wrapper.dataset.canvasMentionId = id;
  wrapper.dataset.canvasMentionToken = canvasMentionToken(id);
  wrapper.className = 'mx-0.5 inline-flex h-7 max-w-40 cursor-grab items-center gap-1 overflow-hidden rounded-md border border-border bg-secondary px-1.5 align-middle text-xs leading-none text-foreground active:cursor-grabbing';
  wrapper.setAttribute('aria-describedby', `canvas-material-detail-${id}`);
  wrapper.setAttribute('aria-label', `引用${mentionKindLabel(reference.kind)}：${reference.title}`);
  wrapper.title = `${reference.label} · ${reference.title}`;
  if (reference.kind === 'image' && reference.previewUrl) {
    const image = document.createElement('img');
    image.src = reference.previewUrl;
    image.alt = '';
    image.className = 'size-5 shrink-0 rounded object-cover';
    wrapper.append(image);
  }
  const label = document.createElement('span');
  label.className = 'truncate';
  label.textContent = reference.label;
  wrapper.append(label);
  return wrapper;
}

export function serializePromptEditor(editor: HTMLElement): string {
  return editorText(editor.childNodes, element => element.dataset.promptVariable
    || element.dataset.subjectToken
    || element.dataset.canvasMentionToken
    || null).replace(/\uFEFF/g, '');
}

function textBeforeCaret(editor: HTMLElement): string {
  const selection = window.getSelection();
  if (!selection?.rangeCount) return '';
  const range = selection.getRangeAt(0).cloneRange();
  if (!editor.contains(range.startContainer) && range.startContainer !== editor) return '';
  range.setStart(editor, 0);
  return range.toString();
}

function caretRect(editor: HTMLElement): DOMRect | null {
  const selection = window.getSelection();
  if (!selection?.rangeCount) return editor.getBoundingClientRect();
  const range = selection.getRangeAt(0).cloneRange();
  range.collapse(true);
  return typeof range.getBoundingClientRect === 'function'
    ? range.getBoundingClientRect()
    : editor.getBoundingClientRect();
}

function serializedPromptBeforeCaret(editor: HTMLElement): string {
  const selection = window.getSelection();
  if (!selection?.rangeCount) return '';
  const range = selection.getRangeAt(0).cloneRange();
  if (!editor.contains(range.startContainer) && range.startContainer !== editor) return '';
  range.setStart(editor, 0);
  const fragment = range.cloneContents();
  const container = document.createElement('div');
  container.append(fragment);
  return serializePromptEditor(container);
}

function placeCaretAtMarker(editor: HTMLElement) {
  const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const value = node.textContent ?? '';
    const markerIndex = value.indexOf('\uFEFF');
    if (markerIndex >= 0) {
      node.textContent = `${value.slice(0, markerIndex)}${value.slice(markerIndex + 1)}`;
      const range = document.createRange();
      range.setStart(node, markerIndex);
      range.collapse(true);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      return;
    }
    node = walker.nextNode();
  }
}

function deleteAdjacentMention(key: string): boolean {
  const selection = window.getSelection();
  if (!selection?.rangeCount || !selection.isCollapsed) return false;
  const range = selection.getRangeAt(0);
  const previous = key === 'Backspace';
  const target = adjacentMention(range, previous);
  if (!target) return false;
  const caret = document.createTextNode('');
  target.replaceWith(caret);
  range.setStart(caret, 0);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
  return true;
}

function adjacentMention(range: Range, previous: boolean): HTMLElement | null {
  const container = range.startContainer;
  const offset = range.startOffset;
  if (container.nodeType === Node.TEXT_NODE) {
    const text = container.textContent ?? '';
    if ((previous && offset > 0) || (!previous && offset < text.length)) return null;
    return findMentionSibling(container, previous);
  }
  const children = Array.from(container.childNodes);
  return findMentionSibling(children[previous ? offset - 1 : offset] ?? container, previous, true);
}

const DROP_MARKER = '\uE000';

/** 拖放落点对应的插入位置，精确到字与字之间；落在 chip / 变量块上时放到它后面。 */
function dropRangeAt(editor: HTMLElement, x: number, y: number): Range | null {
  let range: Range | null = null;
  if (typeof document.caretRangeFromPoint === 'function') {
    range = document.caretRangeFromPoint(x, y);
  } else if (typeof document.caretPositionFromPoint === 'function') {
    const position = document.caretPositionFromPoint(x, y);
    if (position) {
      range = document.createRange();
      range.setStart(position.offsetNode, position.offset);
      range.collapse(true);
    }
  }
  if (!range || !editor.contains(range.startContainer)) return null;
  const container = range.startContainer instanceof Element
    ? range.startContainer
    : range.startContainer.parentElement;
  const atomic = container?.closest<HTMLElement>('[data-canvas-mention-id], [data-prompt-variable]');
  if (atomic && editor.contains(atomic)) {
    range.setStartAfter(atomic);
    range.collapse(true);
  }
  return range;
}

function findMentionSibling(node: Node, previous: boolean, includeSelf = false): HTMLElement | null {
  let current: Node | null = includeSelf ? node : previous ? node.previousSibling : node.nextSibling;
  while (current && current.nodeType === Node.TEXT_NODE && !(current.textContent ?? '').trim()) {
    current = previous ? current.previousSibling : current.nextSibling;
  }
  return current instanceof HTMLElement && (current.dataset.canvasMentionId || current.dataset.promptVariable) ? current : null;
}
