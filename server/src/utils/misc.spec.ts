import { describe, expect, it, vi } from 'vitest';
import {
  batched,
  getKeyByValue,
  getKeysDeep,
  globToPostgresRegex,
  isRetryableStartupError,
  removeOpenApi30IncompatibleKeys,
  unsetDeep,
} from 'src/utils/misc.js';

describe('misc utility functions', () => {
  describe('getKeyByValue', () => {
    it('finds the first own enumerable key strictly equal to the target value', () => {
      const record = Object.assign(Object.create({ inherited: 42 }), { first: 42, second: 42 });
      Object.defineProperty(record, 'hidden', { value: 'hidden' });

      expect(getKeyByValue(record, 42)).toBe('first');
      expect(getKeyByValue(record, 'hidden')).toBeUndefined();
      expect(getKeyByValue({ number: 42 }, '42')).toBeUndefined();
      expect(getKeyByValue({ number: NaN }, NaN)).toBeUndefined();
    });

    it('works on null-prototype dictionary objects', () => {
      const dict = Object.assign(Object.create(null), { job: 'run' });
      expect(getKeyByValue(dict, 'run')).toBe('job');
      expect(getKeyByValue(dict, 'missing')).toBeUndefined();
    });
  });

  describe('removeOpenApi30IncompatibleKeys', () => {
    it('converts const keywords to enums while preserving property names called const', () => {
      const doc = {
        type: 'object',
        properties: {
          executionAvailable: { type: 'boolean', const: false },
          suggestedAdministrativeLabel: { type: 'string', const: 'administrative-original', nullable: true },
          nullOnly: { type: 'string', const: null, nullable: true },
          const: { type: 'string' },
        },
      };

      removeOpenApi30IncompatibleKeys(doc);

      expect(doc.properties).toEqual({
        executionAvailable: { type: 'boolean', enum: [false] },
        suggestedAdministrativeLabel: { type: 'string', enum: ['administrative-original', null], nullable: true },
        nullOnly: { type: 'string', enum: [null], nullable: true },
        const: { type: 'string' },
      });
    });

    it('downgrades prefixItems tuples into OpenAPI 3.0 array items and strips propertyNames', () => {
      const coordinate = { type: 'number', minimum: 0, maximum: 1 };
      const doc = { type: 'array', items: { type: 'array', prefixItems: [coordinate, coordinate] }, propertyNames: {} };

      removeOpenApi30IncompatibleKeys(doc);

      expect(doc).toEqual({ type: 'array', items: { type: 'array', items: coordinate } });
    });

    it('keeps tuple min/max bounds and formats when closed JSON Schema tuple has items: false', () => {
      const coordinate = { type: 'number', format: 'double' };
      const doc = { type: 'array', prefixItems: [coordinate, coordinate], items: false, minItems: 2, maxItems: 2 };

      removeOpenApi30IncompatibleKeys(doc);

      expect(doc).toEqual({ type: 'array', items: coordinate, minItems: 2, maxItems: 2 });
    });

    it('preserves closed arrays that do not declare prefixItems', () => {
      const doc = { type: 'array', items: false };
      removeOpenApi30IncompatibleKeys(doc);
      expect(doc).toEqual({ type: 'array', items: false });
    });
  });

  describe('getKeysDeep', () => {
    it('returns an empty list for an empty object', () => {
      expect(getKeysDeep({})).toEqual([]);
    });

    it('collects primitive and Date leaf keys at the top level', () => {
      expect(getKeysDeep({ foo: 'bar', flag: true, count: 42, date: new Date() })).toEqual([
        'foo',
        'flag',
        'count',
        'date',
      ]);
    });

    it('omits properties whose values are undefined', () => {
      expect(getKeysDeep({ foo: 'bar', hello: undefined })).toEqual(['foo']);
    });

    it('stops at array values instead of descending into array indices', () => {
      expect(getKeysDeep({ foo: 'bar', hello: ['foo', 'bar'] })).toEqual(['foo', 'hello']);
      expect(getKeysDeep({ foo: 'bar', nested: { hello: ['foo', 'bar'] } })).toEqual(['foo', 'nested.hello']);
    });

    it('joins nested object property paths with dots', () => {
      expect(getKeysDeep({ foo: 'bar', hello: { world: true } })).toEqual(['foo', 'hello.world']);
    });

    it('keeps depth-first traversal order, shared references, and caller prefix array untouched', () => {
      const sharedLeaf = { value: null };
      const prefix = ['config', ''];
      expect(getKeysDeep({ first: sharedLeaf, ignored: {}, second: sharedLeaf, last: false }, prefix)).toEqual([
        'config..first.value',
        'config..second.value',
        'config..last',
      ]);
      expect(prefix).toEqual(['config', '']);
    });

    it('skips functions without calling them and omits undefined entries', () => {
      const fn = vi.fn();
      expect(getKeysDeep({ fn, missing: undefined, present: null })).toEqual(['present']);
      expect(fn).not.toHaveBeenCalled();
    });

    it('traverses 5,000 nested levels iteratively without overflowing the stack', () => {
      let current: object = { value: true };
      for (let depth = 0; depth < 5000; depth++) {
        current = { nested: current };
      }
      expect(getKeysDeep(current)).toEqual([`${'nested.'.repeat(5000)}value`]);
    });

    it('handles objects with 150,000 sibling keys without exceeding argument limits', () => {
      const wide = Object.fromEntries(Array.from({ length: 150_000 }, (_, i) => [`key${i}`, i]));
      const keys = getKeysDeep({ wide });
      expect(keys).toHaveLength(150_000);
      expect(keys[0]).toBe('wide.key0');
      expect(keys.at(-1)).toBe('wide.key149999');
    });

    it('throws RangeError when encountering a circular reference', () => {
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      expect(() => getKeysDeep(cyclic)).toThrow(RangeError);
    });
  });

  describe('batched', () => {
    const asyncStream = async function* (values: number[]) {
      for (const value of values) {
        yield await new Promise<number>((resolve) => queueMicrotask(() => resolve(value)));
      }
    };

    const chunkCases: Array<[number[], number, number[][]]> = [
      [[], 2, []],
      [[1], 2, [[1]]],
      [
        [1, 2, 3, 4],
        2,
        [
          [1, 2],
          [3, 4],
        ],
      ],
      [[1, 2, 3], 2, [[1, 2], [3]]],
      [[1, 2, 3], 1, [[1], [2], [3]]],
    ];

    it.each(chunkCases)('yields distinct batches for %j with batch size %i', async (values, batchSize, expected) => {
      const batches: number[][] = await Array.fromAsync(batched(asyncStream(values), batchSize));
      expect(batches).toEqual(expected);
      expect(new Set(batches).size).toBe(batches.length);
    });

    it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
      'rejects invalid batch size %s before opening the async iterator',
      async (badSize) => {
        const iterable = { [Symbol.asyncIterator]: vi.fn(() => asyncStream([1, 2])) };
        await expect(batched(iterable, badSize).next()).rejects.toThrow(RangeError);
        expect(iterable[Symbol.asyncIterator]).not.toHaveBeenCalled();
      },
    );

    it('closes the upstream iterator when iteration breaks early', async () => {
      const upstream = asyncStream([1, 2, 3]);
      const returnSpy = vi.spyOn(upstream, 'return');
      for await (const chunk of batched(upstream, 1)) {
        expect(chunk).toEqual([1]);
        break;
      }
      expect(returnSpy).toHaveBeenCalledOnce();
    });

    it('forwards errors rejected by the upstream async iterator', async () => {
      const failure = new Error('stream failed');
      const brokenSource = {
        [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(failure) }),
      };
      await expect(batched(brokenSource, 1).next()).rejects.toBe(failure);
    });
  });

  describe('unsetDeep', () => {
    it('deletes a top-level property while keeping siblings', () => {
      expect(unsetDeep({ hello: 'world', foo: 'bar' }, 'foo')).toEqual({ hello: 'world' });
    });

    it('returns undefined when removing the only remaining property', () => {
      expect(unsetDeep({ foo: 'bar' }, 'foo')).toBeUndefined();
    });

    it('deletes a nested leaf while keeping sibling nested keys', () => {
      expect(unsetDeep({ foo: 'bar', nested: { enabled: true, count: 42 } }, 'nested.enabled')).toEqual({
        foo: 'bar',
        nested: { count: 42 },
      });
    });

    it('prunes empty parent objects after deleting their last child key', () => {
      expect(unsetDeep({ foo: 'bar', nested: { enabled: true } }, 'nested.enabled')).toEqual({ foo: 'bar' });
    });
  });

  describe('globToPostgresRegex', () => {
    const testGlob = (pattern: string, candidate: string) => new RegExp(globToPostgresRegex(pattern)).test(candidate);

    const globMatrix: Array<[string, string, boolean]> = [
      ['**/Raw/**', '/foo/Raw/bar.jpg', true],
      ['**/Raw/**', '/foo/bar.jpg', false],
      ['**/abc/*.tif', '/foo/abc/scan.tif', true],
      ['**/abc/*.tif', '/foo/abc/sub/scan.tif', false],
      ['**/*.tif', '/foo/bar.tif', true],
      ['**/*.jp?', '/foo/bar.jpg', true],
      ['**/@eaDir/**', '/foo/@eaDir/thumb.jpg', true],
      ['**/._*', '/foo/._resource', true],
      ['/absolute/path/**', '/absolute/path/photo.jpg', true],
      ['/absolute/path/**', '/other/path/photo.jpg', false],
      ['/path/*.*', '/path/photo.jpg', true],
      ['/path/*.*', '/path/2020/photo.jpg', false],
    ];

    it.each(globMatrix)('evaluates glob %s against %s as %s', (pattern, path, expected) => {
      expect(testGlob(pattern, path)).toBe(expected);
    });
  });

  describe('isRetryableStartupError', () => {
    const makePgError = (code: string) => Object.assign(new Error('canceling statement due to lock timeout'), { code });

    it.each(['55P03', '40P01'])('treats PostgreSQL SQLSTATE %s as retryable directly or via cause', (code) => {
      expect(isRetryableStartupError(makePgError(code))).toBe(true);
      expect(isRetryableStartupError(new Error('bootstrap failed', { cause: makePgError(code) }))).toBe(true);
    });

    it.each([
      ['an unrelated SQLSTATE', makePgError('42P01')],
      ['a standard Error without code', new Error('Import must be activated before startup')],
      ['a numeric code property', { code: 55 }],
      ['undefined', undefined],
      ['null', null],
    ])('treats %s as non-retryable', (_caseLabel, err) => {
      expect(isRetryableStartupError(err)).toBe(false);
    });
  });
});
