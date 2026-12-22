import { DateTime, IANAZone } from 'luxon';
import type { ICloudConfig } from 'src/dtos/icloud-sync.dto.js';

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Validates that `value` is a real calendar date in `YYYY-MM-DD` format (rejecting e.g. `2026-02-31`). */
export const isValidIsoCalendarDate = (value: string): boolean => {
  const match = ISO_DATE_PATTERN.exec(value);
  if (!match) {
    return false;
  }
  const parsed = DateTime.fromISO(value, { zone: 'utc' });
  return parsed.isValid && parsed.toISODate() === value;
};

/** Validates an IANA timezone name (e.g. `America/Chicago`, `Europe/Paris`, `UTC`), rejecting Luxon aliases like `system`, `local`, or `UTC+3`. */
export const isValidIanaTimeZone = (zone: string): boolean => {
  const trimmed = zone.trim();
  if (!trimmed || trimmed.length > 100) {
    return false;
  }
  return trimmed === 'UTC' || IANAZone.isValidZone(trimmed);
};

export type ICloudFilterResult =
  { allowed: true } | { allowed: false; reason: 'date_filter' | 'media_type_filter' | 'size_filter' };

/**
 * Evaluates optional per-connection sync filters (date range, media type, and max file size)
 * against a normalized iCloud resource. Live Photo motion companions follow photos, not videos.
 */
export const matchesICloudFilters = (
  config: Pick<ICloudConfig, 'startDate' | 'endDate' | 'mediaTypes' | 'maxFileSizeMb'>,
  resource: {
    expectedSize: number;
    role: string;
    source: { type?: unknown; fileCreatedAt?: unknown };
  },
): ICloudFilterResult => {
  const createdAt = typeof resource.source.fileCreatedAt === 'string' ? resource.source.fileCreatedAt : undefined;
  const datePrefix = createdAt && createdAt.length >= 10 ? createdAt.slice(0, 10) : undefined;
  if (datePrefix && ISO_DATE_PATTERN.test(datePrefix)) {
    if (config.startDate && datePrefix < config.startDate) {
      return { allowed: false, reason: 'date_filter' };
    }
    if (config.endDate && datePrefix > config.endDate) {
      return { allowed: false, reason: 'date_filter' };
    }
  }

  const mediaTypes = config.mediaTypes ?? 'all';
  if (mediaTypes !== 'all') {
    const isMotion = resource.role === 'motion' || resource.role === 'edited-motion';
    const isVideo = resource.source.type === 'VIDEO';
    const isImage = resource.source.type === 'IMAGE';
    if (mediaTypes === 'photos' && isVideo && !isMotion) {
      return { allowed: false, reason: 'media_type_filter' };
    }
    if (mediaTypes === 'videos' && (isImage || isMotion)) {
      return { allowed: false, reason: 'media_type_filter' };
    }
  }

  if (typeof config.maxFileSizeMb === 'number' && config.maxFileSizeMb > 0) {
    const maxBytes = config.maxFileSizeMb * 1_000_000;
    if (resource.expectedSize > maxBytes) {
      return { allowed: false, reason: 'size_filter' };
    }
  }

  return { allowed: true };
};

export type ICloudQuietHoursEvaluation = {
  active: boolean;
  paused: boolean;
  effectiveBandwidthMbps: number | null;
  /** Milliseconds until the quiet-hours pause window ends (when `paused` is true). */
  resumeAfterMs?: number;
};

const MIN_QUIET_WAIT_MS = 60_000;
const MAX_QUIET_WAIT_MS = 24 * 3_600_000;

/**
 * Evaluates whether the connection is currently inside its configured quiet-hours window
 * and returns the effective download bandwidth cap (in Mbps, or `null` for unlimited).
 */
export const evaluateICloudQuietHours = (
  config: Pick<ICloudConfig, 'maxBandwidthMbps' | 'quietHours'>,
  now: Date = new Date(),
): ICloudQuietHoursEvaluation => {
  const baseBandwidth =
    typeof config.maxBandwidthMbps === 'number' && config.maxBandwidthMbps > 0 ? config.maxBandwidthMbps : null;
  const qh = config.quietHours;
  if (!qh?.enabled) {
    return { active: false, paused: false, effectiveBandwidthMbps: baseBandwidth };
  }
  const zone = isValidIanaTimeZone(qh.timezone) ? qh.timezone : 'UTC';
  const local = DateTime.fromJSDate(now, { zone });
  const hour = local.hour;
  const start = qh.startHour;
  const end = qh.endHour;
  const active = start === end ? true : start < end ? hour >= start && hour < end : hour >= start || hour < end;

  if (!active) {
    return { active: false, paused: false, effectiveBandwidthMbps: baseBandwidth };
  }

  if (qh.mode === 'pause') {
    // Select the target calendar date BEFORE setting `endHour` so DST spring-forward transitions
    // on the current day (e.g. nonexistent 02:00) do not shift the next day's target hour to 03:00.
    const baseDay = local.hour >= end ? local.plus({ days: 1 }) : local;
    let target = baseDay.set({ hour: end, minute: 0, second: 0, millisecond: 0 });
    if (target <= local) {
      target = baseDay.plus({ days: 1 }).set({ hour: end, minute: 0, second: 0, millisecond: 0 });
    }
    const diff = target.toMillis() - local.toMillis();
    const resumeAfterMs = Math.min(MAX_QUIET_WAIT_MS, Math.max(MIN_QUIET_WAIT_MS, diff));
    return { active: true, paused: true, effectiveBandwidthMbps: baseBandwidth, resumeAfterMs };
  }

  const throttled = typeof qh.throttleMbps === 'number' && qh.throttleMbps > 0 ? qh.throttleMbps : baseBandwidth;
  return { active: true, paused: false, effectiveBandwidthMbps: throttled };
};
