import { useEffect, useMemo, useState } from 'react';
import { useLocation } from 'wouter';
import { listCanvasProjects } from '@/api/canvas';
import { importCanvasPsd } from '@/api/tools';
import { addImageFileToCanvasProject, replaceImageOnCanvasNode } from '@/tools/canvasTransfer';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  AiIcon,
  CanvasIcon,
  ChevronDownIcon,
  CloseIcon,
  DownloadIcon,
  LayersIcon,
  LoadingIcon,
  SaveAssetIcon,
} from '@/components/ui/icons';
import { Hint } from '@/components/ui/tooltip';
import { errorText } from '@/lib/errorText';
import { notify } from '@/lib/notify';
import { setSharedStudioInput } from '@/pages/sharedStudioInput';
import type { CanvasProject } from '@/schema/canvas';
import type { ToolHandoffOrigin } from '@/tools/registry';

export interface CapturedPhotoCraftExport {
  id: string;
  name: string;
  mime: string;
  size: number;
  bytes: ArrayBuffer;
}

interface PhotoCraftExportBarProps {
  captured: CapturedPhotoCraftExport;
  origin: ToolHandoffOrigin | null;
  lastCanvasProjectId: string | null;
  onSaveToAssetLibrary: (file: File, title: string) => void;
  onDismiss: () => void;
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function isPsdExport(item: CapturedPhotoCraftExport): boolean {
  const lower = item.name.toLowerCase();
  return lower.endsWith('.psd') || item.mime.includes('photoshop');
}

function isRasterImageExport(item: CapturedPhotoCraftExport): boolean {
  const lower = item.name.toLowerCase();
  return item.mime.startsWith('image/') && !isPsdExport(item)
    || /\.(png|jpe?g|webp)$/i.test(lower);
}

function triggerLocalDownload(item: CapturedPhotoCraftExport) {
  const blob = new Blob([item.bytes], { type: item.mime || 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = item.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function stripExtension(name: string): string {
  return name.replace(/\.[^.]+$/, '').trim() || name;
}

export function PhotoCraftExportBar({
  captured,
  origin,
  lastCanvasProjectId,
  onSaveToAssetLibrary,
  onDismiss,
}: PhotoCraftExportBarProps) {
  const [, setLocation] = useLocation();
  const [projects, setProjects] = useState<CanvasProject[]>([]);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const isPsd = isPsdExport(captured);
  const isImage = isRasterImageExport(captured);

  const previewUrl = useMemo(() => {
    if (!isImage || typeof URL.createObjectURL !== 'function') return null;
    const blob = new Blob([captured.bytes], { type: captured.mime || 'image/png' });
    return URL.createObjectURL(blob);
  }, [captured, isImage]);

  useEffect(() => {
    if (!previewUrl || typeof URL.revokeObjectURL !== 'function') return;
    return () => URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  useEffect(() => {
    let active = true;
    void listCanvasProjects(true)
      .then(list => { if (active && Array.isArray(list)) setProjects(list); })
      .catch(() => { if (active) setProjects([]); });
    return () => { active = false; };
  }, [captured.id]);

  const orderedProjects = useMemo(() => {
    if (!lastCanvasProjectId) return projects;
    const preferred = projects.find(p => p.project_id === lastCanvasProjectId);
    if (!preferred) return projects;
    return [preferred, ...projects.filter(p => p.project_id !== lastCanvasProjectId)];
  }, [projects, lastCanvasProjectId]);

  const makeFile = () => new File([captured.bytes], captured.name, {
    type: captured.mime || (isPsd ? 'image/vnd.adobe.photoshop' : 'image/png'),
  });

  async function runAction(key: string, fn: () => Promise<void>) {
    setBusyAction(key);
    try {
      await fn();
    } catch (error) {
      notify.error(errorText(error));
    } finally {
      setBusyAction(null);
    }
  }

  const handleReplaceOriginImage = () => {
    if (origin?.kind !== 'canvas-image') return;
    void runAction('replace-image', async () => {
      await replaceImageOnCanvasNode(origin.projectId, origin.nodeId, makeFile());
      notify.info(`已替换画布节点「${origin.title}」`);
      onDismiss();
    });
  };

  const handleInsertNearOriginImage = () => {
    if (origin?.kind !== 'canvas-image') return;
    void runAction('insert-near', async () => {
      await addImageFileToCanvasProject(origin.projectId, makeFile(), {
        title: stripExtension(captured.name),
        nearNodeId: origin.nodeId,
      });
      notify.info('已在来源节点旁新建图片节点');
      onDismiss();
    });
  };

  const handleSendImageToCanvas = (project: CanvasProject) => {
    void runAction(`canvas:${project.project_id}`, async () => {
      await addImageFileToCanvasProject(project.project_id, makeFile(), {
        title: stripExtension(captured.name),
      });
      notify.info(`已发送到画布「${project.name}」`);
      onDismiss();
    });
  };

  const handleImportPsdToCanvas = (projectId: string, projectName: string, replaceNodeId?: string) => {
    void runAction(replaceNodeId ? 'replace-psd' : `psd:${projectId}`, async () => {
      await importCanvasPsd(projectId, makeFile(), {
        title: replaceNodeId ? undefined : stripExtension(captured.name),
        replaceNodeId,
      });
      notify.info(replaceNodeId ? '已更新原图层节点与无损 PSD' : `已导入图层节点到画布「${projectName}」`);
      onDismiss();
    });
  };

  const handleSaveAsset = () => {
    if (!isImage) return;
    onSaveToAssetLibrary(makeFile(), stripExtension(captured.name));
  };

  const handleSendToStudio = () => {
    if (!isImage) return;
    setSharedStudioInput({
      kind: 'reference',
      file: makeFile(),
      title: stripExtension(captured.name),
    });
    notify.info('已将图片发到创作台参考槽');
    onDismiss();
    setLocation('/studio');
  };

  const handleDownload = () => {
    triggerLocalDownload(captured);
    notify.info(`已开始下载 ${captured.name}`);
  };

  const busy = busyAction !== null;

  return (
    <div
      role="region"
      aria-label="PhotoCraft 导出回传"
      data-testid="photocraft-export-bar"
      className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-secondary/70 px-3 py-2 text-xs"
    >
      <div className="flex min-w-0 items-center gap-2">
        {previewUrl ? (
          <img
            src={previewUrl}
            alt={captured.name}
            className="size-8 shrink-0 rounded border border-border object-cover"
          />
        ) : (
          <span className="inline-flex size-8 shrink-0 items-center justify-center rounded border border-border bg-card font-mono text-xs text-muted-foreground">
            {isPsd ? 'PSD' : 'FILE'}
          </span>
        )}
        <div className="min-w-0">
          <p className="truncate font-medium text-foreground">{captured.name}</p>
          <p className="tabular-nums text-muted-foreground">
            已截获导出 · {formatBytes(captured.size)}
          </p>
        </div>
      </div>

      <div className="ml-auto flex flex-wrap items-center gap-1.5">
        {isImage && origin?.kind === 'canvas-image' && (
          <>
            <Button size="sm" disabled={busy} onClick={handleReplaceOriginImage}>
              {busyAction === 'replace-image' ? <LoadingIcon className="animate-spin" /> : <CanvasIcon />}
              替换原节点
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={handleInsertNearOriginImage}>
              {busyAction === 'insert-near' ? <LoadingIcon className="animate-spin" /> : <CanvasIcon />}
              在旁新建
            </Button>
          </>
        )}

        {isPsd && origin?.kind === 'canvas-layer-stack' && (
          <Button
            size="sm"
            disabled={busy}
            onClick={() => handleImportPsdToCanvas(origin.projectId, origin.title, origin.nodeId)}
          >
            {busyAction === 'replace-psd' ? <LoadingIcon className="animate-spin" /> : <LayersIcon />}
            更新原图层节点
          </Button>
        )}

        {(isImage || isPsd) && orderedProjects.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant={isPsd && origin?.kind !== 'canvas-layer-stack' ? 'default' : 'outline'} disabled={busy}>
                <CanvasIcon />
                {isPsd ? '发到画布（图层）' : '发送到画布'}
                <ChevronDownIcon />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-h-64 min-w-44 overflow-y-auto">
              {orderedProjects.map(project => (
                <DropdownMenuItem
                  key={project.project_id}
                  disabled={busy}
                  onSelect={() => {
                    if (isPsd) handleImportPsdToCanvas(project.project_id, project.name);
                    else handleSendImageToCanvas(project);
                  }}
                >
                  <span className="truncate">{project.name}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}

        {isImage && (
          <>
            <Button size="sm" variant="outline" disabled={busy} onClick={handleSaveAsset}>
              <SaveAssetIcon />
              保存到资产
            </Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={handleSendToStudio}>
              <AiIcon />
              发到创作台
            </Button>
          </>
        )}

        <Button size="sm" variant="ghost" disabled={busy} onClick={handleDownload}>
          <DownloadIcon />
          下载
        </Button>

        <Hint label="收起回传条">
          <Button
            variant="ghost"
            size="icon"
            type="button"
            aria-label="收起回传条"
            className="size-7 text-muted-foreground hover:text-foreground"
            onClick={onDismiss}
          >
            <CloseIcon />
          </Button>
        </Hint>
      </div>
    </div>
  );
}
