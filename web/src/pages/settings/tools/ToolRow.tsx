import type { ReactNode } from 'react';

import type { AppIcon } from '@/components/ui/icons';

/** 外部工具页的一行：图标、名称、用途、状态摘要，右侧操作。凭证和工具自己的参数一起放进「配置」打开的弹窗，行内只放摘要与报错。 */
export function ToolRow({ icon: Icon, name, description, status, actions, children }: {
  icon: AppIcon;
  name: string;
  /** 一句话：动词 + 对象与结果（入口），如「放大画布图片到 4K / 8K（图片工具条）」。 */
  description: string;
  status: ReactNode;
  actions: ReactNode;
  children?: ReactNode;
}) {
  return <li aria-label={name} className="flex items-start gap-4 py-4 first:pt-0 last:pb-0">
    <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-secondary text-muted-foreground"><Icon /></span>
    <div className="min-w-0 flex-1 space-y-1">
      <h2 className="truncate text-sm font-medium">{name}</h2>
      <p className="text-xs text-muted-foreground">{description}</p>
      <div className="truncate text-xs text-subtle-foreground">{status}</div>
      {children}
    </div>
    <div className="flex shrink-0 items-center gap-1 self-center">{actions}</div>
  </li>;
}
