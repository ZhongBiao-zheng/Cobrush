import type { CanvasDocument, CanvasNode } from '@/schema/canvas';

/** 查找替换提示词（Figma Find and replace）：只改节点上还没提交的生成设置里的提示词，
 *  已生成的内容与记录不动。@ 引用（节点、主体、变量）整段跳过，不会被改坏。 */

const PROMPT_TOKEN = /@\[(?:node|subject|variable):[^\]]*\]/g;

/** 节点上可替换的提示词：内容 / 编辑 / 插件节点的生成设置，图层栈的拆分提示词。 */
export function canvasNodePrompt(node: CanvasNode): string | null {
  if (node.type === 'layer_stack') return node.data.prompt;
  if ('generation_draft' in node.data) return node.data.generation_draft?.prompt ?? null;
  return null;
}

function withPrompt(node: CanvasNode, prompt: string, now: string): CanvasNode {
  if (node.type === 'layer_stack') return { ...node, data: { ...node.data, prompt } };
  if ('generation_draft' in node.data && node.data.generation_draft) {
    return { ...node, data: { ...node.data, generation_draft: { ...node.data.generation_draft, prompt, updated_at: now } } } as CanvasNode;
  }
  return node;
}

/** 把提示词切成「可替换的正文」和「原样保留的 @ 引用」交替的片段。 */
function promptSegments(prompt: string): { text: string; token: boolean }[] {
  const segments: { text: string; token: boolean }[] = [];
  let end = 0;
  for (const match of prompt.matchAll(PROMPT_TOKEN)) {
    if (match.index! > end) segments.push({ text: prompt.slice(end, match.index), token: false });
    segments.push({ text: match[0], token: true });
    end = match.index! + match[0].length;
  }
  if (end < prompt.length) segments.push({ text: prompt.slice(end), token: false });
  return segments;
}

export function countPromptMatches(prompt: string, find: string): number {
  if (!find) return 0;
  return promptSegments(prompt).reduce((sum, segment) => (
    segment.token ? sum : sum + segment.text.split(find).length - 1
  ), 0);
}

export function replaceInPrompt(prompt: string, find: string, replacement: string): string {
  if (!find) return prompt;
  return promptSegments(prompt)
    .map(segment => (segment.token ? segment.text : segment.text.split(find).join(replacement)))
    .join('');
}

export interface CanvasPromptReplaceSummary {
  matches: number;
  nodeIds: string[];
}

/** scope 为空＝整张画布。 */
export function canvasPromptMatches(
  nodes: readonly CanvasNode[],
  scope: ReadonlySet<string> | null,
  find: string,
): CanvasPromptReplaceSummary {
  let matches = 0;
  const nodeIds: string[] = [];
  for (const node of nodes) {
    if (scope && !scope.has(node.id)) continue;
    const prompt = canvasNodePrompt(node);
    const count = prompt ? countPromptMatches(prompt, find) : 0;
    if (!count) continue;
    matches += count;
    nodeIds.push(node.id);
  }
  return { matches, nodeIds };
}

/** 一次替换完；没有任何改动时原样返回同一个文档。 */
export function replaceCanvasPrompts(
  document: CanvasDocument,
  scope: ReadonlySet<string> | null,
  find: string,
  replacement: string,
  now: string,
): CanvasDocument {
  if (!find || find === replacement) return document;
  let changed = false;
  const nodes = document.nodes.map(node => {
    if (scope && !scope.has(node.id)) return node;
    const prompt = canvasNodePrompt(node);
    if (!prompt) return node;
    const next = replaceInPrompt(prompt, find, replacement);
    if (next === prompt) return node;
    changed = true;
    return withPrompt(node, next, now);
  });
  return changed ? { ...document, nodes } : document;
}
