import { describe, expect, it } from 'vitest';
import { AuthCookie } from 'src/enum.js';
import {
  SHARED_LINK_VIEW_WINDOW_MS,
  SharedLinkVisitTracker,
  downloadVisitorOf,
} from 'src/utils/shared-link-activity.js';

const MINUTE = 60 * 1000;
// midday, so a test's minutes never cross the day's end by accident
const noon = Date.UTC(2027, 0, 15, 12);

describe('SharedLinkVisitTracker (FL-915)', () => {
  it('counts the first visit and not a reload inside the window', () => {
    const tracker = new SharedLinkVisitTracker();
    expect(tracker.isNewVisit('link-1', '203.0.113.7', noon)).toBe(true);
    expect(tracker.isNewVisit('link-1', '203.0.113.7', noon + MINUTE)).toBe(false);
    expect(tracker.isNewVisit('link-1', '203.0.113.7', noon + 29 * MINUTE)).toBe(false);
  });

  it('counts again once 30 minutes pass without a visit', () => {
    const tracker = new SharedLinkVisitTracker();
    expect(tracker.isNewVisit('link-1', '203.0.113.7', noon)).toBe(true);
    expect(tracker.isNewVisit('link-1', '203.0.113.7', noon + SHARED_LINK_VIEW_WINDOW_MS)).toBe(true);
  });

  it('keeps one visit open for as long as the visitor keeps coming back', () => {
    const tracker = new SharedLinkVisitTracker();
    expect(tracker.isNewVisit('link-1', '203.0.113.7', noon)).toBe(true);
    expect(tracker.isNewVisit('link-1', '203.0.113.7', noon + 20 * MINUTE)).toBe(false);
    // 40 minutes after the first visit, 20 after the last
    expect(tracker.isNewVisit('link-1', '203.0.113.7', noon + 40 * MINUTE)).toBe(false);
  });

  it('tells visitors and links apart', () => {
    const tracker = new SharedLinkVisitTracker();
    expect(tracker.isNewVisit('link-1', '203.0.113.7', noon)).toBe(true);
    expect(tracker.isNewVisit('link-1', '203.0.113.8', noon)).toBe(true);
    expect(tracker.isNewVisit('link-2', '203.0.113.7', noon)).toBe(true);
  });

  it('remembers a hash and never the address', () => {
    const tracker = new SharedLinkVisitTracker();
    tracker.isNewVisit('link-1', '203.0.113.7', noon);
    const remembered = (tracker as unknown as { seen: Map<string, number> }).seen.keys().toArray();
    expect(remembered).toHaveLength(1);
    expect(remembered[0]).not.toContain('203.0.113.7');
    expect(remembered[0]).toMatch(/^[\d+/=A-Za-z]{44}$/);
  });

  it('replaces its salt each day and forgets the day before', () => {
    const tracker = new SharedLinkVisitTracker();
    const internals = tracker as unknown as { salt: Buffer; seen: Map<string, number> };
    const lateEvening = Date.UTC(2027, 0, 15, 23, 55);
    expect(tracker.isNewVisit('link-1', '203.0.113.7', lateEvening)).toBe(true);
    const salt = Buffer.from(internals.salt);
    const [hash] = internals.seen.keys();

    // ten minutes later, on the next day: inside the window, but yesterday's hashes are gone
    expect(tracker.isNewVisit('link-1', '203.0.113.7', lateEvening + 10 * MINUTE)).toBe(true);
    expect(internals.salt.equals(salt)).toBe(false);
    expect(internals.seen.keys().toArray()).not.toContain(hash);
  });

  it('two processes never make the same hash for one visitor', () => {
    const hashOf = (tracker: SharedLinkVisitTracker) => {
      tracker.isNewVisit('link-1', '203.0.113.7', noon);
      return (tracker as unknown as { seen: Map<string, number> }).seen.keys().toArray();
    };
    expect(hashOf(new SharedLinkVisitTracker())).not.toEqual(hashOf(new SharedLinkVisitTracker()));
  });
});

describe('downloadVisitorOf (FL-915)', () => {
  it('names the session cookie of a download', () => {
    expect(downloadVisitorOf({ headers: {}, cookies: { [AuthCookie.AccessToken]: 'token' } })).toEqual({
      sessionToken: 'token',
    });
    expect(downloadVisitorOf({ headers: {} })).toEqual({ sessionToken: undefined });
  });

  it('carries the address, only to tell one visitor apart', () => {
    expect(downloadVisitorOf({ headers: {} }, '203.0.113.7')).toEqual({
      address: '203.0.113.7',
      sessionToken: undefined,
    });
    expect(downloadVisitorOf({ headers: {} }, '')).toEqual({ sessionToken: undefined });
  });

  it.each(['image', 'video', 'audio'])('leaves out an original read to show it (%s)', (destination) => {
    expect(downloadVisitorOf({ headers: { 'sec-fetch-dest': destination } })).toBeUndefined();
  });

  it('counts the start of a file asked for in parts, and not the rest', () => {
    expect(downloadVisitorOf({ headers: { range: 'bytes=0-1023' } })).toBeDefined();
    expect(downloadVisitorOf({ headers: { range: 'bytes=1024-' } })).toBeUndefined();
  });
});
