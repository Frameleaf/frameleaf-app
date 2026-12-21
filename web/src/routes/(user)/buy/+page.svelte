<script lang="ts">
  import { goto } from '$app/navigation';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import { redeemLicenseLinkCode } from '@frameleaf/sdk';
  import { toastManager } from '@frameleaf/ui';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';
  import type { PageData as SupportPageData } from './$types';

  const { data }: { data: SupportPageData } = $props();

  function resolveSettingsTarget(): string {
    return authManager.user.isAdmin
      ? commandCenterUrl('cloud', 'cloud-plan')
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
