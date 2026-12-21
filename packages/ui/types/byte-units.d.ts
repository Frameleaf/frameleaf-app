export declare const ByteUnit: {
  readonly B: 'B';
  readonly KB: 'KB';
  readonly MB: 'MB';
  readonly GB: 'GB';
  readonly TB: 'TB';
  readonly PB: 'PB';
  readonly EB: 'EB';
};
export type ByteUnit = (typeof ByteUnit)[keyof typeof ByteUnit];
export declare function getBytesWithUnit(bytes: number, maxPrecision?: number): [number, ByteUnit];
export declare function getByteUnitString(
  bytes: number,
  locale?: string | string[],
  maxPrecision?: number,
  separator?: string,
): string;
export declare function convertToBytes(size: number, unit: ByteUnit | string): number;
export declare function convertFromBytes(bytes: number, unit: ByteUnit | string): number;
