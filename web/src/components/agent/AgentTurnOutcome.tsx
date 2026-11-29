import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { formatGenerationCost } from '@/lib/generationCost';
import type { CanvasAgentChoices, CanvasAgentTurnResult } from '@/schema/canvas';

/** 一轮结束时程序核对出的生成事实（不是模型自述）；没有生成的轮次不显示。 */
export function turnResultLabel(result: CanvasAgentTurnResult | null | undefined): string | null {
  if (!result || result.status === 'no_generation') return null;
  const parts = [`提交 ${result.submitted}`, `成功 ${result.succeeded}`];
  if (result.failed > 0) parts.push(`失败 ${result.failed}`);
  if (result.running > 0) parts.push(`运行中 ${result.running}`);
  if (result.cost_cny !== null) parts.push(formatGenerationCost(result.cost_cny));
  return parts.join(' · ');
}

export function AgentTurnResult({ result }: { result: CanvasAgentTurnResult | null | undefined }) {
  const label = turnResultLabel(result);
  if (!label) return null;
  const failed = result?.status === 'error' || result?.status === 'incomplete';
  return <p className={`text-xs tabular-nums ${failed ? 'text-destructive' : 'text-subtle-foreground'}`}>{label}</p>;
}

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
