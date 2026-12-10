/** 在浏览器内存中生成空白 PNG 画布，供 PhotoCraft 空状态一键新建，耗时 < 5ms。 */

export type BlankCanvasFill = 'white' | 'transparent';

export const BLANK_CANVAS_MIN_PX = 16;
export const BLANK_CANVAS_MAX_PX = 8192;

export function clampCanvasDimension(value: number): number {
  if (!Number.isFinite(value)) return 1024;
  return Math.max(BLANK_CANVAS_MIN_PX, Math.min(BLANK_CANVAS_MAX_PX, Math.round(value)));
}

export async function createBlankCanvasPng(
  width: number,
  height: number,
  fill: BlankCanvasFill = 'white',
): Promise<ArrayBuffer> {
  const safeW = clampCanvasDimension(width);
  const safeH = clampCanvasDimension(height);
  const canvas = document.createElement('canvas');
  canvas.width = safeW;
  canvas.height = safeH;
  const ctx = canvas.getContext('2d');
  if (ctx && fill === 'white') {
    const pixels = ctx.createImageData(safeW, safeH);
    pixels.data.fill(255);
    ctx.putImageData(pixels, 0, 0);
  }
  const blob = await new Promise<Blob | null>(resolve => {
    canvas.toBlob(resolve, 'image/png');
  });
  if (!blob) {
    throw new Error('生成空白画布失败');
  }
  return blob.arrayBuffer();
}
