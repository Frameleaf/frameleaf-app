import { getByteUnitString as formatDecimalBytes } from '@frameleaf/ui/byte-units';

export { ByteUnit, convertFromBytes, convertToBytes, getBytesWithUnit } from '@frameleaf/ui/byte-units';

export const getByteUnitString = (bytes: number, locale?: string, maxPrecision = 1): string =>
  formatDecimalBytes(bytes, locale, maxPrecision);
