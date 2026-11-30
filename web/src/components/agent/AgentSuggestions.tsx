import { useRef } from 'react';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { useRetained } from '@/components/ui/retained';
import { AiIcon, ArrowToolIcon } from '@/components/ui/icons';
import { animate, clearOnFinish, MOTION_DURATION, MOTION_EASE, useAnimateOnChange } from '@/lib/motion';
import { cn } from '@/lib/utils';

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

/** 画布面板与创作台时间线共用的「继续探索」。一轮结束、追问出现时从 0 高度展开（Collapse，不另叠淡入位移）；
 *  发出下一条消息、追问清空时收起，收起期间沿用最后一组；打开时已有的直接在位。换了一组时新内容原位淡入（fast）。
 *  className 加在内容上（默认 pt-2，与上方隔开）。 */
export function AgentSuggestions({ suggestions, onPick, className }: {
  suggestions: string[];
  onPick: (text: string) => void;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const shown = useRetained(suggestions.length > 0 ? suggestions : null);
  useAnimateOnChange(suggestions.join('\n'), (value, previous) => {
    const element = ref.current;
    if (!value || !previous || !element) return;
    clearOnFinish(animate(element, { opacity: [0, 1] }, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle }), element, ['opacity']);
  }, { keepWhenReduced: true });
  return (
    <Collapse open={suggestions.length > 0}>
      {shown && (
        <div ref={ref} aria-label="推荐追问" className={cn('flex flex-col items-start gap-2 pt-2', className)}>
          <span className="flex items-center gap-1.5 text-xs text-subtle-foreground">
            <AiIcon size="sm" />继续探索
          </span>
          <div className="flex flex-wrap items-center gap-2">
            {shown.map((text, idx) => (
              <Button
                key={idx}
                variant="outline"
                size="sm"
                type="button"
                onClick={() => onPick(text)}
                className="group h-auto rounded-full border-border bg-card/70 px-3.5 py-1.5 text-left text-xs font-normal text-muted-foreground transition-colors hover:border-primary/50 hover:bg-secondary/70 hover:text-foreground"
              >
                <span>{text}</span>
                <ArrowToolIcon size="sm" className="ml-1 shrink-0 text-subtle-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-primary" />
              </Button>
            ))}
          </div>
        </div>
      )}
    </Collapse>
  );
}
