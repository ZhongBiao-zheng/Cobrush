import { useState } from 'react';
import { Button } from '@/components/ui/button';
import type { CanvasAgentChoices } from '@/schema/canvas';

/** 主体判断不了时 Agent 给的选项（ask_user_choice）；点选即把选项作为下一条消息发出，发出后整组不可再点。 */
export function AgentChoices({ choices, onPick }: { choices: CanvasAgentChoices; onPick: (text: string) => Promise<boolean> | void }) {
  const [picked, setPicked] = useState<number | null>(null);
  return (
    <div aria-label="选项" className="flex flex-col items-start gap-2 pt-2">
      <p className="text-sm text-foreground">{choices.question}</p>
      <div className="flex flex-wrap gap-2">
        {choices.options.map((option, index) => (
          <Button
            key={index}
            type="button"
            variant={index === choices.recommended ? 'secondary' : 'outline'}
            size="sm"
            disabled={picked !== null}
            onClick={async () => {
              setPicked(index);
              if (await onPick(option.label) === false) setPicked(null);
            }}
            className="h-auto flex-col items-start gap-0.5 rounded-xl px-3.5 py-2 text-left text-xs font-normal"
          >
            <span className="text-foreground">{option.label}</span>
            {option.detail && <span className="text-muted-foreground">{option.detail}</span>}
          </Button>
        ))}
      </div>
    </div>
  );
}
