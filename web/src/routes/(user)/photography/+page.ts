import { look } from '$lib/frameleaf/look.svelte';
import { clientsPlace } from '$lib/frameleaf/photography/pages';
import { authenticate } from '$lib/utils/auth';
import { getFormatter } from '$lib/utils/i18n';
import type { PageLoad } from './$types';

export const load = (async ({ url }) => {
  await authenticate(url);
  // The 2.0 Clients is drawn at once, never the classic one first.
  if (look.isV2) {
    await Promise.all([look.loadShell(), import('$lib/frameleaf/look2-clients').catch(() => {})]);
  }
  const $t = await getFormatter();
  return {
    // FL-420: the RAW develop editor returns to the shoot it was opened from (Proof: its galleries).
    // FL-2116, FL-1606: notifications and emails open Inquiries and Bookings; FL-1037: Stripe returns to Payments.
    place: clientsPlace(url.searchParams),
    meta: { title: $t('frameleaf_photography') },
  };
}) satisfies PageLoad;
