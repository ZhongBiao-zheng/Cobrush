import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { changeDataRoot, checkDataRoot, fetchDataRoot, type DataRootMove } from '@/api/onboarding';
import { clearStorageCache, fetchStorage, type StorageCategoryId, type StorageUsage } from '@/api/storage';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { useRetained } from '@/components/ui/retained';
import { SwapLabel } from '@/components/ui/swap-label';
import { moveLabel } from '@/lib/dataRootMove';
import { shellStorage, type ShellStorage, type ShellStorageInfo } from '@/lib/desktopShell';
import { errorText } from '@/lib/errorText';
import { notify } from '@/lib/notify';

const CATEGORY_LABEL: Record<StorageCategoryId, string> = {
  canvases: '画布项目',
  studio: '创作台',
  library: '素材库',
  uploads: '参考图',
  trash: '回收站',
  models: '本地模型',
  cache: '缓存',
  other: '其他',
};
const MOVE_POLL_MS = 500;
const PROJECT_SAVE_HINT = '实时自动保存，无需手动';

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function Row({ title, description, value, error, children }: {
  title: string; description?: ReactNode; value?: ReactNode; error?: string | null; children?: ReactNode;
}) {
  return <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4.5 py-3.5">
    <div className="min-w-0 flex-1 space-y-1">
      <p className="text-sm">{title}</p>
      {description && <p className="text-xs text-muted-foreground">{description}</p>}
      {value && <p className="min-w-0 break-all font-mono text-xs text-muted-foreground">{value}</p>}
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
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

type Area = 'root' | 'download' | 'cache';
type Target = { path: string; kind: 'existing' | 'empty' };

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
  const [error, setError] = useState<{ area: Area; text: string } | null>(null);
  const [busy, setBusy] = useState<Area | null>(null);
  const [target, setTarget] = useState<Target | null>(null);
  const [move, setMove] = useState<DataRootMove | null>(null);
  const shownTarget = useRetained(target);

  const fail = (area: Area, e: unknown) => setError({ area, text: errorText(e) });
  const errorOf = (area: Area) => (error?.area === area ? error.text : null);

  const refresh = useCallback(() => {
    fetchStorage().then(setUsage).catch((e) => setError({ area: 'root', text: errorText(e) }));
    shell.storage().then(setLocal).catch((e) => setError({ area: 'download', text: errorText(e) }));
  }, [shell]);
  useEffect(refresh, [refresh]);

  // 复制在服务端后台进行：轮询进度，完成后整页重新加载。
  const copying = move?.phase === 'copying' || move?.phase === 'verifying';
  useEffect(() => {
    if (!copying) return;
    const timer = setInterval(() => {
      fetchDataRoot().then((state) => {
        setMove(state.move);
        if (state.move.phase === 'done') storageNavigation.reload();
        if (state.move.phase === 'failed') {
          setError({ area: 'root', text: state.move.error ?? '没能复制数据' });
          setBusy(null);
        }
      }).catch(() => {});
    }, MOVE_POLL_MS);
    return () => clearInterval(timer);
  }, [copying]);

  const root = usage?.data_root ?? '';
  const sizes = new Map(usage?.categories.map((item) => [item.id, item.bytes]));
  const cacheBytes = (sizes.get('cache') ?? 0) + (local?.cacheBytes ?? 0);
  // 总量含客户端网页缓存（不在数据目录里），这样下面各项相加等于它。
  const totalBytes = usage && local ? usage.total_bytes + (local.cacheBytes ?? 0) : null;

  async function pickDataRoot() {
    setError(null);
    try {
      const picked = await shell.chooseFolder('选择数据目录');
      if (!picked) return;
      const checked = await checkDataRoot(picked);
      if (checked.kind !== 'same') setTarget({ path: checked.path, kind: checked.kind });
    } catch (e) {
      fail('root', e);
    }
  }

  async function switchDataRoot(path: string, copyData: boolean) {
    setTarget(null);
    setBusy('root');
    try {
      const state = await changeDataRoot(path, { copyData });
      if (state.move.phase === 'failed') throw new Error(state.move.error ?? '没能切换数据目录');
      if (state.move.phase === 'copying' || state.move.phase === 'verifying') {
        setMove(state.move);
        return;
      }
      // 整页数据都来自旧目录：重新加载，按新目录重新建立会话与列表。
      storageNavigation.reload();
    } catch (e) {
      fail('root', e);
      setBusy(null);
    }
  }

  async function changeDownloadDir(reset: boolean) {
    setBusy('download');
    setError(null);
    try {
      setLocal(await (reset ? shell.resetDownloadDir() : shell.chooseDownloadDir()));
    } catch (e) {
      fail('download', e);
    } finally {
      setBusy(null);
    }
  }

  async function clearCache() {
    setBusy('cache');
    setError(null);
    try {
      const [server, client] = await Promise.all([clearStorageCache(), shell.clearCache()]);
      setUsage(server);
      setLocal(await shell.storage());
      notify.info(`已清理 ${formatBytes(server.freed_bytes + client)}`);
    } catch (e) {
      fail('cache', e);
    } finally {
      setBusy(null);
    }
  }

  const reveal = (kind: 'data' | 'downloads' | 'projects') => { void shell.revealFolder(kind); };

  return <div className="mx-auto w-full max-w-[760px] space-y-6">
    <Section id="storage-places" title="位置">
      <Row title="数据目录" value={root || '加载中…'} error={errorOf('root')}
        description={copying && move ? moveLabel(move) : '存放项目、生成结果与设置。切换不移动、不删除原数据。'}>
        <Button variant="ghost" size="sm" type="button" disabled={!root} onClick={() => reveal('data')}>打开</Button>
        <Button variant="outline" size="sm" type="button" disabled={!root || busy !== null} onClick={() => void pickDataRoot()}>
          <SwapLabel active={busy === 'root'} on="切换中…" off="切换" />
        </Button>
      </Row>
      <Row title="下载目录" value={local?.downloadDir ?? '加载中…'} error={errorOf('download')}
        description={local?.downloadDirMissing ? '所选目录不可用，当前保存到系统「下载」。' : undefined}>
        {local && <Button variant="ghost" size="sm" type="button" onClick={() => reveal('downloads')}>打开</Button>}
        {(local?.downloadDirCustom || local?.downloadDirMissing) && <Button variant="ghost" size="sm" type="button"
          disabled={busy !== null} onClick={() => void changeDownloadDir(true)}>恢复默认</Button>}
        <Button variant="outline" size="sm" type="button" disabled={!local || busy !== null} onClick={() => void changeDownloadDir(false)}>更改</Button>
      </Row>
      <Row title="项目保存" description={PROJECT_SAVE_HINT}>
        <Button variant="ghost" size="sm" type="button" disabled={!root} onClick={() => reveal('projects')}>打开</Button>
      </Row>
    </Section>

    <Section id="storage-usage" title="占用">
      <div className="flex flex-wrap items-baseline justify-between gap-3 px-4.5 py-3.5">
        <p className="text-sm">共 <span className="tabular-nums">{totalBytes !== null ? formatBytes(totalBytes) : '…'}</span></p>
        {usage?.free_bytes != null && <p className="text-xs tabular-nums text-muted-foreground">磁盘可用 {formatBytes(usage.free_bytes)}</p>}
      </div>
      {usage && <ul className="space-y-2 px-4.5 py-3.5">
        {/* 大的在前；空的分类不列。 */}
        {usage.categories.filter((item) => item.id !== 'cache' && item.bytes > 0)
          .sort((a, b) => b.bytes - a.bytes).map((item) => <li key={item.id}
          className="flex items-center justify-between gap-3 text-sm">
          <span className="text-muted-foreground">{CATEGORY_LABEL[item.id]}</span>
          <span className="tabular-nums">{formatBytes(item.bytes)}</span>
        </li>)}
      </ul>}
      <Row title="缓存" error={errorOf('cache')} description="缩略图等临时文件，用到时重新生成。">
        <span className="text-sm tabular-nums">{usage && local ? formatBytes(cacheBytes) : '…'}</span>
        <Button variant="outline" size="sm" type="button" disabled={!usage || !local || busy !== null || cacheBytes === 0}
          onClick={() => void clearCache()}>
          <SwapLabel active={busy === 'cache'} on="清理中…" off="清理" />
        </Button>
      </Row>
    </Section>

    <AlertDialog open={target !== null} onOpenChange={(open) => { if (!open) setTarget(null); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>切换数据目录？</AlertDialogTitle>
          <AlertDialogDescription>
            {shownTarget?.kind === 'empty'
              ? '原目录的数据不移动、不删除，切回即可看到。新文件夹是空的：从空白开始要重新添加供应商；也可以把当前数据复制过去。'
              : '原目录的数据不移动、不删除，切回即可看到。这个文件夹里已有 Cobrush 数据，切换后显示它的内容。'}
          </AlertDialogDescription>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 font-mono text-xs text-muted-foreground">
            <dt className="font-sans">当前</dt><dd className="break-all">{root}</dd>
            <dt className="font-sans">新的</dt><dd className="break-all">{shownTarget?.path}</dd>
          </dl>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          {shownTarget?.kind === 'empty' && <Button variant="outline" size="sm" type="button"
            onClick={() => { if (target) void switchDataRoot(target.path, true); }}>复制当前数据过去</Button>}
          <AlertDialogAction onClick={(event) => {
            event.preventDefault();
            if (target) void switchDataRoot(target.path, false);
          }}>{shownTarget?.kind === 'empty' ? '从空白开始' : '切换'}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>;
}
