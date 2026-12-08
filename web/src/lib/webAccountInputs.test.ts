import { expect, it } from 'vitest';
import type { KeyModel } from '@/api/keys';
import { webAccountReferenceError } from './webAccountInputs';

it('checks web-account input requirements before submitting', () => {
  const model: KeyModel = { id: 'web-flow-video', name: '参考图视频', protocol: 'web_account', min_refs: 1, max_refs: 3, input_modalities: ['text', 'image'] };
  expect(webAccountReferenceError(model, 0)).toBe('需要一张参考图');
  expect(webAccountReferenceError(model, 1)).toBeNull();
  expect(webAccountReferenceError(model, 3)).toBeNull();
  expect(webAccountReferenceError(model, 4)).toBe('最多支持 3 张参考图');
  expect(webAccountReferenceError({ ...model, min_refs: 0, max_refs: 0, input_modalities: ['text'] }, 1)).toBe('模型不支持图片输入');
  expect(webAccountReferenceError({ ...model, min_refs: 0, input_modalities: ['text'] }, 0, ['image'])).toBe('模型不支持图片输入');
  expect(webAccountReferenceError(model, 1, ['video'])).toBe('模型不支持视频输入');
  expect(webAccountReferenceError(model, 1, ['audio'])).toBe('模型不支持音频输入');
});
