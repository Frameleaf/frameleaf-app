const NON_ASCII_RE = /[\u{80}-\u{10FFFF}]/u;
const COMBINING_DIACRITICS_RE = /[\u{300}-\u{36F}]/gu;

export const removeAccents = (str: string): string => {
  if (typeof str === 'string' && !NON_ASCII_RE.test(str)) {
    return str;
  }
  return str.normalize('NFD').replaceAll(COMBINING_DIACRITICS_RE, '');
};

export const normalizeSearchString = (str: string): string => removeAccents(str.toLocaleLowerCase().trim());

let cachedSegmenter: Intl.Segmenter | undefined;
let cachedLocale: string | undefined;

const graphemeSegmenterFor = (language?: string): Intl.Segmenter => {
  if (!cachedSegmenter || cachedLocale !== language) {
    cachedSegmenter = new Intl.Segmenter(language, { granularity: 'grapheme' });
    cachedLocale = language;
  }
  return cachedSegmenter;
};

export const splitSearchMatch = (value: string, query: string, language?: string): [string, string, string] => {
  const needle = normalizeSearchString(query);
  if (!needle) {
    return [value, '', ''];
  }

  const normalizedHaystack = removeAccents(value.toLocaleLowerCase());
  const matchStart = normalizedHaystack.indexOf(needle);
  if (matchStart === -1) {
    return [value, '', ''];
  }

  const matchEnd = matchStart + needle.length;
  if (!NON_ASCII_RE.test(value)) {
    return [value.slice(0, matchStart), value.slice(matchStart, matchEnd), value.slice(matchEnd)];
  }

  // Map normalized match offsets back onto original grapheme cluster boundaries.
  let normalizedCursor = 0;
  let sliceStart = -1;
  for (const { segment, index } of graphemeSegmenterFor(language).segment(value)) {
    normalizedCursor += removeAccents(segment.toLocaleLowerCase()).length;
    if (sliceStart === -1 && normalizedCursor > matchStart) {
      sliceStart = index;
    }
    if (sliceStart !== -1 && normalizedCursor >= matchEnd) {
      const sliceEnd = index + segment.length;
      return [value.slice(0, sliceStart), value.slice(sliceStart, sliceEnd), value.slice(sliceEnd)];
    }
  }

  return [value, '', ''];
};
