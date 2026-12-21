const BINARY_BASE = 1024;
const DECIMAL_BASE = 1000;
const DECIMAL_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB'] as const;

export const HumanReadableSize = {
  KiB: BINARY_BASE ** 1,
  MiB: BINARY_BASE ** 2,
  GiB: BINARY_BASE ** 3,
  TiB: BINARY_BASE ** 4,
  PiB: BINARY_BASE ** 5,
};

export const DecimalSize = {
  KB: DECIMAL_BASE ** 1,
  MB: DECIMAL_BASE ** 2,
  GB: DECIMAL_BASE ** 3,
  TB: DECIMAL_BASE ** 4,
};

export function asHumanReadable(bytes: number, precision = 1): string {
  let unitIndex = 0;
  let scaled = bytes;

  while (scaled >= DECIMAL_BASE && unitIndex + 1 < DECIMAL_UNITS.length) {
    scaled /= DECIMAL_BASE;
    unitIndex++;
  }

  const digits = unitIndex === 0 ? 0 : precision;
  return `${scaled.toFixed(digits)} ${DECIMAL_UNITS[unitIndex]}`;
}

export const hexOrBufferToBase64 = (encoded: string | Buffer): string =>
  typeof encoded === 'string' ? Buffer.from(encoded.slice(2), 'hex').toString('base64') : encoded.toString('base64');
