import { CheckIcon, DeleteIcon, EditIcon } from '@/components/ui/icons';
import { modelModality } from '@/api/keys';
import { keyName, providerLabel } from '@/lib/providerLabels';
import { Button } from '@/components/ui/button';

export interface KeyRow {
  cli_edition?: 'cn' | 'intl' | null;
  alias: string;
  enabled?: boolean;
  provider: string;
  base_url?: string | null;
  billing_group?: string | null;
  masked_secret: string;
  capabilities?: string[];
  models?: {
    name: string;
    id: string;
    modality?: 'text' | 'image' | 'video' | 'audio' | null;
    protocol?: string | null;
    input_modalities?: Array<'text' | 'image' | 'video' | 'audio'>;
    retired_interface?: boolean;
  }[];
  homepage_url?: string | null;
  docs_url?: string | null;
  api_key_url?: string | null;
  modalities?: string[];
  notes?: string;
  last_used_at?: string | null;
  created_at?: string | null;
  /** 自定义图标（I1）。 */
  icon?: string | null;
  /** 手动选的对话接口（ADR-0044）；没有 = 自动。 */
  text_protocol?: string | null;
  /** 用户改的显示名；没有 = 显示 alias。 */
  display_name?: string | null;
}

interface Props {
  row: KeyRow;
  onEdit: () => void;
  onDelete: () => void;
  /** 刚保存：名称旁原位打勾。 */
  saved?: boolean;
}

/** 档案柜的一行：厂商名 + 掩码/链接第二行，右侧模型摘要 chip 与 ghost 操作。 */
export function KeyCard({ row, onEdit, onDelete, saved = false }: Props) {
  const linkUrl = row.homepage_url || row.base_url;
  const vendorName = providerLabel(row.provider, row.alias);
  const models = row.models ?? [];
  const textCount = models.filter((m) => modelModality(m, row) === 'text').length;
  const imageCount = models.filter((m) => modelModality(m, row) === 'image').length;
  const videoCount = models.filter((m) => modelModality(m, row) === 'video').length;
  const audioCount = models.filter((m) => modelModality(m, row) === 'audio').length;


  return (
    <div className="flex items-center gap-4 px-4 py-3 transition-colors hover:bg-secondary/30">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{vendorName}</span>
          {saved && <CheckIcon size="sm" role="img" aria-label="已保存" className="shrink-0 text-[color:var(--status-done)]" />}
          {vendorName !== keyName(row) && (
            <span className="shrink-0 truncate rounded-sm bg-secondary px-1.5 py-0.5 text-xs text-muted-foreground">
              {keyName(row)}
            </span>
          )}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="font-mono">{row.masked_secret}</span>
          {linkUrl && (
            <a
              className="max-w-full truncate hover:text-primary"
              href={linkUrl}
              target="_blank"
              rel="noreferrer"
            >
              {linkUrl}
            </a>
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {textCount > 0 && (
          <span className="rounded-full bg-secondary px-2 py-0.5 text-xs text-muted-foreground">
            文本 {textCount}
          </span>
        )}
        {imageCount > 0 && (
          <span className="rounded-full bg-secondary px-2 py-0.5 text-xs text-muted-foreground">
            图 {imageCount}
          </span>
        )}
        {videoCount > 0 && (
          <span className="rounded-full bg-secondary px-2 py-0.5 text-xs text-muted-foreground">
            视频 {videoCount}
          </span>
        )}
        {audioCount > 0 && (
          <span className="rounded-full bg-secondary px-2 py-0.5 text-xs text-muted-foreground">
            音频 {audioCount}
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button variant="bare"
          type="button"
          onClick={onEdit}
          className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          aria-label={`编辑 ${keyName(row)}`}
        >
          <EditIcon size="sm" aria-hidden />
        </Button>
        <Button variant="bare"
          type="button"
          onClick={onDelete}
          aria-label={`删除 ${keyName(row)}`}
          className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-secondary/60 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive"
        >
          <DeleteIcon size="sm" aria-hidden />
        </Button>
      </div>
    </div>
  );
}
