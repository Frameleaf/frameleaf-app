<script lang="ts">
  import { page } from '$app/state';
  import FrameleafErrorPage from '$lib/components/frameleaf/FrameleafErrorPage.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
  import { ERROR_COPY, errorKind, errorStatus, type ErrorKind, type ErrorPageAction } from '$lib/frameleaf/error-page';
  import { assetViewerManager } from '$lib/managers/asset-viewer-manager.svelte';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { Route } from '$lib/route';
  import { mdiAlertCircleOutline, mdiImageOffOutline, mdiLockOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';
  import ErrorLayout from './ErrorLayout.svelte';

  const ERROR_ICONS: Record<ErrorKind, string> = {
    'not-found': mdiImageOffOutline,
    forbidden: mdiLockOutline,
    server: mdiAlertCircleOutline,
  };

  const statusCode = $derived(errorStatus(page.status, page.error));
  const category = $derived(errorKind(statusCode));
  const copy = $derived(ERROR_COPY[category]);
  const statusIcon = $derived(ERROR_ICONS[category]);

  const activeRouteId = $derived(page.route.id);
  const renderInAppShell = $derived(
    authManager.authenticated &&
      statusCode !== 401 &&
      (activeRouteId === null || activeRouteId.startsWith('/(user)') || activeRouteId.startsWith('/admin')),
  );

  // Dismiss any active media viewer overlay when rendering an in-app error view.
  $effect(() => {
    if (renderInAppShell && assetViewerManager.isViewing) {
      assetViewerManager.showAssetViewer(false);
    }
  });

  const recoveryActions = $derived.by((): ErrorPageAction[] => {
    const items: ErrorPageAction[] = [{ label: $t('frameleaf_error_go_photos'), href: Route.photos(), primary: true }];
    if (category === 'server') {
      items.push({ label: $t('frameleaf_error_retry'), onclick: () => location.reload() });
    }
    if (typeof history !== 'undefined' && history.length > 1) {
      items.push({ label: $t('frameleaf_error_go_back'), onclick: () => history.back() });
    }
    return items;
  });
</script>

{#if renderInAppShell}
  <UserPageLayout>
    <FrameleafErrorPage
      title={$t(copy.title)}
      message={$t(copy.body)}
      code={statusCode}
      icon={statusIcon}
      actions={recoveryActions}
    />
  </UserPageLayout>
{:else}
  <ErrorLayout error={page.error} status={page.status} />
{/if}
