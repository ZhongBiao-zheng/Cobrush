import { useRef } from 'react';
import { Button } from '@/components/ui/button';
import { AiIcon, ArrowToolIcon } from '@/components/ui/icons';
import { animate, clearOnFinish, MOTION_DURATION, MOTION_EASE, useAnimateOnChange } from '@/lib/motion';

const SUGGESTION_LINE = /^(?:[-*•]\s*|\d+[.)、]\s*)?(?:→|->|⇒)\s*(.+)$/;
const MAX_SUGGESTIONS = 3;

/** 追问块之后允许跟的结语：最多 2 行、每行不超过 40 字（模型偶尔在追问后补一句收尾，不该让整组追问失效）。 */
const MAX_TRAILING_LINES = 2;
const MAX_TRAILING_CHARS = 40;

/** 回复末尾连续的 `→ ` 行是推荐追问（约定见 agent_instructions.CORE「汇报」），从正文里剥离；正文中间的箭头行不算。
 *  追问块后面跟了一两句短结语时，追问照样认，结语放回正文末尾；这种情况下追问块前面必须有正文。 */
export function parseAgentReply(raw: string): { body: string; suggestions: string[] } {
  const lines = raw.trimEnd().split('\n');
  const trailing: string[] = [];
  let end = lines.length;
  // 先跳过末尾最多两行短结语（遇到箭头行就停）。
  while (end > 0 && trailing.length < MAX_TRAILING_LINES) {
    const trimmed = lines[end - 1].trim();
    if (!trimmed) { end -= 1; continue; }
    if (SUGGESTION_LINE.test(trimmed) || [...trimmed].length > MAX_TRAILING_CHARS) break;
    trailing.unshift(lines[end - 1]);
    end -= 1;
  }
  const suggestions: string[] = [];
  while (end > 0) {
    const trimmed = lines[end - 1].trim();
    const match = trimmed.match(SUGGESTION_LINE);
    if (match) suggestions.unshift(match[1].trim());
    else if (trimmed) break;
    end -= 1;
  }
  // 有结语时：没找到追问块，或追问块前没有正文（「→ 一\n正文在后」是正文），整段原样当正文。
  if (trailing.length && (!suggestions.length || !lines.slice(0, end).some(line => line.trim()))) {
    return { body: raw.trim(), suggestions: [] };
  }
  const body = [...lines.slice(0, end), ...trailing].join('\n').trim();
  return { body, suggestions: suggestions.slice(0, MAX_SUGGESTIONS) };
}

/** 画布面板与创作台时间线共用的「继续探索」。一轮结束、追问出现（或换了一组）时淡入并上移 4px，
 *  减弱动态效果时只淡入；打开时已有的不播。 */
export function AgentSuggestions({ suggestions, onPick }: { suggestions: string[]; onPick: (text: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useAnimateOnChange(suggestions.join('\n'), (value, _previous, reduced) => {
    const element = ref.current;
    if (!value || !element) return;
    const keyframes = reduced ? { opacity: [0, 1] } : { opacity: [0, 1], y: [4, 0] };
    clearOnFinish(animate(element, keyframes, { duration: MOTION_DURATION.base, ease: MOTION_EASE.out }), element);
  }, { keepWhenReduced: true });
  if (suggestions.length === 0) return null;
  return (
    <div ref={ref} aria-label="推荐追问" className="flex max-w-[640px] flex-col items-stretch pt-2">
      <span className="flex items-center gap-1.5 pb-1 text-xs text-subtle-foreground">
        <AiIcon size="sm" />继续探索
      </span>
      {/* 竖排轻量文字行（参考 Grok / Searchable 的 follow-ups）：整行可点，悬停只提亮文字。 */}
      <ul className="divide-y divide-border/60">
        {suggestions.map((text, idx) => (
          <li key={idx}>
            <Button
              variant="ghost"
              size="sm"
              type="button"
              onClick={() => onPick(text)}
              className="group h-auto w-full justify-start gap-2 rounded-md px-0 py-2 text-left text-sm font-normal text-muted-foreground hover:border-transparent hover:bg-transparent hover:text-foreground"
            >
              <ArrowToolIcon size="sm" className="shrink-0 text-subtle-foreground transition-colors group-hover:text-primary" />
              <span className="min-w-0 flex-1">{text}</span>
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}
