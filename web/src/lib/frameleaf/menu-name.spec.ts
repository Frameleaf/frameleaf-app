import { addMessages, init, locale, type Translations } from 'svelte-i18n';
import { get } from 'svelte/store';
import { menuCase, menuName } from './menu-name';

describe('2.0 menu choices', () => {
  it('take capitals in English, and leave names and small words alone', async () => {
    addMessages('en', { featured: 'Select featured photo for {name}', count: 'Select unnamed ({count})' });
    addMessages('nl', { featured: 'Kies een foto voor {name}' });
    await init({ fallbackLocale: 'en', initialLocale: 'en' });
    expect(menuCase('Merge into…')).toBe('Merge Into…');
    expect(menuCase('What “set aside” means')).toBe('What “Set Aside” Means');
    expect(menuCase('Show on the map')).toBe('Show on the Map');
    expect(get(menuName)('featured' as Translations, { values: { name: 'anna van dijk' } })).toBe(
      'Select Featured Photo for anna van dijk',
    );
    expect(get(menuName)('count' as Translations, { values: { count: 4 } })).toBe('Select Unnamed (4)');
    await locale.set('nl');
    expect(get(menuName)('featured' as Translations, { values: { name: 'Anna' } })).toBe('Kies een foto voor Anna');
  });
});
