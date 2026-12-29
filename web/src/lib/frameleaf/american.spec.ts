import { LookDesign } from '@frameleaf/sdk';
import { addMessages, locale } from 'svelte-i18n';
import { get } from 'svelte/store';
import { t } from '$lib/frameleaf/american';
import { look } from '$lib/frameleaf/look.svelte';

/** Any key will do here: the messages below are this test's own. */
const say = (key: string, values?: Record<string, string>) => get(t)(key as never, { values });

describe('american spelling', () => {
  beforeAll(async () => {
    const words = {
      spelled: 'Favourites, Colour, watercolour and Cancelled',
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
    expect(say('spelled')).toBe('Favorites, Color, watercolor and Canceled');
    expect(say('named', { name: 'Trips' })).toBe('Added to Trips, your favorite');
  });

  it('never respells a name somebody gave', () => {
    expect(say('named', { name: 'Favourites 2024' })).toBe('Added to Favourites 2024, your favourite');
  });

  it('leaves the classic look and other languages alone', async () => {
    await locale.set('fr');
    expect(say('spelled')).toBe('Favourites, Colour, watercolour and Cancelled');
    await locale.set('en');
    await look.set({ design: LookDesign.Classic });
    expect(say('spelled')).toBe('Favourites, Colour, watercolour and Cancelled');
  });
});
