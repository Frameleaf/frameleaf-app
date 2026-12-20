<script lang="ts">
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import AuthShell from '$lib/components/frameleaf/AuthShell.svelte';
  import Spinner from '$lib/components/frameleaf/Spinner.svelte';
  import { consumeLogoutPreference } from '$lib/frameleaf/auth-session-preference';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { t } from 'svelte-i18n';

  const runSignOut = async () => {
    consumeLogoutPreference();

    const requestedTarget = Route.continue(page.url.searchParams.get('continue'), '');
    const nextDestination = requestedTarget ? Route.setupContinue(requestedTarget, page.url.href) : undefined;
    const ended = await authManager.logout({ continue: nextDestination });

    if (ended) {
      return;
    }

    if (history.length > 1) {
      history.back();
    } else {
      await goto(Route.photos(), { replaceState: true });
    }
  };

  void runSignOut();
</script>

<AuthShell withHeader={false}>
  <div class="auth-signing-out" role="status">
    <Spinner size="xl" decorative />
    <span>{$t('frameleaf_auth_signing_out')}</span>
  </div>
</AuthShell>
