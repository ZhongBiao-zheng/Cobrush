import { useEffect, useState } from 'react';
import { requestJson } from '@/api/http';
import { KEYS_CHANGED_EVENT } from './announcements';
import { formatGenerationCost } from './generationCost';

/** `POST /api/pricing/video-rates` 的一项（docs/api-contract.md）：16:9、1 秒、1 条、无参考视频的每秒价。 */
export interface VideoRate {
  default_resolution: string;
  /** 默认档元/秒；默认档只有有声价时取有声价，per_second_sound 为 true。 */
  per_second: number;
  per_second_sound: boolean;
  by_resolution: { resolution: string; silent: number | null; sound: number | null }[];
  source: 'synced' | 'manual';
  /** 来自参考估算价时为 true；手填单价或上游恢复实时 SKU 后不再出现。 */
  approximate?: boolean;
}
/** 键是 `<alias>:<model_id>`；值为 null 表示没有可用价格（未计价）。还没取到的键不出现。 */
export type VideoRates = Record<string, VideoRate | null>;
export interface VideoRateItem { alias: string; model_id: string }

const cache = new Map<string, Promise<VideoRates>>();

function load(request: string): Promise<VideoRates> {
  const cached = cache.get(request);
  if (cached) return cached;
  const pending = requestJson<{ rates: VideoRates }>('/api/pricing/video-rates', '读取视频每秒价', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: request,
  }).then(response => response.rates);
  // 失败不缓存：下一次渲染可重试。
  pending.catch(() => { cache.delete(request); });
  cache.set(request, pending);
  return pending;
}

/** 取一组视频模型的每秒价。接口一次最多 200 项，超出的部分不取（详情页同时展开的视频模型远少于此）。 */
export function useVideoRates(items: readonly VideoRateItem[]): VideoRates {
  const request = items.length ? JSON.stringify({ items: items.slice(0, 200) }) : '';
  const [rates, setRates] = useState<{ request: string; values: VideoRates }>({ request: '', values: {} });
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const onKeysChanged = () => { cache.clear(); setRevision(value => value + 1); };
    window.addEventListener(KEYS_CHANGED_EVENT, onKeysChanged);
    return () => window.removeEventListener(KEYS_CHANGED_EVENT, onKeysChanged);
  }, []);
  useEffect(() => {
    if (!request) return;
    let active = true;
    void load(request).then(values => { if (active) setRates({ request, values }); }).catch(() => {});
    return () => { active = false; };
  }, [request, revision]);
  return rates.values;
}

const resolutionLabel = (resolution: string) => resolution.toUpperCase();

/** 价格列文字：`0.48¥/秒`（参考估算价带 `≈`）；默认档不是 720p 时带分辨率，只有有声价时带「含声」。 */
export function videoRateLabel(rate: VideoRate): string {
  const prefix = rate.approximate ? '≈' : '';
  return [`${prefix}${formatGenerationCost(rate.per_second)}/秒`,
    ...(rate.default_resolution.toLowerCase() !== '720p' ? [resolutionLabel(rate.default_resolution)] : []),
    ...(rate.per_second_sound ? ['含声'] : []),
  ].join(' · ');
}

/** 悬停：各分辨率无声 / 有声的每秒价，缺的写「—」。 */
export function videoRateRows(rate: VideoRate) {
  const cell = (value: number | null) => (value == null ? '—' : `${formatGenerationCost(value)}/秒`);
  return rate.by_resolution.map(row => ({ resolution: resolutionLabel(row.resolution), silent: cell(row.silent), sound: cell(row.sound) }));
}
