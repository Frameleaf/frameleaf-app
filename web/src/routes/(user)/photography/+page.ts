import { look } from '$lib/frameleaf/look.svelte';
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
    shoot: url.searchParams.get('shoot') ?? undefined,
    // FL-2116: `inquiries` opens Inquiries (the link in an inquiry notification and email). Those sent before it
    // had a page of its own say `website`.
    // FL-1037: `payments` is where Stripe sends the studio back after connecting its account.
    // FL-1606: `booking-types` opens Bookings (the link in a booking notification and email).
    section: (['galleries', 'inquiries', 'payments', 'booking-types'] as const).find(
      (section) => section === url.searchParams.get('section')?.replace(/^website$/, 'inquiries'),
    ),
    meta: { title: $t('frameleaf_photography') },
  };
}) satisfies PageLoad;
