import { describe, expect, it } from 'vitest';

import type { Job } from '@/schema/jobs';
import type { RoundState } from '@/components/studio/RoundList';
import { deriveGenMode, filterRounds, mixedTimeline, DEFAULT_HISTORY_FILTERS } from './historyFilters';
import type { StudioAgentSession } from '@/schema/canvas';

function job(p: Partial<Job>): Job {
  return {
    job_id: 'j', character_id: 'c', prompt: '', submitted_at: '2026-06-16T00:00:00Z',
    model: 'm', params: {}, output_paths: [], status: 'done',
    error: null, asset_slot: 'portrait', kind: 'image', namespace: 'studio',
    source_image: null, alias: null, provider: null, retry_of: null, progress_phase: null,
    ...p,
  } as Job;
}

describe('deriveGenMode', () => {
  it('Agent 任务按轮次归属筛选', () => {
    expect(deriveGenMode(job({ namespace: 'studio', studio_agent_turn_id: 'turn-1', kind: 'image' }))).toBe('agent');
  });
  it('studio video → video', () => {
    expect(deriveGenMode(job({ namespace: 'studio', kind: 'video' }))).toBe('video');
  });
  it('studio audio → audio', () => {
    expect(deriveGenMode(job({ namespace: 'studio', kind: 'audio' }))).toBe('audio');
  });
  it('studio image → image', () => {
    expect(deriveGenMode(job({ namespace: 'studio', kind: 'image' }))).toBe('image');
  });
});

function doneRound(p: Partial<Extract<RoundState, { kind: 'done' }>>): RoundState {
  return {
    kind: 'done', jobId: 'j', submittedAt: '2026-06-16T00:00:00Z',
    imagePaths: ['studio/j/v1.png'], mode: 'image',
    config: { prompt: 'a dragon', model: 'm', referenceImages: [] },
    ...p,
  };
}

describe('filterRounds', () => {
  const favs = ['studio/j/v1.png'];
  const hidden = ['studio/h/v1.png'];

  it('默认放行全部', () => {
    const rounds = [doneRound({}), doneRound({ jobId: 'k' })];
    expect(filterRounds(rounds, DEFAULT_HISTORY_FILTERS, favs, hidden)).toHaveLength(2);
  });
  it('搜索按 prompt 子串（大小写不敏感）', () => {
    const rounds = [doneRound({ config: { prompt: 'A Dragon', model: 'm', referenceImages: [] } })];
    expect(filterRounds(rounds, { ...DEFAULT_HISTORY_FILTERS, search: 'dragon' }, favs, hidden)).toHaveLength(1);
    expect(filterRounds(rounds, { ...DEFAULT_HISTORY_FILTERS, search: 'cat' }, favs, hidden)).toHaveLength(0);
  });
  it('modes 用 OR 语义保留所有已选生成模式', () => {
    const rounds = [
      doneRound({ jobId: 'i', mode: 'image' }),
      doneRound({ jobId: 'v', mode: 'video' }),
      doneRound({ jobId: 'a', mode: 'audio' }),
      doneRound({ jobId: 's', mode: 'agent' }),
    ];
    const out = filterRounds(
      rounds,
      { ...DEFAULT_HISTORY_FILTERS, modes: ['image', 'video'] },
      favs,
      hidden,
    );
    expect(out.map((round) => round.mode)).toEqual(['image', 'video']);
    const audioOut = filterRounds(
      rounds,
      { ...DEFAULT_HISTORY_FILTERS, modes: ['audio'] },
      favs,
      hidden,
    );
    expect(audioOut.map((round) => round.mode)).toEqual(['audio']);
  });
  it('op=favorite 只留含收藏图的轮', () => {
    const rounds = [doneRound({ imagePaths: ['studio/j/v1.png'] }), doneRound({ jobId: 'k', imagePaths: ['studio/x/v1.png'] })];
    const out = filterRounds(rounds, { ...DEFAULT_HISTORY_FILTERS, op: 'favorite' }, favs, hidden);
    expect(out).toHaveLength(1);
    expect((out[0] as { jobId: string }).jobId).toBe('j');
  });
  it('op=favorite 排除无产物的 pending 轮', () => {
    const pending: RoundState = { kind: 'pending', startedAt: Date.parse('2026-06-16T00:00:00Z'), mode: 'image', config: { prompt: 'x', model: 'm', referenceImages: [] } };
    expect(filterRounds([pending], { ...DEFAULT_HISTORY_FILTERS, op: 'favorite' }, favs, hidden)).toHaveLength(0);
  });
});

describe('mixedTimeline', () => {
  const turn = (id: string, tool: string) => ({ turn_id: id, client_message_id: id, status: 'idle' as const,
    attachment_ids: [], asset_ids: [], steps: [{ step_id: id + '-s', tool, summary: '', status: 'completed' as const }] });
  const session = { session_id: 's1', created_at: '2026-11-30T00:00:00Z', messages: [],
    turns: [turn('t-gen', 'run_generation'), turn('t-chat', 'list_models')] } as unknown as StudioAgentSession;
  const ids = (jobsLoaded: boolean, jobs: Job[] = []) =>
    mixedTimeline([], session, jobs, { jobsLoaded }).map(r => r.kind === 'agent' ? r.turn.turn_id : '');

  it('提交过生成、任务记录已全部删掉的轮次随记录一起消失；任务读全之前不藏', () => {
    expect(ids(false)).toEqual(['t-gen', 't-chat']);
    expect(ids(true)).toEqual(['t-chat']);
    const job = { job_id: 'j', studio_agent_session_id: 's1', studio_agent_turn_id: 't-gen' } as Job;
    expect(ids(true, [job])).toEqual(['t-gen', 't-chat']);
  });
});
