import { Children, createContext, Fragment, memo, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { animate, clearOnFinish, MOTION_DURATION, MOTION_EASE, MOTION_SPLIT_STAGGER, motionAvailable, prefersReducedMotion } from '@/lib/motion';
import { cn } from '@/lib/utils';
import { usePlugins } from '@/plugin-host/registry';
import type { PluginEntry } from '@/schema/plugins';
import ReactMarkdown, { type Components } from 'react-markdown';

// 与服务端 canvas_agent_runtime.READ_LABELS 同名同字：只读工具的消息正文就是这个标签，相同则不重复显示。
export const TOOL_LABELS: Record<string, string> = {
  model: '对话模型',
  search_library: '查找参考素材',
  get_canvas: '读取画布',
  list_models: '查看可用模型',
  apply_changes: '修改画布',
  run_group: '整体执行',
  list_templates: '查看模板',
  add_template: '添加模板',
  run_generation: '生成',
  run_generations: '批量生成',
  update_plan: '更新待办',
  get_run: '查询生成进度',
  read_media: '读取媒体信息',
  read_video_frames: '查看视频画面',
  check_run: '核对生成结果',
  wait_for_run: '等待生成结果',
  wait_for_runs: '等待多个生成结果',
  search_team: '查找团队库参考',
  read_spec: '读取类别规范',
  append_lesson: '记录项目经验',
  load_skill: '读取技能',
  read_skill_file: '读取技能文件',
};

export function agentToolLabels(plugins: readonly PluginEntry[]): Record<string, string> {
  const labels = { ...TOOL_LABELS };
  for (const { manifest } of plugins) {
    if (!manifest) continue;
    for (const tool of manifest.contributes.agent_tools ?? []) {
      labels[`plugin_${manifest.id.replace(/-/g, '_')}_${tool.name}`] = manifest.name;
    }
  }
  return labels;
}

export function useAgentToolLabels() {
  const plugins = usePlugins();
  return useMemo(() => agentToolLabels(plugins), [plugins]);
}

/** 运行中的工具状态行：运行态「{动宾短语}…」，下一段文字到达后原位换成完成态「已{动宾短语}」。
 *  TOOL_LABELS 与服务端同名同字不能改，这里只换状态行的说法：对话模型说「思考中」，插件说「调用 X」。 */
export function agentToolStatusLabel(tool: string, labels: Record<string, string>, running: boolean): string {
  if (tool === 'model') return running ? '思考中…' : '已思考';
  if (tool === 'run_generation') return running ? '提交生成…' : '已提交生成';
  const label = labels[tool] ?? tool;
  if (tool.startsWith('plugin_')) return running ? `调用 ${label}…` : `已执行 ${label}`;
  return running ? `${label}…` : `已${label}`;
}

/** 模型回复常带 Markdown：标题压到正文字号，面板里只用 sm / xs 两档。
 *  memo：历史消息的文本不变就不重新解析，流式输出时只有正在增长的尾段重算。 */
export const AgentMarkdown = memo(function AgentMarkdown({ text }: { text: string }) {
  return (
    <div className="break-words text-sm">
      <ReactMarkdown components={MARKDOWN_COMPONENTS}>{text}</ReactMarkdown>
    </div>
  );
});

// 分镜、台词常用单换行分行。react-markdown 的硬换行同时输出 <br> 和换行符，只显示一次。
const paragraphClass = 'my-2 whitespace-pre-line first:mt-0 last:mb-0 [&_br]:hidden';

const MARKDOWN_COMPONENTS: Components = {
  h1: ({ node: _node, ...props }) => <p className="my-2 font-medium first:mt-0" {...props} />,
  h2: ({ node: _node, ...props }) => <p className="my-2 font-medium first:mt-0" {...props} />,
  h3: ({ node: _node, ...props }) => <p className="my-2 font-medium first:mt-0" {...props} />,
  p: ({ node: _node, ...props }) => <p className={paragraphClass} {...props} />,
  ul: ({ node: _node, ...props }) => <ul className="my-2 list-disc space-y-0.5 pl-4" {...props} />,
  ol: ({ node: _node, ...props }) => <ol className="my-2 list-decimal space-y-0.5 pl-4" {...props} />,
  code: ({ node: _node, ...props }) => <code className="rounded bg-secondary px-1 text-xs" {...props} />,
  pre: ({ node: _node, ...props }) => <pre className="my-2 overflow-x-auto rounded-md bg-secondary p-2 text-xs" {...props} />,
  a: ({ node: _node, ...props }) => <a className="text-primary underline underline-offset-2" target="_blank" rel="noreferrer" {...props} />,
};

/** 流式输出的末尾标记：渲染成一个静态小圆点（.agent-stream-dot），只标出「还在写」。用私用区字符，正文里不会出现。 */
const STREAM_CURSOR = '\uE000';
/** 切词：光标单独一段；中日韩逐字；其余按空白分词；空白原样保留。 */
const STREAM_TOKENS = /\uE000|[\u3000-\u9fff\uf900-\ufaff\uff00-\uffef]|[^\s\u3000-\u9fff\uf900-\ufaff\uff00-\uffef\uE000]+|\s+/g;

/** 一个流式实例自己的节拍：同批新词的错峰排队、末尾圆点上次的位置。每个实例一份，并发或先后的两段回复互不干扰。 */
interface StreamClock {
  nextWordSlot: number;
  lastDot: { parent: Element | null; x: number; y: number } | null;
}

/** done：这段流已经结束（最终正文接手了这个实例），末尾圆点淡出，不再有新的光标位置。
 *  quiet：这一帧是改写前文后的整体重画（整段一起短淡入），此刻挂上的词不再逐个显影。 */
const StreamContext = createContext<{ clock: StreamClock; done: boolean; quiet: boolean } | null>(null);

/** 正在写的段落：每个词包一层 span，key 是它在这段文字里的序号——已经出现的词重渲染时保持同一个元素，
 *  只有新到的词挂载时播一次显影（透明、2px 模糊到清晰），不会整行反复重播。 */
function streamWords(children: ReactNode): ReactNode {
  return Children.map(children, child => {
    if (typeof child !== 'string') return child;
    const tokens = child.match(STREAM_TOKENS) ?? [];
    return <Fragment>{tokens.map((token, index) => token === STREAM_CURSOR
      ? <StreamDot key="cursor" />
      : /^\s+$/.test(token) ? token : <StreamWord key={index}>{token}</StreamWord>)}</Fragment>;
  });
}

/** 同一批到达的词依次错开显影（每词 20ms），积压最多 150ms：大段一次到达也不拖尾，圆点不会跑在看得见的字前面太远。 */
const WORD_STAGGER_MS = MOTION_SPLIT_STAGGER * 1000;
const MAX_STAGGER_LAG_MS = MOTION_DURATION.fast * 1000;

function StreamWord({ children }: { children: ReactNode }) {
  const stream = useContext(StreamContext);
  // 改写前文后整体重画时挂上的词不显影（由外层整体淡入）；只在挂载时定一次，之后追加文字时也不补播。
  const [quiet] = useState(() => Boolean(stream?.quiet));
  // 只在挂载时排一次队：重渲染不改 delay，已显影的词不受影响。
  const [delay] = useState(() => {
    if (!stream || stream.quiet) return 0;
    const now = performance.now();
    const slot = Math.min(Math.max(now, stream.clock.nextWordSlot + WORD_STAGGER_MS), now + MAX_STAGGER_LAG_MS);
    stream.clock.nextWordSlot = slot;
    return Math.round(slot - now);
  });
  if (quiet) return <span>{children}</span>;
  return <span className="agent-word-in" style={delay ? { animationDelay: `${delay}ms` } : undefined}>{children}</span>;
}

/** 末尾圆点：位置变了就从旧位置滑过去（fast），换行、跳到新段落太远时直接到位；流结束时原地淡出。 */
const DOT_GLIDE_MAX_PX = 240;

function StreamDot() {
  const stream = useContext(StreamContext);
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const dot = ref.current;
    if (!dot || !stream) return;
    const position = { parent: dot.offsetParent, x: dot.offsetLeft, y: dot.offsetTop };
    const previous = stream.clock.lastDot;
    stream.clock.lastDot = position;
    if (!previous || previous.parent !== position.parent || !motionAvailable() || prefersReducedMotion()) return;
    const dx = previous.x - position.x;
    const dy = previous.y - position.y;
    if ((dx === 0 && dy === 0) || Math.hypot(dx, dy) > DOT_GLIDE_MAX_PX) return;
    animate(dot, { x: [dx, 0], y: [dy, 0] }, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.out });
  });
  return <span ref={ref} aria-hidden="true" className={cn('agent-stream-dot transition-opacity', stream?.done && 'opacity-0')} />;
}

const STREAMING_COMPONENTS: Components = {
  ...MARKDOWN_COMPONENTS,
  h1: ({ node: _node, children, ...props }) => <p className="my-2 font-medium first:mt-0" {...props}>{streamWords(children)}</p>,
  h2: ({ node: _node, children, ...props }) => <p className="my-2 font-medium first:mt-0" {...props}>{streamWords(children)}</p>,
  h3: ({ node: _node, children, ...props }) => <p className="my-2 font-medium first:mt-0" {...props}>{streamWords(children)}</p>,
  p: ({ node: _node, children, ...props }) => <p className={paragraphClass} {...props}>{streamWords(children)}</p>,
  li: ({ node: _node, children, ...props }) => <li {...props}>{streamWords(children)}</li>,
  strong: ({ node: _node, children, ...props }) => <strong {...props}>{streamWords(children)}</strong>,
  em: ({ node: _node, children, ...props }) => <em {...props}>{streamWords(children)}</em>,
  code: ({ node: _node, children, ...props }) => <code className="rounded bg-secondary px-1 text-xs" {...props}>
    {Children.map(children, child => typeof child === 'string' ? child.replaceAll(STREAM_CURSOR, '') : child)}
  </code>,
};

/** 流式分段的扫描进度：只向前推进，每次只看新到的完整行。 */
export interface StreamingMarkdownScan {
  text: string;
  /** 已扫描到的位置，总在行首。 */
  offset: number;
  /** 未闭合的代码围栏：``` 或 ~~~ 及其长度，闭合围栏要同字符且不短于它。 */
  fence: { char: string; length: number } | null;
  /** 围栏外空行之后的位置：下一行确认是顶格的新块才成为切分点。 */
  pendingBoundary: number | null;
  /** 围栏外最近一个非空行是列表项、引用或引用定义：空行之后仍和它放在同一个解析单元里。 */
  previousJoins: boolean;
  /** 已确认的切分点：之前的部分不会再变。 */
  boundary: number;
  /** 依次确认过的全部切分点（最后一个就是 boundary）：流式渲染按它分段。 */
  boundaries: readonly number[];
}

const FENCE_PATTERN = /^\s*(`{3,}|~{3,})(.*)$/;
/** 与空行前后的内容同属一个解析单元的行：列表项（松散列表的编号要连着数）、引用、引用定义（链接要找得到它）。 */
const JOINING_LINE = /^(?:[-*+](?:\s|$)|\d{1,9}[.)](?:\s|$)|>|\[[^\]]+\]:)/;
/** 还在写的行停在这些前缀上时，还看不出是不是列表项或引用定义（「1」可能是「1.」，「[x]」可能是「[x]:」）。 */
const UNDECIDED_PREFIX = /^(?:\d{1,9}|\[[^\]]*|\[[^\]]+\])$/;

function emptyScan(text: string): StreamingMarkdownScan {
  return { text, offset: 0, fence: null, pendingBoundary: null, previousJoins: false, boundary: 0, boundaries: [] };
}

/** 从上次的进度接着扫：文本只在末尾追加时不回头；不是追加（换了回复）就从头扫。
 *  切分点只落在围栏外的空行之后、且下一行顶格开始新块时；缩进续行（列表续段、缩进代码）不切。
 *  分段后每段独立解析，所以跨空行仍属同一结构的不切：下一行是列表项、引用或引用定义，或空行前是列表项、引用、引用定义。 */
export function scanStreamingMarkdown(text: string, previous?: StreamingMarkdownScan): StreamingMarkdownScan {
  const scan = previous && text.startsWith(previous.text) ? { ...previous, text } : emptyScan(text);
  let lineStart = scan.offset;
  for (let lineEnd = text.indexOf('\n', lineStart); lineEnd !== -1; lineEnd = text.indexOf('\n', lineStart)) {
    const line = text.slice(lineStart, lineEnd);
    const fence = FENCE_PATTERN.exec(line);
    if (scan.fence) {
      if (fence && fence[1][0] === scan.fence.char && fence[1].length >= scan.fence.length && !fence[2].trim()) {
        scan.fence = null;
      }
    } else if (!line.trim()) {
      scan.pendingBoundary = lineEnd + 1;
    } else {
      if (scan.pendingBoundary !== null && !/^\s/.test(line) && !scan.previousJoins && !JOINING_LINE.test(line)) {
        confirmBoundary(scan, scan.pendingBoundary);
      }
      scan.pendingBoundary = null;
      scan.previousJoins = !fence && JOINING_LINE.test(line.trimStart());
      // 反引号围栏的信息串里不能再有反引号，否则是行内代码。
      if (fence && !(fence[1][0] === '`' && fence[2].includes('`'))) {
        scan.fence = { char: fence[1][0], length: fence[1].length };
      }
    }
    lineStart = lineEnd + 1;
  }
  scan.offset = lineStart;
  // 正在写的行：一看得出是顶格的新块（不是列表项、引用、引用定义）就切，不必等整行写完。
  const partial = text.slice(lineStart);
  if (!scan.fence && scan.pendingBoundary !== null && !scan.previousJoins && partial && !/\s/.test(partial[0])
      && !JOINING_LINE.test(partial) && !UNDECIDED_PREFIX.test(partial)) {
    confirmBoundary(scan, scan.pendingBoundary);
    scan.pendingBoundary = null;
  }
  return scan;
}

function confirmBoundary(scan: StreamingMarkdownScan, boundary: number) {
  scan.boundary = boundary;
  scan.boundaries = [...scan.boundaries, boundary];
}

/** 切出已经写完的块：确认的切分点之前不会再变；未闭合的围栏整体留在尾段。 */
export function splitStreamingMarkdown(text: string, scan = scanStreamingMarkdown(text)): [stable: string, tail: string] {
  return [text.slice(0, scan.boundary).trimEnd(), text.slice(scan.boundary)];
}

/** 光标不能接在围栏行后面：「```」后面跟了字就不再是闭合围栏，整段会被当成没写完的代码。 */
const FENCE_LAST_LINE = /(?:^|\n)\s*(?:`{3,}|~{3,})[^\n]*$/;

/** 一段 Markdown 块。memo：写完的段落文字不再变，新数据到达时不重新解析。 */
const StreamSegment = memo(function StreamSegment({ text, cursor }: { text: string; cursor: boolean }) {
  return (
    <div className="break-words text-sm">
      <ReactMarkdown components={STREAMING_COMPONENTS}>{cursor && !FENCE_LAST_LINE.test(text) ? text + STREAM_CURSOR : text}</ReactMarkdown>
    </div>
  );
});

function sharedPrefixLength(a: string, b: string) {
  let index = 0;
  while (index < a.length && index < b.length && a[index] === b[index]) index += 1;
  return index;
}

/** 流式回复：按切分点分成一段段 Markdown 块，每段以起点位置为 key。服务端按块推送，每次只有最后一段重新解析。
 *  - 改写了已写完的段（改动落在最后一段之前）：各段起点都可能变，逐段重挂会让没改的后文重播显影；
 *    改为整段换一代 key 一起重画、词不逐个显影，外层整体 fast 淡入一次。
 *  - 一段写完（切分点前移）时它保持同一个元素：末尾还在显影的词照常播完，不会一下子变清晰；
 *    新的一段是新元素，第一批词从头显影，不会落进播完动画的旧 span 里蹦出来。
 *  - 词按序号保持同一元素，旧词不重播（见 streamWords）；末尾一个会滑动的小圆点。
 *  - done：一轮结束、最终正文接手同一个实例（见 AgentReplyBody）：相同的部分原样不动，多出来的部分照常显影，圆点淡出。 */
export function AgentStreamingMarkdown({ text, done = false }: { text: string; done?: boolean }) {
  const scanRef = useRef<StreamingMarkdownScan | undefined>(undefined);
  // 改写记录：第几代（段落 key 的前缀），以及改写后那一刻的正文（之后再追加的词照常显影）。
  const rewriteRef = useRef<{ generation: number; text: string | null }>({ generation: 0, text: null });
  const previousScan = scanRef.current;
  if (previousScan && !text.startsWith(previousScan.text) && sharedPrefixLength(previousScan.text, text) < previousScan.boundary) {
    rewriteRef.current = { generation: rewriteRef.current.generation + 1, text };
  }
  const scan = scanStreamingMarkdown(text, previousScan);
  scanRef.current = scan;
  const { generation } = rewriteRef.current;
  const quiet = rewriteRef.current.text === text;
  const [clock] = useState<StreamClock>(() => ({ nextWordSlot: 0, lastDot: null }));
  const stream = useMemo(() => ({ clock, done, quiet }), [clock, done, quiet]);
  const boxRef = useRef<HTMLDivElement>(null);
  const fadedGeneration = useRef(0);
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box || generation === fadedGeneration.current) return;
    fadedGeneration.current = generation;
    if (!motionAvailable()) return;
    clearOnFinish(animate(box, { opacity: [0, 1] }, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle }), box, ['opacity']);
  }, [generation]);
  const starts = [0, ...scan.boundaries];
  const segments = starts.map((start, index) => {
    const last = index === starts.length - 1;
    return { start, last, text: last ? text.slice(start) : text.slice(start, starts[index + 1]).trimEnd() };
  }).filter(segment => segment.last || segment.text);
  return (
    <StreamContext.Provider value={stream}>
      <div ref={boxRef} className="relative space-y-2">
        {segments.map(segment => <StreamSegment key={`${generation}:${segment.start}`} text={segment.text} cursor={segment.last} />)}
      </div>
    </StreamContext.Provider>
  );
}
