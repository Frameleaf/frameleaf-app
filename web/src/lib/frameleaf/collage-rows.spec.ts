import { describe, expect, it } from 'vitest';
import { justifiedFlowLayout } from '$lib/frameleaf/justified-rows';

const RATIOS = [1.5, 1.33, 0.75, 1.78, 1.5, 1, 1.5, 0.67, 1.33, 1.5, 1.78, 0.75, 1.5, 1.33, 1.5, 1, 1.5, 1.78];
const ratios = Array.from({ length: 90 }, (_, index) => RATIOS[index % RATIOS.length]);
const featured = ratios.map((ratio, index) => ratio < 0.85 || index % 13 === 0);
const options = { rowWidth: 1164, rowHeight: 235, spacing: 2, heightTolerance: 0.5, balanced: true, captionHeight: 0 };

const overlaps = (a: { top: number; left: number; width: number; height: number }, b: typeof a) =>
  a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;

describe('collage (Comfortable Browse and Work)', () => {
  it('places every photo once inside the width, none over another, some spanning two rows', () => {
    const layout = justifiedFlowLayout(ratios, options, { featured });
    const boxes = layout.positions.map((box) => box!);
    expect(boxes.every(Boolean)).toBe(true);
    for (const [index, box] of boxes.entries()) {
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.left + box.width).toBeLessThanOrEqual(options.rowWidth);
      for (const other of boxes.slice(index + 1)) {
        expect(overlaps(box, other)).toBe(false);
      }
    }
    const tall = boxes.filter((box) => box.height >= options.rowHeight * 2);
    expect(tall.length).toBeGreaterThan(0);
    expect(tall.length).toBeLessThan(ratios.length / 8);
    expect(layout.height).toBe(Math.max(...boxes.map((box) => box.top + box.height)));
  });

  it('keeps plain rows on a phone-wide flow and where nothing is featured', () => {
    for (const layout of [
      justifiedFlowLayout(ratios, { ...options, rowWidth: 390 }, { featured }),
      justifiedFlowLayout(ratios, options, { featured: ratios.map(() => false) }),
    ]) {
      const heights = layout.positions.map((box) => box!.height);
      expect(Math.max(...heights)).toBeLessThan(options.rowHeight * 1.5);
    }
  });

  it('leaves an unfinished block open for the next month, and lays every photo when it is the last', () => {
    const open = justifiedFlowLayout(ratios.slice(0, 16), options, {
      featured: featured.slice(0, 16),
      closeTail: false,
    });
    expect(open.positions.slice(open.tailStart).every((box) => box === undefined)).toBe(true);
    expect(open.positions.slice(0, open.tailStart).every(Boolean)).toBe(true);
    const closed = justifiedFlowLayout(ratios.slice(0, 16), options, { featured: featured.slice(0, 16) });
    expect(closed.positions.every(Boolean)).toBe(true);
  });
  it('crops no photo much: no wide featured block, no panorama stretched to the row height', () => {
    // A wide favorite video and panoramas beside a portrait would crop by a third or more.
    const wide = [...Array.from({ length: 10 }, () => 1.5), 1.78, 0.75, 6, 6, ...Array.from({ length: 20 }, () => 1.5)];
    const flags = wide.map((_, index) => index === 10 || index === 11);
    const layout = justifiedFlowLayout(wide, options, { featured: flags });
    for (const [index, box] of layout.positions.entries()) {
      const shape = box!.width / box!.height;
      expect(Math.min(shape / wide[index], wide[index] / shape)).toBeGreaterThan(0.79);
    }
  });

  it('carries a block held back at a month end on, alternating sides across months', () => {
    const plain = Array.from({ length: 31 }, () => 1.5);
    const flags = plain.map((_, index) => index === 10);
    const whole = justifiedFlowLayout(plain, options, { featured: flags });
    expect(whole.positions[10]!.height).toBeGreaterThan(options.rowHeight * 2);

    const first = justifiedFlowLayout(plain.slice(0, 11), options, { closeTail: false, featured: flags.slice(0, 11) });
    expect(first.collage).toBeDefined();
    const rest = plain.slice(first.tailStart);
    const next = justifiedFlowLayout(rest, options, {
      featured: flags.slice(first.tailStart),
      collage: first.collage,
    });
    expect(next.positions[10 - first.tailStart]!.height).toBeGreaterThan(options.rowHeight * 2);

    // A month after one block starts its first block on the right.
    const after = justifiedFlowLayout(plain, options, { featured: flags, collage: { blocks: 1, since: 0 } });
    expect(after.positions[10]!.left).toBeGreaterThan(0);
  });
});
