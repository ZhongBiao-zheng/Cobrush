import { describe, expect, it } from 'vitest';

import { sha256Bytes, sha256Hex } from './sha256';

const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

describe('sha256', () => {
  it('纯 JS 实现与 crypto.subtle 一致（含跨分块边界的长度）', async () => {
    expect(hex(sha256Bytes(new Uint8Array()))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(hex(sha256Bytes(new TextEncoder().encode('abc'))))
      .toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    for (const size of [1, 55, 56, 63, 64, 65, 119, 1000, 70_000]) {
      const input = new Uint8Array(size).map((_, i) => (i * 31 + size) & 0xff);
      expect(hex(sha256Bytes(input))).toBe(await sha256Hex(input));
    }
  });
});
