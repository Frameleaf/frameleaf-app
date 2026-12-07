import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaOperationView } from './media-api';
import { autoRequest, DOUBLE_CLICK_MS, ToolbarClicks } from './toolbar';

const ID = '0190a000-0000-7000-8000-000000000001';
const ITEM = '0190a000-0000-7000-8000-000000000002';
const found = (
  change: Partial<MediaOperationView> = {},
): MediaOperationView => ({
  id: ID,
  state: 'ready',
  kind: 'item',
  provider: 'youtube',
  creator: 'A channel',
  creatorId: 'UC1234567890123456789012',
  complete: true,
  limitation: null,
  error: null,
  albumId: null,
  items: [{ id: ITEM, title: 'A clip', kind: 'video', creator: null }],
  discovered: 1,
  saved: 0,
  skipped: 0,
  failed: 0,
  ...change,
});
const VIDEO = 'https://www.youtube.com/watch?v=abc';
const CHANNEL = 'https://www.youtube.com/@someone';

describe('what one click sends', () => {
  it('downloads a video with everything found, filed under its creator', () => {
    expect(autoRequest(VIDEO, 'Tab title', found())).toMatchObject({
      type: 'media-download',
      label: 'A clip',
      inspectionId: ID,
      itemIds: [ITEM],
    });
  });
  it('follows a channel: latest 20 then everything new, every hour', () => {
    expect(
      autoRequest(CHANNEL, 'Someone', found({ kind: 'feed', items: [] })),
    ).toMatchObject({
      type: 'media-subscribe',
      history: { mode: 'recent', count: 20 },
      intervalMinutes: 60,
      saves: { videos: true, shorts: true, live: false },
    });
  });
  it('asks instead when it cannot decide alone', () => {
    // any other site
    expect(autoRequest('https://example.com/page', '', found())).toBeNull();
    // nowhere to file it
    expect(autoRequest(VIDEO, '', found({ creatorId: null }))).toBeNull();
    // the site held something back (a sign-in may show more), or the check failed
    expect(autoRequest(VIDEO, '', found({ limitation: 'Sign in' }))).toBeNull();
    expect(autoRequest(VIDEO, '', found({ complete: false }))).toBeNull();
    expect(autoRequest(VIDEO, '', found({ state: 'failed' }))).toBeNull();
    expect(autoRequest(VIDEO, '', found({ items: [] }))).toBeNull();
    // a channel address that turned out not to be followable
    expect(autoRequest(CHANNEL, '', found({ kind: 'item' }))).toBeNull();
  });
});

describe('one click or two', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  it('saves after the wait on one click', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const open = vi.fn();
    const clicks = new ToolbarClicks(run, open);
    clicks.click({ id: 1 });
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(DOUBLE_CLICK_MS);
    expect(run).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    // finished: the next click is a first click again
    clicks.click({ id: 1 });
    await vi.advanceTimersByTimeAsync(DOUBLE_CLICK_MS);
    expect(run).toHaveBeenCalledTimes(2);
  });
  it('opens the window on a quick second click and saves nothing', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const open = vi.fn();
    const clicks = new ToolbarClicks(run, open);
    clicks.click({ id: 1 });
    clicks.click({ id: 1 });
    await vi.advanceTimersByTimeAsync(DOUBLE_CLICK_MS * 2);
    expect(run).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledOnce();
  });
  it('a click while the Library is still checking stops that save and opens the window', async () => {
    let stopped: () => boolean = () => false;
    let finish = () => {};
    const run = vi.fn((_tab: { id: number }, isStopped: () => boolean) => {
      stopped = isStopped;
      return new Promise<void>((resolve) => (finish = resolve));
    });
    const open = vi.fn();
    const clicks = new ToolbarClicks(run, open);
    clicks.click({ id: 1 });
    await vi.advanceTimersByTimeAsync(DOUBLE_CLICK_MS);
    expect(stopped()).toBe(false);
    clicks.click({ id: 1 });
    expect(stopped()).toBe(true);
    expect(open).toHaveBeenCalledOnce();
    finish();
  });
  it('keeps tabs apart', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const open = vi.fn();
    const clicks = new ToolbarClicks(run, open);
    clicks.click({ id: 1 });
    clicks.click({ id: 2 });
    await vi.advanceTimersByTimeAsync(DOUBLE_CLICK_MS);
    expect(run).toHaveBeenCalledTimes(2);
    expect(open).not.toHaveBeenCalled();
  });
});
