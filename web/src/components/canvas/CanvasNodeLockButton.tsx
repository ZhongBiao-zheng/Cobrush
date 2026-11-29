import { Button } from '@/components/ui/button';
import { LockIcon } from '@/components/ui/icons';
import { Hint } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type { CanvasNodeLockView } from '@/pages/canvas/canvasLock';

/** 标题旁的锁：直接锁定点一下解锁；继承锁弱化显示，点一下定位到锁定的容器。没有动作时只显示。 */
export function CanvasNodeLockButton({ badge, title, onUnlock, onLocate }: {
  badge: NonNullable<CanvasNodeLockView['badge']>;
  title: string;
  onUnlock?: () => void;
  onLocate?: (containerId: string) => void;
}) {
  const inherited = badge.kind === 'inherited' ? badge : null;
  const action = inherited ? (onLocate ? () => onLocate(inherited.containerId) : undefined) : onUnlock;
  const label = inherited?.label ?? (action ? '解锁' : '已锁定');
  const iconClass = cn('shrink-0', inherited && 'opacity-50');
  if (!action) {
    return (
      <Hint label={label}>
        <span className="nodrag nopan pointer-events-auto ml-1 flex size-5 shrink-0 items-center justify-center text-muted-foreground"
          role="img" aria-label={label} tabIndex={0}>
          <LockIcon size="sm" aria-hidden="true" className={iconClass} />
        </span>
      </Hint>
    );
  }
  return (
    <Hint label={label}>
      <Button
        variant="ghost"
        size="icon"
        type="button"
        className="nodrag nopan pointer-events-auto ml-1 size-5 shrink-0 rounded-sm text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
        aria-label={inherited ? `${inherited.label}，定位` : `解锁 ${title}`}
        onPointerDown={event => event.stopPropagation()}
        onClick={event => {
          event.stopPropagation();
          action();
        }}
      >
        <LockIcon size="sm" aria-hidden="true" className={iconClass} />
      </Button>
    </Hint>
  );
}
