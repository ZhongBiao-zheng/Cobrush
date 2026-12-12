export type MentionKind = 'image' | 'video' | 'audio';

const MENTION_TOKEN_PATTERN = '(图片|图|视频|音频)(\\d+)';

export function createMentionTokenRegex(optionalAt = false): RegExp {
  // 历史提示词已去掉 @，不能把「构图1:1」或「视频1.5秒」里的数字识别成引用。
  return new RegExp(optionalAt
    ? `@?${MENTION_TOKEN_PATTERN}(?!\\d|[:：./]\\d)`
    : `@${MENTION_TOKEN_PATTERN}`, 'g');
}

/** 重新编辑时只给实际取回的素材补上 @，便于移除、重排后继续按序号绑定。 */
export function restoreMentionTokens(prompt: string, counts: Record<MentionKind, number>): string {
  return prompt.replace(createMentionTokenRegex(true), (match, token: string, digits: string) => {
    if (match.startsWith('@') || digits.startsWith('0') || Number(digits) > counts[mentionKindFromToken(token)]) return match;
    return `@${match}`;
  });
}

export function mentionKindFromToken(token: string): MentionKind {
  if (token === '视频') return 'video';
  if (token === '音频') return 'audio';
  return 'image';
}

export function mentionLabelForKind(kind: MentionKind): string {
  if (kind === 'video') return '视频';
  if (kind === 'audio') return '音频';
  return '图';
}

export function canonicalMentionLabel(token: string, index: string | number): string {
  return `${mentionLabelForKind(mentionKindFromToken(token))}${index}`;
}

export function mentionTokenPatternForLabel(label: string): string {
  return label === '图' ? '(?:图片|图)' : label;
}
