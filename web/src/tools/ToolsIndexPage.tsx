import { useLocation } from 'wouter';
import { Button } from '@/components/ui/button';
import { MetaTag } from '@/components/MetaTag';
import { mountTool, useToolsWorkspaceState } from '@/tools/handoff';
import { TOOL_REGISTRY, type ToolMediaKind } from '@/tools/registry';

const MEDIA_KIND_LABEL: Record<ToolMediaKind, string> = {
  image: '图片',
  psd: 'PSD',
  layer_stack: '图层栈',
  video: '视频',
  audio: '音频',
};

export function ToolsIndexPage() {
  const [, setLocation] = useLocation();
  const { mountedToolIds, sessionByTool } = useToolsWorkspaceState();

  function openTool(toolId: string) {
    mountTool(toolId);
    setLocation(`/tools/${encodeURIComponent(toolId)}`);
  }

  return (
    <div className="h-full overflow-y-auto px-4 py-8 sm:px-8" data-testid="tools-index-page">
      <div className="mx-auto w-full max-w-5xl space-y-6">
        <header className="flex items-baseline justify-between gap-4">
          <h1 className="text-base font-medium text-foreground">工具</h1>
          <span className="text-xs tabular-nums text-muted-foreground">共 {TOOL_REGISTRY.length} 个</span>
        </header>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {TOOL_REGISTRY.map(tool => {
            const Icon = tool.icon;
            const running = mountedToolIds.includes(tool.id) && (sessionByTool[tool.id]?.docCount ?? 0) > 0;
            const mediaTags = Array.from(new Set([...tool.accepts, ...tool.produces])).slice(0, 3);
            return (
              <article
                key={tool.id}
                className="flex flex-col justify-between gap-5 rounded-xl border border-border bg-card p-5 transition-colors hover:border-input"
              >
                <div className="space-y-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <span
                      aria-hidden="true"
                      className="inline-flex size-10 items-center justify-center rounded-lg bg-secondary text-foreground"
                    >
                      <Icon size="lg" />
                    </span>
                    {running && (
                      <MetaTag className="gap-1.5 text-foreground">
                        <span aria-hidden="true" className="size-1.5 rounded-full bg-primary" />
                        运行中
                      </MetaTag>
                    )}
                  </div>

                  <div className="space-y-1">
                    <h2 className="text-sm font-medium text-foreground">{tool.name}</h2>
                    <p className="text-xs text-muted-foreground">{tool.summary}</p>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {mediaTags.map(kind => (
                      <MetaTag key={kind}>{MEDIA_KIND_LABEL[kind]}</MetaTag>
                    ))}
                  </div>
                </div>

                <Button
                  size="sm"
                  variant={running ? 'default' : 'outline'}
                  className="w-full"
                  onClick={() => openTool(tool.id)}
                >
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
