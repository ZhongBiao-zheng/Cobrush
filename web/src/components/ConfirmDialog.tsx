import { Button } from '@/components/ui/button';
import { LoadingIcon, WarningIcon } from '@/components/ui/icons';

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';

interface ConfirmDialogProps {
  open: boolean;
  loading?: boolean;
  disabled?: boolean;
  /** 条件不满足、点了也不会执行（如积分不足）：确认按钮换成禁用的次级按钮，不再显示主色。 */
  unavailable?: boolean;
  cancelDisabled?: boolean;
  title: string;
  message: string;
  detail?: string;
  /** 按钮写动作本身（「彻底删除」「清空回收站」「放弃修改」），不写「确认」「确定」。 */
  confirmText: string;
  cancelText?: string;
  variant?: 'default' | 'destructive';
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open, loading, disabled, unavailable, cancelDisabled,
  title,
  message,
  detail,
  confirmText,
  cancelText = '取消',
  variant = 'default',
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  return (
    <AlertDialog open={open} onOpenChange={next => { if (!next) onCancel(); }}>
      <AlertDialogContent>
        <div className="flex items-start gap-4">
          {variant === 'destructive' && (
            <div className="grid size-10 shrink-0 place-items-center rounded-full bg-destructive/10">
              <WarningIcon size="lg" className="text-destructive" aria-hidden />
            </div>
          )}
          <AlertDialogHeader className="min-w-0 flex-1">
            <AlertDialogTitle>{title}</AlertDialogTitle>
            <AlertDialogDescription>{loading && <LoadingIcon className="mr-2 inline animate-spin" size="sm" aria-hidden />}{message}</AlertDialogDescription>
            {detail && (
              <p className="break-all whitespace-pre-wrap font-mono text-xs text-muted-foreground">
                {detail}
              </p>
            )}
          </AlertDialogHeader>
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={cancelDisabled}>{cancelText}</AlertDialogCancel>
          {/* 关闭由调用方的 open 决定：阻止 Action 自带的关闭，否则会在确认后再触发一次 onCancel。 */}
          {unavailable ? (
            <Button type="button" variant="secondary" size="sm" disabled>{confirmText}</Button>
          ) : (
            <AlertDialogAction
              disabled={disabled}
              destructive={variant === 'destructive'}
              onClick={event => { event.preventDefault(); onConfirm(); }}
            >
              {confirmText}
            </AlertDialogAction>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
