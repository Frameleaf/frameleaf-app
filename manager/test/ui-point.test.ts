import assert from 'node:assert/strict';
import test from 'node:test';
import { refusal } from '../ui/src/point.js';

const field = (validity: Partial<ValidityState>, more = {}) =>
  refusal({
    type: 'text',
    value: '',
    min: '',
    max: '',
    minLength: 12,
    validity: validity as ValidityState,
    dataset: {} as DOMStringMap,
    ...more,
  });

test('a refused field says why, in Manager’s own words', () => {
  assert.equal(
    field({ tooShort: true }, { type: 'password', value: 'short' }),
    'Use at least 12 characters. This has 5.',
  );
  assert.equal(
    field({ valueMissing: true }, { type: 'password' }),
    'Enter the password to continue.',
  );
  assert.equal(
    field({ valueMissing: true }, { dataset: { empty: 'Enter your name.' } }),
    'Enter your name.',
  );
  assert.equal(
    field({ typeMismatch: true }),
    'Enter a valid email address, like name@example.com.',
  );
  assert.equal(
    field({ rangeUnderflow: true }, { min: '1024', max: '65535' }),
    'Enter a number from 1024 to 65535.',
  );
});
