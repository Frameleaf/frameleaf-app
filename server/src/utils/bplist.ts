export type PlistValue = null | boolean | number | string | PlistValue[] | { [key: string]: PlistValue };

const MAX_BYTES = 64 * 1024;
const MAX_DEPTH = 8;
// a container may point at the same child many times, so the objects read are capped as well as the depth
const MAX_READS = 4096;

/**
 * A reader for the small binary property lists iCloud keeps in CPLAsset fields (FL-1953): a location
 * dict of numbers and a keyword array of strings. Handles null/bool, int, real, date (as seconds since
 * 2001), ASCII and UTF-16 strings, arrays and dicts; anything else, or any malformed or oversized input,
 * returns undefined. The input comes from outside, so its size, depth, objects read and every offset are
 * bounded.
 */
export function readBinaryPlist(data: Buffer): PlistValue | undefined {
  if (data.length > MAX_BYTES || data.length < 40 || data.toString('latin1', 0, 8) !== 'bplist00') {
    return;
  }
  const trailer = data.length - 32;
  const offsetSize = data[trailer + 6];
  const refSize = data[trailer + 7];
  const count = Number(data.readBigUInt64BE(trailer + 8));
  const top = Number(data.readBigUInt64BE(trailer + 16));
  const tableAt = Number(data.readBigUInt64BE(trailer + 24));
  if (
    offsetSize < 1 ||
    offsetSize > 4 ||
    refSize < 1 ||
    refSize > 4 ||
    count < 1 ||
    top >= count ||
    tableAt < 8 ||
    tableAt + count * offsetSize > trailer
  ) {
    return;
  }
  const uint = (at: number, size: number) => (at + size > trailer ? -1 : data.readUIntBE(at, size));
  const offsetOf = (ref: number) => uint(tableAt + ref * offsetSize, offsetSize);

  let reads = 0;
  const read = (ref: number, depth: number): PlistValue | undefined => {
    if (++reads > MAX_READS || depth > MAX_DEPTH || ref < 0 || ref >= count) {
      return;
    }
    const at = offsetOf(ref);
    if (at < 8 || at >= tableAt) {
      return;
    }
    const marker = data[at];
    const type = marker >> 4;
    const info = marker & 0xf;
    // a length too big for the low nibble follows as an int object
    const length = (): [number, number] | undefined => {
      if (info !== 0xf) {
        return [info, at + 1];
      }
      const intMarker = data[at + 1];
      const size = 1 << (intMarker & 0xf);
      if (intMarker >> 4 !== 0x1 || size > 4) {
        return;
      }
      const value = uint(at + 2, size);
      return value < 0 ? undefined : [value, at + 2 + size];
    };
    switch (type) {
      case 0x0: {
        return info === 0x8 ? false : info === 0x9 ? true : info === 0x0 ? null : undefined;
      }
      case 0x1: {
        const size = 1 << info;
        if (size > 8 || at + 1 + size > tableAt) {
          return;
        }
        return size === 8 ? Number(data.readBigInt64BE(at + 1)) : data.readUIntBE(at + 1, size);
      }
      case 0x2:
      case 0x3: {
        const size = type === 0x3 ? 8 : 1 << info;
        if ((size !== 4 && size !== 8) || at + 1 + size > tableAt) {
          return;
        }
        return size === 4 ? data.readFloatBE(at + 1) : data.readDoubleBE(at + 1);
      }
      case 0x5:
      case 0x6: {
        const header = length();
        const bytes = header && header[0] * (type === 0x6 ? 2 : 1);
        if (!header || header[1] + bytes! > tableAt) {
          return;
        }
        const [, start] = header;
        if (type === 0x5) {
          return data.toString('latin1', start, start + bytes!);
        }
        return Buffer.from(data.subarray(start, start + bytes!))
          .swap16()
          .toString('utf16le');
      }
      case 0xa:
      case 0xd: {
        const header = length();
        const entries = header?.[0] ?? 0;
        if (!header || header[1] + entries * refSize * (type === 0xd ? 2 : 1) > tableAt) {
          return;
        }
        const refAt = (index: number) => uint(header[1] + index * refSize, refSize);
        if (type === 0xa) {
          const items: PlistValue[] = [];
          for (let index = 0; index < entries; index++) {
            const item = read(refAt(index), depth + 1);
            if (item === undefined) {
              return;
            }
            items.push(item);
          }
          return items;
        }
        const dict: Record<string, PlistValue> = {};
        for (let index = 0; index < entries; index++) {
          const key = read(refAt(index), depth + 1);
          const value = read(refAt(entries + index), depth + 1);
          if (typeof key !== 'string' || key === '__proto__' || value === undefined) {
            return;
          }
          dict[key] = value;
        }
        return dict;
      }
    }
  };
  return read(top, 0);
}
