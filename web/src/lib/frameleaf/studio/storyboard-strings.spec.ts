import { IntlMessageFormat } from 'intl-messageformat';
import { describe, expect, it } from 'vitest';
import en from '../../../../../i18n/en.json';
import { fillStoryboardString, STORYBOARD_STRINGS, storyboardStrings } from './storyboard-strings';

const messages = en as unknown as Record<string, string>;
const translate = (key: string, options?: { values?: Record<string, string> }) =>
  String(new IntlMessageFormat(messages[key], 'en').format(options?.values ?? {}));

describe('the words of the storyboard (FL-2495)', () => {
  it('has a message for every word, asking only for the values the storyboard fills in', () => {
    for (const entry of Object.values(STORYBOARD_STRINGS)) {
      expect(messages[entry.host], entry.host).toBeTruthy();
      const used = [...messages[entry.host].matchAll(/\{(\w+)/g)].map((match) => match[1]);
      expect(new Set(used), entry.host).toEqual(new Set('values' in entry ? entry.values : []));
    }
  });

  it('leaves each value for the storyboard to fill in', () => {
    const strings = storyboardStrings(translate as Parameters<typeof storyboardStrings>[0]);
    expect(Object.keys(strings)).toEqual(Object.keys(STORYBOARD_STRINGS));
    for (const [name, entry] of Object.entries(STORYBOARD_STRINGS)) {
      const values = 'values' in entry ? [...entry.values] : [];
      for (const value of values) {
        expect(strings[name as keyof typeof strings]).toContain(`{{${value}}}`);
      }
      const filled = fillStoryboardString(
        strings[name as keyof typeof strings],
        Object.fromEntries(values.map((value) => [value, '3'])),
      );
      expect(filled).not.toContain('{{');
    }
  });
});
