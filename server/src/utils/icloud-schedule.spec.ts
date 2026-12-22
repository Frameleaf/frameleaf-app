import {
  evaluateICloudQuietHours,
  isValidIanaTimeZone,
  isValidIsoCalendarDate,
  matchesICloudFilters,
} from 'src/utils/icloud-schedule.js';

describe('icloud-schedule', () => {
  it('validates ISO calendar dates and IANA timezones strictly', () => {
    expect(isValidIsoCalendarDate('2026-02-28')).toBe(true);
    expect(isValidIsoCalendarDate('2026-02-31')).toBe(false);
    expect(isValidIsoCalendarDate('2026-13-01')).toBe(false);
    expect(isValidIsoCalendarDate('not-a-date')).toBe(false);
    expect(isValidIanaTimeZone('UTC')).toBe(true);
    expect(isValidIanaTimeZone('America/Chicago')).toBe(true);
    expect(isValidIanaTimeZone('system')).toBe(false);
    expect(isValidIanaTimeZone('local')).toBe(false);
    expect(isValidIanaTimeZone('UTC+3')).toBe(false);
    expect(isValidIanaTimeZone('Mars/Olympus')).toBe(false);
    expect(isValidIanaTimeZone('')).toBe(false);
  });

  it('filters resources by date range, media types (keeping Live Photo motions with photos), and max file size', () => {
    const photo = {
      expectedSize: 5_000_000,
      role: 'original',
      source: { type: 'IMAGE', fileCreatedAt: '2025-06-15T12:00:00.000Z' },
    };
    const motion = {
      expectedSize: 3_000_000,
      role: 'motion',
      source: { type: 'VIDEO', fileCreatedAt: '2025-06-15T12:00:00.000Z' },
    };
    const video = {
      expectedSize: 250_000_000,
      role: 'original',
      source: { type: 'VIDEO', fileCreatedAt: '2025-06-15T12:00:00.000Z' },
    };

    // Date bounds (inclusive)
    expect(matchesICloudFilters({ startDate: '2025-06-16' }, photo)).toEqual({ allowed: false, reason: 'date_filter' });
    expect(matchesICloudFilters({ startDate: '2025-06-15', endDate: '2025-06-15' }, photo)).toEqual({ allowed: true });
    expect(matchesICloudFilters({ endDate: '2025-06-14' }, photo)).toEqual({ allowed: false, reason: 'date_filter' });

    // Media types: photos keeps Live Photo motions, excludes standalone videos; videos excludes images and motions
    expect(matchesICloudFilters({ mediaTypes: 'photos' }, photo)).toEqual({ allowed: true });
    expect(matchesICloudFilters({ mediaTypes: 'photos' }, motion)).toEqual({ allowed: true });
    expect(matchesICloudFilters({ mediaTypes: 'photos' }, video)).toEqual({
      allowed: false,
      reason: 'media_type_filter',
    });
    expect(matchesICloudFilters({ mediaTypes: 'videos' }, video)).toEqual({ allowed: true });
    expect(matchesICloudFilters({ mediaTypes: 'videos' }, photo)).toEqual({
      allowed: false,
      reason: 'media_type_filter',
    });
    expect(matchesICloudFilters({ mediaTypes: 'videos' }, motion)).toEqual({
      allowed: false,
      reason: 'media_type_filter',
    });

    // Max file size in decimal MB
    expect(matchesICloudFilters({ maxFileSizeMb: 200 }, video)).toEqual({ allowed: false, reason: 'size_filter' });
    expect(matchesICloudFilters({ maxFileSizeMb: 250 }, video)).toEqual({ allowed: true });
  });

  it('evaluates daytime and overnight wraparound quiet hours for both throttle and pause modes', () => {
    const daytimeThrottle = {
      maxBandwidthMbps: null,
      quietHours: {
        enabled: true,
        startHour: 8,
        endHour: 22,
        timezone: 'UTC',
        mode: 'throttle' as const,
        throttleMbps: 25,
      },
    };
    // 14:00 UTC -> inside 08:00..22:00 -> throttled to 25 Mbps
    expect(evaluateICloudQuietHours(daytimeThrottle, new Date('2026-06-01T14:00:00Z'))).toEqual({
      active: true,
      paused: false,
      effectiveBandwidthMbps: 25,
    });
    // 23:00 UTC -> outside 08:00..22:00 -> unlimited (null)
    expect(evaluateICloudQuietHours(daytimeThrottle, new Date('2026-06-01T23:00:00Z'))).toEqual({
      active: false,
      paused: false,
      effectiveBandwidthMbps: null,
    });

    const overnightPause = {
      maxBandwidthMbps: 100,
      quietHours: {
        enabled: true,
        startHour: 22,
        endHour: 6,
        timezone: 'UTC',
        mode: 'pause' as const,
      },
    };
    // 23:30 UTC -> inside 22:00..06:00 -> paused for 6.5 hours (23_400_000 ms)
    expect(evaluateICloudQuietHours(overnightPause, new Date('2026-06-01T23:30:00Z'))).toEqual({
      active: true,
      paused: true,
      effectiveBandwidthMbps: 100,
      resumeAfterMs: 6.5 * 3_600_000,
    });
    // 06:00 UTC -> boundary endHour is exclusive -> active false
    expect(evaluateICloudQuietHours(overnightPause, new Date('2026-06-02T06:00:00Z'))).toEqual({
      active: false,
      paused: false,
      effectiveBandwidthMbps: 100,
    });

    // DST spring-forward regression: America/New_York 2026-03-08 23:00 EDT (2026-03-09T03:00:00Z), window 22..02
    // Next day's 02:00 EDT is 3 hours later (2026-03-09T06:00:00Z), NOT 4 hours later.
    const dstPause = {
      maxBandwidthMbps: null,
      quietHours: {
        enabled: true,
        startHour: 22,
        endHour: 2,
        timezone: 'America/New_York',
        mode: 'pause' as const,
      },
    };
    expect(evaluateICloudQuietHours(dstPause, new Date('2026-03-09T03:00:00Z'))).toEqual({
      active: true,
      paused: true,
      effectiveBandwidthMbps: null,
      resumeAfterMs: 3 * 3_600_000,
    });
  });
});
