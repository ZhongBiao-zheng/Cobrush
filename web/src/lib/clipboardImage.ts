/** 把图片写进系统剪贴板：剪贴板只收 PNG，其他格式在页面里转一次。 */

const FETCH_TIMEOUT_MS = 30_000;

/** 读取图片地址并转成 PNG（本来就是 PNG 原样返回；动图取第一帧）。 */
export async function imageUrlAsPng(url: string): Promise<Blob> {
  const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error('读取图片失败');
  const blob = await response.blob();
  if (blob.type === 'image/png') return blob;
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
  bitmap.close();
  return canvasPngBlob(canvas);
}

export function canvasPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('生成图片失败'))), 'image/png');
  });
}

/** 写剪贴板要在用户手势里同步发起：先把生成中的 Promise 交给 ClipboardItem，再等它完成。 */
export async function writeImageToClipboard(png: Promise<Blob>): Promise<void> {
  if (!canWriteImageToClipboard()) {
    png.catch(() => undefined);
    throw new Error('当前浏览器不支持复制图片');
  }
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
  } catch (error) {
    // 图片本身没生成出来时报那个原因；图片没问题才是剪贴板权限。
    await png;
    if (error instanceof DOMException && error.name === 'NotAllowedError') throw new Error('没有写入剪贴板的权限');
    throw error;
  }
}

export function canWriteImageToClipboard() {
  return typeof ClipboardItem !== 'undefined' && Boolean(navigator.clipboard?.write);
}
