import { describe, expect, it } from 'vitest';

import {
  audioEstimateLabel,
  estimateGenerationCost,
  estimateGenerationCostForSubmission,
  formatGenerationCost,
  setTokenDancePrices,
} from './generationCost';
import { normalizeStudioSizeForModel } from './studioSize';

describe('estimateGenerationCost', () => {
  it('matches Tuzi default GPT 2.5 explicit tiers, pixel thresholds and AUTO', () => {
    const provider = { provider: 'custom', baseUrl: 'https://api.tu-zi.com', billingGroup: 'default' };
    for (const id of ['gpt-image-2.5-flare', 'gpt-image-2.5-sunburst']) {
      const request = { provider, model: { id }, kind: 'image' as const, count: 1, size: '2048x2048' };
      expect(estimateGenerationCost(request)).toBeNull();
      for (const sizeMode of ['ratio', 'custom'] as const) {
        expect(estimateGenerationCost({ ...request, sizeMode, resolution: '2K' })).toBeNull();
        expect(estimateGenerationCost({ ...request, sizeMode, resolution: '4K' })).toBeNull();
      }
      expect(estimateGenerationCost({ ...request, quality: '1k' })).toBeNull();
      expect(estimateGenerationCost({ ...request, size: '1920x1920' })).toBeNull();
      expect(estimateGenerationCost({ ...request, size: '1920x1921' })).toBeNull();
      expect(estimateGenerationCost({ ...request, size: '1024x1536' })).toBeNull();
      expect(estimateGenerationCost({ ...request, sizeMode: 'auto', size: 'auto', resolution: '4K', quality: 'high' })).toBeNull();
      expect(estimateGenerationCost({ ...request, provider: { ...provider, billingGroup: 'image' } })).toBeNull();
    }
    expect(estimateGenerationCost({ provider, model: { id: 'gpt-image-2.5' }, kind: 'image', size: '1024x1536' })).toBeNull();
    expect(estimateGenerationCost({ provider, model: { id: 'gpt-image-2.5-vip' }, kind: 'image', resolution: '4K' })).toBeNull();
    expect(estimateGenerationCost({ provider, model: { id: 'gpt-image-2.5-1k' }, kind: 'image', resolution: '4K', count: 2 })).toBeNull();
  });
  it.each([1, 2, 4])('prices EvoLink MJ V8.2 once for %s outputs', (count) => {
    const request = {
      provider: { provider: 'evolink', baseUrl: 'https://api.evolink.ai/v1' },
      model: { id: 'mj-v8.2', protocol: 'evolink' }, kind: 'image' as const, count,
    };
    expect(estimateGenerationCost(request)).toBe(0.56);
    expect(estimateGenerationCost({ ...request, imageEdit: true })).toBe(0.84);
    expect(estimateGenerationCost({
      ...request, provider: { ...request.provider, billingGroup: 'default' },
    })).toBe(0.56);
  });

  it('keeps unimplemented EvoLink models and other channels unpriced', () => {
    const request = {
      provider: { provider: 'evolink', baseUrl: 'https://api.evolink.ai/v1' },
      model: { id: 'mj-v8.2', protocol: 'evolink' }, kind: 'image' as const,
    };
    for (const id of ['mj-v8.1', 'mj-v8.2-upload-paint', 'mj-v8.2-remix', 'gpt-image-2']) {
      expect(estimateGenerationCost({ ...request, model: { id } })).toBeNull();
    }
    expect(estimateGenerationCost({
      ...request, model: { ...request.model, protocol: 'openai' },
    })).toBeNull();
    expect(estimateGenerationCost({
      ...request, provider: { provider: 'evolink', baseUrl: 'https://other.example/v1' },
    })).toBeNull();
    expect(estimateGenerationCost({
      ...request, provider: { provider: 'custom', baseUrl: 'https://api.evolink.ai/v1' },
    })).toBeNull();
    expect(estimateGenerationCost({
      ...request, provider: { provider: 'custom', baseUrl: 'https://api.tu-zi.com/v1',
        billingGroup: 'default' },
    })).toBeNull();
  });

  it('uses the upload-paint request price when freezing an EvoLink image edit', () => {
    const key = {
      alias: 'EvoLink', provider: 'evolink', base_url: 'https://api.evolink.ai/v1',
      access_key: 'masked', secret_key: null, capabilities: [], notes: '',
      created_at: '2026-10-15T00:00:00Z',
      models: [{ id: 'mj-v8.2', name: 'Midjourney V8.2', modality: 'image' as const,
        protocol: 'evolink' }],
    };
    expect(estimateGenerationCostForSubmission(key, 'mj-v8.2', 'image', { n: 4 })).toBe(0.56);
    expect(estimateGenerationCostForSubmission(key, 'mj-v8.2', 'image', {
      n: 4, image_edit: { mode: 'outpaint' },
    })).toBe(0.84);
  });

  it.each(['gpt-image-2.5-sunburst', 'gpt-image-2.5-flare'])(
    'leaves OpenAI-HK %s on the server for every quality', (id) => {
      for (const quality of ['low', 'medium', 'high', 'auto', undefined] as const) {
        expect(estimateGenerationCost({
          provider: { provider: 'custom', baseUrl: 'https://api.openai-hk.com' },
          model: { id }, kind: 'image', count: 3, quality,
        })).toBeNull();
      }
      expect(estimateGenerationCost({
        provider: { provider: 'custom', baseUrl: 'https://api.example.com' },
        model: { id }, kind: 'image', count: 1,
      })).toBeNull();
      expect(estimateGenerationCost({
        provider: { provider: 'custom', baseUrl: 'https://api.openai-hk.com' },
        model: { id: `${id}-unknown` }, kind: 'image', count: 1,
      })).toBeNull();
      const params = { n: 2, quality: 'low' };
      expect(estimateGenerationCostForSubmission({
        alias: 'OpenAI-HK', provider: 'custom', base_url: 'https://api.openai-hk.com',
        access_key: 'masked', secret_key: null, capabilities: ['portrait'], notes: '',
        created_at: '2026-09-09T00:00:00Z',
        models: [{ id, name: id, modality: 'image' }],
      }, id, 'image', params)).toBeNull();
      expect(params).toEqual({ n: 2, quality: 'low' });
    },
  );
  it('leaves OpenAI-HK GPT Image 2 pricing to the server', () => {
    const result = estimateGenerationCost({
      provider: { provider: 'custom', baseUrl: 'https://api.openai-hk.com' },
      model: { id: 'gpt-image-2' },
      kind: 'image',
      count: 3,
      quality: 'low',
    });

    expect(result).toBeNull();
    expect(formatGenerationCost(0.24)).toBe('0.24¥');
  });

  it.each([
    ['low', 0.48],
    ['medium', 0.72],
    ['high', 1],
  ] as const)('leaves OpenAI-HK Nano Banana 2 %s unpriced', (quality, _price) => {
    expect(estimateGenerationCost({
      provider: { provider: 'custom', baseUrl: 'https://api.openai-hk.com' },
      model: { id: 'nano-banana-2' }, kind: 'image', count: 1, quality,
    })).toBeNull();
  });

  it.each([
    ['low', 0.099], ['medium', 0.105], ['high', 0.126],
    ['auto', 0.099], [undefined, 0.099],
  ] as const)('prices Tuzi Gemini 3 Pro %s at the announced tier', (quality, _price) => {
    const provider = {
      provider: 'custom', baseUrl: 'https://api.tu-zi.com', billingGroup: 'default',
    };
    for (const model of [
      'gemini-3-pro-image',
      'gemini-3-pro-image-preview',
      'nano-banana-pro',
    ]) {
      expect(estimateGenerationCost({
        provider, model: { id: model }, kind: 'image', count: 2, quality,
      })).toBeNull();
    }
  });

  it.each([
    ['nano-banana-pro-2k', 0.21], ['nano-banana-pro-4k', 0.252],
  ])('uses the fixed resolution encoded in %s', (model, _price) => {
    for (const quality of ['low', 'medium', 'high', 'auto', undefined] as const) {
      expect(estimateGenerationCost({
        provider: { baseUrl: 'https://api.tu-zi.com/v1', billingGroup: 'default' },
        model: { id: model }, kind: 'image', count: 2, quality,
      })).toBeNull();
    }
  });

  it('keeps other Tuzi models and billing groups at their existing rates', () => {
    for (const [model, _price] of [
      ['seedream-4-5', 0.12], ['seedream-5-0-pro', 0.6],
      ['nano-banana-2', 0.3], ['nano-banana-2-2k', 0.48], ['nano-banana-2-4k', 0.82],
    ] as const) {
      expect(estimateGenerationCost({
        provider: { baseUrl: 'https://api.tu-zi.com', billingGroup: 'default' },
        model: { id: model }, kind: 'image', count: 1, quality: 'high',
      })).toBeNull();
    }
    expect(estimateGenerationCost({
      provider: {
        provider: 'custom', baseUrl: 'https://api.tu-zi.com', billingGroup: '绘画',
      },
      model: { id: 'gpt-image-2' }, kind: 'image', count: 2,
    })).toBeNull();
  });

  it.each([
    ['1024x1024', 'low', 1, 0.028],
    ['768x1024', 'high', 2, 0.056],
    ['1025x1024', 'low', 1, 0.12],
    ['2048x1152', 'auto', 1, 0.12],
    ['2049x1024', 'low', 1, 0.12],
    ['2048x512', 'auto', 1, 0.028],
    ['2048x513', 'auto', 1, 0.12],
    ['2048x2048', 'auto', 1, 0.12],
    ['2048x2049', 'auto', 1, 0.21],
    ['3840x2160', 'high', 2, 0.42],
  ] as const)(
    'prices Tuzi default GPT Image 2 size %s independently of quality',
    (size, quality, count, _price) => {
      expect(estimateGenerationCost({
        provider: { baseUrl: 'https://api.tu-zi.com/v1', billingGroup: 'default' },
        model: { id: 'gpt-image-2' }, kind: 'image', size, quality, count,
      })).toBeNull();
    },
  );

  it.each([
    [1254, 1254], [1024, 1536], [1536, 1024],
    [1086, 1448], [1448, 1086], [1122, 1402], [1402, 1122],
    [1672, 941], [941, 1672], [1915, 821], [821, 1915],
  ])('prices the exact Tuzi 1K size %sx%s without widening its boundary', (w, h) => {
    for (const [size, _price] of [
      [`${w}x${h}`, 0.028], [`${w}X${h}`, 0.028],
      [`${w - 1}x${h}`, 0.12], [`${w + 1}x${h}`, 0.12],
      [`${w}x${h - 1}`, 0.12], [`${w}x${h + 1}`, 0.12],
      [`0${w}x${h}`, 0.12],
    ] as const) {
      expect(estimateGenerationCost({
        provider: { baseUrl: 'https://api.tu-zi.com', billingGroup: 'default' },
        model: { id: 'gpt-image-2' }, kind: 'image', size,
      }), size).toBeNull();
    }
  });

  it.each([undefined, 'auto', '1024x1024', '2048x2048', '3840x2160'])(
    'prices Tuzi gpt-image-2-1k at its fixed rate for size %s', (size) => {
      expect(estimateGenerationCost({
        provider: { baseUrl: 'https://api.tu-zi.com', billingGroup: 'default' },
        model: { id: 'gpt-image-2-1k' }, kind: 'image', size, quality: 'high', count: 3,
      })).toBeNull();
    },
  );

  it('does not apply the fixed 1K SKU price to other groups, channels or model spellings', () => {
    for (const provider of [
      { baseUrl: 'https://api.tu-zi.com' },
      { baseUrl: 'https://api.tu-zi.com', billingGroup: '绘画' },
      { baseUrl: 'https://api.tu-zi.com', billingGroup: 'unknown' },
      { baseUrl: 'https://api.openai-hk.com', billingGroup: 'default' },
      { baseUrl: 'https://api.tu-zi.com.example.com', billingGroup: 'default' },
    ]) {
      expect(estimateGenerationCost({
        provider, model: { id: 'gpt-image-2-1k' }, kind: 'image', size: '1024x1024',
      })).toBeNull();
    }
    for (const id of ['gpt-image-2-1k-vip', 'gpt-image-2-2k', 'GPT_IMAGE_2_1K']) {
      expect(estimateGenerationCost({
        provider: { baseUrl: 'https://api.tu-zi.com', billingGroup: 'default' },
        model: { id }, kind: 'image', size: '1024x1024',
      })).toBeNull();
    }
  });

  it.each([
    undefined, '', '1024', '1024:1024', '0x1024', '1024x-1', 'foo',
    '9007199254740992x1', '9007199254740991x2',
  ])(
    'does not guess Tuzi default GPT Image 2 pricing for size %s',
    (size) => {
      expect(estimateGenerationCost({
        provider: { baseUrl: 'https://api.tu-zi.com', billingGroup: 'default' },
        model: { id: 'gpt-image-2' }, kind: 'image', size,
      })).toBeNull();
    },
  );

  it('prices the final aligned size rather than the pre-normalized 1K whitelist input', () => {
    const size = normalizeStudioSizeForModel('1254x1254', 'gpt-image-2');
    expect(size).toBe('1248x1248');
    expect(estimateGenerationCost({
      provider: { baseUrl: 'https://api.tu-zi.com', billingGroup: 'default' },
      model: { id: 'gpt-image-2' }, kind: 'image', size,
    })).toBeNull();
  });

  it('passes the frozen submission size into Tuzi GPT Image 2 pricing', () => {
    const params = { size: '2048x2048', quality: 'low', n: 2, estimated_cost_cny: 0.07 };
    expect(estimateGenerationCostForSubmission({
      alias: 'tuzi', provider: 'custom', base_url: 'https://api.tu-zi.com',
      billing_group: 'default', access_key: 'masked', secret_key: null,
      capabilities: ['portrait'], notes: '', created_at: '2026-09-01T00:00:00Z',
      models: [{ id: 'gpt-image-2', name: 'GPT Image 2', modality: 'image' }],
    }, 'gpt-image-2', 'image', params)).toBeNull();
    expect(params).toEqual({
      size: '2048x2048', quality: 'low', n: 2, estimated_cost_cny: 0.07,
    });
  });

  it('does not reuse Tuzi default size pricing for another group or channel', () => {
    expect(estimateGenerationCost({
      provider: { baseUrl: 'https://api.tu-zi.com', billingGroup: '绘画' },
      model: { id: 'gpt-image-2' }, kind: 'image', size: '1024x1024', count: 2,
    })).toBeNull();
    expect(estimateGenerationCost({
      provider: { baseUrl: 'https://api.openai-hk.com', billingGroup: 'default' },
      model: { id: 'gpt-image-2' }, kind: 'image', size: '3840x2160', count: 2,
    })).toBeNull();
    for (const model of ['gpt-image-2-preview', 'GPT_IMAGE_2', 'gpt.image.2']) {
      expect(estimateGenerationCost({
        provider: { baseUrl: 'https://api.tu-zi.com', billingGroup: 'default' },
        model: { id: model }, kind: 'image', size: '1024x1024',
      })).toBeNull();
    }
  });

  it('does not reuse the Pro announcement for other channels, groups or unverified suffixes', () => {
    for (const model of [
      'nano-banana-pro-vip', 'nano-banana-pro-4k-vip', 'nano-banana-pro-hd',
      'gemini-3-pro-image-preview-4k', 'gemini-3-pro-image-new',
    ]) {
      expect(estimateGenerationCost({
        provider: { baseUrl: 'https://api.tu-zi.com', billingGroup: 'default' },
        model: { id: model }, kind: 'image', quality: 'high',
      })).toBeNull();
    }
    for (const provider of [
      { baseUrl: 'https://api.tu-zi.com' },
      { baseUrl: 'https://api.tu-zi.com', billingGroup: '绘画' },
      { baseUrl: 'https://api.tu-zi.com', billingGroup: 'unknown' },
      { baseUrl: 'https://tu-zi.com.example.org', billingGroup: 'default' },
      { baseUrl: 'https://api.openai-hk.com', billingGroup: 'default' },
    ]) {
      expect(estimateGenerationCost({
        provider, model: { id: 'nano-banana-pro' }, kind: 'image', quality: 'high',
      })).toBeNull();
    }
  });

  it('uses the new submission price without mutating a historical cost snapshot', () => {
    const params = { n: 2, quality: 'high', estimated_cost_cny: 0.6 };
    expect(estimateGenerationCostForSubmission({
      alias: 'tuzi', provider: 'custom', base_url: 'https://api.tu-zi.com',
      billing_group: 'default', access_key: 'masked', secret_key: null,
      capabilities: ['portrait'], notes: '', created_at: '2026-08-31T00:00:00Z',
      models: [{ id: 'nano-banana-pro', name: 'Nano Banana Pro', modality: 'image' }],
    }, 'nano-banana-pro', 'image', params)).toBeNull();
    expect(params).toEqual({ n: 2, quality: 'high', estimated_cost_cny: 0.6 });
  });

  it('does not guess Tuzi pricing without a verified billing group', () => {
    expect(estimateGenerationCost({
      provider: { provider: 'custom', baseUrl: 'https://api.tu-zi.com' },
      model: { id: 'gpt-image-2' }, kind: 'image', count: 1,
    })).toBeNull();
  });

  it('charges one Tuzi Midjourney task even though it yields four images', () => {
    expect(estimateGenerationCost({
      provider: {
        provider: 'custom', baseUrl: 'https://api.tu-zi.com', billingGroup: 'default',
      },
      model: { id: 'mj_imagine' }, kind: 'image', count: 4,
    })).toBeNull();
  });

  it('prices TokenDance Seedream image models from the synced snapshot', () => {
    setTokenDancePrices({
      'seedream-5.0-lite': { items: [{ id: 'ark:image-generations:generated_images', plans: [{ unit: 'images', rate: '0.22' }] }] },
      'seedream-5.0-pro': { items: [{ id: 'ark:image-generations:generated_images', plans: [
        { unit: 'images', rate: '0.3', range: { upper: 2610 } },
        { unit: 'images', rate: '0.6', range: { lower: 2610 } },
      ] }] },
    });
    expect(estimateGenerationCost({
      provider: { provider: 'tokendance', baseUrl: 'https://tokendance.space/gateway/v1' },
      model: { id: 'seedream-5.0-lite', protocol: 'openai' }, kind: 'image', count: 2,
    })).toBe(0.44);
    expect(estimateGenerationCost({
      provider: { provider: 'tokendance', baseUrl: 'https://tokendance.space/gateway/v1' },
      model: { id: 'seedream-5.0-pro', protocol: 'ark' }, kind: 'image', count: 2, size: '2048x2048',
    })).toBe(1.2);
    setTokenDancePrices({});
  });

  it('prices TokenDance speech per thousand characters, like the server', () => {
    setTokenDancePrices({
      'minimax-speech-2.8-turbo': { items: [
        { id: 'minimax:t2a_v2:characters', plans: [{ unit: 'kCharacters', rate: '0.16' }] },
        { id: 'minimax:t2a_v2_ws:characters', plans: [{ unit: 'kCharacters', rate: '0.16' }] },
        { id: 'minimax:voice_clone:characters', plans: [{ unit: 'kCharacters', rate: '0.28' }] },
      ] },
    });
    const speech = (textLength?: number, provider = 'tokendance') => estimateGenerationCost({
      provider: { provider, baseUrl: 'https://tokendance.space/gateway/v1' },
      model: { id: 'minimax-speech-2.8-turbo', protocol: 'minimax-t2a' }, kind: 'audio', textLength,
    });
    expect(speech(1000)).toBe(0.16);
    expect(speech(20)).toBe(0.0032);
    expect(speech()).toBeNull();
    expect(speech(20, 'custom')).toBeNull();
    setTokenDancePrices({});
  });

  it('prices TokenDance Kling by audio feature and skips input-video billing', () => {
    const sku = (resolution: string, rate: string, feature?: string) => ({
      specs: { resolution, ...(feature ? { feature } : {}) }, rate, unit: 'seconds',
    });
    setTokenDancePrices({
      'kling-3.0': { items: [
        { id: 'kling:motion-control:video_seconds', skus: [sku('720p', '0.72')] },
        { id: 'kling:text2video:video_seconds', skus: [sku('720p', '0.48', 'silent'), sku('720p', '0.72', 'sound')] },
      ] },
      'kling-4.0': { items: [
        { id: 'kling:omni-video-v2:video_input_seconds', skus: [sku('720p', '0.6')] },
        { id: 'kling:omni-video-v2:video_seconds', skus: [sku('720p', '1'), sku('1080p', '1.5')] },
      ] },
    });
    const cost = (id: string, extra: Record<string, unknown>) => estimateGenerationCost({
      provider: { provider: 'tokendance', baseUrl: 'https://tokendance.space/gateway/v1' },
      model: { id, protocol: 'klingai' }, kind: 'video', duration: 5, ...extra,
    });
    expect(cost('kling-3.0', { resolution: '720p' })).toBe(2.4);
    expect(cost('kling-3.0', { resolution: '720p', generateAudio: true })).toBe(3.6);
    expect(cost('kling-4.0', { resolution: '1080p' })).toBe(7.5);
    expect(cost('kling-4.0', { resolution: '720p', hasReferenceVideo: true })).toBeNull();
    setTokenDancePrices({});
  });

  it('calculates Ark Seedream per-image pricing', () => {
    const result = estimateGenerationCost({
      provider: {
        provider: 'seedream',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
      },
      model: { id: 'doubao-seedream-5-0-260128', protocol: 'ark' },
      kind: 'image',
      count: 2,
    });

    expect(result).toBe(0.44);
  });

  it('does not reuse Ark pricing for an unknown model through TokenDance', () => {
    const result = estimateGenerationCost({
      provider: { provider: 'tokendance', baseUrl: 'https://tokendance.space/gateway/v1' },
      model: { id: 'seedream-unknown', protocol: 'ark' },
      kind: 'image',
      count: 1,
    });

    expect(result).toBeNull();
  });

  it('estimates Ark Seedance output-token pricing from resolution and duration', () => {
    const result = estimateGenerationCost({
      provider: { provider: 'volcengine_video', baseUrl: null },
      model: { id: 'doubao-seedance-2-0-fast-260128', protocol: 'seedance' },
      kind: 'video',
      count: 2,
      duration: 5,
      resolution: '720p',
      ratio: '16:9',
      generateAudio: true,
      hasReferenceVideo: false,
    });

    expect(result).toBe(7.992);
    expect(formatGenerationCost(result!)).toBe('7.99¥');
  });

  it('费用展示最多保留两位小数，不补无意义的零', () => {
    expect(formatGenerationCost(10.1)).toBe('10.1¥');
    expect(formatGenerationCost(10.119)).toBe('10.12¥');
  });

  it('refuses a misleading Seedance estimate when reference-video duration is unknown', () => {
    const result = estimateGenerationCost({
      provider: { provider: 'seedance', baseUrl: null },
      model: { id: 'seedance-2.0', protocol: 'seedance' },
      kind: 'video',
      count: 1,
      duration: 5,
      resolution: '720p',
      ratio: '16:9',
      hasReferenceVideo: true,
    });

    expect(result).toBeNull();
  });

  it('requires a known Seedance ratio before estimating output tokens', () => {
    const result = estimateGenerationCost({
      provider: { provider: 'seedance', baseUrl: null },
      model: { id: 'seedance-2.0', protocol: 'seedance' },
      kind: 'video',
      duration: 5,
      resolution: '720p',
    });

    expect(result).toBeNull();
  });

  it('uses the official Seedance pixel mapping for the selected ratio', () => {
    const result = estimateGenerationCost({
      provider: { provider: 'seedance', baseUrl: null },
      model: { id: 'doubao-seedance-2-0-fast-260128', protocol: 'seedance' },
      kind: 'video',
      duration: 5,
      resolution: '720p',
      ratio: '4:3',
    });

    expect(result).toBe(4.021183);
  });

  it('does not price a direct channel when the model protocol conflicts', () => {
    const result = estimateGenerationCost({
      provider: { provider: 'seedance', baseUrl: null },
      model: { id: 'seedance-2.0', protocol: 'dashscope' },
      kind: 'video',
      duration: 5,
      resolution: '720p',
      ratio: '16:9',
    });

    expect(result).toBeNull();
  });

  it('calculates direct DashScope HappyHorse per-second pricing', () => {
    const result = estimateGenerationCost({
      provider: {
        provider: 'custom',
        baseUrl: 'https://dashscope.aliyuncs.com/api/v1',
      },
      model: { id: 'happyhorse-1.1-t2v', protocol: 'dashscope' },
      kind: 'video',
      count: 1,
      duration: 6,
      resolution: '1080P',
    });

    expect(result).toBe(7.2);
  });

  it('returns null for an unpriced provider', () => {
    const result = estimateGenerationCost({
      provider: { provider: 'custom', baseUrl: 'https://api.example.com' },
      model: { id: 'gpt-image-2' },
      kind: 'image',
      count: 1,
      quality: 'low',
    });

    expect(result).toBeNull();
  });

  it('does not trust a pricing-domain name embedded in another URL', () => {
    const result = estimateGenerationCost({
      provider: { provider: 'custom', baseUrl: 'https://proxy.example/openai-hk' },
      model: { id: 'gpt-image-2' },
      kind: 'image',
      count: 1,
      quality: 'low',
    });

    expect(result).toBeNull();
  });

  it('does not extend a verified Seedream price to an unknown model suffix', () => {
    const result = estimateGenerationCost({
      provider: { provider: 'seedream', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' },
      model: { id: 'doubao-seedream-5-0-260128-pro', protocol: 'ark' },
      kind: 'image',
      count: 1,
    });

    expect(result).toBeNull();
  });
});

describe('audioEstimateLabel', () => {
  const arkProvider = { provider: 'volces', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' };
  const seedAudio = { id: 'doubao-seed-audio-1-5', protocol: 'ark-audio' };

  it('朗读按去掉首尾空白后的 Unicode 字符数估价，不把几厘钱显示成免费', () => {
    const input = { provider: { provider: 'tokendance' }, model: { id: 'seed-tts-2.0', protocol: 'ark-tts' } };
    setTokenDancePrices({ 'seed-tts-2.0': { items: [
      { id: 'ark:tts:characters', plans: [{ unit: 'kCharacters', rate: '0.24' }] },
      { id: 'ark:tts_ws:characters', plans: [{ unit: 'kCharacters', rate: '0.4' }] },
    ] } });
    try {
      expect(audioEstimateLabel({ ...input, prompt: '  ' })).toBeNull();
      expect(audioEstimateLabel({ ...input, prompt: '雨停了。' })).toBe('<0.01¥');
      expect(audioEstimateLabel({ ...input, prompt: `  ${'💌'.repeat(500)}  ` })).toBe('约 0.12¥');
      expect(audioEstimateLabel({ ...input, prompt: '雨声', provider: { provider: 'custom' } })).toBeNull();
    } finally {
      setTokenDancePrices({});
    }
  });

  it('音乐按实际提交首数估价，排除写词项，缺价或无效价不能当成零元', () => {
    const input = { provider: { provider: 'tokendance' }, model: { id: 'yc-song-4.0', protocol: 'yinchao-song' } };
    const prices = (rate: string) => setTokenDancePrices({ 'yc-song-4.0': { items: [
      { id: 'yinchao:song:songs', plans: [{ unit: 'songs', rate }] },
      { id: 'yinchao:lyric-generate:lyrics', plans: [{ unit: 'songs', rate: '0.07' }] },
    ] } });
    try {
      prices('0.22');
      expect(audioEstimateLabel(input)).toBe('约 0.22¥');
      expect(audioEstimateLabel({ ...input, count: 2 })).toBe('约 0.44¥');
      expect(audioEstimateLabel({ ...input, count: 10 })).toBe('约 0.44¥');
      prices(' ');
      expect(audioEstimateLabel(input)).toBeNull();
    } finally {
      setTokenDancePrices({});
    }
    expect(audioEstimateLabel(input)).toBeNull();
  });

  it('按任务与是否含视频返回 Seed Audio 1.5 单价文案', () => {
    expect(audioEstimateLabel({ provider: arkProvider, model: seedAudio })).toBe('1¥/分钟');
    expect(audioEstimateLabel({ provider: arkProvider, model: seedAudio, hasReferenceVideo: true })).toBe('6¥/分钟');
    expect(audioEstimateLabel({ provider: arkProvider, model: seedAudio, audioTask: 'dub' })).toBe('4¥/分钟');
    expect(audioEstimateLabel({ provider: arkProvider, model: seedAudio, audioTask: 'separate' })).toBe('0.35¥/分钟');
  });

  it('方舟返回的带日期后缀的模型 ID 按同一型号计价', () => {
    const dated = { id: 'doubao-seed-audio-1-5-261128', protocol: 'ark-audio' };
    expect(audioEstimateLabel({ provider: arkProvider, model: dated })).toBe('1¥/分钟');
    expect(audioEstimateLabel({ provider: arkProvider, model: dated, audioTask: 'dub' })).toBe('4¥/分钟');
  });

  it('非火山直连渠道不套用直连单价', () => {
    expect(audioEstimateLabel({
      provider: { provider: 'custom', baseUrl: 'https://api.example.com/v1' },
      model: seedAudio,
    })).toBeNull();
  });
});
