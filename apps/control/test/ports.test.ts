// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { allocatePortBlock, PortsExhausted } from '../src/ports.ts';

test('the first instance takes the start of the range', () => {
  assert.deepEqual(allocatePortBlock([], 2, 41000, 41010), { base: 41000, count: 2 });
});

test('blocks are handed out back to back', () => {
  const taken = [{ base: 41000, count: 2 }];
  assert.deepEqual(allocatePortBlock(taken, 2, 41000, 41010), { base: 41002, count: 2 });
  taken.push({ base: 41002, count: 2 });
  assert.deepEqual(allocatePortBlock(taken, 2, 41000, 41010), { base: 41004, count: 2 });
});

test('a gap left by a deleted instance is reused before the range grows', () => {
  const taken = [
    { base: 41000, count: 2 },
    { base: 41004, count: 2 },
  ];
  assert.deepEqual(allocatePortBlock(taken, 2, 41000, 41010), { base: 41002, count: 2 });
});

test('a gap too small for the block is skipped', () => {
  const taken = [
    { base: 41000, count: 2 },
    { base: 41003, count: 2 },
  ];
  // Only one port free at 41002, so a block of two goes after the second instance.
  assert.deepEqual(allocatePortBlock(taken, 2, 41000, 41010), { base: 41005, count: 2 });
});

test('blocks never overlap, however many are handed out', () => {
  const taken: { base: number; count: number }[] = [];
  for (let i = 0; i < 20; i++) taken.push(allocatePortBlock(taken, 3, 41000, 41100));
  const used = new Set<number>();
  for (const block of taken) {
    for (let p = block.base; p < block.base + block.count; p++) {
      assert.equal(used.has(p), false, `port ${p} handed out twice`);
      used.add(p);
      assert.ok(p >= 41000 && p <= 41100, `port ${p} outside the range`);
    }
  }
});

test('a full range is refused rather than overflowing', () => {
  const taken = [{ base: 41000, count: 4 }];
  assert.throws(() => allocatePortBlock(taken, 2, 41000, 41004), PortsExhausted);
});

test('a block that cannot fit at all is refused', () => {
  assert.throws(() => allocatePortBlock([], 8, 41000, 41003), PortsExhausted);
});
