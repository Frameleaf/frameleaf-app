import { describe, expect, it } from 'vitest';
import { ByteUnit, getBytesWithUnit, getByteUnitString } from '$lib/utils/byte-units';

function checksByteDecomposition(bytes: number, expected: [number, ByteUnit], maxPrecision?: number) {
  expect(getBytesWithUnit(bytes, maxPrecision)).toEqual(expected);
}

function decompositionSuite() {
  it.each<[number, [number, ByteUnit], number | undefined]>([
    [0, [0, ByteUnit.B], undefined],
    [111, [111, ByteUnit.B], undefined],
    [42_000_000, [42, ByteUnit.MB], undefined],
    [279_400_000, [279, ByteUnit.MB], undefined],
    // As in the prototype: one decimal under 10, a whole number from 10 up.
    [1500, [1.5, ByteUnit.KB], undefined],
    [696_600, [697, ByteUnit.KB], undefined],
    [62_400_000, [62, ByteUnit.MB], undefined],
    [42 + 1337, [1.379, ByteUnit.KB], 3],
    // 999,999 bytes would round to "1000 KB"; it moves up to the next unit.
    [999_999, [1, ByteUnit.MB], undefined],
    [1_000_000_000, [1, ByteUnit.GB], undefined],
    [2 ** 30, [1.1, ByteUnit.GB], undefined],
  ])('splits %i bytes into %j', checksByteDecomposition);
}

function checksMegabyteString() {
  expect(getByteUnitString(42_000_000)).toEqual('42 MB');
}

function checksNoBinaryUnits() {
  expect(getByteUnitString(713_318)).toEqual('713 KB');

  expect(getByteUnitString(4 * 1024 ** 3)).toEqual('4.3 GB');
}

function formattingSuite() {
  it('formats decimal megabyte values as a readable string', checksMegabyteString);

  it('never shows a binary unit (D5)', checksNoBinaryUnits);
}

describe('byte unit decomposition', decompositionSuite);

describe('byte unit formatting', formattingSuite);
