import { locale, t } from 'svelte-i18n';
import { derived } from 'svelte/store';
import { look } from '$lib/frameleaf/look.svelte';
import { menuCase } from '$lib/frameleaf/menu-name';

const isSentence = (text: string) => /[?.:!]/.test(text) || text.split(' ').length > (text.includes(',') ? 5 : 7);

/**
 * A page, section or feature as 2.0 writes it (owner, 2026-12-27): a name takes capitals in English, and a sentence
 * used as a heading stays a sentence. The classic look and other languages keep their own words. Never for a name
 * somebody typed.
 */
export const headingName = derived(locale, ($locale) => (text: string) => {
  if (!look.isV2 || !$locale?.startsWith('en') || isSentence(text)) {
    return text;
  }
  return menuCase(text.replaceAll(' & ', ' and ')).replace(/\b(Sign|Signed)-in\b/, '$1-In');
});

/** What a closed group of options is called: in 2.0 Advanced is a view, so "Advanced: clock" is "Clock". */
export const foldName = derived(t, ($t) => (summary: string | undefined) => {
  const word = $t('frameleaf_kit_advanced');
  if (!look.isV2) {
    return summary ?? word;
  }
  if (!summary || summary === word) {
    return $t('frameleaf_settings2_more_options');
  }
  const rest = summary.startsWith(`${word}: `) ? summary.slice(word.length + 2) : summary;
  return rest.charAt(0).toLocaleUpperCase() + rest.slice(1);
});
