<script lang="ts">
  import { goto } from '$app/navigation';
  import { look } from '$lib/frameleaf/look.svelte';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import Spinner from '$lib/components/frameleaf/Spinner.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import { redeemLicenseLinkCode } from '@frameleaf/sdk';
  import { toastManager } from '@frameleaf/ui';
  import { onMount } from 'svelte';
  import { t } from '$lib/frameleaf/american';
  import type { PageData as SupportPageData } from './$types';

  const { data }: { data: SupportPageData } = $props();

  function resolveSettingsTarget(): string {
    return authManager.user.isAdmin
      ? // Frameleaf 2.0 puts the licence before the plan, and that page is where a key that failed is pasted.
        commandCenterUrl('cloud', look.isV2 ? 'cloud-license' : 'cloud-plan')
      : commandCenterUrl('preferences', 'user-purchase-settings');
  }

  onMount(async () => {
    const notice = data.linkNotice;
    if (notice) {
      const messageKey = notice === 'key-in-link' ? 'frameleaf_buy_key_in_link' : 'frameleaf_buy_link_code_invalid';
      toastManager.danger($t(messageKey));
    }

    const pendingCode = data.linkCode;
    if (pendingCode) {
      try {
        await redeemLicenseLinkCode({ licenseLinkCodeDto: { code: pendingCode } });
        toastManager.primary($t('frameleaf_buy_activated'));
      } catch (caughtError) {
        toastManager.danger(getServerErrorMessage(caughtError) ?? $t('frameleaf_buy_link_failed'));
      }
    }

    await goto(resolveSettingsTarget(), { replaceState: true });
  });
</script>

<svelte:head>
  <title>{data.meta.title}</title>
</svelte:head>

{#if look.isV2 && data.linkCode}
  <div class="frameleaf redeeming" role="status">
    <Spinner size="xl" decorative />
    <span>{$t('frameleaf_buy_link_activating')}</span>
  </div>
{/if}

<style>
  .redeeming {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--fl-space-3);
    min-height: 50vh;
    padding: var(--fl-space-4);
    color: var(--fl-muted);
  }
</style>
