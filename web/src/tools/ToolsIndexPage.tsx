import { useLocation } from 'wouter';
import { Button } from '@/components/ui/button';
import { mountTool, useToolsWorkspaceState } from '@/tools/handoff';
import { TOOL_REGISTRY } from '@/tools/registry';

export function ToolsIndexPage() {
  const [, setLocation] = useLocation();
  const { mountedToolIds } = useToolsWorkspaceState();

  function openTool(toolId: string) {
    mountTool(toolId);
    setLocation(`/tools/${encodeURIComponent(toolId)}`);
  }

  return (
    <div className="h-full overflow-y-auto px-4 py-8 sm:px-8" data-testid="tools-index-page">
      <div className="mx-auto w-full max-w-4xl space-y-6">
        <header className="flex items-baseline justify-between gap-4">
          <h1 className="text-base font-medium text-foreground">工具</h1>
        </header>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {TOOL_REGISTRY.map(tool => {
            const Icon = tool.icon;
            const running = mountedToolIds.includes(tool.id);
            return (
              <article
                key={tool.id}
                className="flex flex-col justify-between gap-4 rounded-xl border border-border bg-card p-5"
              >
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <span
                      aria-hidden="true"
                      className="inline-flex size-10 items-center justify-center rounded-lg bg-secondary text-foreground"
                    >
                      <Icon size="lg" />
                    </span>
                    {running && (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-secondary px-2 py-0.5 text-xs text-foreground">
                        <span aria-hidden="true" className="size-1.5 rounded-full bg-primary" />
                        运行中
                      </span>
                    )}
                  </div>
                  <div className="space-y-1">
                    <h2 className="text-sm font-medium text-foreground">{tool.name}</h2>
                    <p className="text-xs text-muted-foreground">{tool.summary}</p>
                  </div>
                </div>
                <Button size="sm" onClick={() => openTool(tool.id)}>
                  {running ? '继续编辑' : '打开'}
                </Button>
              </article>
            );
          })}
        </div>
      </div>
    </div>
  );
}
