export type UsageScope = 'mine' | 'team';
export type UsageRange = 'today' | '7d' | '30d' | '90d' | 'all';
export type UsageSource = 'all' | 'local' | 'lan';
export type UsageTaskFilter = 'all' | 'done' | 'failed' | 'unpriced';
export type UsageTaskFields = Partial<Record<'project' | 'model' | 'alias' | 'kind', string>>;
export interface UsageTask {
  subscription?: boolean;
  runninghub_money?: number | null;
  runninghub_coins?: number | null;
  jimeng_credits?: number | null;
  id: string; cost_cny: number | null; at: string; kind: string; model: string; label: string;
  source: 'local' | 'lan'; prompt?: string | null; thumb_url: string | null; href: string | null;
  alias: string | null; status: string; duration_s: number | null;
  project_label: string | null; member_label: string | null;
  project_key: string | null; member_key: string | null;
}
export interface UsageTasksResponse { rows: UsageTask[]; total: number; next_offset: number | null }
export interface UsageRankingRow { key: string; label: string; cost_cny: number; count: number; unpriced: number }
export interface UsageResponse {
  scope: UsageScope; range: UsageRange; bucket: 'day' | 'week';
  totals: {
    cost_cny: number; unpriced: number; previous_cost_cny: number | null; count: number; by_kind: Record<string, number>;
    failed: number; active_members: number | null; member_count: number | null;
  };
  trend: { start: string; cost_cny: number }[];
  rankings: { by: 'model' | 'project' | 'member'; rows: UsageRankingRow[] }[];
  sources: ('local' | 'lan')[]; members: { id: string; name: string }[];
}
