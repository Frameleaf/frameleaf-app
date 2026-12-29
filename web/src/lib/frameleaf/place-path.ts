import { t, type Translations } from 'svelte-i18n';
import { derived } from 'svelte/store';
import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';

/** Where something is in Frameleaf 2.0, by the names its sidebar and pages have: "Settings › Storage and Trash". */
export const placePath = derived(
  [t, headingName],
  ([$t, $headingName]) =>
    (...names: Translations[]) =>
      names.map((name) => $headingName($t(name))).join(' › '),
);
