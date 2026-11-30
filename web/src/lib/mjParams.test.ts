import { describe, expect, it } from 'vitest';

import {
  MJ_DEFAULTS,
  evolinkMjParams,
  mjParamsFromJob,
  mjParamsToJob,
  mjSummary,
  normalizeProfileInput,
  normalizeVersion,
  tileSupported,
  hdSupported,
  versionsFor,
  type MjParams,
} from './mjParams';

describe('mjParamsToJob', () => {
  it('EvoLink 切换渠道后固定 V8.2 Fast，清除个人 profile 与角色参考权重', () => {
    const params = evolinkMjParams({ ...MJ_DEFAULTS, botType: 'NIJI_JOURNEY', mode: 'TURBO',
      version: '6', profile: 'profile1', cw: 100, ow: 250, srefCode: '12345', sw: 250, chaos: 10 });
    expect(params).toMatchObject({ botType: 'MID_JOURNEY', mode: 'FAST', version: '8.2',
      profile: '', cw: null, ow: null, srefCode: '12345', sw: 250, chaos: 10 });
    const out = mjParamsToJob(params);
    expect(out).not.toHaveProperty('mj_profile');
    expect(out).not.toHaveProperty('mj_cw');
    expect(out).not.toHaveProperty('mj_ow');
    expect(out).toMatchObject({ mj_sref_code: '12345', mj_sw: 250, mode: 'FAST', mj_version: '8.2' });
  });
  it('决定产物外观的参数一律显式发，即使等于厂商默认值', () => {
    // 「省略等于默认」会在厂商改默认值那天静默改掉所有出图（本仓在 Ark 的 watermark 上踩过）。
    const out = mjParamsToJob(MJ_DEFAULTS);
    expect(out).toMatchObject({
      bot_type: 'MID_JOURNEY',
      mode: 'FAST',
      mj_version: '8.2',
      mj_stylize: 100,
      mj_chaos: 0,
      mj_weird: 0,
    });
  });

  it('没有默认值概念的参数无值就不发', () => {
    const out = mjParamsToJob(MJ_DEFAULTS);
    expect(out).not.toHaveProperty('mj_seed');
    expect(out).not.toHaveProperty('mj_no');
    expect(out).not.toHaveProperty('mj_iw');
    expect(out).not.toHaveProperty('mj_tile');
    expect(out).not.toHaveProperty('mj_style_raw');
    expect(out).not.toHaveProperty('mj_sref_code');
    expect(out).not.toHaveProperty('mj_profile');
  });

  it('给了值就发，seed 走整数、no 去空白', () => {
    const out = mjParamsToJob({
      ...MJ_DEFAULTS,
      seed: '12345',
      no: '  text, watermark  ',
      tile: true,
      styleRaw: true,
      iw: 1.5,
    });
    expect(out.mj_seed).toBe(12345);
    expect(out.mj_no).toBe('text, watermark');
    expect(out.mj_tile).toBe(true);
    expect(out.mj_style_raw).toBe(true);
    expect(out.mj_iw).toBe(1.5);
  });

  it('seed 是非数字文本时不发（输入框可能留着半截内容）', () => {
    expect(mjParamsToJob({ ...MJ_DEFAULTS, seed: 'abc' })).not.toHaveProperty('mj_seed');
    expect(mjParamsToJob({ ...MJ_DEFAULTS, seed: '   ' })).not.toHaveProperty('mj_seed');
  });

  it('tile=false 不发 —— flag 是开关，关就是不加', () => {
    expect(mjParamsToJob({ ...MJ_DEFAULTS, tile: false })).not.toHaveProperty('mj_tile');
  });
});

describe('HD', () => {
  it('开了才发 mj_hd，并能从 job 还原', () => {
    expect(mjParamsToJob({ ...MJ_DEFAULTS, hd: false })).not.toHaveProperty('mj_hd');
    const out = mjParamsToJob({ ...MJ_DEFAULTS, botType: 'NIJI_JOURNEY', version: '8', hd: true });
    expect(out.mj_hd).toBe(true);
    expect(mjParamsFromJob(out).hd).toBe(true);
  });

  it('只在实测过的 niji 8 上开放', () => {
    expect(hdSupported('NIJI_JOURNEY', '8')).toBe(true);
    expect(hdSupported('NIJI_JOURNEY', '7')).toBe(false);
    expect(hdSupported('MID_JOURNEY', '8.2')).toBe(false);
  });

  it('EvoLink 参数不继承 HD', () => {
    expect(evolinkMjParams({ ...MJ_DEFAULTS, hd: true }).hd).toBe(false);
  });
});

describe('normalizeProfileInput', () => {
  it('完整参数粘贴不会占用 64 位 ID 的长度预算', () => {
    const profile = 'a'.repeat(64);
    expect(normalizeProfileInput(`--profile ${profile}`)).toBe(profile);
    expect(normalizeProfileInput(`--p ${profile}`)).toBe(profile);
  });

  it('非法字符与超长值直接拒绝，不改写成另一个 ID', () => {
    expect(normalizeProfileInput('abc-def')).toBeNull();
    expect(normalizeProfileInput('bad profile')).toBeNull();
    expect(normalizeProfileInput('a'.repeat(65))).toBeNull();
  });
});

describe('mjParamsFromJob', () => {
  it('往返不丢：面板 → job params → 面板', () => {
    const original: MjParams = {
      botType: 'NIJI_JOURNEY',
      mode: 'TURBO',
      version: '7', // niji 体系的合法版本；填 MJ 的版本号会被纠正，那是另一条用例在管
      stylize: 750,
      chaos: 25,
      srefCode: '1967932137',
      profile: 'e6wl24r',
      weird: 1000,
      seed: '999',
      no: 'blur',
      tile: true,
      styleRaw: true,
      hd: true,
      iw: 2,
      sw: 250,
      cw: 50,
      ow: 500,
    };
    expect(mjParamsFromJob(mjParamsToJob(original))).toEqual(original);
  });

  it('旧 job / 空 params 回落到默认值', () => {
    expect(mjParamsFromJob(undefined)).toEqual(MJ_DEFAULTS);
    expect(mjParamsFromJob({})).toEqual(MJ_DEFAULTS);
  });

  it('脏数据不污染面板状态', () => {
    const restored = mjParamsFromJob({
      bot_type: 'WHATEVER',
      mode: 'std', // kling 的档位落到 MJ 字段上
      mj_stylize: 'high',
      mj_chaos: null,
      mj_version: '',
    });
    expect(restored.botType).toBe('MID_JOURNEY');
    expect(restored.mode).toBe('FAST');
    expect(restored.stylize).toBe(MJ_DEFAULTS.stylize);
    expect(restored.chaos).toBe(MJ_DEFAULTS.chaos);
    expect(restored.version).toBe(MJ_DEFAULTS.version);
    expect(mjParamsFromJob({ mj_profile: '--profile e6wl24r' }).profile).toBe('');
  });
});

describe('版本体系随模型切换', () => {
  it('两套版本档位不通用', () => {
    expect(versionsFor('MID_JOURNEY')).toEqual(['8.2', '8.1', '8', '7', '6.1', '6']);
    expect(versionsFor('NIJI_JOURNEY')).toEqual(['8', '7', '6', '5']);
  });

  it('切到 niji 时把不合法的版本纠到 niji 的首档', () => {
    // 6.1 只有 MJ 有，切到 niji 回到首档 8。
    expect(normalizeVersion('NIJI_JOURNEY', '6.1')).toBe('8');
    expect(normalizeVersion('NIJI_JOURNEY', '6')).toBe('6');   // 6 两边都有，留着
    expect(normalizeVersion('MID_JOURNEY', '5')).toBe('8.2');  // 5 只有 niji 有
    expect(normalizeVersion('MID_JOURNEY', '8.1')).toBe('8.1');
  });

  it('从 job 还原时也按 botType 纠版本（旧 job 可能存着另一套的版本号）', () => {
    const restored = mjParamsFromJob({ bot_type: 'NIJI_JOURNEY', mj_version: '6.1' });
    expect(restored.version).toBe('8');
  });
});

describe('mjSummary', () => {
  it('默认态只显示模型版本 / 速度档 / 风格化', () => {
    expect(mjSummary(MJ_DEFAULTS)).toBe('v8.2 · 快速 · s100');
  });

  it('niji 与非零的 chaos / weird / styleRaw / tile 才出现在摘要里', () => {
    const s = mjSummary({
      ...MJ_DEFAULTS,
      botType: 'NIJI_JOURNEY',
      version: '8',
      mode: 'TURBO',
      chaos: 10,
      weird: 250,
      styleRaw: true,
      tile: true,
    });
    expect(s).toBe('niji 8 · 极速 · s100 · c10 · w250 · raw · 平铺');
  });
});

describe('tile 的版本门禁', () => {
  it('只挡 niji 7 和 niji 8 —— 已实测能用的版本一个都不许被顺手关掉', () => {
    expect(tileSupported('NIJI_JOURNEY', '8')).toBe(false);
    expect(tileSupported('NIJI_JOURNEY', '7')).toBe(false);
    expect(tileSupported('NIJI_JOURNEY', '6')).toBe(true);
    expect(tileSupported('NIJI_JOURNEY', '5')).toBe(true);
    expect(tileSupported('MID_JOURNEY', '8.2')).toBe(true);
    expect(tileSupported('MID_JOURNEY', '7')).toBe(true);
  });
});
