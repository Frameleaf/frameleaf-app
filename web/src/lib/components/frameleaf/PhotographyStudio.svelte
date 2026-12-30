<script lang="ts">
  import PhotographyStudioBooking from '$lib/components/frameleaf/PhotographyStudioBooking.svelte';
  import StudioSite from '$lib/components/frameleaf/StudioSite.svelte';
  import { photographyPublicBookingTypes, type PhotographyPublicBookingTypeListDto } from '@frameleaf/sdk';
  import { PhotographyError } from '$lib/frameleaf/photography/errors';
  import { publicStudio, sendInquiry, type PublicSite } from '$lib/frameleaf/photography/workflow-api';
  import { onDestroy, onMount } from 'svelte';
  import { t } from 'svelte-i18n';
  import '$lib/frameleaf/photography/gallery.css';

  /** FL-702: the studio website a visitor opens at /studio/<address>. */
  let { site: address }: { site: string } = $props();
  let site = $state<PublicSite | null>(null);
  let error = $state('');
  /** No studio lives at this address: asking again cannot help, so no Try again is offered. */
  let missing = $state(false);
  /** FL-1053: the studio's bookable sessions; the header offers booking only when there are some. */
  let bookingTypes = $state<PhotographyPublicBookingTypeListDto['types']>([]);
  // Back from Stripe's deposit page (`?booking=sent`): the form opens on its confirmation.
  // The confirmation shows once; a later "Book a session" opens a fresh form.
  let returned = $state(new URLSearchParams(location.search).get('booking') === 'sent');
  // svelte-ignore state_referenced_locally
  let booking = $state(returned);
  let chosen = $state('');
  let disposed = false;

  async function reload() {
    error = '';
    missing = false;
    try {
      const result = await publicStudio(address);
      if (!disposed) {
        site = result;
      }
    } catch (error_) {
      if (!disposed) {
        site = null;
        missing = error_ instanceof PhotographyError && error_.status === 404;
        error = $t(missing ? 'frameleaf_photography_public_not_found' : 'frameleaf_photography_public_unavailable');
      }
    }
  }
  async function loadBookingTypes() {
    try {
      const answer = await photographyPublicBookingTypes({ site: address });
      if (!disposed) {
        bookingTypes = answer?.types ?? [];
      }
    } catch {
      // No booking types or an older server: the website simply offers no booking.
    }
  }
  onMount(() => {
    void reload();
    void loadBookingTypes();
  });
  onDestroy(() => {
    disposed = true;
  });
</script>

<svelte:head><title>{site?.brand.name ?? 'Frameleaf'}</title></svelte:head>

{#if site}
  <StudioSite
    {site}
    onInquiry={(inquiry) => sendInquiry(address, inquiry)}
    bookings={bookingTypes}
    onBook={bookingTypes.length > 0
      ? (typeId) => {
          returned = false;
          chosen = typeId ?? '';
          booking = true;
        }
      : undefined}
  />
  {#if booking}<PhotographyStudioBooking
      bind:open={booking}
      site={address}
      look={site}
      types={bookingTypes}
      sent={returned}
      {chosen}
    />{/if}
{:else}<div class="pc pc-gate">
    <main class="pc-access">
      <h1>{error || $t('frameleaf_photography_public_opening')}</h1>
      {#if error && !missing}<button type="button" onclick={reload}>{$t('frameleaf_error_retry')}</button>{/if}
    </main>
  </div>{/if}
