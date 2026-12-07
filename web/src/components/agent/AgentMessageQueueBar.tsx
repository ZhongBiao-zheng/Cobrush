import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { ChevronDownIcon, DeleteIcon, EditIcon } from '@/components/ui/icons';
import { Hint } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type { EditingQueuedMessage, QueuedAgentMessage } from './useAgentMessageQueue';

/** 输入框上方的可折叠排队消息条：显示「N 条排队中」，支持取出编辑、取消编辑回队、删除。 */
export function AgentMessageQueueBar<T>({
  items,
  editing,
  pausedNotice,
  onPullToEdit,
  onCancelEdit,
  onRemove,
  onResumeNext,
  className,
}: {
  items: readonly QueuedAgentMessage<T>[];
  editing: EditingQueuedMessage<T> | null;
  pausedNotice?: string | null;
  onPullToEdit: (id: string) => void;
  onCancelEdit: () => void;
  onRemove: (id: string) => void;
  onResumeNext?: () => void;
  className?: string;
}) {
  const [expanded, setExpanded] = useState(true);
  if (items.length === 0 && !editing) return null;

  return (
    <div
      data-testid="agent-message-queue"
      className={cn(
        'mx-2 mb-1.5 rounded-xl border border-border bg-card/80 text-xs text-muted-foreground',
        className,
      )}
    >
      <div className="flex items-center gap-1.5 px-2.5 py-1.5">
        {items.length > 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={expanded}
            onClick={() => setExpanded(open => !open)}
            className="h-6 gap-1 px-1.5 text-xs text-foreground"
          >
            <ChevronDownIcon
              size="sm"
              className={cn('transition-transform', !expanded && '-rotate-90')}
            />
            <span className="tabular-nums">{items.length} 条排队中</span>
          </Button>
        ) : (
          <span className="px-1 text-xs text-foreground">正在编辑排队消息</span>
        )}
        {pausedNotice && (
          <span className="truncate text-xs text-muted-foreground">{pausedNotice}</span>
        )}
        <span className="min-w-1 flex-1" />
        {pausedNotice && items.length > 0 && onResumeNext && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs text-primary"
            onClick={onResumeNext}
          >
            发送下一条
          </Button>
        )}
        {editing && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs text-primary"
            onClick={onCancelEdit}
          >
            取消编辑并回队
          </Button>
        )}
      </div>
      <Collapse open={expanded && items.length > 0}>
        <ul className="flex flex-col gap-1 border-t border-border px-2 py-1.5">
          {items.map((item, idx) => (
            <li
              key={item.id}
              className="group flex items-center gap-1.5 rounded-lg bg-popover px-2 py-1 text-xs text-foreground"
            >
              <span className="w-4 shrink-0 tabular-nums text-muted-foreground">{idx + 1}.</span>
              <span className="min-w-0 flex-1 truncate">{item.preview || '（附带参考内容）'}</span>
              <Hint label="取出编辑">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={`编辑排队消息 ${idx + 1}`}
                  className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
                  onClick={() => onPullToEdit(item.id)}
                >
                  <EditIcon size="sm" />
                </Button>
              </Hint>
              <Hint label="移出队列">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={`删除排队消息 ${idx + 1}`}
                  className="size-6 shrink-0 text-muted-foreground hover:text-destructive"
                  onClick={() => onRemove(item.id)}
                >
                  <DeleteIcon size="sm" />
                </Button>
              </Hint>
            </li>
          ))}
        </ul>
      </Collapse>
    </div>
  );
}
