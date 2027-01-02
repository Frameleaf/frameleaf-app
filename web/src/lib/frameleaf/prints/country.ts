import type { MessageFormatter } from 'svelte-i18n';
import type { PrintSize } from '$lib/frameleaf/prints/api';
import { sizeInches } from '$lib/frameleaf/prints/order';

const COUNTRY_STORAGE_KEY = 'frameleaf-prints-country';

const SUPPORTED_COUNTRIES = new Set([
  'US',
  'CA',
  'GB',
  'IE',
  'DE',
  'FR',
  'ES',
  'IT',
  'PT',
  'NL',
  'BE',
  'AT',
  'CH',
  'PL',
  'SE',
  'DK',
  'NO',
  'FI',
  'AU',
  'NZ',
]);

const LANGUAGE_FALLBACK_COUNTRY: Record<string, string> = {
  de: 'DE',
  fr: 'FR',
  es: 'ES',
  it: 'IT',
  pt: 'PT',
  nl: 'NL',
  pl: 'PL',
  sv: 'SE',
  da: 'DK',
  nb: 'NO',
  nn: 'NO',
  no: 'NO',
  fi: 'FI',
};

/**
 * Privacy-first country resolution: saved preference in localStorage -> browser locale region -> US fallback.
 * Never performs IP geolocation.
 */
export function resolveInitialPrintCountry(supportedCodes?: readonly string[]): string {
  const allowed = supportedCodes?.length ? new Set(supportedCodes.map((c) => c.toUpperCase())) : SUPPORTED_COUNTRIES;

  try {
    const saved = globalThis.localStorage?.getItem(COUNTRY_STORAGE_KEY)?.trim().toUpperCase();
    if (saved && allowed.has(saved)) {
      return saved;
    }
  } catch {
    // Ignore storage unavailability in SSR or privacy-restricted contexts.
  }

  const languages =
    typeof navigator !== 'undefined'
      ? [...(navigator.languages ?? []), navigator.language].filter((l): l is string => Boolean(l))
      : [];

  for (const tag of languages) {
    const parts = tag.replaceAll('_', '-').split('-');
    const region = parts.length >= 2 ? parts.at(-1)?.toUpperCase() : undefined;
    if (region && region.length === 2 && allowed.has(region)) {
      return region;
    }
    const base = parts[0]?.toLowerCase();
    const fallback = base ? LANGUAGE_FALLBACK_COUNTRY[base] : undefined;
    if (fallback && allowed.has(fallback)) {
      return fallback;
    }
  }

  return allowed.has('US') ? 'US' : ([...allowed][0] ?? 'US');
}

/** Whether a country was chosen in this browser before, so the store doesn't ask again. */
export function printCountryChosen(): boolean {
  try {
    return !!globalThis.localStorage?.getItem(COUNTRY_STORAGE_KEY);
  } catch {
    return false;
  }
}

export function savePrintCountry(countryCode: string): void {
  try {
    globalThis.localStorage?.setItem(COUNTRY_STORAGE_KEY, countryCode.toUpperCase());
  } catch {
    // Ignore storage unavailability.
  }
}

/**
 * Formats a print size label according to the selected country's unit system:
 * - `imperial` (US): inches primary (`4 × 6 in`), cm secondary
 * - `dual` (CA, GB): inches primary, cm secondary
 * - `metric` (EU, AU, NZ): cm primary (`10 × 15 cm`), inches secondary
 */
export function formatSizeForRegion(
  size: Pick<PrintSize, 'short' | 'long' | 'label'>,
  unitSystem: string | undefined,
  $t: MessageFormatter,
): { primary: string; secondary: string } {
  const inches = sizeInches(size, $t);
  if (unitSystem === 'imperial' || unitSystem === 'dual') {
    return { primary: inches, secondary: size.label };
  }
  return { primary: size.label, secondary: inches };
}
