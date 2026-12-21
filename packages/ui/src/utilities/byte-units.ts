/**
 * Frameleaf decimal byte-unit utilities (1 KB = 1,000 bytes).
 */
export const ByteUnit = {
  B: 'B',
  KB: 'KB',
  MB: 'MB',
  GB: 'GB',
  TB: 'TB',
  PB: 'PB',
  EB: 'EB',
} as const;

export type ByteUnit = (typeof ByteUnit)[keyof typeof ByteUnit];

const byteUnits: ByteUnit[] = Object.values(ByteUnit);
const UNIT_BASE = 1000;
const LOG_UNIT_BASE = Math.log(UNIT_BASE);
const UNKNOWN_UNIT_SCALE = 1 / UNIT_BASE;
const scaleByUnit = new Map<string, number>(
  byteUnits.map((unit, magnitude) => [unit, UNIT_BASE ** magnitude]),
);

export function getBytesWithUnit(bytes: number, maxPrecision = 1): [number, ByteUnit] {
  let magnitude = Math.max(0, Math.floor(Math.log(bytes <= 0 ? 1 : bytes) / LOG_UNIT_BASE));
  const scaled = (value: number) =>
    magnitude > 0 && value < 10 ? Number(value.toFixed(maxPrecision)) : Math.round(value);
  let size = scaled(bytes / UNIT_BASE ** magnitude);
  if (size >= UNIT_BASE && magnitude < byteUnits.length - 1) {
    magnitude += 1;
    size = scaled(bytes / UNIT_BASE ** magnitude);
  }
  return [size, byteUnits[magnitude]];
}

export function getByteUnitString(
  bytes: number,
  locale?: string | string[],
  maxPrecision = 1,
  separator = ' ',
): string {
  const [size, unit] = getBytesWithUnit(bytes, maxPrecision);
  return `${size.toLocaleString(locale)}${separator}${unit}`;
}

export function convertToBytes(size: number, unit: ByteUnit | string): number {
  return size * (scaleByUnit.get(unit) ?? UNKNOWN_UNIT_SCALE);
}

export function convertFromBytes(bytes: number, unit: ByteUnit | string): number {
  return bytes / (scaleByUnit.get(unit) ?? UNKNOWN_UNIT_SCALE);
}
