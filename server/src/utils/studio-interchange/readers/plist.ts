/**
 * Bounded Apple Property List reader (binary `bplist00` and XML `<plist>`) with `NSKeyedArchiver`
 * unarchiving, shared by Apple project readers (FL-1553, FL-1554).
 *
 * Untrusted input is strictly bounded in byte length, nesting depth, object count and total node
 * visits so cyclic references, DAG expansion bombs and XML entity bombs are rejected cleanly with
 * {@link InterchangeReadError}.
 */
import { InterchangeReadError } from 'src/utils/studio-interchange/readers/common.js';
import { MAX_DOCUMENT_BYTES } from 'src/utils/studio-interchange/readers/zip-limits.js';
import { XmlNode, parseXml } from 'src/utils/studio-interchange/xml.js';

export type PlistUid = { readonly $uid: number };
export type PlistValue =
  null | boolean | number | string | Buffer | PlistUid | PlistValue[] | { [key: string]: PlistValue };

export type PlistReadLimits = {
  maxBytes?: number;
  maxDepth?: number;
  maxReads?: number;
  maxObjects?: number;
};

const DEFAULT_MAX_DEPTH = 64;
const DEFAULT_MAX_READS = 200_000;
const DEFAULT_MAX_OBJECTS = 200_000;

export type PlistDict = Record<string, PlistValue> & { readonly $uid?: never };

export const isPlistDict = (value: PlistValue | undefined): value is PlistDict =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !Buffer.isBuffer(value) && !('$uid' in value);

export const isPlistUid = (value: PlistValue | undefined): value is PlistUid =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !Buffer.isBuffer(value) && '$uid' in value;

const readBigUInt = (data: Buffer, at: number, size: number): bigint => {
  let out = 0n;
  for (let index = 0; index < size; index++) {
    out = (out << 8n) | BigInt(data[at + index]);
  }
  return out;
};

/** Reads a binary property list (`bplist00`) with strict bounds on size, depth, cycles and fan-out. */
export const readBinaryPlistDocument = (data: Buffer, limits: PlistReadLimits = {}): PlistValue => {
  const maxBytes = limits.maxBytes ?? MAX_DOCUMENT_BYTES;
  const maxDepth = limits.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxReads = limits.maxReads ?? DEFAULT_MAX_READS;
  const maxObjects = limits.maxObjects ?? DEFAULT_MAX_OBJECTS;

  if (data.length > maxBytes) {
    throw new InterchangeReadError('too-large', 'This property list is too large to read');
  }
  if (data.length < 40 || data.toString('latin1', 0, 8) !== 'bplist00') {
    throw new InterchangeReadError('malformed', 'This binary property list is not valid');
  }

  const trailer = data.length - 32;
  const offsetSize = data[trailer + 6];
  const refSize = data[trailer + 7];
  const countBig = data.readBigUInt64BE(trailer + 8);
  const topBig = data.readBigUInt64BE(trailer + 16);
  const tableAtBig = data.readBigUInt64BE(trailer + 24);

  if (offsetSize < 1 || offsetSize > 8 || refSize < 1 || refSize > 4 || countBig < 1n) {
    throw new InterchangeReadError('malformed', 'This binary property list has an invalid trailer');
  }
  if (countBig > BigInt(maxObjects)) {
    throw new InterchangeReadError('too-complex', 'This binary property list has too many objects to read');
  }
  if (topBig >= countBig || tableAtBig < 8n || tableAtBig + countBig * BigInt(offsetSize) > BigInt(trailer)) {
    throw new InterchangeReadError('malformed', 'This binary property list has an invalid offset table');
  }

  const count = Number(countBig);
  const top = Number(topBig);
  const tableAt = Number(tableAtBig);

  const uintAt = (at: number, size: number): number => {
    if (at < 0 || at + size > trailer) {
      throw new InterchangeReadError('malformed', 'This binary property list is truncated');
    }
    if (size <= 6) {
      return data.readUIntBE(at, size);
    }
    const big = readBigUInt(data, at, size);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new InterchangeReadError('malformed', 'This binary property list has an out-of-range offset');
    }
    return Number(big);
  };

  const offsetOf = (ref: number) => uintAt(tableAt + ref * offsetSize, offsetSize);

  let reads = 0;
  const active = new Set<number>();

  const readObject = (ref: number, depth: number): PlistValue => {
    if (ref < 0 || ref >= count) {
      throw new InterchangeReadError('malformed', 'This binary property list references a missing object');
    }
    if (active.has(ref)) {
      throw new InterchangeReadError('too-complex', 'This binary property list contains a circular reference');
    }
    if (depth > maxDepth) {
      throw new InterchangeReadError('too-complex', 'This binary property list is nested too deeply to read');
    }
    if (++reads > maxReads) {
      throw new InterchangeReadError('too-complex', 'This binary property list expands to too many objects to read');
    }

    const at = offsetOf(ref);
    if (at < 8 || at >= tableAt) {
      throw new InterchangeReadError('malformed', 'This binary property list has an out-of-bounds object offset');
    }

    const marker = data[at];
    const type = marker >> 4;
    const info = marker & 0xf;

    const readLength = (): [number, number] => {
      if (info !== 0xf) {
        return [info, at + 1];
      }
      if (at + 2 > tableAt) {
        throw new InterchangeReadError('malformed', 'This binary property list is truncated');
      }
      const intMarker = data[at + 1];
      const size = 1 << (intMarker & 0xf);
      if (intMarker >> 4 !== 0x1 || size > 8 || at + 2 + size > tableAt) {
        throw new InterchangeReadError('malformed', 'This binary property list has an invalid object length');
      }
      const value = uintAt(at + 2, size);
      return [value, at + 2 + size];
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
        throw new InterchangeReadError('malformed', 'This binary property list contains an unsupported primitive');
      }
      case 0x1: {
        const size = 1 << info;
        if (size > 16 || at + 1 + size > tableAt) {
          throw new InterchangeReadError('malformed', 'This binary property list has an invalid integer');
        }
        if (size === 8) {
          return Number(data.readBigInt64BE(at + 1));
        }
        if (size === 16) {
          return Number(readBigUInt(data, at + 1, 16));
        }
        return data.readUIntBE(at + 1, size);
      }
      case 0x2: {
        const size = 1 << info;
        if ((size !== 4 && size !== 8) || at + 1 + size > tableAt) {
          throw new InterchangeReadError('malformed', 'This binary property list has an invalid real number');
        }
        return size === 4 ? data.readFloatBE(at + 1) : data.readDoubleBE(at + 1);
      }
      case 0x3: {
        if (info !== 0x3 || at + 9 > tableAt) {
          throw new InterchangeReadError('malformed', 'This binary property list has an invalid date');
        }
        return data.readDoubleBE(at + 1);
      }
      case 0x4: {
        const [length, start] = readLength();
        if (start + length > tableAt) {
          throw new InterchangeReadError('malformed', 'This binary property list has truncated data');
        }
        return Buffer.from(data.subarray(start, start + length));
      }
      case 0x5:
      case 0x6:
      case 0x7: {
        const [length, start] = readLength();
        const byteLength = type === 0x6 ? length * 2 : length;
        if (byteLength < 0 || start + byteLength > tableAt) {
          throw new InterchangeReadError('malformed', 'This binary property list has a truncated string');
        }
        if (type === 0x5) {
          return data.toString('latin1', start, start + byteLength);
        }
        if (type === 0x7) {
          return data.toString('utf8', start, start + byteLength);
        }
        return Buffer.from(data.subarray(start, start + byteLength))
          .swap16()
          .toString('utf16le');
      }
      case 0x8: {
        const size = info + 1;
        if (size > 8 || at + 1 + size > tableAt) {
          throw new InterchangeReadError('malformed', 'This binary property list has an invalid UID');
        }
        return { $uid: uintAt(at + 1, size) };
      }
      case 0xa:
      case 0xc: {
        const [entries, start] = readLength();
        if (entries > maxObjects || start + entries * refSize > tableAt) {
          throw new InterchangeReadError('malformed', 'This binary property list has an invalid array');
        }
        active.add(ref);
        try {
          const items: PlistValue[] = [];
          for (let index = 0; index < entries; index++) {
            const childRef = uintAt(start + index * refSize, refSize);
            items.push(readObject(childRef, depth + 1));
          }
          return items;
        } finally {
          active.delete(ref);
        }
      }
      case 0xd: {
        const [entries, start] = readLength();
        if (entries > maxObjects || start + entries * refSize * 2 > tableAt) {
          throw new InterchangeReadError('malformed', 'This binary property list has an invalid dictionary');
        }
        active.add(ref);
        try {
          const dict: Record<string, PlistValue> = Object.create(null);
          for (let index = 0; index < entries; index++) {
            const keyRef = uintAt(start + index * refSize, refSize);
            const valueRef = uintAt(start + (entries + index) * refSize, refSize);
            const key = readObject(keyRef, depth + 1);
            if (typeof key !== 'string') {
              throw new InterchangeReadError('malformed', 'This binary property list has a non-string dictionary key');
            }
            const value = readObject(valueRef, depth + 1);
            if (key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
              dict[key] = value;
            }
          }
          return dict;
        } finally {
          active.delete(ref);
        }
      }
      default: {
        throw new InterchangeReadError('malformed', 'This binary property list contains an unknown object marker');
      }
    }
  };

  return readObject(top, 0);
};

const xmlPlistNode = (node: XmlNode): PlistValue => {
  switch (node.name) {
    case 'dict': {
      const dict: Record<string, PlistValue> = Object.create(null);
      const items = node.children;
      if (items.length % 2 !== 0) {
        throw new InterchangeReadError('malformed', 'This XML property list dictionary has an unmatched key');
      }
      for (let index = 0; index < items.length; index += 2) {
        const keyNode = items[index];
        const valueNode = items[index + 1];
        if (keyNode.name !== 'key') {
          throw new InterchangeReadError('malformed', 'This XML property list dictionary is missing a key');
        }
        const key = keyNode.text;
        const value = xmlPlistNode(valueNode);
        if (key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
          dict[key] = value;
        }
      }
      return dict;
    }
    case 'array': {
      return node.children.map((item) => xmlPlistNode(item));
    }
    case 'string':
    case 'date': {
      return node.text;
    }
    case 'integer':
    case 'real': {
      const parsed = Number(node.text.trim());
      if (!Number.isFinite(parsed)) {
        throw new InterchangeReadError('malformed', 'This XML property list contains an invalid number');
      }
      return parsed;
    }
    case 'true': {
      return true;
    }
    case 'false': {
      return false;
    }
    case 'data': {
      return Buffer.from(node.text.replaceAll(/\s+/g, ''), 'base64');
    }
    default: {
      throw new InterchangeReadError('malformed', `This XML property list contains an unsupported <${node.name}> node`);
    }
  }
};

/** Reads either a binary (`bplist00`) or XML (`<plist>`) property list. */
export const readPlist = (data: Buffer, limits: PlistReadLimits = {}): PlistValue => {
  const maxBytes = limits.maxBytes ?? MAX_DOCUMENT_BYTES;
  if (data.length > maxBytes) {
    throw new InterchangeReadError('too-large', 'This property list is too large to read');
  }
  if (data.length >= 8 && data.toString('latin1', 0, 8) === 'bplist00') {
    return readBinaryPlistDocument(data, limits);
  }
  const root = parseXml(data, {
    maxBytes,
    maxDepth: (limits.maxDepth ?? DEFAULT_MAX_DEPTH) * 2,
    maxElements: (limits.maxReads ?? DEFAULT_MAX_READS) * 2,
  });
  if (root.name !== 'plist' || root.children.length === 0) {
    throw new InterchangeReadError('malformed', 'This file is not a valid Apple property list');
  }
  return xmlPlistNode(root.children[0]);
};

const uidOf = (value: PlistValue | undefined): number | undefined => {
  if (isPlistUid(value)) {
    return value.$uid;
  }
  if (isPlistDict(value) && typeof value['CF$UID'] === 'number' && Object.keys(value).length === 1) {
    return value['CF$UID'];
  }
  return undefined;
};

/**
 * Unarchives an `NSKeyedArchiver` property list into a plain PlistValue tree. Non-keyed plists are
 * returned unchanged. Bounded against cyclic `$objects` graphs and DAG expansion bombs.
 */
export const unarchiveKeyedPlist = (root: PlistValue, limits: PlistReadLimits = {}): PlistValue => {
  if (!isPlistDict(root) || root.$archiver !== 'NSKeyedArchiver') {
    return root;
  }
  const objects = root.$objects;
  const top = root.$top;
  if (!Array.isArray(objects) || !isPlistDict(top)) {
    throw new InterchangeReadError('malformed', 'This keyed archive property list is missing $objects or $top');
  }
  const maxDepth = limits.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxReads = limits.maxReads ?? DEFAULT_MAX_READS;
  let reads = 0;
  const active = new Set<number>();

  const resolve = (value: PlistValue, depth: number): PlistValue => {
    if (depth > maxDepth) {
      throw new InterchangeReadError('too-complex', 'This keyed archive is nested too deeply to read');
    }
    if (++reads > maxReads) {
      throw new InterchangeReadError('too-complex', 'This keyed archive expands to too many objects to read');
    }
    const uid = uidOf(value);
    if (uid !== undefined) {
      if (uid < 0 || uid >= objects.length) {
        throw new InterchangeReadError('malformed', 'This keyed archive references a missing object');
      }
      if (active.has(uid)) {
        throw new InterchangeReadError('too-complex', 'This keyed archive contains a circular reference');
      }
      active.add(uid);
      try {
        const target = objects[uid];
        if (target === '$null') {
          return null;
        }
        return resolve(target, depth + 1);
      } finally {
        active.delete(uid);
      }
    }
    if (Array.isArray(value)) {
      return value.map((item) => resolve(item, depth + 1));
    }
    if (!isPlistDict(value)) {
      return value;
    }
    // Unwrap Foundation collection and string wrappers when present.
    if (typeof value['NS.string'] === 'string') {
      return value['NS.string'];
    }
    if (Buffer.isBuffer(value['NS.data'])) {
      return value['NS.data'];
    }
    if (typeof value['NS.time'] === 'number') {
      return value['NS.time'];
    }
    if (Array.isArray(value['NS.keys']) && Array.isArray(value['NS.objects'])) {
      const keys = value['NS.keys'];
      const vals = value['NS.objects'];
      const count = Math.min(keys.length, vals.length);
      const out: Record<string, PlistValue> = Object.create(null);
      for (let index = 0; index < count; index++) {
        const key = resolve(keys[index], depth + 1);
        const entry = resolve(vals[index], depth + 1);
        if (typeof key === 'string' && key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
          out[key] = entry;
        }
      }
      return out;
    }
    if (Array.isArray(value['NS.objects'])) {
      return value['NS.objects'].map((item) => resolve(item, depth + 1));
    }
    const out: Record<string, PlistValue> = Object.create(null);
    for (const [key, entry] of Object.entries(value)) {
      if (key === '$class' || key === '__proto__' || key === 'constructor' || key === 'prototype') {
        continue;
      }
      out[key] = resolve(entry, depth + 1);
    }
    return out;
  };

  const rootRef = top.root ?? Object.values(top)[0];
  if (rootRef === undefined) {
    throw new InterchangeReadError('empty', 'This keyed archive has no root object');
  }
  return resolve(rootRef, 0);
};
