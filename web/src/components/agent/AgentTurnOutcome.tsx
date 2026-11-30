import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { CheckIcon } from '@/components/ui/icons';
import { useRetained } from '@/components/ui/retained';
import { SwapIcon } from '@/components/ui/swap-icon';
import { cn } from '@/lib/utils';
import type { CanvasAgentChoices } from '@/schema/canvas';

/** 主体判断不了时 Agent 给的选项（ask_user_choice）；点选即把选项作为下一条消息发出，发出后整组不可再点，
 *  点中的那一项换上勾、保持高亮，其余变灰。一轮结束时从 0 高度展开；发出下一条消息、选项清空时收起，收起期间沿用最后一组。
 *  askingId 标识这一次提问（会话 + 消息）：会话重读后对象换了、身份没变，点选状态不丢；
 *  换了一次提问（哪怕问题和选项一字不差）点选状态从头来。外层 Collapse 常驻，收起动画照常播。
 *  className 加在内容上（默认 pt-2）。 */
export function AgentChoices({ choices, askingId, onPick, className }: {
  choices: CanvasAgentChoices | null;
  askingId: string | null;
  onPick: (text: string) => Promise<boolean> | void;
  className?: string;
}) {
  const asking = choices && askingId ? { id: askingId, choices } : null;
  const shown = useRetained(asking);
  return (
    <Collapse open={asking !== null}>
      {shown && <ChoiceGroup key={shown.id} choices={shown.choices} onPick={onPick} className={className} />}
    </Collapse>
  );
}

function ChoiceGroup({ choices: shown, onPick, className }: {
  choices: CanvasAgentChoices;
  onPick: (text: string) => Promise<boolean> | void;
  className?: string;
}) {
  const [pickedIndex, setPickedIndex] = useState<number | null>(null);
  return (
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
                setPickedIndex(index);
                if (await onPick(option.label) === false) setPickedIndex(null);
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
  );
}
