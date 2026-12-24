// SPDX-License-Identifier: Apache-2.0
// Media UDP port blocks, one per instance.
//
// Traefik carries an instance's HTTP and WebSocket traffic, so instances need no HTTP port on
// the host. Media is different: it is UDP straight from the browser to the worker, past every
// proxy, so each instance publishes its own consecutive run of ports on the host — one per media
// worker — and every instance announces the same host address with its own block.

export interface PortBlock {
  base: number;
  count: number;
}

export class PortsExhausted extends Error {
  constructor(min: number, max: number) {
    super(
      `No free media port block between ${min} and ${max}. Widen CONTROL_MEDIA_PORT_MIN/MAX or lower CONTROL_WORKERS_PER_ORG.`,
    );
  }
}

function overlaps(a: PortBlock, b: PortBlock): boolean {
  return a.base < b.base + b.count && b.base < a.base + a.count;
}

/**
 * The lowest free block of `count` ports in `[min, max]`, skipping everything in `taken`.
 * First fit, so a block freed by a deleted instance is reused before the range grows.
 */
export function allocatePortBlock(
  taken: PortBlock[],
  count: number,
  min: number,
  max: number,
): PortBlock {
  if (count < 1) throw new Error('a block needs at least one port');
  // Candidate bases: the start of the range, and just past the end of each block already out.
  const candidates = [min, ...taken.map((t) => t.base + t.count)]
    .filter((base) => base >= min)
    .sort((a, b) => a - b);
  for (const base of candidates) {
    const block = { base, count };
    if (base + count - 1 > max) break;
    if (!taken.some((t) => overlaps(block, t))) return block;
  }
  throw new PortsExhausted(min, max);
}
