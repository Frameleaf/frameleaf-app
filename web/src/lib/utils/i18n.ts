import { addMessages, locale, t, waitLocale } from 'svelte-i18n';
import { get, type Unsubscriber } from 'svelte/store';
import { areaRoutes, loaders, merged } from 'virtual:frameleaf-messages';
import type { Lang } from '$lib/constants';

/**
 * The 31 languages shipped with Frameleaf, each listed in its native name for language pickers
 * (setup, the account tool, and Settings › Preferences).
 */
export const SHIPPED_LANGUAGES: readonly { code: string; name: string }[] = [
  { code: 'en', name: 'English' },
  { code: 'fr', name: 'Français' },
  { code: 'es', name: 'Español' },
  { code: 'de', name: 'Deutsch' },
  { code: 'it', name: 'Italiano' },
  { code: 'pt', name: 'Português' },
  { code: 'nl', name: 'Nederlands' },
  { code: 'pl', name: 'Polski' },
  { code: 'sv', name: 'Svenska' },
  { code: 'da', name: 'Dansk' },
  { code: 'nb_NO', name: 'Norsk bokmål' },
  { code: 'zh_Hans', name: '简体中文' },
  { code: 'hi', name: 'हिन्दी' },
  { code: 'ar', name: 'العربية' },
  { code: 'bn', name: 'বাংলা' },
  { code: 'ru', name: 'Русский' },
  { code: 'id', name: 'Bahasa Indonesia' },
  { code: 'ur', name: 'اردو' },
  { code: 'ja', name: '日本語' },
  { code: 'mr', name: 'मराठी' },
  { code: 'vi', name: 'Tiếng Việt' },
  { code: 'te', name: 'తెలుగు' },
  { code: 'tr', name: 'Türkçe' },
  { code: 'sw', name: 'Kiswahili' },
  { code: 'fil', name: 'Filipino' },
  { code: 'ta', name: 'தமிழ்' },
  { code: 'zh_Hant', name: '繁體中文' },
  { code: 'fa', name: 'فارسی' },
  { code: 'ko', name: '한국어' },
  { code: 'ms', name: 'Bahasa Melayu' },
  { code: 'th', name: 'ไทย' },
];

const aliases: Record<string, string> = {
  'zh-CN': 'zh-Hans',
  'zh-SG': 'zh-Hans',
  'zh-HK': 'zh-Hant',
  'zh-MO': 'zh-Hant',
  'zh-TW': 'zh-Hant',
  tl: 'fil',
  'tl-PH': 'fil',
};

const rtlCodes = new Set(['ar', 'fa', 'ur']);

export const convertBCP47 = (code: string) => code.replaceAll('_', '-');

const fileCodes = Object.keys(loaders);
const fileCodeByLocale = new Map(fileCodes.map((code) => [convertBCP47(code), code]));
const mergedSet = new Set(merged);
const shippedNames = new Map(SHIPPED_LANGUAGES.map((entry) => [entry.code, entry.name]));

export const langCodes = fileCodes.map((code) => convertBCP47(code));

const availableLocales = new Set(langCodes);

/**
 * Resolves an explicit locale alias (such as `zh-TW` -> `zh-Hant` or `tl-PH` -> `fil`), checking
 * successively shorter subtags while preserving ordinary regional tags such as `fr-CA`.
 */
export const resolveLocaleAlias = (tag: string): string => {
  const normalized = convertBCP47(tag);
  let candidate = normalized;
  for (;;) {
    if (Object.hasOwn(aliases, candidate)) {
      return aliases[candidate];
    }
    const separator = candidate.lastIndexOf('-');
    if (separator === -1) {
      return normalized;
    }
    candidate = candidate.slice(0, separator);
  }
};

const matchLocaleTag = (tag: string, available: ReadonlySet<string>): string | undefined => {
  let candidate = convertBCP47(tag);
  for (;;) {
    const resolved = aliases[candidate] ?? candidate;
    if (available.has(resolved)) {
      return resolved;
    }
    const separator = candidate.lastIndexOf('-');
    if (separator === -1) {
      return;
    }
    candidate = candidate.slice(0, separator);
  }
};

export const getFormatter = async () => {
  let unsubscribe: Unsubscriber | undefined;
  await new Promise((resolve) => {
    unsubscribe = locale.subscribe((value) => value && resolve(value));
  });
  unsubscribe?.();

  await waitLocale();
  return get(t);
};

export const getClosestAvailableLocale = (
  locales: readonly string[],
  allLocales: readonly string[],
): string | undefined => {
  const available = new Set(allLocales.map((entry) => convertBCP47(entry)));
  for (const candidate of locales) {
    if (matchLocaleTag(candidate, available) !== undefined) {
      return candidate;
    }
  }
};

export const getPreferredLocale = () => getClosestAvailableLocale(navigator.languages, langCodes);

const capitalize = (text: string) =>
  text
    .split(' ')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');

const getDisplayName = (code: string) => {
  const shipped = shippedNames.get(code);
  if (shipped) {
    return shipped;
  }
  const bcp47 = convertBCP47(code);
  return capitalize(new Intl.DisplayNames([bcp47], { type: 'language' }).of(bcp47) ?? bcp47);
};

export const langs: Lang[] = [
  ...fileCodes
    .map((code) => ({
      name: getDisplayName(code),
      code,
      rtl: rtlCodes.has(code),
    }))
    .sort((a, b) => a.code.localeCompare(b.code)),
  { name: 'Development (keys only)', code: 'dev', rtl: false },
];

/**
 * Resolves a saved or browser language tag to the matching BCP 47 catalogue code:
 * an exact catalogue match first, then successively shorter BCP 47 prefixes
 * (for example, `fr-CA` selects `fr` and `pt_BR` selects `pt`). Undefined when none matches.
 */
export const languageCodeFor = (locale?: string): string | undefined => {
  if (!locale) {
    return;
  }
  return matchLocaleTag(locale, availableLocales);
};

/**
 * Returns the language picker choices: the shipped languages, plus any additional loaded
 * catalogue code referenced in `current` (excluding `dev`) without duplicates.
 */
export const languageChoices = (...current: (string | undefined)[]) => {
  const choices = SHIPPED_LANGUAGES.map((entry) => ({ code: entry.code, name: entry.name }));
  const seen = new Set(choices.map((entry) => entry.code));
  for (const candidate of current) {
    const matched = languageCodeFor(candidate);
    const known = matched ? langs.find((entry) => convertBCP47(entry.code) === matched) : undefined;
    if (known && known.code !== 'dev' && !seen.has(known.code)) {
      seen.add(known.code);
      choices.push({ code: known.code, name: known.name });
    }
  }
  return choices;
};

/**
 * Messages arrive in route-area bundles (`web/scripts/message-areas.mjs`): `core` at startup,
 * and an area bundle when one of its routes is first opened, each fetched once per language.
 */
const wanted = new Set(['core']);
const fetched = new Map<string, Promise<void>>();

const fetchBundle = (code: string, bundle: string) => {
  const loader = loaders[code]?.[bundle];
  if (!loader) {
    return Promise.resolve();
  }
  const key = `${code}/${bundle}`;
  let pending = fetched.get(key);
  if (!pending) {
    pending = loader().then(({ default: messages }) => addMessages(convertBCP47(code), messages));
    // Clear failed fetches so the next request retries cleanly.
    pending.catch(() => fetched.delete(key));
    fetched.set(key, pending);
  }
  return pending;
};

/**
 * The message files a language reads: its own, plus English when its bundles do not already
 * inline English fallbacks. The keys-only development language reads none.
 */
const sourcesFor = (language: string) => {
  if (language === 'dev') {
    return [];
  }
  const available = languageCodeFor(language);
  const code = available ? fileCodeByLocale.get(available) : undefined;
  if (!code) {
    return ['en'];
  }
  return code === 'en' || mergedSet.has(code) ? [code] : [code, 'en'];
};

/** Fetches a bundle for a language (active locale by default) and retains it across language switches. */
export const loadMessages = async (bundle: string, language = get(locale) ?? 'en') => {
  wanted.add(bundle);
  await Promise.all(sourcesFor(language).map((code) => fetchBundle(code, bundle)));
};

/** The route area a SvelteKit route id belongs to, if it has messages beyond `core`. */
export const areaForRoute = (routeId: string | null) =>
  routeId
    ? Object.keys(areaRoutes).find((area) =>
        areaRoutes[area].some((folder) => routeId === `/${folder}` || routeId.startsWith(`/${folder}/`)),
      )
    : undefined;

/** Fetches a route's area bundle before rendering, if it needs messages beyond `core`. */
export const loadRouteMessages = async (routeId: string | null) => {
  const area = areaForRoute(routeId);
  if (area) {
    await loadMessages(area);
  }
};

/** Switches the active language after every bundle already in use is loaded for the new language. */
export const setLanguage = async (language: string) => {
  await Promise.all([...wanted].map((bundle) => loadMessages(bundle, language)));
  await locale.set(resolveLocaleAlias(language));
};

// Recovery passes for keys missing from the currently loaded bundles: first `rest`, then every area.
const RECOVERY = [['rest'], Object.keys(areaRoutes)];
let recovered = 0;
let recovering = false;

/**
 * Invoked by svelte-i18n when a key is not in the loaded bundles. Fetches the remaining bundles
 * in the background so UI text self-repairs; a failed pass is retried on the next miss.
 */
export const handleMissingMessage = ({ id }: { id: string }) => {
  if (recovering || recovered >= RECOVERY.length) {
    return;
  }
  recovering = true;
  if (import.meta.env.DEV) {
    console.warn(`[i18n] "${id}" is not in the messages loaded for this page; fetching more.`);
  }
  void Promise.all(RECOVERY[recovered].map((bundle) => loadMessages(bundle)))
    .then(() => recovered++)
    .catch(() => {})
    .finally(() => (recovering = false));
};
