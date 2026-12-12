import { useEffect, useRef, useState } from 'react';

import { PluginRpcError, type PluginClient, type PluginInput } from '../../../sdk';
import { Button, Checkbox, HelpMark, NumberField, SelectField, Swatch, TextAreaField, ThumbButton } from './kit/controls';
import {
  DEFAULT_STATE, LIMITS, OUTLINE_COLOR_OPTIONS, PRESET_NAMES, parseState, requestParams,
  type DitherKind, type Downsample, type PaletteKind, type PixelState, type SizeMode,
} from './state';

const SIZE_OPTIONS: ReadonlyArray<{ value: SizeMode; label: string }> = [
  { value: 'long_edge', label: '按长边' }, { value: 'block', label: '按像素块' },
];
const DOWNSAMPLE_OPTIONS: ReadonlyArray<{ value: Downsample; label: string }> = [
  { value: 'mode', label: '主色' }, { value: 'average', label: '平均' },
];
const PALETTE_OPTIONS: ReadonlyArray<{ value: PaletteKind; label: string }> = [
  { value: 'auto', label: '自动' }, { value: 'preset', label: '预设' }, { value: 'custom', label: '自定义' },
];
const PRESET_OPTIONS = Object.entries(PRESET_NAMES).map(([value, label]) => ({ value, label }));
const DITHER_OPTIONS: ReadonlyArray<{ value: DitherKind; label: string }> = [
  { value: 'none', label: '无' }, { value: 'bayer2', label: 'Bayer 2×2' }, { value: 'bayer4', label: 'Bayer 4×4' },
  { value: 'bayer8', label: 'Bayer 8×8' }, { value: 'floyd', label: 'Floyd–Steinberg' },
];
const ISOLATED_OPTIONS = [{ value: '0', label: '不处理' }, { value: '4', label: '四邻域' }, { value: '8', label: '八邻域' }] as const;
const CONNECTIVITY_OPTIONS = [{ value: '4', label: '四向' }, { value: '8', label: '八向' }] as const;
const CLEANUP_HELP = '孤立像素：与四周邻居都不同色的单个像素，换成邻居里最多的颜色。最小色块：小于这个面积的同色块并进周围的颜色，0 表示不合并。';
const THUMB_EDGE = 384;
const PREVIEW_DELAY = 250;
const message = (error: unknown) => (error instanceof PluginRpcError && error.code === 'SERVER_ERROR' ? error.message : '处理失败，请重试');

/** 把一张输入画成小图的 data URL：位图用完就关，几十帧也不常驻内存。 */
async function thumbnail(client: PluginClient, input: PluginInput): Promise<string> {
  const bitmap = await client.inputs.readBitmap(input.handle);
  const scale = Math.min(1, THUMB_EDGE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext('2d')?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas.toDataURL('image/webp', 0.9);
}

interface Preview { key: string; url: string; size: [number, number]; colors: string[] }

/** 编辑面板：原图与像素化结果并排，参数一改就由服务端重算预览，确认后放到画布。 */
export function Panel({ client }: { client: PluginClient }) {
  const [state, setState] = useState<PixelState>(DEFAULT_STATE);
  const [frames, setFrames] = useState<PluginInput[] | null>(null);
  const [thumbs, setThumbs] = useState<Record<string, string>>({});
  const [frame, setFrame] = useState(0);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const latest = useRef(state);

  useEffect(() => {
    let active = true;
    void (async () => {
      const node = await client.node.readSelf();
      const initial = parseState(node.payload);
      latest.current = initial;
      setState(initial);
      const images = (await client.inputs.list()).filter(input => input.kind === 'image');
      if (!active) return;
      setFrames(images);
      for (const input of images) {
        const url = await thumbnail(client, input);
        if (!active) return;
        setThumbs(current => ({ ...current, [input.handle]: url }));
      }
    })().catch(cause => { if (active) setError(message(cause)); });
    return () => { active = false; };
  }, [client]);

  const save = (patch: Partial<PixelState>) => {
    const next = { ...latest.current, ...patch };
    latest.current = next;
    setState(next);
    setDone(null);
    void client.node.writeSelf(next).catch(() => setError('保存失败，请重试'));
  };

  const handles = (frames ?? []).map(item => item.handle);
  const current = Math.min(frame, Math.max(0, handles.length - 1));
  // 放大倍数与是否另出原尺寸不影响预览本身，不触发重算。
  const { upscale: _upscale, keep_original_size: _keep, ...previewParams } = state;
  const previewKey = handles.length ? JSON.stringify([previewParams, current, handles]) : '';

  useEffect(() => {
    if (!previewKey) return;
    let active = true;
    const timer = window.setTimeout(() => {
      void client.server.call<Omit<Preview, 'key'>>('/preview', { ...requestParams(latest.current), frame: current }, handles)
        .then(result => { if (active) { setPreview({ key: previewKey, ...result }); setError(null); } })
        .catch(cause => { if (active) setError(message(cause)); });
    }, PREVIEW_DELAY);
    return () => { active = false; window.clearTimeout(timer); };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- previewKey 已包含参数、帧与输入
  }, [client, previewKey]);

  const run = async () => {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const result = await client.server.call<{ frame_count: number; original_node_id?: string }>(
        '/pixelate', requestParams(latest.current), handles);
      const count = result.original_node_id ? result.frame_count * 2 : result.frame_count;
      setDone(`已放到画布：${count} 张`);
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  };

  if (!frames) return <div className="panel"><div className="empty">{error ?? '读取中'}</div></div>;
  if (frames.length === 0) return <div className="panel"><div className="empty">连接一张图片，或一个结果组</div></div>;
  const source = frames[current];
  // 参数刚改、新预览还没回来时继续显示上一张，并标成过期（变淡），不闪空白。
  const stale = !preview || preview.key !== previewKey;
  const outputSize = !stale ? [preview.size[0] * state.upscale, preview.size[1] * state.upscale] : null;
  return <div className="panel">
    <div className="main">
      <div className="stage compare-stage">
        <figure><img src={thumbs[source.handle]} alt="" /><figcaption>原图</figcaption></figure>
        <figure className={stale ? 'pixel-result stale' : 'pixel-result'}>
          {preview ? <img src={preview.url} alt="" /> : <span className="thumb-wait" />}
          <figcaption>{preview ? `${preview.size[0]} × ${preview.size[1]}` : '像素化'}</figcaption>
        </figure>
      </div>
      {frames.length > 1 && <div className="strip">
        <div className="strip-frames" aria-label="帧">
          {frames.map((item, index) => (
            <ThumbButton key={item.handle} label={`第 ${index + 1} 张`} selected={index === current} onClick={() => setFrame(index)}>
              {thumbs[item.handle] ? <img src={thumbs[item.handle]} alt="" /> : <span className="thumb-wait" />}
              <span className="index">{index + 1}</span>
            </ThumbButton>
          ))}
        </div>
      </div>}
    </div>
    <aside className="side">
      <section className="group">
        <h2>尺寸</h2>
        <div className="row">
          <SelectField label="方式" value={state.size_mode} options={SIZE_OPTIONS} onChange={sizeMode => save({ size_mode: sizeMode })} />
          {state.size_mode === 'long_edge'
            ? <NumberField label="长边" value={state.long_edge} min={LIMITS.longEdge[0]} max={LIMITS.longEdge[1]}
              onChange={longEdge => save({ long_edge: longEdge })} />
            : <NumberField label="几合一" value={state.block} min={LIMITS.block[0]} max={LIMITS.block[1]}
              onChange={block => save({ block })} />}
        </div>
        <SelectField label="取色" value={state.downsample} options={DOWNSAMPLE_OPTIONS} onChange={downsample => save({ downsample })} />
      </section>
      <section className="group">
        <h2>颜色</h2>
        <div className="row">
          <SelectField label="调色板" value={state.palette.kind} options={PALETTE_OPTIONS} onChange={kind => save({
            palette: {
              ...state.palette, kind,
              // 第一次切到自定义时，用当前调色板起个头，在它基础上改。
              custom: kind === 'custom' && !state.palette.custom && preview ? preview.colors.join(' ') : state.palette.custom,
            },
          })} />
          {state.palette.kind === 'auto' && <NumberField label="颜色数" value={state.palette.colors} min={LIMITS.colors[0]}
            max={LIMITS.colors[1]} onChange={colors => save({ palette: { ...state.palette, colors } })} />}
          {state.palette.kind === 'preset' && <SelectField label="预设" value={state.palette.preset} options={PRESET_OPTIONS}
            onChange={preset => save({ palette: { ...state.palette, preset } })} />}
        </div>
        {state.palette.kind === 'custom' && <TextAreaField label="色值" value={state.palette.custom} rows={3}
          onChange={custom => save({ palette: { ...state.palette, custom } })} />}
        {preview && <div className="swatches" aria-label="调色板">
          {preview.colors.map(color => <Swatch key={color} color={color} />)}
        </div>}
        {frames.length > 1 && state.palette.kind === 'auto' && <Checkbox label="整组共用调色板" checked={state.shared_palette}
          onChange={shared => save({ shared_palette: shared })} />}
        <NumberField label="透明阈值" value={state.alpha_threshold} min={LIMITS.alpha[0]} max={LIMITS.alpha[1]}
          onChange={alpha => save({ alpha_threshold: alpha })} />
      </section>
      <section className="group">
        <h2>抖动</h2>
        <div className="row">
          <SelectField label="方式" value={state.dither.kind} options={DITHER_OPTIONS}
            onChange={kind => save({ dither: { ...state.dither, kind } })} />
          {state.dither.kind.startsWith('bayer') && <NumberField label="强度" value={state.dither.strength}
            min={LIMITS.strength[0]} max={LIMITS.strength[1]} onChange={strength => save({ dither: { ...state.dither, strength } })} />}
        </div>
      </section>
      <section className="group">
        <h2 className="with-help">清理 <HelpMark text={CLEANUP_HELP} /></h2>
        <div className="row">
          <SelectField label="孤立像素" value={String(state.cleanup.isolated) as '0' | '4' | '8'} options={ISOLATED_OPTIONS}
            onChange={value => save({ cleanup: { ...state.cleanup, isolated: Number(value) as 0 | 4 | 8 } })} />
          <NumberField label="最小色块" value={state.cleanup.min_region} min={LIMITS.minRegion[0]} max={LIMITS.minRegion[1]}
            onChange={minRegion => save({ cleanup: { ...state.cleanup, min_region: minRegion } })} />
        </div>
      </section>
      <section className="group">
        <h2>描边</h2>
        <Checkbox label="外描边" checked={state.outline.enabled} onChange={enabled => save({ outline: { ...state.outline, enabled } })} />
        {state.outline.enabled && <div className="row">
          <SelectField label="方向" value={String(state.outline.connectivity) as '4' | '8'} options={CONNECTIVITY_OPTIONS}
            onChange={value => save({ outline: { ...state.outline, connectivity: Number(value) as 4 | 8 } })} />
          <SelectField label="颜色" value={OUTLINE_COLOR_OPTIONS.some(option => option.value === state.outline.color) ? state.outline.color : 'darkest'}
            options={OUTLINE_COLOR_OPTIONS} onChange={color => save({ outline: { ...state.outline, color } })} />
        </div>}
      </section>
      <section className="group">
        <h2>输出</h2>
        <NumberField label="放大倍数" value={state.upscale} min={LIMITS.upscale[0]} max={LIMITS.upscale[1]}
          onChange={upscale => save({ upscale })} />
        {state.upscale > 1 && <Checkbox label="同时输出原尺寸" checked={state.keep_original_size}
          onChange={keep => save({ keep_original_size: keep })} />}
        {outputSize && <p className="count">{outputSize[0]} × {outputSize[1]}</p>}
      </section>
    </aside>
    <footer className="actions">
      {error && <p role="alert" className="error">{error}</p>}
      {done && <p role="status" className="done">{done}</p>}
      <Button primary disabled={busy || stale} onClick={() => void run()}>
        {busy ? '正在像素化' : `像素化（${frames.length} 张）`}
      </Button>
    </footer>
  </div>;
}
