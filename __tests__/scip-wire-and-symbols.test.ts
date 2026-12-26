/**
 * Copyright 2026 Google LLC
 *
 * Use of this source code is governed by an MIT-style
 * license that can be found in the LICENSE file or at
 * https://opensource.org/licenses/MIT.
 */

import { describe, it, expect } from 'vitest';
import {
  decodeScipDocSlice,
  indexScipBoundaries,
  parseSymbolName,
} from '../src/extraction/scip-adapter';

function encodeVarint(n: number): Buffer {
  const bytes: number[] = [];
  let v = n;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  bytes.push(v & 0x7f);
  return Buffer.from(bytes);
}

describe('SCIP WireReader bounds safety', () => {
  it('throws immediately on a truncated varint instead of reading past EOF', () => {
    // Tag field 1 (wire type 0) followed by an unterminated continuation byte.
    const buf = Buffer.from([0x08, 0x80]);
    expect(() => decodeScipDocSlice(buf)).toThrow(/truncated varint/i);
  });

  it('throws on an overlong varint (>64 bits)', () => {
    // Field 1 (wire type 0) followed by 11 continuation bytes.
    const buf = Buffer.concat([Buffer.from([0x08]), Buffer.alloc(11, 0x81), Buffer.from([0x01])]);
    expect(() => decodeScipDocSlice(buf)).toThrow(/64 bits/i);
  });

  it('throws immediately on a length-delimited field whose length exceeds the buffer', () => {
    // Top-level Document (field 2, wire type 2 = 0x12) claiming 1,000,000,000 bytes in a tiny buffer.
    const buf = Buffer.concat([Buffer.from([0x12]), encodeVarint(1_000_000_000), Buffer.from('abc')]);
    expect(() => indexScipBoundaries('corrupt.scip', buf)).toThrow(/truncated/i);
  });

  it('throws immediately on a truncated submessage (Occurrence) without hanging', () => {
    // Document field 2 (Occurrence, wire type 2 = 0x12) claiming 500,000,000 bytes.
    const buf = Buffer.concat([Buffer.from([0x12]), encodeVarint(500_000_000), Buffer.from([0x01])]);
    expect(() => decodeScipDocSlice(buf)).toThrow(/truncated submessage/i);
  });

  it('throws on truncated 64-bit and 32-bit unknown fields during skip()', () => {
    // Unknown field 99, wire type 1 (64-bit) with only 3 bytes remaining.
    const f64 = Buffer.concat([encodeVarint((99 << 3) | 1), Buffer.from([1, 2, 3])]);
    expect(() => decodeScipDocSlice(f64)).toThrow(/truncated 64-bit/i);

    // Unknown field 99, wire type 5 (32-bit) with only 2 bytes remaining.
    const f32 = Buffer.concat([encodeVarint((99 << 3) | 5), Buffer.from([1, 2])]);
    expect(() => decodeScipDocSlice(f32)).toThrow(/truncated 32-bit/i);
  });
});

describe('parseSymbolName — macros and escaped backticks', () => {
  it('parses SCIP macro descriptors ending in !', () => {
    expect(parseSymbolName('rust-analyzer cargo demo 0.1.0 my_macro!')).toEqual({
      name: 'my_macro',
      shape: 'method',
    });
    expect(parseSymbolName('rust-analyzer cargo demo 0.1.0 util/format_msg!')).toEqual({
      name: 'format_msg',
      shape: 'method',
    });
    expect(parseSymbolName('pkg/`my``macro`!')).toEqual({
      name: 'my`macro',
      shape: 'method',
    });
  });

  it('rejects empty macro descriptors', () => {
    expect(parseSymbolName('!')).toBeNull();
    expect(parseSymbolName('pkg/!')).toBeNull();
  });

  it('unescapes doubled backticks inside backticked SCIP identifiers', () => {
    expect(parseSymbolName('pkg/`a``b`().')).toEqual({ name: 'a`b', shape: 'method' });
    expect(parseSymbolName('pkg/`a``b``c`.')).toEqual({ name: 'a`b`c', shape: 'term' });
    expect(parseSymbolName('pkg/`Type``Name`#')).toEqual({ name: 'Type`Name', shape: 'type' });
    expect(parseSymbolName('pkg/````().')).toEqual({ name: '`', shape: 'method' });
  });
});
