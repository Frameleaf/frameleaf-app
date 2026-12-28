import { SearchMatchKind, SearchMatchStatus, type SearchMatchDto } from '@frameleaf/sdk';
import type { MessageFormatter } from 'svelte-i18n';
import { foundInChoices, matchReason, showsTrouble } from '$lib/frameleaf/search-everywhere';

const $t = ((key: string, options?: { values?: object }) =>
  options?.values ? `${key} ${Object.values(options.values).join(' ')}` : key) as unknown as MessageFormatter;
const why = (matches: SearchMatchDto[], foundIn: Parameters<typeof matchReason>[2] = 'all') =>
  matchReason($t, matches, foundIn);

describe('why a photo matched', () => {
  it('says nothing where looking at the photo says it', () => {
    expect(why([{ kind: SearchMatchKind.Shows }, { kind: SearchMatchKind.Text, text: 'Beach' }])).toBe('');
    expect(why([])).toBe('');
  });

  it('says the text, the words spoken and when, the place, or the folder', () => {
    expect(why([{ kind: SearchMatchKind.Text, text: 'Beach Hut' }])).toBe('frameleaf_search2_why_text Beach Hut');
    expect(why([{ kind: SearchMatchKind.Spoken, text: 'the beach', startMs: 65_000 }])).toBe('1:05 “the beach”');
    expect(why([{ kind: SearchMatchKind.Places, text: 'Long Beach' }])).toBe('Long Beach');
    expect(why([{ kind: SearchMatchKind.FileName, text: 'IMG_1.jpg', folder: 'Beach' }])).toBe(
      'frameleaf_search2_why_folder Beach',
    );
    expect(why([{ kind: SearchMatchKind.FileName, text: 'beach.jpg' }])).toBe('beach.jpg');
  });

  it('gives only the reason that was narrowed to', () => {
    const matches = [
      { kind: SearchMatchKind.Shows },
      { kind: SearchMatchKind.Text, text: 'Beach' },
      { kind: SearchMatchKind.Description, text: 'At the beach' },
    ];
    expect(why(matches, SearchMatchKind.Description)).toBe('“At the beach”');
    expect(why(matches, SearchMatchKind.Shows)).toBe('');
  });
});

it('offers the kinds that found something, and says when finding by what photos show does not work', () => {
  const kinds = [
    { kind: SearchMatchKind.Shows, status: SearchMatchStatus.Off, count: 0, capped: false },
    { kind: SearchMatchKind.Text, status: SearchMatchStatus.Ready, count: 2, capped: false },
    { kind: SearchMatchKind.Places, status: SearchMatchStatus.Ready, count: 0, capped: false },
  ];
  expect(foundInChoices(kinds, 'all').map(({ kind }) => kind)).toEqual([SearchMatchKind.Text]);
  expect(foundInChoices(kinds, SearchMatchKind.Places)).toHaveLength(2);
  expect(showsTrouble(kinds)).toBe('off');
  expect(showsTrouble([{ ...kinds[0], status: SearchMatchStatus.Unavailable }])).toBe('unavailable');
  expect(showsTrouble([{ ...kinds[0], status: SearchMatchStatus.Ready }])).toBeUndefined();
});
