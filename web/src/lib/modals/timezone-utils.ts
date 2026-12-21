import { DateTime, Duration } from 'luxon';

export type ZoneOption = {
  /** Display label including current-year UTC offset, e.g. `Asia/Jerusalem (+03:00)`. */
  label: string;
  /** Canonical IANA timezone identifier, e.g. `Asia/Jerusalem`. */
  value: string;
  /** Current-year UTC offset in minutes for the given local calendar date. */
  offsetMinutes: number;
  /** Indicates the local date/time exists in this timezone (not a DST gap or invalid calendar date). */
  valid: boolean;
};

// eslint-disable-next-line no-restricted-syntax -- inspects browser timezone metadata without formatting dates
const BROWSER_TIME_ZONE = new Intl.DateTimeFormat().resolvedOptions().timeZone;
const SUPPORTED_ZONES = Intl.supportedValuesOf('timeZone');

const UTC_FALLBACK: ZoneOption = {
  label: 'UTC (+00:00)',
  offsetMinutes: 0,
  value: 'UTC',
  valid: true,
};

const HAS_SECONDS_PATTERN = /T\d{2}:\d{2}:\d{2}$/;
const MILLISECONDS_PATTERN = /\.\d+/;

const compareZoneOptions = (left: ZoneOption, right: ZoneOption): number =>
  left.offsetMinutes - right.offsetMinutes || left.value.localeCompare(right.value, undefined, { sensitivity: 'base' });

/**
 * Returns every IANA timezone in which `selectedDate` represents a valid wall-clock time,
 * displaying offsets calculated under the current year's daylight-saving rules.
 */
export function getTimezones(selectedDate: string): ZoneOption[] {
  const normalized = selectedDate.replace(MILLISECONDS_PATTERN, '');
  const wallClockPattern = HAS_SECONDS_PATTERN.test(normalized) ? "yyyy-MM-dd'T'HH:mm:ss" : "yyyy-MM-dd'T'HH:mm";
  const activeYear = DateTime.now().year;
  const available: ZoneOption[] = [];

  for (const zone of SUPPORTED_ZONES) {
    const parsed = DateTime.fromISO(selectedDate, { zone });
    // Luxon shifts nonexistent spring-forward wall times forward; verify an exact round-trip match.
    if (!parsed.isValid || parsed.toFormat(wallClockPattern) !== normalized) {
      continue;
    }

    const modernProjection = parsed.set({ year: activeYear });
    available.push({
      value: zone,
      offsetMinutes: modernProjection.offset,
      label: `${zone} (${modernProjection.toFormat('ZZ')})`,
      valid: true,
    });
  }

  return available.sort(compareZoneOptions);
}

/** Computes the current-year UTC offset (in minutes and formatted `±HH:mm`) for a zone and local date. */
export function getModernOffsetForZoneAndDate(
  zone: string,
  dateString: string,
): { offsetMinutes: number; offsetFormat: string } {
  const projected = DateTime.fromISO(dateString, { zone }).set({ year: DateTime.now().year });
  return {
    offsetMinutes: projected.offset,
    offsetFormat: projected.toFormat('ZZ'),
  };
}

/**
 * Selects the best matching timezone option using strict preference order:
 * 1) current user selection, 2) asset's initial timezone, 3) browser timezone matching the offset,
 * 4) first timezone matching the offset, 5) UTC fallback.
 */
export function getPreferredTimeZone(
  date: DateTime,
  initialTimeZone: string | undefined,
  timezones: ZoneOption[],
  selectedOption?: ZoneOption,
): ZoneOption {
  const targetOffset = date.offset;
  let initialMatch: ZoneOption | undefined;
  let browserMatch: ZoneOption | undefined;
  let offsetMatch: ZoneOption | undefined;

  for (const candidate of timezones) {
    if (selectedOption && candidate.value === selectedOption.value) {
      return candidate;
    }
    if (initialTimeZone !== undefined && candidate.value === initialTimeZone) {
      initialMatch ??= candidate;
    }
    if (candidate.offsetMinutes === targetOffset) {
      offsetMatch ??= candidate;
      if (candidate.value === BROWSER_TIME_ZONE) {
        browserMatch ??= candidate;
      }
    }
  }

  return initialMatch ?? browserMatch ?? offsetMatch ?? { ...UTC_FALLBACK };
}

/** Builds a Luxon `DateTime` preserving `selectedDate`'s local components with the zone's modern fixed offset. */
export function toDatetime(selectedDate: string, selectedZone: ZoneOption): DateTime {
  const localParts = DateTime.fromISO(selectedDate, { zone: 'utc' });
  const { offsetMinutes } = getModernOffsetForZoneAndDate(selectedZone.value, selectedDate);
  const offsetSign = offsetMinutes >= 0 ? '+' : '';
  const fixedZone = `UTC${offsetSign}${Duration.fromObject({ minutes: offsetMinutes }).toFormat('hh:mm')}`;

  return DateTime.fromObject(localParts.toObject(), { zone: fixedZone });
}

/** Serializes `selectedDate` in `selectedZone` as an ISO-8601 timestamp with an explicit numeric offset. */
export function toIsoDate(selectedDate: string, selectedZone: ZoneOption): string {
  return toDatetime(selectedDate, selectedZone).toISO({ includeOffset: true })!;
}
