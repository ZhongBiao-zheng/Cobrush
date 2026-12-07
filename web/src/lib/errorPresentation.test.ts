import { describe, expect, it } from 'vitest';
import { presentJobError } from './errorPresentation';

const params = {} as Parameters<typeof presentJobError>[0]['params'];
const site = { homepage_url: 'https://api.tu-zi.com' };

describe('presentJobError insufficient_balance', () => {
  it('points a used-up token quota to the token limit instead of top-up', () => {
    const job = {
      error_code: 'insufficient_balance' as const,
      error: 'image api 403: {"error":{"message":"token quota is not enough","code":"pre_consume_token_quota_failed"}}',
      params,
    };
    expect(presentJobError(job, site)).toEqual({
      message: '这把令牌的额度用完了',
      action: { label: '调高令牌额度', kind: 'topup', href: 'https://api.tu-zi.com' },
    });
  });

  it('keeps top-up for an account balance shortfall', () => {
    const job = { error_code: 'insufficient_balance' as const, error: 'user quota is not enough', params };
    expect(presentJobError(job, site).action?.label).toBe('去充值');
  });
});
