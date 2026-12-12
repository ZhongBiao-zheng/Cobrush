import { describe, it, expect } from 'vitest';

import { imageControlCaps } from './imageControlCaps';
import { isEvolinkMidjourney } from './modelFamily';
import { normalizeGptImagePixelSize, normalizeStudioPixelSizeForModel } from './studioSize';

describe('imageControlCaps', () => {
  it('Tuzi GPT 2.5 exposes five qualities without resolution tiers', () => {
    for (const model of ['gpt-image-2.5', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst', 'gpt-image-2.5-vip']) {
      expect(imageControlCaps(model, 'custom', 'https://api.tu-zi.com', 'default')).toMatchObject({
        resolutions: [], qualities: ['low', 'medium', 'high', 'xhigh', 'max'], showCustomSize: false, showResolution: false,
      });
    }
    expect(imageControlCaps('gpt-image-2.5-flare', 'custom', 'https://api.tu-zi.com', 'default').showAutoSize).toBe(true);
    for (const group of ['image', undefined]) {
      expect(imageControlCaps('gpt-image-2.5-flare', 'custom', 'https://api.tu-zi.com', group).qualities).toContain('high');
    }
    expect(imageControlCaps('gpt-image-2.5-1k', 'custom', 'https://api.tu-zi.com', 'default').resolutions).toEqual([]);
  });
  it('GPT Image 2.6 暴露规划强度与 GIF，2.5 及其他族不暴露', () => {
    for (const model of ['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst']) {
      const direct = imageControlCaps(model, 'openai');
      expect(direct.complexities).toEqual(['low', 'medium', 'high']);
      expect(direct.gifOutput).toBe(true);
      expect(direct.showAutoSize).toBe(true);
      // Tuzi 上与 2.5 同一套：五档质量、无 K 档、保留 AUTO。
      expect(imageControlCaps(model, 'custom', 'https://api.tu-zi.com', 'default')).toMatchObject({
        resolutions: [], qualities: ['low', 'medium', 'high', 'xhigh', 'max'], showAutoSize: true, gifOutput: false,
        complexities: ['low', 'medium', 'high'],
      });
      expect(imageControlCaps(model, 'custom', 'https://api.openai-hk.com')).toMatchObject({
        showAutoSize: true, gifOutput: true,
      });
    }
    for (const model of ['gpt-image-2.6', 'gpt-image-2.6-1k']) {
      expect(imageControlCaps(model, 'custom', 'https://api.tu-zi.com/v1').gifOutput).toBe(true);
    }
    for (const model of ['gpt-image-2.5-sunburst', 'gpt-image-2', 'nano-banana-pro', 'seedream-5.0-pro']) {
      expect(imageControlCaps(model, 'openai').complexities).toBeNull();
      expect(imageControlCaps(model, 'openai').gifOutput).toBe(false);
    }
    expect(imageControlCaps('gpt-image-2.6-flare', 'comfyui').complexities).toBeNull();
    // 非 OpenAI Images 协议早退渠道不得暴露 GPT Image 2.6 专属扩展参数
    for (const provider of ['web_account', 'pippit_cli', 'comfyui', 'jimeng_cli', 'chatgpt', 'openrouter'] as const) {
      const caps = imageControlCaps('gpt-image-2.6-sunburst', provider);
      expect(caps.complexities, `${provider} 不应暴露 complexities`).toBeNull();
      expect(caps.gifOutput, `${provider} 不应暴露 gifOutput`).toBe(false);
    }
    const viaRouter = imageControlCaps('openai/gpt-image-2.6-flare', 'openrouter', 'https://openrouter.ai/api/v1');
    expect(viaRouter.complexities).toBeNull();
    expect(viaRouter.gifOutput).toBe(false);
    expect(viaRouter.showAutoSize).toBe(true);
    expect(imageControlCaps('openai/gpt-image-2.6-sunburst', 'openrouter', 'https://openrouter.ai/api/v1').resolutions).toEqual(['2K', '4K']);
  });
  it('EvoLink V8.2 保留比例，不开放通用质量、AUTO 或像素尺寸', () => {
    expect(imageControlCaps('mj-v8.2', 'evolink', 'https://api.evolink.ai/v1')).toMatchObject({
      family: 'midjourney', qualities: null, sizeKind: 'none',
      showResolution: false, showCustomSize: false, showAutoSize: false,
    });
    expect(imageControlCaps('mj-v8.2', 'evolink').ratios).toContain('16:9');
    expect(isEvolinkMidjourney('mj-v8.2', 'evolink')).toBe(true);
    expect(isEvolinkMidjourney('mj-v8.2', 'custom')).toBe(false);
    expect(isEvolinkMidjourney('mj-v8.2-upload-paint', 'evolink')).toBe(false);
  });
  it('nano-banana: 仅比例 + 质量，无分辨率/自定义尺寸，size 传比例', () => {
    const c = imageControlCaps('nano-banana');
    expect(c.family).toBe('nano-banana');
    expect(c.showResolution).toBe(false);
    expect(c.showCustomSize).toBe(false);
    expect(c.qualities).toEqual(['low', 'medium', 'high']);
    expect(c.sizeKind).toBe('ratio');
  });

  it('固定 2K/4K 型号由模型名控制清晰度，不显示或提交 quality', () => {
    expect(imageControlCaps('nano-banana-pro-4k').qualities).toBeNull();
    expect(imageControlCaps('nano-banana-2-2k').qualities).toBeNull();
    expect(imageControlCaps('vendor/nano_banana_pro_4k').qualities).toBeNull();
    expect(imageControlCaps('nano-banana-pro-4k-vip').qualities).toBeNull();
    expect(imageControlCaps('nano-banana-pro').qualities).toEqual(['low', 'medium', 'high']);
  });

  it('gpt-image: 比例 + 自定义尺寸 + 质量(含 auto)，无分辨率，size 传像素', () => {
    const c = imageControlCaps('gpt-image-2');
    expect(c.family).toBe('gpt-image');
    expect(c.showResolution).toBe(false);
    expect(c.showCustomSize).toBe(true);
    expect(c.qualities).toContain('auto');
    expect(c.sizeKind).toBe('pixels');
  });

  it('seedream: 分辨率 + 自定义尺寸，无质量', () => {
    const c = imageControlCaps('doubao-seedream-5-0-260128');
    expect(c.family).toBe('seedream');
    expect(c.showResolution).toBe(true);
    expect(c.showCustomSize).toBe(true);
    expect(c.qualities).toBeNull();
  });

  it('未知模型回落 standard: 与 seedream 同控件，但不做最小像素归一', () => {
    const c = imageControlCaps('black-forest-labs/flux.2-pro');
    expect(c.family).toBe('standard');
    expect(c.showResolution).toBe(true);
    expect(c.qualities).toBeNull();
  });

  it('Tuzi 的 Nano Banana 3 走 Gemini 原生全量能力（14 比例 / 1K-8K / 透明背景 / 思考等级 / 14 参考图）', () => {
    for (const modelId of ['gemini-nano-banana-3', 'nano-banana-3']) {
      const c = imageControlCaps(modelId, 'custom', 'https://api.tu-zi.com');
      expect(c.family).toBe('nano-banana');
      expect(c.sizeKind).toBe('ratio');
      expect(c.showResolution).toBe(true);
      expect(c.resolutions).toEqual(['1K', '2K', '4K', '8K']);
      expect(c.ratios).toContain('8:1');
      expect(c.ratios).toHaveLength(14);
      expect(c.qualities).toBeNull();
      expect(c.transparentBackground).toBe(true);
      expect(c.thinkingLevels).toEqual(['minimal', 'medium', 'high']);
      expect(c.maxRefImages).toBe(14);
    }
  });
});

describe('normalizeGptImagePixelSize', () => {
  it('4K 取整后仍不超过最大像素数', () => {
    expect(normalizeGptImagePixelSize({ w: 4096, h: 3072 })).toEqual({ w: 3312, h: 2480 });
    expect(normalizeGptImagePixelSize({ w: 3072, h: 4096 })).toEqual({ w: 2480, h: 3312 });
  });
  it('双边取 16 的倍数', () => {
    expect(normalizeGptImagePixelSize({ w: 1000, h: 1000 })).toEqual({ w: 1008, h: 1008 });
  });

  it('最大边超 3840 按比例钳制', () => {
    const { w, h } = normalizeGptImagePixelSize({ w: 5000, h: 2000 });
    expect(Math.max(w, h)).toBeLessThanOrEqual(3840);
    expect(w % 16).toBe(0);
    expect(h % 16).toBe(0);
  });

  it('normalizeStudioPixelSizeForModel 对 gpt-image 走 /16 归一', () => {
    expect(normalizeStudioPixelSizeForModel({ w: 1000, h: 1000 }, 'gpt-image-2'))
      .toEqual({ w: 1008, h: 1008 });
    // standard 族不归一（既不 /16 也无像素下限）
    expect(normalizeStudioPixelSizeForModel({ w: 1000, h: 1000 }, 'some-model'))
      .toEqual({ w: 1000, h: 1000 });
  });

  it('seedream 按模型分档抬到像素下限：pro 921600、其余 3686400', () => {
    // 2048×1152（16:9 通用算法）低于默认下限 → 抬到 ≥3686400，避免后端静默改写
    const lite = normalizeStudioPixelSizeForModel({ w: 2048, h: 1152 }, 'seedream-5.0-lite');
    expect(lite.w * lite.h).toBeGreaterThanOrEqual(3686400);
    // pro 下限只有 921600，2048×1152 已经够 → 原样，不白付 4 倍像素
    expect(normalizeStudioPixelSizeForModel({ w: 2048, h: 1152 }, 'seedream-5.0-pro'))
      .toEqual({ w: 2048, h: 1152 });
  });
});
