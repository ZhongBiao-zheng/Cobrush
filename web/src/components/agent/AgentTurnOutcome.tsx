import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { CheckIcon } from '@/components/ui/icons';
import { useRetained } from '@/components/ui/retained';
import { SwapIcon } from '@/components/ui/swap-icon';
import { cn } from '@/lib/utils';
import type { CanvasAgentChoices } from '@/schema/canvas';

/** 同一组选项的身份：会话重读后对象换了，内容没变就还是这一组（点选状态不丢）。 */
const choicesKey = (choices: CanvasAgentChoices) => [choices.question, ...choices.options.map(option => option.label)].join('\n');

/** 主体判断不了时 Agent 给的选项（ask_user_choice）；点选即把选项作为下一条消息发出，发出后整组不可再点，
 *  点中的那一项换上勾、保持高亮，其余变灰。一轮结束时从 0 高度展开；发出下一条消息、选项清空时收起，收起期间沿用最后一组。
 *  className 加在内容上（默认 pt-2）。 */
export function AgentChoices({ choices, onPick, className }: {
  choices: CanvasAgentChoices | null;
  onPick: (text: string) => Promise<boolean> | void;
  className?: string;
}) {
  const shown = useRetained(choices);
  const [picked, setPicked] = useState<{ key: string; index: number } | null>(null);
  const shownKey = shown ? choicesKey(shown) : null;
  const pickedIndex = picked && picked.key === shownKey ? picked.index : null;
  return (
    <Collapse open={choices !== null}>
      {shown && shownKey !== null && (
        <div aria-label="选项" className={cn('flex flex-col items-start gap-2 pt-2', className)}>
          <p className="text-sm text-foreground">{shown.question}</p>
          <div className="flex flex-wrap gap-2">
            {shown.options.map((option, index) => {
              const chosen = pickedIndex === index;
              return (
                <Button
                  key={index}
                  type="button"
                  variant={chosen || (pickedIndex === null && index === shown.recommended) ? 'secondary' : 'outline'}
                  size="sm"
                  disabled={pickedIndex !== null && !chosen}
                  aria-disabled={chosen || undefined}
                  aria-pressed={pickedIndex === null ? undefined : chosen}
                  onClick={async () => {
                    if (pickedIndex !== null) return;
                    setPicked({ key: shownKey, index });
                    if (await onPick(option.label) === false) setPicked(null);
                  }}
                  className={cn('h-auto flex-row items-start gap-1.5 rounded-xl px-3.5 py-2 text-left text-xs font-normal', chosen && 'cursor-default')}
                >
                  <span className="flex flex-col items-start gap-0.5">
                    <span className="text-foreground">{option.label}</span>
                    {option.detail && <span className="text-muted-foreground">{option.detail}</span>}
                  </span>
                  {/* 常驻、未选中时不显示：选中那一刻勾原位弹出（SwapIcon 首次挂载不播）。 */}
                  <SwapIcon swapKey={chosen} variant="pop" className={cn('mt-0.5 text-primary', !chosen && 'hidden')}><CheckIcon size="sm" /></SwapIcon>
                </Button>
              );
            })}
          </div>
        </div>
      )}
    </Collapse>
  );
}
