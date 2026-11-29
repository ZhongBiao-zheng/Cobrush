import type { CanvasContentVersion, CanvasNode } from '@/schema/canvas';

import type { CanvasArrangeBox } from './canvasArrange';
import { canvasSearchKindLabel } from './canvasCommandSearch';

/** 「复制为图片 / 导出为图片」：把选中节点按画布上的摆放画成一张 PNG（Figma ⇧⌘C、tldraw Copy as PNG）。
 *  只画内容与标题，不画选中框、工具条、连线这类界面元素。 */

export interface CanvasSnapshotPiece {
  node: CanvasNode;
  box: CanvasArrangeBox;
}

export interface CanvasSnapshotLayout {
  /** 画布坐标里要画的范围（含标题与留白）。 */
  x: number;
  y: number;
  width: number;
  height: number;
  /** 画布坐标 → 位图像素的倍数。 */
  scale: number;
}

export interface CanvasSnapshotTheme {
  background: string;
  card: string;
  border: string;
  groupFill: string;
  foreground: string;
  muted: string;
  fontFamily: string;
}

const PADDING = 32;
/** 节点标题在框上方：12px 字 + 8px 间距（与画布节点头部一致）。 */
const TITLE_GAP = 8;
const TITLE_SIZE = 12;
const GROUP_TITLE_SIZE = 14;
const TITLE_SPACE = GROUP_TITLE_SIZE + TITLE_GAP + 4;
const NODE_RADIUS = 8;
const GROUP_RADIUS = 12;
/** 文字在 1 倍下发虚：至少按 2 倍出图；图片原图更清晰时跟着原图走。 */
const MIN_SCALE = 2;
const MAX_SCALE = 4;
const MAX_SIDE = 6144;
const MAX_PIXELS = 12_000_000;
const THUMBNAIL_WIDTHS = [256, 512, 1024];
const MEDIA_TIMEOUT_MS = 15_000;
const TEXT_SIZES = { xs: 12, sm: 14, base: 16 } as const;
const TEXT_LINE_HEIGHT = 1.625;

/** 选区展开成要画的节点：分组带上成员，结果组封面带上展开着的成员；收起的成员不画。
 *  分组在最底层，其余按 z_index（同层按文档顺序）。 */
export function canvasSnapshotNodes(
  nodes: readonly CanvasNode[],
  selectedIds: ReadonlySet<string>,
  shownStackMembers: ReadonlyMap<string, readonly CanvasNode[]>,
  collapsedIds: ReadonlySet<string>,
): CanvasNode[] {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const picked = new Set<string>();
  const add = (node: CanvasNode | undefined) => {
    if (!node || collapsedIds.has(node.id) || picked.has(node.id)) return;
    picked.add(node.id);
    for (const member of shownStackMembers.get(node.id) ?? []) add(member);
    if (node.type === 'group') for (const id of node.data.member_node_ids) add(byId.get(id));
  };
  for (const id of selectedIds) add(byId.get(id));
  const order = new Map(nodes.map((node, index) => [node.id, index]));
  return nodes.filter(node => picked.has(node.id)).sort((a, b) => (
    Number(b.type === 'group') - Number(a.type === 'group')
    || a.z_index - b.z_index
    || order.get(a.id)! - order.get(b.id)!
  ));
}

/** 出图范围与倍数：倍数尽量让每张图按原图像素画，再受总边长与总像素约束。 */
export function canvasSnapshotLayout(
  pieces: readonly CanvasSnapshotPiece[],
  versions: Readonly<Record<string, CanvasContentVersion>>,
): CanvasSnapshotLayout | null {
  if (!pieces.length) return null;
  const left = Math.min(...pieces.map(({ box }) => box.x)) - PADDING;
  const top = Math.min(...pieces.map(({ box, node }) => box.y - (node.title.trim() ? TITLE_SPACE : 0))) - PADDING;
  const right = Math.max(...pieces.map(({ box }) => box.x + box.width)) + PADDING;
  const bottom = Math.max(...pieces.map(({ box }) => box.y + box.height)) + PADDING;
  const width = right - left;
  const height = bottom - top;
  const native = Math.max(MIN_SCALE, ...pieces.map(({ node, box }) => {
    const version = mediaVersion(node, versions);
    return version?.width && box.width > 0 ? version.width / box.width : 0;
  }));
  const scale = Math.min(native, MAX_SCALE, MAX_SIDE / width, MAX_SIDE / height, Math.sqrt(MAX_PIXELS / (width * height)));
  return { x: left, y: top, width, height, scale };
}

function mediaVersion(node: CanvasNode, versions: Readonly<Record<string, CanvasContentVersion>>) {
  if (node.type !== 'image' && node.type !== 'video') return null;
  const id = node.data.current_version_id;
  const version = id ? versions[id] : undefined;
  return version && version.kind === node.type ? version : null;
}

function textContent(node: CanvasNode, versions: Readonly<Record<string, CanvasContentVersion>>) {
  if (node.type !== 'text') return '';
  const id = node.data.current_version_id;
  const version = id ? versions[id] : undefined;
  return version?.kind === 'text' ? version.text : '';
}

/** 按画出来的像素宽度取档：够用就用缩略图档位，不够取原图。 */
export function canvasSnapshotBitmapWidth(drawWidth: number): number | null {
  return THUMBNAIL_WIDTHS.find(candidate => drawWidth <= candidate) ?? null;
}

export interface CanvasSnapshotRenderInput {
  pieces: readonly CanvasSnapshotPiece[];
  layout: CanvasSnapshotLayout;
  versions: Readonly<Record<string, CanvasContentVersion>>;
  theme: CanvasSnapshotTheme;
  /** 版本 id + 位图宽度（null＝原图）→ 媒体地址。 */
  mediaUrl: (versionId: string, bitmapWidth: number | null) => string;
}

export async function renderCanvasSnapshot(input: CanvasSnapshotRenderInput): Promise<Blob> {
  const { pieces, layout, versions, theme, mediaUrl } = input;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(layout.width * layout.scale));
  canvas.height = Math.max(1, Math.round(layout.height * layout.scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('浏览器无法创建图片');
  // 媒体并行加载，按层序画；单张失败画成占位卡片，不让整张图失败。
  const sources = await Promise.all(pieces.map(({ node, box }) => {
    const version = mediaVersion(node, versions);
    if (!version || node.hidden) return Promise.resolve(null);
    const bitmapWidth = node.type === 'image' ? canvasSnapshotBitmapWidth(box.width * layout.scale) : null;
    const url = mediaUrl(version.version_id, bitmapWidth);
    return (node.type === 'image' ? loadImage(url) : loadVideoFrame(url)).catch(() => null);
  }));
  context.fillStyle = theme.background;
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.scale(layout.scale, layout.scale);
  context.translate(-layout.x, -layout.y);
  pieces.forEach((piece, index) => drawPiece(context, piece, sources[index], versions, theme));
  return canvasBlob(canvas);
}

/** 单张图片原样复制：剪贴板只收 PNG，非 PNG 在页面里转一次。 */
export async function canvasImageAsPng(url: string): Promise<Blob> {
  const response = await fetch(url);
  if (!response.ok) throw new Error('读取图片失败');
  const blob = await response.blob();
  if (blob.type === 'image/png') return blob;
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
  bitmap.close();
  return canvasBlob(canvas);
}

/** 写剪贴板要在用户手势里同步发起：先把 Promise 交给 ClipboardItem，再等它生成。 */
export async function writeCanvasImageToClipboard(png: Promise<Blob>): Promise<void> {
  if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
    throw new Error('当前浏览器不支持复制图片');
  }
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
  } catch (error) {
    // 图片本身没生成出来时报那个原因；图片没问题才是剪贴板权限。
    await png;
    if (error instanceof DOMException && error.name === 'NotAllowedError') throw new Error('没有写入剪贴板的权限，可改用「导出为图片」');
    throw error;
  }
}

export function downloadCanvasBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** 文件名里去掉系统不允许的字符。 */
export function canvasSnapshotFileName(title: string) {
  const safe = title.replace(/[\\/:*?"<>|\n\r\t]+/g, ' ').trim().slice(0, 80);
  return `${safe || '画布'}.png`;
}

type SnapshotSource = HTMLImageElement | HTMLVideoElement | null;

function drawPiece(
  context: CanvasRenderingContext2D,
  { node, box }: CanvasSnapshotPiece,
  source: SnapshotSource,
  versions: Readonly<Record<string, CanvasContentVersion>>,
  theme: CanvasSnapshotTheme,
) {
  const title = node.title.trim();
  if (node.type === 'group') {
    roundedRect(context, box, GROUP_RADIUS);
    context.fillStyle = theme.groupFill;
    context.fill();
    context.strokeStyle = theme.border;
    context.lineWidth = 1;
    context.stroke();
    if (title) drawTitle(context, title, box, GROUP_TITLE_SIZE, theme);
    return;
  }
  if (title) drawTitle(context, title, box, TITLE_SIZE, theme);
  if (source && (node.type === 'image' || node.type === 'video')) {
    context.save();
    roundedRect(context, box, NODE_RADIUS);
    context.clip();
    drawFitted(context, source, box, node.data.display.fit);
    context.restore();
    return;
  }
  drawCard(context, box, theme);
  if (node.hidden) {
    drawCentered(context, '已遮盖', box, theme);
    return;
  }
  if (node.type === 'text') {
    drawWrappedText(context, textContent(node, versions), box, TEXT_SIZES[node.data.display.scale] ?? TEXT_SIZES.sm, theme);
    return;
  }
  drawCentered(context, canvasSearchKindLabel(node.type), box, theme);
}

function drawTitle(context: CanvasRenderingContext2D, title: string, box: CanvasArrangeBox, size: number, theme: CanvasSnapshotTheme) {
  context.font = `${size}px ${theme.fontFamily}`;
  context.fillStyle = theme.muted;
  context.textAlign = 'left';
  context.fillText(fitLine(context, title, box.width), box.x, box.y - TITLE_GAP);
}

function drawCard(context: CanvasRenderingContext2D, box: CanvasArrangeBox, theme: CanvasSnapshotTheme) {
  roundedRect(context, box, NODE_RADIUS);
  context.fillStyle = theme.card;
  context.fill();
  context.strokeStyle = theme.border;
  context.lineWidth = 1;
  context.stroke();
}

function drawCentered(context: CanvasRenderingContext2D, text: string, box: CanvasArrangeBox, theme: CanvasSnapshotTheme) {
  context.font = `${TITLE_SIZE}px ${theme.fontFamily}`;
  context.fillStyle = theme.muted;
  context.textAlign = 'center';
  context.fillText(fitLine(context, text, box.width - 16), box.x + box.width / 2, box.y + box.height / 2 + TITLE_SIZE / 3);
}

/** 与文本节点同样的内边距和行高；逐字折行（中文没有空格可断），放不下的最后一行加省略号。 */
function drawWrappedText(
  context: CanvasRenderingContext2D,
  text: string,
  box: CanvasArrangeBox,
  size: number,
  theme: CanvasSnapshotTheme,
) {
  const padX = 8;
  const padY = 4;
  const lineHeight = size * TEXT_LINE_HEIGHT;
  const maxWidth = box.width - padX * 2;
  const maxLines = Math.max(0, Math.floor((box.height - padY * 2) / lineHeight));
  context.font = `${size}px ${theme.fontFamily}`;
  context.fillStyle = theme.foreground;
  context.textAlign = 'left';
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const char of paragraph) {
      if (line && context.measureText(line + char).width > maxWidth) {
        lines.push(line);
        line = char.trim() ? char : '';
      } else {
        line += char;
      }
    }
    lines.push(line);
    if (lines.length > maxLines) break;
  }
  const shown = lines.slice(0, maxLines);
  if (lines.length > maxLines && shown.length) {
    shown[shown.length - 1] = fitLine(context, `${shown[shown.length - 1]}…`, maxWidth);
  }
  shown.forEach((line, index) => {
    context.fillText(line, box.x + padX, box.y + padY + lineHeight * index + (lineHeight + size * 0.7) / 2);
  });
}

function fitLine(context: CanvasRenderingContext2D, text: string, maxWidth: number) {
  if (context.measureText(text).width <= maxWidth) return text;
  const chars = [...text];
  while (chars.length && context.measureText(`${chars.join('')}…`).width > maxWidth) chars.pop();
  return chars.length ? `${chars.join('')}…` : '';
}

function drawFitted(
  context: CanvasRenderingContext2D,
  source: HTMLImageElement | HTMLVideoElement,
  box: CanvasArrangeBox,
  fit: 'contain' | 'cover',
) {
  const sourceWidth = source instanceof HTMLVideoElement ? source.videoWidth : source.naturalWidth;
  const sourceHeight = source instanceof HTMLVideoElement ? source.videoHeight : source.naturalHeight;
  if (!sourceWidth || !sourceHeight) return;
  const ratio = fit === 'cover'
    ? Math.max(box.width / sourceWidth, box.height / sourceHeight)
    : Math.min(box.width / sourceWidth, box.height / sourceHeight);
  const width = sourceWidth * ratio;
  const height = sourceHeight * ratio;
  context.drawImage(source, box.x + (box.width - width) / 2, box.y + (box.height - height) / 2, width, height);
}

function roundedRect(context: CanvasRenderingContext2D, box: CanvasArrangeBox, radius: number) {
  context.beginPath();
  context.roundRect(box.x, box.y, box.width, box.height, Math.min(radius, box.width / 2, box.height / 2));
}

function withTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer = 0;
  const timeout = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(new Error('timeout')), MEDIA_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => window.clearTimeout(timer));
}

function loadImage(url: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.decoding = 'async';
  image.src = url;
  return withTimeout(image.decode().then(() => image));
}

/** 视频取首帧：静音加载、跳到开头一帧后画。 */
function loadVideoFrame(url: string): Promise<HTMLVideoElement> {
  const video = document.createElement('video');
  video.muted = true;
  video.preload = 'auto';
  video.playsInline = true;
  const ready = new Promise<HTMLVideoElement>((resolve, reject) => {
    video.addEventListener('error', () => reject(new Error('video')), { once: true });
    video.addEventListener('loadeddata', () => {
      video.addEventListener('seeked', () => resolve(video), { once: true });
      video.currentTime = Math.min(0.05, (video.duration || 1) / 2);
    }, { once: true });
  });
  video.src = url;
  return withTimeout(ready);
}

function canvasBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('生成图片失败'))), 'image/png');
  });
}
