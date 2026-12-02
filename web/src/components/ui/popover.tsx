import * as React from 'react';
import * as PopoverPrimitive from '@radix-ui/react-popover';

import { cn } from '@/lib/utils';
import { isImeKeyEvent } from '@/lib/ime';

export const Popover = PopoverPrimitive.Root;
export const PopoverTrigger = PopoverPrimitive.Trigger;
export const PopoverAnchor = PopoverPrimitive.Anchor;

export const PopoverContent = React.forwardRef<
  React.ElementRef<typeof PopoverPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content>
>(({ className, align = 'center', sideOffset = 6, onEscapeKeyDown, ...props }, ref) => (
  <PopoverPrimitive.Portal>
    <PopoverPrimitive.Content
      ref={ref}
      align={align}
      sideOffset={sideOffset}
      className={cn(
        'popover-in z-50 w-72 rounded-xl border border-border bg-card p-4 text-popover-foreground outline-none',
        className,
      )}
      onEscapeKeyDown={event => {
        // 输入法里按 Esc 是取消拼音，不是关弹层。
        if (isImeKeyEvent(event)) { event.preventDefault(); return; }
        onEscapeKeyDown?.(event);
      }}
      {...props}
    />
  </PopoverPrimitive.Portal>
));
PopoverContent.displayName = PopoverPrimitive.Content.displayName;
