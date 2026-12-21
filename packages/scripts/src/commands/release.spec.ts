import { describe, expect, it } from 'vitest';
import { ReleaseError, ReleaseInputError } from 'src/types';
import { getNewVersion } from './release';

const INVALID_INPUTS: Array<[string, string]> = [
  ['', 'patch'],
  ['2.7.5', ''],
  ['2.7.5', 'major'],
  ['invalid', 'patch'],
];

const VALID_TRANSITION_GROUPS: Array<{
  label: string;
  cases: Array<[string, string, string]>;
}> = [
  {
    label: 'patch',
    cases: [['patch', '2.7.5', '2.7.6']],
  },
  {
    label: 'prepatch lifecycle',
    cases: [
      ['prepatch', '2.7.5', '2.7.6-rc.0'],
      ['prerelease', '2.7.6-rc.0', '2.7.6-rc.1'],
      ['release', '2.7.6-rc.1', '2.7.6'],
    ],
  },
  {
    label: 'minor',
    cases: [['minor', '2.7.5', '2.8.0']],
  },
  {
    label: 'preminor lifecycle',
    cases: [
      ['preminor', '2.7.5', '2.8.0-rc.0'],
      ['prerelease', '2.8.0-rc.0', '2.8.0-rc.1'],
      ['release', '2.8.0-rc.1', '2.8.0'],
    ],
  },
  {
    label: 'starting a new release line from a prerelease',
    cases: [
      ['preminor', '3.3.0-rc.0', '3.4.0-rc.0'],
      ['premajor', '3.3.0-rc.0', '4.0.0-rc.0'],
    ],
  },
  {
    label: 'premajor lifecycle',
    cases: [
      ['premajor', '2.7.5', '3.0.0-rc.0'],
      ['prerelease', '3.0.0-rc.0', '3.0.0-rc.1'],
      ['release', '3.0.0-rc.1', '3.0.0'],
    ],
  },
];

const DISALLOWED_TRANSITIONS: Array<[string, string]> = [
  ['patch', 'v3.0.0-rc.0'],
  ['prepatch', 'v3.0.0-rc.0'],
  ['minor', 'v3.0.0-rc.0'],
  ['prerelease', 'v3.0.0'],
  ['release', 'v3.0.0'],
];

describe(getNewVersion.name, () => {
  it.each(INVALID_INPUTS)('throws ReleaseInputError for version=%j type=%j', (version, type) => {
    expect(() => getNewVersion(version, type)).toThrow(ReleaseInputError);
  });

  it('strips v-prefixes and build metadata when promoting to stable', () => {
    expect(getNewVersion('v2.7.5-rc.2+build', 'release')).toBe('2.7.5');
  });

  describe('valid transitions', () => {
    for (const { label, cases } of VALID_TRANSITION_GROUPS) {
      describe(label, () => {
        it.each(cases)('advances %s from %s to %s', (type, currentVersion, expectedVersion) => {
          expect(getNewVersion(currentVersion, type)).toBe(expectedVersion);
        });
      });
    }
  });

  describe('disallowed transitions', () => {
    it.each(DISALLOWED_TRANSITIONS)('rejects %s on %s with ReleaseError', (type, version) => {
      expect(() => getNewVersion(version, type)).toThrow(ReleaseError);
    });
  });
});
