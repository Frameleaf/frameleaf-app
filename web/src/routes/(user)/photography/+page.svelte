<script lang="ts">
  import { afterNavigate, goto } from '$app/navigation';
  import ClientsIntro from '$lib/components/frameleaf/ClientsIntro.svelte';
  import PhotographyWorkspace from '$lib/components/frameleaf/PhotographyWorkspace.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { isClientsEnabled } from '$lib/frameleaf/navigation';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { handleError } from '$lib/utils/handle-error';
  import { updateMyPreferences } from '@frameleaf/sdk';
  import { toastManager } from '@frameleaf/ui';
  import { t } from 'svelte-i18n';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  /**
   * Clients is opt-in (owner, October 28): until the account starts using it, this page is the
   * introduction; once started it is the workspace, and Clients sits in the top bar. The choice is
   * the account's own `clients.enabled` preference, so it follows the account to every device.
   */
  const enabled = $derived(authManager.authenticated && isClientsEnabled(authManager.preferences));
  let saving = $state(false);
  /** Removing from the top bar keeps the workspace on screen until Library opens, never the introduction. */
  let leaving = $state(false);
  let ownMenu = $state(false);

  /**
   * A notification opened while Clients is already on screen (FL-2116): the workspace starts again at its page. In 2.0
   * each page has its address and the workspace follows it, so only the same address again starts it again.
   */
  let visit = $state(0);
  afterNavigate(({ from, to }) => {
    if (from && from.route.id === to?.route.id && (!look.isV2 || from.url.href === to.url.href)) {
      visit++;
    }
  });

  const setClients = async (on: boolean) => {
    if (saving) {
      return false;
    }
    saving = true;
    try {
      authManager.setPreferences(
        await updateMyPreferences({
          userPreferencesUpdateDto: { clients: { enabled: on }, topNav: { clients: on } },
        }),
      );
      return true;
    } catch (error) {
      handleError(error, $t('frameleaf_clients_update_failed'));
      return false;
    } finally {
      saving = false;
    }
  };

  const start = () => void setClients(true);

  /** "Stop using Clients": the page shows the introduction again; shoots and galleries are kept. */
  const removeFromTopBar = async () => {
    leaving = true;
    if (await setClients(false)) {
      await goto(Route.photos());
      toastManager.primary($t('frameleaf_clients_removed'));
    }
    leaving = false;
  };
</script>

<UserPageLayout rail={false} ownMenu={ownMenu && (enabled || leaving)} fill>
  {#if enabled || leaving}
    {#key visit}
      <PhotographyWorkspace
        initialShoot={data.place.shoot}
        initialSection={data.place.section}
        initialPart={data.place.part}
        onRemoveFromTopBar={removeFromTopBar}
        removing={saving}
        onOwnMenuChange={(hasOwnMenu) => (ownMenu = hasOwnMenu)}
      />
    {/key}
  {:else}
    <ClientsIntro onStart={start} starting={saving} />
  {/if}
</UserPageLayout>
