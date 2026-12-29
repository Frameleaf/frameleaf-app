import { flushSync } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VirtualGridWindow } from './virtual-grid.svelte';

const makeMeasurableGrid = ({
  columns = 4,
  cellHeight = 200,
  rowGap = 20,
  width = 844,
  frameHeight = 800,
}: {
  columns?: number;
  cellHeight?: number;
  rowGap?: number;
  width?: number;
  frameHeight?: number;
} = {}) => {
  const element = document.createElement('div');
  element.className = 'test-virtual-grid';
  for (let index = 0; index < columns; index++) {
    const child = document.createElement('div');
    child.className = 'test-cell';
    element.append(child);
  }
  document.body.append(element);

  const computed = getComputedStyle;
  vi.spyOn(globalThis, 'getComputedStyle').mockImplementation((target, pseudo) => {
    const style = computed(target, pseudo);
    if (target === element) {
      const overrides: Record<string, string> = {
        gridTemplateColumns: Array.from({ length: columns }, () => '196px').join(' '),
        rowGap: `${rowGap}px`,
      };
      return new Proxy(style, { get: (base, key: string) => overrides[key] ?? Reflect.get(base, key) });
    }
    return style;
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const height = this.classList.contains('test-cell') ? cellHeight : 0;
    return { top: -scrollY, left: 0, right: 0, bottom: 0, x: 0, y: 0, width: 196, height } as DOMRect;
  });
  vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(frameHeight);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);

  return element;
};

describe('VirtualGridWindow', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it('mounts every item when count is at or below threshold', () => {
    const items = Array.from({ length: 60 }, (_, index) => index);
    const cleanup = $effect.root(() => {
      const grid = new VirtualGridWindow(() => items.length, { threshold: 60 });
      expect(grid.windowed).toBe(false);
      expect(grid.slice(items)).toBe(items);
      expect(grid.before).toBe(0);
      expect(grid.height).toBe(0);
    });
    cleanup();
  });

  it('finds the rows on screen after what stands above the grid has grown (FL-2493)', () => {
    const element = makeMeasurableGrid();
    let above = 0;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const height = this.classList.contains('test-cell') ? 200 : 0;
      return { top: above - scrollY, height } as DOMRect;
    });
    const cleanup = $effect.root(() => {
      const grid = new VirtualGridWindow(() => 2000, { threshold: 60, overscanRows: 3 });
      $effect(() => grid.observe(element));
      flushSync();
      above = 100 * 220;
      vi.spyOn(globalThis, 'scrollY', 'get').mockReturnValue(200 * 220);
      dispatchEvent(new Event('scroll'));
      flushSync();
      expect(grid.start).toBe((100 - 3) * 4);
    });
    cleanup();
  });

  it('mounts a bounded window when measurable and updates on scroll', () => {
    const element = makeMeasurableGrid();
    const items = Array.from({ length: 2000 }, (_, index) => index);
    const cleanup = $effect.root(() => {
      const grid = new VirtualGridWindow(() => items.length, { threshold: 60, overscanRows: 3 });
      // Before observe(), caps initial unmeasured mount to unmeasuredCount (60).
      expect(grid.slice(items)).toHaveLength(60);

      $effect(() => grid.observe(element));
      flushSync();

      // 800px viewport / 220px pitch = 4 visible rows + 3 overscan rows below = 7 * 4 = 28 items.
      expect(grid.start).toBe(0);
      expect(grid.end).toBe(28);
      expect(grid.before).toBe(0);
      expect(grid.height).toBe(500 * 220 - 20);
      expect(grid.slice(items)).toHaveLength(28);

      vi.spyOn(globalThis, 'scrollY', 'get').mockReturnValue(200 * 220);
      dispatchEvent(new Event('scroll'));
      flushSync();

      expect(grid.start).toBe((200 - 3) * 4);
      expect(grid.end).toBe((200 + 4 + 3) * 4);
      expect(grid.before).toBe((200 - 3) * 220);
      expect(grid.height).toBe(500 * 220 - 20);
    });
    cleanup();
  });

  it('falls back to mounting all items when layout cannot be measured (jsdom/hidden)', () => {
    const element = document.createElement('div');
    document.body.append(element);
    const items = Array.from({ length: 300 }, (_, index) => index);
    const cleanup = $effect.root(() => {
      const grid = new VirtualGridWindow(() => items.length, { threshold: 60 });
      $effect(() => grid.observe(element));
      flushSync();

      expect(grid.start).toBe(0);
      expect(grid.end).toBe(300);
      expect(grid.before).toBe(0);
      expect(grid.height).toBe(0);
      expect(grid.slice(items)).toBe(items);
    });
    cleanup();
  });

  it('disables windowing when enabled returns false', () => {
    const element = makeMeasurableGrid();
    const items = Array.from({ length: 300 }, (_, index) => index);
    const cleanup = $effect.root(() => {
      let enabled = $state(true);
      const grid = new VirtualGridWindow(() => items.length, { threshold: 60, enabled: () => enabled });
      $effect(() => grid.observe(element));
      flushSync();

      expect(grid.slice(items)).toHaveLength(28);

      enabled = false;
      flushSync();
      expect(grid.slice(items)).toBe(items);
      expect(grid.height).toBe(0);
    });
    cleanup();
  });
});
