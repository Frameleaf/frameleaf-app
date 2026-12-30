/**
 * Apple binary property list (`bplist00`), XML property list, and `NSKeyedArchiver` reader for
 * Final Cut Pro (`.fcpbundle`) and iMovie (`.imovielibrary`) libraries (FL-1553).
 *
 * All inputs come from user-supplied files, so byte length, object count, recursion depth, total
 * reads, and every offset are strictly bounded. Malformed or oversized inputs fail with
 * {@link InterchangeReadError}.
 */
import { InterchangeReadError } from 'src/utils/studio-interchange/readers/common.js';
import { XmlNode, parseXml } from 'src/utils/studio-interchange/xml.js';

export const PLIST_UID = Symbol('CF$UID');
export type PlistUid = { readonly [PLIST_UID]: number };

export type ArchivePlistValue =
  null | boolean | number | string | Buffer | PlistUid | ArchivePlistValue[] | { [key: string]: ArchivePlistValue };

export type KeyedArchiveLimits = {
  maxBytes?: number;
  maxDepth?: number;
  maxReads?: number;
  maxObjects?: number;
};

const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_DEPTH = 64;
const DEFAULT_MAX_READS = 250_000;
const DEFAULT_MAX_OBJECTS = 200_000;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const isPlistUid = (value: unknown): value is PlistUid =>
  typeof value === 'object' && value !== null && PLIST_UID in value;

export const uidOf = (value: unknown): number | undefined => {
  if (isPlistUid(value)) {
    return value[PLIST_UID];
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !Buffer.isBuffer(value) &&
    typeof (value as Record<string, unknown>)['CF$UID'] === 'number'
  ) {
    return (value as Record<string, number>)['CF$UID'];
  }
  return undefined;
};

/**
 * Reads an Apple binary property list (`bplist00`), supporting null/bool, int, float/double, date
 * (seconds since 2001-01-01), raw data (`Buffer`), ASCII/UTF-16BE strings, UIDs (`CF$UID`),
 * arrays, sets and dictionaries.
 */
export const readArchiveBinaryPlist = (data: Buffer, limits: KeyedArchiveLimits = {}): ArchivePlistValue => {
  const maxBytes = limits.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxDepth = limits.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxReads = limits.maxReads ?? DEFAULT_MAX_READS;
  const maxObjects = limits.maxObjects ?? DEFAULT_MAX_OBJECTS;

  if (data.length > maxBytes) {
    throw new InterchangeReadError('too-large', 'A property list inside this library is too large to read');
  }
  if (data.length < 40 || data.toString('latin1', 0, 8) !== 'bplist00') {
    throw new InterchangeReadError('malformed', 'A property list inside this library is not valid');
  }

  const trailer = data.length - 32;
  const offsetSize = data[trailer + 6];
  const refSize = data[trailer + 7];
  const countBig = data.readBigUInt64BE(trailer + 8);
  const topBig = data.readBigUInt64BE(trailer + 16);
  const tableAtBig = data.readBigUInt64BE(trailer + 24);
  if (countBig > BigInt(maxObjects)) {
    throw new InterchangeReadError('too-complex', 'A property list inside this library has too many objects to read');
  }
  const count = Number(countBig);
  const top = Number(topBig);
  const tableAt = Number(tableAtBig);

  if (
    offsetSize < 1 ||
    offsetSize > 8 ||
    refSize < 1 ||
    refSize > 4 ||
    count < 1 ||
    top < 0 ||
    top >= count ||
    tableAt < 8 ||
    tableAt + count * offsetSize > trailer
  ) {
    throw new InterchangeReadError('malformed', 'A property list inside this library has a damaged header');
  }

  const readUint = (at: number, size: number, end: number): number => {
    if (at < 0 || size < 1 || size > 8 || at + size > end) {
      throw new InterchangeReadError('malformed', 'A property list inside this library is truncated');
    }
    if (size <= 6) {
      return data.readUIntBE(at, size);
    }
    const big = data.readBigUInt64BE(at);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new InterchangeReadError('malformed', 'A property list inside this library has an invalid offset');
    }
    return Number(big);
  };

  const offsetOf = (ref: number) => readUint(tableAt + ref * offsetSize, offsetSize, trailer);

  let reads = 0;
  const active = new Set<number>();

  const read = (ref: number, depth: number): ArchivePlistValue => {
    if (++reads > maxReads) {
      throw new InterchangeReadError('too-complex', 'A property list inside this library is too complex to read');
    }
    if (depth > maxDepth || active.has(ref)) {
      throw new InterchangeReadError('too-complex', 'A property list inside this library is too deeply nested to read');
    }
    if (ref < 0 || ref >= count) {
      throw new InterchangeReadError('malformed', 'A property list inside this library references an unknown object');
    }
    const at = offsetOf(ref);
    if (at < 8 || at >= tableAt) {
      throw new InterchangeReadError('malformed', 'A property list inside this library has an out-of-range offset');
    }

    const marker = data[at];
    const type = marker >> 4;
    const info = marker & 0xf;

    const readLength = (): [number, number] => {
      if (info !== 0xf) {
        return [info, at + 1];
      }
      if (at + 2 > tableAt) {
        throw new InterchangeReadError('malformed', 'A property list inside this library is truncated');
      }
      const intMarker = data[at + 1];
      const intSize = 1 << (intMarker & 0xf);
      if (intMarker >> 4 !== 0x1 || intSize > 4 || at + 2 + intSize > tableAt) {
        throw new InterchangeReadError('malformed', 'A property list inside this library has an invalid length');
      }
      return [data.readUIntBE(at + 2, intSize), at + 2 + intSize];
    };

    switch (type) {
      case 0x0: {
        if (info === 0x0) {
          return null;
        }
        if (info === 0x8) {
          return false;
        }
        if (info === 0x9) {
          return true;
        }
        if (info === 0xf) {
          return null;
        }
        throw new InterchangeReadError('malformed', 'A property list inside this library has an unknown primitive');
      }
      case 0x1: {
        const size = 1 << info;
        if (size > 16 || at + 1 + size > tableAt) {
          throw new InterchangeReadError('malformed', 'A property list inside this library has an invalid integer');
        }
        if (size === 8) {
          return Number(data.readBigInt64BE(at + 1));
        }
        if (size === 16) {
          // 128-bit big-endian signed integer: high 64 bits + low 64 bits
          const high = data.readBigInt64BE(at + 1);
          const low = data.readBigUInt64BE(at + 9);
          return Number((high << 64n) | low);
        }
        return data.readUIntBE(at + 1, size);
      }
      case 0x2:
      case 0x3: {
        const size = type === 0x3 ? 8 : 1 << info;
        if ((size !== 4 && size !== 8) || at + 1 + size > tableAt) {
          throw new InterchangeReadError('malformed', 'A property list inside this library has an invalid number');
        }
        return size === 4 ? data.readFloatBE(at + 1) : data.readDoubleBE(at + 1);
      }
      case 0x4: {
        const [len, start] = readLength();
        if (start + len > tableAt) {
          throw new InterchangeReadError('malformed', 'A property list inside this library has truncated binary data');
        }
        return Buffer.from(data.subarray(start, start + len));
      }
      case 0x5:
      case 0x6: {
        const [len, start] = readLength();
        const byteLength = len * (type === 0x6 ? 2 : 1);
        if (start + byteLength > tableAt) {
          throw new InterchangeReadError('malformed', 'A property list inside this library has a truncated string');
        }
        if (type === 0x5) {
          return data.toString('latin1', start, start + byteLength);
        }
        return Buffer.from(data.subarray(start, start + byteLength))
          .swap16()
          .toString('utf16le');
      }
      case 0x8: {
        const size = info + 1;
        if (size < 1 || size > 4 || at + 1 + size > tableAt) {
          throw new InterchangeReadError('malformed', 'A property list inside this library has an invalid UID');
        }
        return { [PLIST_UID]: data.readUIntBE(at + 1, size) };
      }
      case 0xa:
      case 0xc: {
        const [entries, start] = readLength();
        if (start + entries * refSize > tableAt) {
          throw new InterchangeReadError('malformed', 'A property list inside this library has a truncated array');
        }
        active.add(ref);
        try {
          const items: ArchivePlistValue[] = [];
          for (let index = 0; index < entries; index++) {
            const childRef = readUint(start + index * refSize, refSize, tableAt);
            items.push(read(childRef, depth + 1));
          }
          return items;
        } finally {
          active.delete(ref);
        }
      }
      case 0xd: {
        const [entries, start] = readLength();
        if (start + entries * refSize * 2 > tableAt) {
          throw new InterchangeReadError('malformed', 'A property list inside this library has a truncated dictionary');
        }
        active.add(ref);
        try {
          const dict: Record<string, ArchivePlistValue> = Object.create(null);
          for (let index = 0; index < entries; index++) {
            const keyRef = readUint(start + index * refSize, refSize, tableAt);
            const valueRef = readUint(start + (entries + index) * refSize, refSize, tableAt);
            const key = read(keyRef, depth + 1);
            if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key)) {
              throw new InterchangeReadError(
                'malformed',
                'A property list inside this library has an invalid dictionary key',
              );
            }
            dict[key] = read(valueRef, depth + 1);
          }
          return dict;
        } finally {
          active.delete(ref);
        }
      }
      default: {
        throw new InterchangeReadError('malformed', 'A property list inside this library has an unsupported value');
      }
    }
  };

  return read(top, 0);
};

const xmlPlistValue = (node: XmlNode): ArchivePlistValue => {
  switch (node.name) {
    case 'true': {
      return true;
    }
    case 'false': {
      return false;
    }
    case 'integer':
    case 'real': {
      const value = Number(node.text.trim());
      return Number.isFinite(value) ? value : 0;
    }
    case 'string':
    case 'date': {
      return node.text;
    }
    case 'data': {
      return Buffer.from(node.text.replaceAll(/\s+/g, ''), 'base64');
    }
    case 'array': {
      return node.children.map((child) => xmlPlistValue(child));
    }
    case 'dict': {
      const dict: Record<string, ArchivePlistValue> = Object.create(null);
      for (let index = 0; index + 1 < node.children.length; index += 2) {
        const keyNode = node.children[index];
        const valueNode = node.children[index + 1];
        if (keyNode.name === 'key' && !FORBIDDEN_KEYS.has(keyNode.text)) {
          dict[keyNode.text] = xmlPlistValue(valueNode);
        }
      }
      return dict;
    }
    default: {
      return null;
    }
  }
};

/** Reads either a binary (`bplist00`) or XML (`<plist>`) property list. */
export const readAnyPlist = (data: Buffer, limits: KeyedArchiveLimits = {}): ArchivePlistValue => {
  if (data.length >= 8 && data.toString('latin1', 0, 8) === 'bplist00') {
    return readArchiveBinaryPlist(data, limits);
  }
  const head = data.subarray(0, 512).toString('utf8');
  if (/<plist[\s>]/.test(head)) {
    const root = parseXml(data, {
      maxBytes: limits.maxBytes ?? DEFAULT_MAX_BYTES,
      maxDepth: limits.maxDepth ?? DEFAULT_MAX_DEPTH,
      maxElements: limits.maxObjects ?? DEFAULT_MAX_OBJECTS,
    });
    const first = root.children[0];
    return first ? xmlPlistValue(first) : null;
  }
  throw new InterchangeReadError('malformed', 'A property list inside this library could not be read');
};

export type ArchivedObject = {
  $class?: string;
  [key: string]: unknown;
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !Buffer.isBuffer(value) && !isPlistUid(value);

const asPlistDict = (value: ArchivePlistValue): Record<string, ArchivePlistValue> | undefined =>
  isPlainRecord(value) ? (value as Record<string, ArchivePlistValue>) : undefined;

/**
 * Unarchives an Apple `NSKeyedArchiver` binary plist into plain JS values. Foundation collections
 * (`NSArray`, `NSDictionary`, `NSSet`, `NSString`, `NSData`, `NSURL`) are unwrapped; custom classes
 * (such as Final Cut Pro / iMovie `FFAnchoredSequence`, `FFAnchoredClip`, `FFEffect`) keep `$class`
 * alongside their decoded properties. Cyclic references are broken cleanly without throwing.
 */
export const unarchiveKeyedArchive = (data: Buffer, limits: KeyedArchiveLimits = {}): unknown => {
  const root = asPlistDict(readAnyPlist(data, limits));
  if (!root) {
    throw new InterchangeReadError('malformed', 'An archived object inside this library is not a dictionary');
  }
  if (root['$archiver'] !== 'NSKeyedArchiver') {
    // Plain plist (not keyed-archived): return as-is so callers can inspect metadata plists uniformly.
    return root;
  }
  const objects = root['$objects'];
  const top = root['$top'];
  if (!Array.isArray(objects) || !isPlainRecord(top)) {
    throw new InterchangeReadError('malformed', 'An archived object inside this library is missing its object table');
  }

  const maxDepth = limits.maxDepth ?? DEFAULT_MAX_DEPTH;
  const resolved = new Map<number, unknown>();
  const visiting = new Set<number>();

  const classNameOf = (entry: Record<string, unknown>): string | undefined => {
    const classUid = uidOf(entry['$class']);
    if (classUid === undefined || classUid < 0 || classUid >= objects.length) {
      return undefined;
    }
    const classDef = asPlistDict(objects[classUid]);
    if (classDef && typeof classDef['$classname'] === 'string') {
      return classDef['$classname'];
    }
    return undefined;
  };

  const resolveValue = (value: unknown, depth: number): unknown => {
    if (depth > maxDepth) {
      return undefined;
    }
    const uid = uidOf(value);
    if (uid !== undefined) {
      return resolveUid(uid, depth + 1);
    }
    if (Array.isArray(value)) {
      return value.map((item) => resolveValue(item, depth + 1));
    }
    if (isPlainRecord(value)) {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
        if (!FORBIDDEN_KEYS.has(key)) {
          out[key] = resolveValue(item, depth + 1);
        }
      }
      return out;
    }
    return value;
  };

  const resolveUid = (uid: number, depth: number): unknown => {
    if (uid === 0 || uid < 0 || uid >= objects.length) {
      return null;
    }
    if (resolved.has(uid)) {
      return resolved.get(uid);
    }
    if (visiting.has(uid) || depth > maxDepth) {
      return null;
    }
    const rawValue = objects[uid];
    if (rawValue === '$null' || rawValue === null || rawValue === undefined) {
      return null;
    }
    const raw = asPlistDict(rawValue);
    if (!raw) {
      return rawValue;
    }

    visiting.add(uid);
    try {
      const className = classNameOf(raw);
      if (
        className === 'NSArray' ||
        className === 'NSMutableArray' ||
        className === 'NSSet' ||
        className === 'NSMutableSet' ||
        className === 'NSOrderedSet' ||
        className === 'NSMutableOrderedSet'
      ) {
        const items = Array.isArray(raw['NS.objects']) ? raw['NS.objects'] : [];
        const list: unknown[] = [];
        resolved.set(uid, list);
        for (const item of items) {
          list.push(resolveValue(item, depth + 1));
        }
        return list;
      }

      if (className === 'NSDictionary' || className === 'NSMutableDictionary') {
        const keys = Array.isArray(raw['NS.keys']) ? raw['NS.keys'] : [];
        const values = Array.isArray(raw['NS.objects']) ? raw['NS.objects'] : [];
        const dict: Record<string, unknown> = {};
        resolved.set(uid, dict);
        const count = Math.min(keys.length, values.length);
        for (let index = 0; index < count; index++) {
          const key = resolveValue(keys[index], depth + 1);
          if (typeof key === 'string' && !FORBIDDEN_KEYS.has(key)) {
            dict[key] = resolveValue(values[index], depth + 1);
          }
        }
        return dict;
      }

      if (className === 'NSString' || className === 'NSMutableString') {
        const text = typeof raw['NS.string'] === 'string' ? raw['NS.string'] : '';
        resolved.set(uid, text);
        return text;
      }

      if (className === 'NSData' || className === 'NSMutableData') {
        const bytes = Buffer.isBuffer(raw['NS.data']) ? raw['NS.data'] : Buffer.alloc(0);
        resolved.set(uid, bytes);
        return bytes;
      }

      if (className === 'NSURL') {
        const relative = resolveValue(raw['NS.relative'], depth + 1);
        const base = resolveValue(raw['NS.base'], depth + 1);
        let url = typeof relative === 'string' ? relative : '';
        if (typeof base === 'string' && base) {
          try {
            url = new URL(url, base).href;
          } catch {
            url = `${base.replace(/\/$/, '')}/${url.replace(/^\//, '')}`;
          }
        }
        resolved.set(uid, url);
        return url;
      }

      const object: ArchivedObject = className ? { $class: className } : {};
      resolved.set(uid, object);
      for (const [key, value] of Object.entries(raw)) {
        if (key === '$class' || FORBIDDEN_KEYS.has(key)) {
          continue;
        }
        object[key] = resolveValue(value, depth + 1);
      }
      return object;
    } finally {
      visiting.delete(uid);
    }
  };

  if ('root' in top) {
    return resolveValue(top['root'], 0);
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(top)) {
    if (!FORBIDDEN_KEYS.has(key)) {
      out[key] = resolveValue(value, 0);
    }
  }
  return out;
};
