/** Thumbnail alt-text formatting tests. */
import * as sdk from '@frameleaf/sdk';
import * as testingLibrary from '@testing-library/svelte';
import { init as initI18n, locale as i18nLocale, register as registerLocale, waitLocale } from 'svelte-i18n';
import * as svelteStore from 'svelte/store';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import PhotoMemoryViewer from '$lib/components/frameleaf/MemoryPhotoViewer.svelte';
import type { TimelineAsset as GridTimelineAsset } from '$lib/managers/timeline-manager/types';
import { locale as formattingLocale } from '$lib/stores/preferences.store';
import { getAltText as altTextStore } from '$lib/utils/thumbnail-util';
import * as timelineUtil from '$lib/utils/timeline-util';
import { timelineAssetFactory as buildTimelineAsset } from '@test-data/factories/asset-factory';

type TimelineAsset = GridTimelineAsset;
const { AssetVisibility } = sdk;
const { fireEvent, render, screen } = testingLibrary;
const { get } = svelteStore;
const MemoryPhotoViewer = PhotoMemoryViewer;
const locale = formattingLocale;
const translationLocale = i18nLocale;
const { fromTimelinePlainDateTime } = timelineUtil;
const timelineAssetFactory = buildTimelineAsset;
const getAltText = altTextStore;
const peopleGroups = {
  single: ['person'],
  pair: ['person1', 'person2'],
  trio: ['person1', 'person2', 'person3'],
  quartet: ['person1', 'person2', 'person3', 'person4'],
} as const;

const buildDatedAsset = (options: {
  isVideo: boolean;
  city?: string;
  country?: string;
  people?: readonly string[];
}): TimelineAsset => {
  const payload = {
    id: 'test-id',
    ownerId: 'test-owner',
    ratio: 1,
    thumbhash: null,
    localDateTime: { year: 2024, month: 1, day: 1, hour: 12, minute: 0, second: 0, millisecond: 0 },
    visibility: AssetVisibility.Timeline,
    isFavorite: false,
    isTrashed: false,
    isVideo: options.isVideo,
    isImage: !options.isVideo,
    stack: null,
    duration: null,
    projectionType: null,
    livePhotoVideoId: null,
    city: options.city ?? null,
    country: options.country ?? null,
    people: options.people ? [...options.people] : [],
  };

  return timelineAssetFactory.build(payload);
};

const loadTestLocales = async () => {
  const fallbackLocale = 'en-US';

  await initI18n({ fallbackLocale });

  registerLocale(fallbackLocale, () => import('$i18n/en.json'));

  registerLocale('fr', () => import('$i18n/fr.json'));

  await Promise.all([waitLocale(fallbackLocale), waitLocale('fr')]);
};

const resetFormattingLocale = async () => {
  formattingLocale.set('en-US');

  await i18nLocale.set('en-US');
};

const restoreFormattingLocale = async () => {
  vi.restoreAllMocks();

  formattingLocale.set('default');

  await i18nLocale.set('en-US');
};

function thumbnailAltTextSuite() {
  beforeAll(loadTestLocales);

  beforeEach(resetFormattingLocale);

  afterEach(restoreFormattingLocale);
  const d = 'on January 1, 2024';
  const loc = 'in city, country';
  const g1 = peopleGroups.single;
  const g2 = peopleGroups.pair;
  const g3 = peopleGroups.trio;
  const g4 = peopleGroups.quartet;
  const altCases: ReadonlyArray<
    readonly [boolean, string | undefined, string | undefined, readonly string[] | undefined, string]
  > = [
    [false, undefined, 'country', undefined, `Image taken ${d}`],
    [true, 'city', undefined, undefined, `Video taken ${d}`],
    [false, 'city', 'country', [], `Image taken ${loc} ${d}`],
    [true, 'city', 'country', [], `Video taken ${loc} ${d}`],
    [false, undefined, undefined, g1, `Image taken with person ${d}`],
    [false, undefined, undefined, g2, `Image taken with person1 and person2 ${d}`],
    [false, undefined, undefined, g3, `Image taken with person1, person2, and person3 ${d}`],
    [false, undefined, undefined, g4, `Image taken with person1, person2, and 2 others ${d}`],
    [false, 'city', 'country', g1, `Image taken ${loc} with person ${d}`],
    [false, 'city', 'country', g2, `Image taken ${loc} with person1 and person2 ${d}`],
    [false, 'city', 'country', g3, `Image taken ${loc} with person1, person2, and person3 ${d}`],
    [false, 'city', 'country', g4, `Image taken ${loc} with person1, person2, and 2 others ${d}`],
    [true, undefined, undefined, g1, `Video taken with person ${d}`],
    [true, undefined, undefined, g2, `Video taken with person1 and person2 ${d}`],
    [true, undefined, undefined, g3, `Video taken with person1, person2, and person3 ${d}`],
    [true, undefined, undefined, g4, `Video taken with person1, person2, and 2 others ${d}`],
    [true, 'city', 'country', g1, `Video taken ${loc} with person ${d}`],
    [true, 'city', 'country', g2, `Video taken ${loc} with person1 and person2 ${d}`],
    [true, 'city', 'country', g3, `Video taken ${loc} with person1, person2, and person3 ${d}`],
    [true, 'city', 'country', g4, `Video taken ${loc} with person1, person2, and 2 others ${d}`],
  ];
  function verifiesAltTextCase(
    isVideo: boolean,
    city: string | undefined,
    country: string | undefined,
    people: readonly string[] | undefined,
    expected: string,
  ) {
    const candidate = buildDatedAsset({ isVideo, city, country, people });
    expect(get(altTextStore)(candidate)).toEqual(expected);
  }
  it.each(altCases)('formats alt text (video=%s, city=%s, country=%s) -> %s', verifiesAltTextCase);

  const asset = (overrides: Partial<TimelineAsset> = {}) =>
    timelineAssetFactory.build({
      localDateTime: { year: 2024, month: 1, day: 1, hour: 12, minute: 0, second: 0, millisecond: 0 },
      city: null,
      country: null,
      people: [],
      ...overrides,
    });

  const originalDate = (item: TimelineAsset) =>
    fromTimelinePlainDateTime(item.localDateTime).toJSDate().toLocaleString(get(locale), { dateStyle: 'long' });

  it('reads formatting locale on every call, independently of the translation store', () => {
    const alt = get(getAltText);
    const item = asset();
    for (const language of ['en-US', 'fr', 'ar-EG', 'ja-JP-u-ca-japanese', 'th-TH-u-ca-buddhist', 'default', 'en-US']) {
      locale.set(language);
      expect(alt(item)).toBe(`Image taken on ${originalDate(item)}`);
    }
  });

  it.each([
    { year: 2024, month: 2, day: 30 },
    { year: 2024, month: 13, day: 1 },
    { year: 2024, month: 1, day: 1, hour: 25 },
    { year: 0, month: 1, day: 1 },
    { year: -100, month: 1, day: 1 },
    { year: 2024, month: 3, day: 10, hour: 2, minute: 30, millisecond: 123 },
  ])('preserves Luxon conversion and invalid dates for %j', (localDateTime) => {
    const item = asset({ localDateTime: { hour: 0, minute: 0, second: 0, millisecond: 0, ...localDateTime } });
    expect(get(getAltText)(item)).toBe(`Image taken on ${originalDate(item)}`);
  });

  it('names the day the photo was taken there, as the day header does, west of UTC (LIB-01)', () => {
    const zone = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try {
      // a fresh locale so the label builds its formatter in this zone
      locale.set('en');
      const evening = asset({
        localDateTime: { year: 2026, month: 8, day: 22, hour: 18, minute: 44, second: 0, millisecond: 0 },
      });
      expect(get(getAltText)(evening)).toBe('Image taken on August 22, 2026');
    } finally {
      process.env.TZ = zone;
    }
  });

  it('preserves malformed locale errors and recovers after a valid locale is restored', () => {
    const alt = get(getAltText);
    const item = asset();
    expect(alt(item)).toBe('Image taken on January 1, 2024');
    locale.set('bad_locale');
    expect(() => originalDate(item)).toThrow(RangeError);
    expect(() => alt(item)).toThrow(RangeError);
    locale.set('fr');
    expect(alt(item)).toBe(`Image taken on ${originalDate(item)}`);
  });

  // FL-1805: the date helper keeps the formatters (one per locale and option set, for every screen).
  // The locales here are ones no other test uses, so each is built for the first time.
  it('builds one formatter per locale and never formats invalid dates through Intl', () => {
    const alt = get(getAltText);
    const constructor = vi.spyOn(Intl, 'DateTimeFormat');
    const built = () => constructor.mock.calls.filter(([, options]) => options?.dateStyle === 'long');
    const item = asset();
    locale.set('en-NZ');
    alt(item);
    alt(item);
    expect(built()).toHaveLength(1);
    locale.set('fr-CA');
    alt(item);
    alt(item);
    expect(built()).toHaveLength(2);
    expect(
      alt(asset({ localDateTime: { year: 2024, month: 2, day: 30, hour: 0, minute: 0, second: 0, millisecond: 0 } })),
    ).toBe('Image taken on Invalid Date');
    locale.set('en-ZA');
    alt(item);
    expect(built()).toHaveLength(3);
    locale.set('en-NZ');
    alt(item);
    expect(built()).toHaveLength(3);
  });

  it.each([
    { city: '', country: 'Canada' },
    { city: 'Edmonton', country: '' },
    { city: null, country: null },
  ])('keeps incomplete places absent: %j', (place) => {
    expect(get(getAltText)(asset(place))).toBe('Image taken on January 1, 2024');
  });

  it('keeps all people counts and translated video values for larger groups', async () => {
    expect(
      get(getAltText)(
        asset({ people: ['A', 'B', 'C', 'D', 'E', 'F'], isVideo: true, city: 'Paris', country: 'France' }),
      ),
    ).toBe('Video taken in Paris, France with A, B, and 4 others on January 1, 2024');
    await translationLocale.set('fr');
    expect(get(getAltText)(asset({ isVideo: true }))).toBe('Video prise le January 1, 2024');
  });

  it('supplies the compiled memory image caller with the real translated accessibility label', async () => {
    // jsdom reports an unfetched image as complete with no width, which the viewer reads as broken;
    // keep the preview pending so the load event below is what settles it.
    const complete = vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(false);
    const item = asset({ city: 'Edmonton', country: 'Canada', people: ['Alice'] });
    const { container } = render(MemoryPhotoViewer, { asset: item, onImageLoad: vi.fn() });
    complete.mockRestore();
    await fireEvent.load(container.querySelector('img')!);
    expect(screen.getByRole('img')).toHaveAttribute(
      'alt',
      'Image taken in Edmonton, Canada with Alice on January 1, 2024',
    );
  });
}
describe('thumbnail accessibility labels', thumbnailAltTextSuite);
