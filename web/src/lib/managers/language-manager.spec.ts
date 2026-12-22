import { languageManager } from '$lib/managers/language-manager.svelte';

/** FL-139: the root element carries the chosen language and direction (WCAG 3.1.1 Language of Page). */
describe('languageManager.setLanguage', () => {
  it.each(['nb_NO', 'nb-NO'])('sets the document language for the Bokmål picker value %s', (code) => {
    languageManager.rtl = true;
    document.documentElement.dir = 'rtl';
    languageManager.setLanguage(code);
    expect(document.documentElement.lang).toBe('nb-NO');
    expect(document.documentElement.dir).toBe('ltr');
    expect(languageManager.rtl).toBe(false);
  });

  it('uses the available catalogue for a regional browser language', () => {
    languageManager.rtl = true;
    languageManager.setLanguage('fr-CA');
    expect(document.documentElement.lang).toBe('fr');
    expect(languageManager.rtl).toBe(false);
  });

  it('sets lang and dir on the page for a left-to-right language', () => {
    languageManager.setLanguage('pt_BR');
    expect(document.documentElement.lang).toBe('pt');
    expect(document.documentElement.dir).toBe('ltr');
    expect(document.body.getAttribute('dir')).toBe('ltr');
  });

  it.each(['ar', 'ur', 'fa'])('sets lang and dir="rtl" for the shipped right-to-left language %s', (code) => {
    languageManager.setLanguage('de');
    languageManager.setLanguage(code);
    expect(document.documentElement.lang).toBe(code);
    expect(document.documentElement.dir).toBe('rtl');
    expect(document.body.getAttribute('dir')).toBe('rtl');
    expect(languageManager.rtl).toBe(true);
  });

  it('keeps the page left to right for a right-to-left language that does not ship', () => {
    languageManager.setLanguage('de');
    languageManager.setLanguage('he');
    expect(document.documentElement.lang).toBe('de');
    expect(document.documentElement.dir).toBe('ltr');
    expect(document.body.getAttribute('dir')).toBe('ltr');
    expect(languageManager.rtl).toBe(false);
  });

  it('ignores an unknown non-RTL language code without changing the active document language', () => {
    languageManager.setLanguage('de');
    languageManager.setLanguage('xx');
    expect(document.documentElement.lang).toBe('de');
    expect(document.documentElement.dir).toBe('ltr');
    expect(languageManager.rtl).toBe(false);
  });

  it('keeps English for the keys-only development language', () => {
    languageManager.setLanguage('dev');
    expect(document.documentElement.lang).toBe('en');
  });
});
