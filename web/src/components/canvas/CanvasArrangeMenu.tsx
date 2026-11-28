import { Fragment } from 'react';

import { Button } from '@/components/ui/button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  AlignBottomIcon, AlignCenterXIcon, AlignCenterYIcon, AlignLeftIcon, AlignRightIcon, AlignTopIcon,
  ChevronDownIcon, DistributeXIcon, DistributeYIcon, TidyGridIcon, type AppIcon,
} from '@/components/ui/icons';
import { canvasArrangeAvailable, type CanvasArrangeCommand } from '@/pages/canvas/canvasArrange';

const IS_MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.userAgent);
const ALT_KEY = IS_MAC ? '⌥' : 'Alt';

export const CANVAS_ARRANGE_ACTIONS: ReadonlyArray<{
  command: CanvasArrangeCommand;
  label: string;
  Icon: AppIcon;
  shortcut: string;
}> = [
  { command: 'align-left', label: '左对齐', Icon: AlignLeftIcon, shortcut: `${ALT_KEY} A` },
  { command: 'align-center-x', label: '水平居中', Icon: AlignCenterXIcon, shortcut: `${ALT_KEY} H` },
  { command: 'align-right', label: '右对齐', Icon: AlignRightIcon, shortcut: `${ALT_KEY} D` },
  { command: 'align-top', label: '顶对齐', Icon: AlignTopIcon, shortcut: `${ALT_KEY} W` },
  { command: 'align-center-y', label: '垂直居中', Icon: AlignCenterYIcon, shortcut: `${ALT_KEY} V` },
  { command: 'align-bottom', label: '底对齐', Icon: AlignBottomIcon, shortcut: `${ALT_KEY} S` },
  { command: 'distribute-x', label: '水平分布', Icon: DistributeXIcon, shortcut: `${ALT_KEY} ⇧ H` },
  { command: 'distribute-y', label: '垂直分布', Icon: DistributeYIcon, shortcut: `${ALT_KEY} ⇧ V` },
  { command: 'tidy', label: '整理为网格', Icon: TidyGridIcon, shortcut: IS_MAC ? '⌃ ⌥ T' : 'Ctrl Alt T' },
];

/** 多选工具条上的「对齐」下拉：六种对齐 + 两种分布 + 整理为网格。 */
export function CanvasArrangeMenu({ count, onArrange }: {
  count: number;
  onArrange: (command: CanvasArrangeCommand) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="sm">
          <AlignLeftIcon aria-hidden="true" />对齐<ChevronDownIcon aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="center">
        {CANVAS_ARRANGE_ACTIONS.map(({ command, label, Icon, shortcut }) => (
          <Fragment key={command}>
            {(command === 'distribute-x' || command === 'tidy') && <DropdownMenuSeparator />}
            <DropdownMenuItem disabled={!canvasArrangeAvailable(command, count)} onSelect={() => onArrange(command)}>
              <Icon aria-hidden="true" />
              {label}
              <span aria-hidden="true" className="ml-auto pl-4 font-mono text-xs text-muted-foreground">{shortcut}</span>
            </DropdownMenuItem>
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
