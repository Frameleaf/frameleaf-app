<script lang="ts">
  import FrameleafErrorPage from '$lib/components/frameleaf/FrameleafErrorPage.svelte';
  import { ERROR_COPY, errorKind, errorStatus, type ErrorKind, type ErrorPageAction } from '$lib/frameleaf/error-page';
  import { Route } from '$lib/route';
  import { mdiAlertCircleOutline, mdiImageOffOutline, mdiLockOutline } from '@mdi/js';
  import { t } from 'svelte-i18n';

  interface ErrorLayoutProps {
    error?: unknown;
    status?: number;
  }

  const ICON_BY_KIND: Record<ErrorKind, string> = {
    'not-found': mdiImageOffOutline,
    forbidden: mdiLockOutline,
    server: mdiAlertCircleOutline,
  };

  let { error = undefined, status = undefined }: ErrorLayoutProps = $props();

  const statusCode = $derived(errorStatus(status, error));
  const category = $derived(errorKind(statusCode));
  const copy = $derived(ERROR_COPY[category]);
  const statusIcon = $derived(ICON_BY_KIND[category]);

  const actions = $derived.by((): ErrorPageAction[] => {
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

<FrameleafErrorPage
  standalone
  title={$t(copy.title)}
  message={$t(copy.body)}
  code={statusCode}
  icon={statusIcon}
  {actions}
/>
