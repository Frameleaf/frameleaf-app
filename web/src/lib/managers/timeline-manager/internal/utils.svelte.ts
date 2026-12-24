const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date);

const areShallowArraysEqual = (left: unknown[], right: unknown[]): boolean => {
  if (left.length !== right.length) {
    return false;
  }
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) {
      return false;
    }
  }
  return true;
};

/**
 * Recursively applies own enumerable fields from `source` onto `target` in place,
 * preserving nested plain-object references and avoiding redundant writes for equal values.
 * Returns `true` if any field changed.
 */
export function updateObject(target: unknown, source: unknown): boolean {
  if (!target || typeof target !== 'object' || !source || typeof source !== 'object') {
    return false;
  }

  const dst = target as Record<string, unknown>;
  const src = source as Record<string, unknown>;
  let modified = false;

  for (const [key, incoming] of Object.entries(src)) {
    // eslint-disable-next-line unicorn/prefer-includes-over-repeated-comparisons -- CodeQL requires explicit comparisons
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      continue;
    }

    const current = dst[key];

    if (current === incoming) {
      continue;
    }

    if (Array.isArray(current) && Array.isArray(incoming) && areShallowArraysEqual(current, incoming)) {
      continue;
    }

    if (isPlainRecord(current) && isPlainRecord(incoming)) {
      if (updateObject(current, incoming)) {
        modified = true;
      }
      continue;
    }

    dst[key] = incoming;
    modified = true;
  }

  return modified;
}

/** Returns true when an optional filter criterion is defined and differs from the candidate value. */
export function isMismatched<T>(option: T | undefined, value: T): boolean {
  return option !== undefined && option !== value;
}
