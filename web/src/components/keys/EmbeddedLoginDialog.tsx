import type { ReactNode } from 'react';
import { ProviderBrandIcon } from '@/components/ProviderBrandIcon';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { CheckIcon, CloseIcon, LoadingIcon, LockIcon, RetryIcon, WarningIcon } from '@/components/ui/icons';

export type EmbeddedLoginPhase = 'loading' | 'ready' | 'logged_in' | 'error';

/** 在 Cobrush 里登录网站：标题栏只给站点、地址和刷新，下面整块是网页画面。
 *  画面由调用方给（画面转发的画布，或外壳内嵌视图占位）。登录成功后盖一层「已登录」，由调用方决定何时关闭。 */
export function EmbeddedLoginDialog({ open, onOpenChange, title, provider, host, phase, error, onReload, children }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  provider: Parameters<typeof ProviderBrandIcon>[0]['provider'];
  host: string;
  phase: EmbeddedLoginPhase;
  error?: string;
  onReload?: () => void;
  children?: ReactNode;
}) {
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent hideClose className="flex w-[min(92vw,1040px)] max-w-none flex-col gap-0 overflow-hidden p-0">
      <div className="flex h-12 shrink-0 items-center gap-3 border-b border-border pl-4 pr-2">
        <ProviderBrandIcon provider={provider} size="sm" />
        <DialogTitle className="text-sm font-medium">{title}</DialogTitle>
        <DialogDescription className="sr-only">{host}</DialogDescription>
        <div className="mx-auto flex h-7 min-w-0 max-w-sm flex-1 items-center justify-center gap-1.5 rounded-md bg-secondary px-3 text-xs text-muted-foreground">
          <LockIcon size="sm" aria-hidden className="shrink-0" />
          <span className="truncate">{host}</span>
        </div>
        <Button variant="ghost" size="icon" className="h-8 w-8" aria-label="刷新" disabled={!onReload || phase === 'loading'} onClick={onReload}>
          <RetryIcon size="sm" aria-hidden />
        </Button>
        <DialogClose asChild>
          <Button variant="ghost" size="icon" className="h-8 w-8" aria-label="关闭"><CloseIcon size="sm" aria-hidden /></Button>
        </DialogClose>
      </div>
      <div className="relative aspect-[16/10] w-full bg-secondary">
        {children}
        {phase === 'loading' && <div className="absolute inset-0 grid place-items-center bg-secondary">
          <LoadingIcon className="animate-spin text-muted-foreground" aria-label="加载中" />
        </div>}
        {phase === 'logged_in' && <div className="absolute inset-0 grid place-items-center bg-background/85 backdrop-blur-glass">
          <div className="flex flex-col items-center gap-3">
            <span className="grid size-12 place-items-center rounded-full bg-primary text-primary-foreground"><CheckIcon size="lg" aria-hidden /></span>
            <span className="text-sm font-medium">已登录</span>
          </div>
        </div>}
        {phase === 'error' && <div className="absolute inset-0 grid place-items-center bg-background">
          <div className="flex flex-col items-center gap-3 text-sm">
            <WarningIcon size="lg" className="text-destructive" aria-hidden />
            <span>{error || '网页打不开'}</span>
            {onReload && <Button size="sm" variant="outline" onClick={onReload}>重试</Button>}
          </div>
        </div>}
      </div>
    </DialogContent>
  </Dialog>;
}
