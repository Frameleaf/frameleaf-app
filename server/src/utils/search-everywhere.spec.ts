import { matchedName, namesMatch, searchWords, textExcerpt } from 'src/utils/search-everywhere.js';

describe('names', () => {
  it('matches words from their start, whatever the case, accents and order', () => {
    expect(namesMatch(searchWords('montr'), 'Montréal')).toBe(true);
    expect(namesMatch(searchWords('canada BANFF'), 'Banff', 'Alberta', 'Canada')).toBe(true);
    expect(namesMatch(searchWords('art'), 'Stuttgart')).toBe(false);
    expect(namesMatch(searchWords('banff london'), 'Banff')).toBe(false);
    expect(namesMatch([], 'Banff')).toBe(false);
  });

  it('matches inside names written without spaces', () => {
    expect(namesMatch(searchWords('京都'), '東京都')).toBe(true);
  });

  it('gives the first name that has one of the words', () => {
    expect(matchedName(searchWords('alberta'), [null, 'Banff', 'Alberta'])).toBe('Alberta');
  });
});

describe(textExcerpt.name, () => {
  const long = `${'before '.repeat(20)}the Harbour cafe${' after'.repeat(20)}`;

  it('shows the words around the match', () => {
    expect(textExcerpt('Harbour cafe', ['harbour'])).toBe('Harbour cafe');
    const excerpt = textExcerpt(long, ['harbour']);
    expect(excerpt).toContain('the Harbour cafe');
    expect(excerpt.startsWith('…')).toBe(true);
    expect(excerpt.endsWith('…')).toBe(true);
  });

  it('finds a misread word', () => {
    expect(textExcerpt(long.replace('Harbour', 'Harb0ur'), ['harbour'])).toContain('Harb0ur');
  });

  it('stays short for text without spaces', () => {
    const text = `${'無'.repeat(400)}京都${'無'.repeat(400)}`;
    const excerpt = textExcerpt(text, ['京都']);
    expect(excerpt).toContain('京都');
    expect(excerpt.length).toBeLessThanOrEqual(161);
  });
});
