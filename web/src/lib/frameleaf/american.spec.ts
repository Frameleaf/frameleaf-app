import { LookDesign } from '@frameleaf/sdk';
import { addMessages, locale } from 'svelte-i18n';
import { get } from 'svelte/store';
import en from '$i18n/en.json';
import { appWord, t } from '$lib/frameleaf/american';
import { look } from '$lib/frameleaf/look.svelte';

/** Any key will do here: the messages below are this test's own. */
const say = (key: string, values?: Record<string, string>) => get(t)(key as never, { values });

describe('american spelling', () => {
  beforeAll(async () => {
    const words = {
      spelled: 'Favourites, Colour, watercolour, Grey and Cancelled',
      named: 'Added to {name}, your favourite',
    };
    addMessages('en', words);
    addMessages('fr', words);
    await locale.set('en');
  });
  beforeEach(() => look.set({ design: LookDesign.V2 }));
  afterEach(async () => {
    await locale.set('en');
    await look.set({ design: LookDesign.Classic });
  });
  afterAll(() => locale.set('dev'));

  it('spells the 2.0 words the American way', () => {
    expect(say('spelled')).toBe('Favorites, Color, watercolor, Gray and Canceled');
    expect(say('named', { name: 'Trips' })).toBe('Added to Trips, your favorite');
  });

  it('spells license and enroll one way, whichever way a message has them', () => {
    addMessages('en', { licence: 'Licence, licences, license, enrol, Enrolment, enrolled' });
    expect(say('licence')).toBe('License, licenses, license, enroll, Enrollment, enrolled');
  });

  it('spells the endings the American way, and leaves words that only look like them', () => {
    addMessages('en', {
      ends: 'Recognises, recognising, organised, organisation, colourise, stabilised, analysed, cancelling, labelled, neighbours, recognisably, centred, catalogue',
      stays: 'precise, noise, otherwise, raised, analyses, calling, billed, organism',
    });
    expect(say('ends')).toBe(
      'Recognizes, recognizing, organized, organization, colorize, stabilized, analyzed, canceling, labeled, neighbors, recognizably, centered, catalog',
    );
    expect(say('stays')).toBe('precise, noise, otherwise, raised, analyses, calling, billed, organism');
  });

  it('never respells a name somebody gave', () => {
    expect(say('named', { name: 'Favourites 2024' })).toBe('Added to Favourites 2024, your favourite');
  });

  it('spells the message’s own words that a value only chooses between (FL-2512)', () => {
    addMessages('en', { picked: '{name, select, grey {Grey} other {None}}' });
    expect(say('picked', { name: 'grey' })).toBe('Gray');
  });

  it('keeps what somebody agrees to or confirms word for word', () => {
    const agreed = 'I agree that my favourite colour is grey, or the order is cancelled';
    const keys = Object.keys(en).filter((key) => /(^|_)(consent|terms|legal|confirm)/.test(key));
    expect(keys).toContain('frameleaf_prints_consent_checkbox');
    addMessages('en', Object.fromEntries(keys.map((key) => [key, agreed])));
    for (const key of keys) {
      expect(say(key), key).toBe(agreed);
    }
  });

  it('spells the names the server gives a style, in 2.0 only', async () => {
    expect(get(appWord)('Watercolour')).toBe('Watercolor');
    await look.set({ design: LookDesign.Classic });
    expect(get(appWord)('Watercolour')).toBe('Watercolour');
  });

  it('leaves the classic look and other languages alone', async () => {
    await locale.set('fr');
    expect(say('spelled')).toBe('Favourites, Colour, watercolour, Grey and Cancelled');
    await locale.set('en');
    await look.set({ design: LookDesign.Classic });
    expect(say('spelled')).toBe('Favourites, Colour, watercolour, Grey and Cancelled');
  });
});
