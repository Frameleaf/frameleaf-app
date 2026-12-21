import { isEqual, isPlainObject } from 'lodash-es';

export function toPlainObject<T extends object>(obj: T): T {
  return isPlainObject(obj) ? obj : structuredClone(obj);
}

export function isEqualObject(value: object, other: object): boolean {
  return isEqual(toPlainObject(value), toPlainObject(other));
}

export const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map((element) => canonicalJson(element)).join(',')}]`;
  }

  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sortedEntries = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${sortedEntries.join(',')}}`;
  }

  return JSON.stringify(value) ?? 'null';
};
