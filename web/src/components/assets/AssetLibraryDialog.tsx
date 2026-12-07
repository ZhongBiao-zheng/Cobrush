import { useEffect, useState } from 'react';
import type { HistoryReference } from '@/api/history';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useRetained } from '@/components/ui/retained';
import { MyAssetLibraryView } from './MyAssetLibraryView';
import { OnlineAssetLibraryView } from './OnlineAssetLibraryView';

export type AssetLibraryTab = 'mine' | 'online';

export function AssetLibraryDialog({
  open,
  initialTab = 'mine',
  onClose,
  onReference,
  onCanvas,
  onSubject,
}: {
  open: boolean;
  initialTab?: AssetLibraryTab;
  onClose: () => void;
  onReference: (items: HistoryReference[]) => Promise<void>;
  onCanvas?: (items: HistoryReference[]) => Promise<void>;
  onSubject?: (token: string) => void;
}) {
  const [tab, setTab] = useState<AssetLibraryTab>(initialTab);
  const shownTab = useRetained(open ? tab : null) ?? tab;

  useEffect(() => {
    if (open) setTab(initialTab);
  }, [open, initialTab]);

  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
      <DialogContent className="flex h-[86vh] w-[94vw] max-w-6xl flex-col gap-0 overflow-hidden p-0">
        <div className="flex items-center justify-between border-b border-border px-5 py-3 pr-14">
          <DialogTitle className="sr-only">资产库</DialogTitle>
          <Tabs value={shownTab} onValueChange={value => { if (value === 'mine' || value === 'online') setTab(value); }}>
            <TabsList aria-label="资产库视图">
              <TabsTrigger value="mine">我的资产库</TabsTrigger>
              <TabsTrigger value="online">在线资产库</TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {shownTab === 'mine' ? (
            <MyAssetLibraryView
              onReference={onReference}
              onCanvas={onCanvas}
              onSubject={onSubject}
              onDone={onClose}
            />
          ) : (
            <OnlineAssetLibraryView
              onReference={onReference}
              onCanvas={onCanvas}
              onDone={onClose}
            />
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
