import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { changeDataRoot } from '@/api/onboarding';
import { clearStorageCache, fetchStorage, type StorageCategoryId, type StorageUsage } from '@/api/storage';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Button } from '@/components/ui/button';
import { FolderOpenIcon } from '@/components/ui/icons';
import { useRetained } from '@/components/ui/retained';
import { SwapLabel } from '@/components/ui/swap-label';
import { shellStorage, type ShellStorage, type ShellStorageInfo } from '@/lib/desktopShell';
import { errorText } from '@/lib/errorText';
import { notify } from '@/lib/notify';

const CATEGORY_LABEL: Record<StorageCategoryId, string> = {
  canvases: '画布项目',
  studio: '创作台',
  library: '素材库',
  uploads: '上传的参考图',
  trash: '回收站',
  models: '本地模型',
  cache: '缓存',
  other: '其他',
};

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return bytes > 0 ? `${bytes} B` : '0';
}

function Row({ title, description, value, children }: {
  title: string; description?: ReactNode; value?: ReactNode; children?: ReactNode;
}) {
  return <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4.5 py-3.5">
    <div className="min-w-0 flex-1 space-y-1">
      <p className="text-sm">{title}</p>
      {description && <p className="text-xs text-muted-foreground">{description}</p>}
      {value && <p className="min-w-0 break-all font-mono text-xs text-muted-foreground">{value}</p>}
    </div>
    {children && <div className="flex shrink-0 items-center gap-2">{children}</div>}
  </div>;
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return <section aria-labelledby={`${id}-title`} className="space-y-2">
    <h2 id={`${id}-title`} className="px-1 text-xs font-normal text-muted-foreground">{title}</h2>
    <div className="divide-y divide-border rounded-xl border border-border bg-card">{children}</div>
  </section>;
}

type Pending = { kind: 'switch'; target: string } | { kind: 'clear' };

/** 换数据目录后整页重新加载（测试替换它）。 */
export const storageNavigation = { reload: () => window.location.reload() };

/** 设置 → 存储（只在桌面客户端里出现，见 ConsoleLayout）。 */
export function StoragePage() {
  const shell = shellStorage();
  if (!shell) return null;
  return <StorageSettings shell={shell} />;
}

function StorageSettings({ shell }: { shell: ShellStorage }) {
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [local, setLocal] = useState<ShellStorageInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'switch' | 'download' | 'clear' | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const shownPending = useRetained(pending);

  const refresh = useCallback(() => {
    fetchStorage().then(setUsage).catch((e) => setError(errorText(e)));
    shell.storage().then(setLocal).catch((e) => setError(errorText(e)));
  }, [shell]);
  useEffect(refresh, [refresh]);

  const root = usage?.data_root ?? '';
  const sizes = new Map(usage?.categories.map((item) => [item.id, item.bytes]));
  const cacheBytes = (sizes.get('cache') ?? 0) + (local?.cacheBytes ?? 0);
  // 总量含客户端网页缓存（不在数据目录里），这样下面各项相加等于它。
  const totalBytes = usage ? usage.total_bytes + (local?.cacheBytes ?? 0) : null;

  async function pickDataRoot() {
    setError(null);
    try {
      const picked = await shell.chooseFolder('选择数据目录');
      if (picked && picked !== root) setPending({ kind: 'switch', target: picked });
    } catch (e) {
      setError(errorText(e));
    }
  }

  async function switchDataRoot(target: string) {
    setBusy('switch');
    try {
      const state = await changeDataRoot(target, { copyData: false });
      if (state.move.phase === 'failed') throw new Error(state.move.error ?? '没能切换数据目录');
      // 整页数据都来自旧目录：重新加载，按新目录重新建立会话与列表。
      storageNavigation.reload();
    } catch (e) {
      setError(errorText(e));
      setBusy(null);
    }
  }

  async function changeDownloadDir(reset: boolean) {
    setBusy('download');
    setError(null);
    try {
      setLocal(await (reset ? shell.resetDownloadDir() : shell.chooseDownloadDir()));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  async function clearCache() {
    setBusy('clear');
    setError(null);
    try {
      const [server, client] = await Promise.all([clearStorageCache(), shell.clearCache()]);
      setUsage(server);
      setLocal(await shell.storage());
      notify.info(`已清理 ${formatBytes(server.freed_bytes + client)}`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  const reveal = (dir: string) => { void shell.revealFolder(dir); };

  return <div className="w-full max-w-[880px] space-y-6">
    <Section id="storage-places" title="位置">
      <Row title="数据目录" value={root || '加载中…'}
        description="项目、生成结果和设置都存在这里。更换后不复制原有数据，切回原目录即可看到。">
        <Button variant="ghost" size="sm" type="button" disabled={!root} onClick={() => reveal(root)}>打开</Button>
        <Button variant="outline" size="sm" type="button" disabled={!root || busy !== null} onClick={() => void pickDataRoot()}>
          <FolderOpenIcon size="sm" aria-hidden /><SwapLabel active={busy === 'switch'} on="切换中…" off="更换" />
        </Button>
      </Row>
      <Row title="下载目录" value={local?.downloadDir ?? '加载中…'}
        description={local?.downloadDirMissing ? '选过的文件夹现在不能用，下载暂存到系统「下载」。' : undefined}>
        {local && <Button variant="ghost" size="sm" type="button" onClick={() => reveal(local.downloadDir)}>打开</Button>}
        {(local?.downloadDirCustom || local?.downloadDirMissing) && <Button variant="ghost" size="sm" type="button"
          disabled={busy !== null} onClick={() => void changeDownloadDir(true)}>恢复默认</Button>}
        <Button variant="outline" size="sm" type="button" disabled={!local || busy !== null} onClick={() => void changeDownloadDir(false)}>
          <FolderOpenIcon size="sm" aria-hidden />更改
        </Button>
      </Row>
      <Row title="项目保存" description="编辑时自动保存" value={root ? `${root.replace(/[\\/]+$/, '')}/canvases` : '加载中…'} />
    </Section>

    <Section id="storage-usage" title="占用">
      <div className="flex flex-wrap items-baseline justify-between gap-3 px-4.5 py-3.5">
        <p className="text-sm">共 <span className="tabular-nums">{totalBytes !== null && local ? formatBytes(totalBytes) : '…'}</span></p>
        {usage?.free_bytes != null && <p className="text-xs tabular-nums text-muted-foreground">磁盘剩余 {formatBytes(usage.free_bytes)}</p>}
      </div>
      {usage && <ul className="space-y-2 px-4.5 py-3.5">
        {usage.categories.filter((item) => item.id !== 'cache').map((item) => <li key={item.id}
          className="flex items-center justify-between gap-3 text-sm">
          <span className="text-muted-foreground">{CATEGORY_LABEL[item.id]}</span>
          <span className="tabular-nums">{formatBytes(item.bytes)}</span>
        </li>)}
      </ul>}
      <Row title="缓存" value={usage && local ? formatBytes(cacheBytes) : '…'}
        description="缩略图和网页缓存，用到时会重新生成。">
        <Button variant="outline" size="sm" type="button" disabled={!usage || !local || busy !== null || cacheBytes === 0}
          onClick={() => setPending({ kind: 'clear' })}>
          <SwapLabel active={busy === 'clear'} on="清理中…" off="清理" />
        </Button>
      </Row>
    </Section>

    {error && <p role="alert" className="px-1 text-sm text-destructive">{error}</p>}

    <ConfirmDialog open={pending !== null}
      title={shownPending?.kind === 'clear' ? '清理缓存？' : '切换数据目录？'}
      message={shownPending?.kind === 'clear'
        ? '缩略图和网页缓存会在用到时重新生成，项目和设置不受影响。'
        : '切换后显示新目录里的内容。当前目录的数据不复制、不删除，切回即可看到。新目录是空的话，要重新添加供应商。'}
      detail={shownPending?.kind === 'switch' ? shownPending.target : undefined}
      confirmText={shownPending?.kind === 'clear' ? '清理' : '切换'}
      onCancel={() => setPending(null)}
      onConfirm={() => {
        const current = pending;
        setPending(null);
        if (current?.kind === 'clear') void clearCache();
        else if (current?.kind === 'switch') void switchDataRoot(current.target);
      }} />
  </div>;
}
