import type { ComponentType } from 'react';

import { JimengTool } from './tools/JimengTool';

/** 只做一件事的外部服务，每个一行。加工具 = 在这里加一项（组件用 tools/ToolRow 排版）。 */
const TOOLS: { id: string; Tool: ComponentType }[] = [
  { id: 'jimeng', Tool: JimengTool },
];

export function ToolsPage() {
  return <ul aria-label="外部工具" className="mx-auto w-full max-w-[760px] divide-y divide-border rounded-xl border border-border bg-card p-5">
    {TOOLS.map(({ id, Tool }) => <Tool key={id} />)}
  </ul>;
}
