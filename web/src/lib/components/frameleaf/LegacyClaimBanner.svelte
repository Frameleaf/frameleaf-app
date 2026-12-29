<script lang="ts">
  /**
   * FL-851 (prototype `Household.jsx`, legacy contact "banner"): while your legacy contact's request for your
   * library waits, every page says so, with the way to cancel it. Closing it lasts for this browser session;
   * it comes back until the request is decided.
   */
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import { formatDate } from '$lib/frameleaf/date-format';
  import { legacyContact, loadLegacyContact } from '$lib/frameleaf/legacy-contact.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { getServerErrorMessage, handleError } from '$lib/utils/handle-error';
  import { refuseLegacyClaim } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import { mdiClose, mdiShieldAlertOutline } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  const dismissedKey = (claimId: string) => `frameleaf-legacy-banner-${claimId}`;

  let closed = $state<string>();
  let cancelling = $state(false);

  const mine = $derived(legacyContact.mine);
  const claim = $derived(mine?.claim?.outcome === 'waiting' ? mine.claim : undefined);
  const shown = $derived(!!claim && !!mine?.contact && closed !== claim.id);

  onMount(() => {
    if (authManager.authenticated) {
      // the banner is extra: a page still works when this can't be read
      void loadLegacyContact().catch(() => {});
    }
  });

  $effect(() => {
    if (claim && sessionStorage.getItem(dismissedKey(claim.id))) {
      closed = claim.id;
    }
  });

  const close = () => {
    if (claim) {
      sessionStorage.setItem(dismissedKey(claim.id), '1');
      closed = claim.id;
    }
  };

  const cancel = async () => {
    if (!claim || !mine?.contact || cancelling) {
      return;
    }
    cancelling = true;
    try {
      const decided = await refuseLegacyClaim({ id: claim.id });
      const name = mine.contact.name;
      legacyContact.mine = { ...mine, claim: decided };
      toastManager.primary($t('frameleaf_legacy_cancelled', { values: { name } }));
    } catch (error) {
      handleError(error, getServerErrorMessage(error) ?? $t('frameleaf_legacy_cancel_failed'));
      void loadLegacyContact().catch(() => {});
    } finally {
      cancelling = false;
    }
  };
</script>

{#if shown && claim && mine?.contact}
  <div class="banner" role="alert">
    <span class="icon" aria-hidden="true"><Icon icon={mdiShieldAlertOutline} size="24" /></span>
    <div class="copy">
      <strong>{$t('frameleaf_legacy_banner_title', { values: { name: mine.contact.name } })}</strong>
      <p>
        {$t('frameleaf_legacy_banner_body', {
          values: {
            name: mine.contact.name,
            date: formatDate(new Date(claim.releaseAt), { day: 'numeric', month: 'short' }, $locale),
          },
        })}
      </p>
    </div>
    <div class="actions">
      <Button onclick={() => void goto('/user-settings?isOpen=legacy-contact')}>
        {$t('frameleaf_legacy_banner_more')}
      </Button>
      <Button variant="primary" disabled={cancelling} onclick={() => void cancel()}>
        {$t('frameleaf_legacy_banner_cancel')}
      </Button>
      <button type="button" class="close" aria-label={$t('close')} title={$t('close')} onclick={close}>
        <Icon icon={mdiClose} size="18" aria-hidden />
      </button>
    </div>
  </div>
{/if}

<style>
  /* Over the page, under the top bar: the shell's own height is fixed, so the banner floats instead of pushing it. */
  .banner {
    position: fixed;
    top: calc(var(--fl-topbar-height) + var(--fl-space-3));
    left: 50%;
    z-index: 40;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-4);
    width: min(64rem, calc(100vw - 2 * var(--fl-space-4)));
    padding: var(--fl-space-4) var(--fl-space-5);
    transform: translateX(-50%);
    background: color-mix(in srgb, var(--fl-warning) 12%, var(--fl-panel));
    border: 1px solid color-mix(in srgb, var(--fl-warning) 55%, var(--fl-border));
    border-radius: var(--fl-radius-card);
    box-shadow: var(--fl-shadow-2);
  }
  .icon {
    display: inline-flex;
    color: var(--fl-warning);
  }
  .copy {
    flex: 1 1 18rem;
    min-width: 0;
  }
  .copy strong {
    display: block;
    font-weight: 600;
  }
  .copy p {
    margin: var(--fl-space-1) 0 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--fl-space-2);
  }
  .close {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: var(--fl-control-height);
    height: var(--fl-control-height);
    color: var(--fl-muted);
    background: none;
    border: 0;
    border-radius: var(--fl-radius-control);
    cursor: pointer;
  }
  .close:hover {
    color: var(--fl-text);
    background: var(--fl-raised);
  }
  .close:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
</style>
