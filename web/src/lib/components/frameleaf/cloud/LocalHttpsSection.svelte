<script lang="ts">
  /**
   * Settings → Frameleaf Cloud → Remote access → Local HTTPS (FL-2371): the secure address every
   * server has on its home network. It needs no linked account, licence or plan, so it is drawn
   * whatever the rest of the page says: the switch, whether it is working, the address for the
   * place this page was opened from, and when the certificate runs out.
   *
   * State comes from `admin/cloud/local-https`.
   */
  import Facts from '$lib/components/frameleaf/settings/kit/Facts.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import { formatDateTime } from '$lib/frameleaf/cloud-ml';
  import { LOCAL_HTTPS_GUIDE, localHttpsOrigin } from '$lib/frameleaf/local-https';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import { LocalHttpsState, getLocalHttps, updateLocalHttps, type LocalHttpsStatusResponseDto } from '@frameleaf/sdk';
  import { onMount } from 'svelte';
  import { locale, t } from 'svelte-i18n';

  /** Until the address works, the section asks again this often. */
  const REFRESH_MS = 5000;

  let local = $state<LocalHttpsStatusResponseDto | null>(null);
  let busy = $state(false);
  let failure = $state('');
  /** A refused change draws the switch again, so it shows the saved choice rather than the click. */
  let refused = $state(0);

  /**
   * Each request is numbered. A read is used only while nothing newer was asked for, so one already
   * on its way when the switch is saved cannot put the old state back; and a failure is cleared
   * only by a later success, never by an older read.
   */
  let generation = 0;
  let reading = false;

  /** The server's public settings carry the address to the sign-in page and iCloud: told when it changes. */
  const apply = (next: LocalHttpsStatusResponseDto) => {
    const before = local;
    local = next;
    if (before?.enabled !== next.enabled || before?.status !== next.status) {
      void serverConfigManager.loadServerConfig().catch(() => {});
    }
  };

  const load = async () => {
    if (reading) {
      return;
    }
    reading = true;
    const mine = ++generation;
    try {
      const next = await getLocalHttps();
      if (mine === generation) {
        apply(next);
        failure = '';
      }
    } catch (error) {
      if (mine === generation) {
        failure = getServerErrorMessage(error) ?? $t('frameleaf_cloud_action_failed');
      }
    } finally {
      reading = false;
    }
  };

  const change = async (enabled: boolean) => {
    busy = true;
    failure = '';
    const mine = ++generation;
    try {
      const next = await updateLocalHttps({ localHttpsUpdateDto: { enabled } });
      if (mine === generation) {
        apply(next);
      }
    } catch (error) {
      failure = getServerErrorMessage(error) ?? $t('frameleaf_cloud_action_failed');
      refused += 1;
    } finally {
      busy = false;
    }
  };

  onMount(() => {
    void load();
    const timer = setInterval(() => {
      // until it is known and, when on, working: a failed first read, Off just after turning on,
      // waiting in line, getting its certificate, an error that may clear
      const settled = local && (!local.enabled || !local.available || local.status === LocalHttpsState.Ready);
      if (!settled && !busy) {
        void load();
      }
    }, REFRESH_MS);
    return () => clearInterval(timer);
  });

  const statusLabel = $derived.by(() => {
    switch (local?.status) {
      case LocalHttpsState.Ready: {
        return $t('frameleaf_local_https_status_ready');
      }
      case LocalHttpsState.Waiting: {
        return $t('frameleaf_local_https_status_waiting');
      }
      case LocalHttpsState.Issuing: {
        return $t('frameleaf_local_https_status_issuing');
      }
      case LocalHttpsState.Error: {
        return $t('frameleaf_local_https_status_error');
      }
      case LocalHttpsState.Off: {
        return $t('frameleaf_remote_status_off');
      }
      default: {
        return $t('frameleaf_local_https_status_unknown');
      }
    }
  });

  /**
   * The secure address for where this page was opened from, when the server answers there; otherwise
   * for an address it does answer at (it refuses names for any other). Always `https:` and the
   * reported port, whatever this page itself was opened with.
   */
  const address = $derived.by(() => {
    if (!local?.suffix || local.status !== LocalHttpsState.Ready) {
      return '';
    }
    const names = { suffix: local.suffix, port: local.port };
    const here = typeof location === 'undefined' ? '' : location.hostname;
    // already at a secure name: a-b-c-d.<suffix>
    const named = here.endsWith(`.${local.suffix}`) ? here.slice(0, -local.suffix.length - 1).replaceAll('-', '.') : '';
    const mine = [named, here].find((candidate) => local?.addresses.includes(candidate));
    const home = mine ?? local.addresses[0];
    return (home && localHttpsOrigin(names, home)) || '';
  });

  const facts = $derived([
    { label: $t('frameleaf_backup_status'), value: statusLabel },
    { label: $t('frameleaf_local_https_address'), value: address || '—' },
    {
      label: $t('frameleaf_local_https_expires'),
      value: local?.certificateExpiresAt ? formatDateTime(local.certificateExpiresAt, $locale) : '—',
    },
  ]);
</script>

<Section title={$t('frameleaf_local_https_title')} description={$t('frameleaf_local_https_description')}>
  {#if failure}
    <Notice tone="warn" title={failure} />
  {/if}
  {#if local && !local.available}
    <Notice title={$t('frameleaf_local_https_unavailable')} />
  {:else}
    <Row
      label={$t('frameleaf_local_https_title')}
      help={$t('frameleaf_local_https_switch_help')}
      link={{ text: $t('frameleaf_local_https_unreachable_link'), href: LOCAL_HTTPS_GUIDE, external: true }}
    >
      {#key refused}
        <Switch
          label={$t('frameleaf_local_https_title')}
          checked={!!local?.enabled}
          held={!local || busy}
          onChange={(value) => void change(value)}
        />
      {/key}
    </Row>
    {#if local?.enabled}
      {#if local.status === LocalHttpsState.Waiting}
        {#if local.retryAt}
          <Notice title={$t('frameleaf_local_https_waiting')}>
            {$t('frameleaf_local_https_retry', { values: { when: formatDateTime(local.retryAt, $locale) } })}
          </Notice>
        {:else}
          <Notice title={$t('frameleaf_local_https_waiting')} />
        {/if}
      {:else if local.status === LocalHttpsState.Error && local.reason}
        <Notice tone="warn" title={local.reason} />
      {/if}
      <Facts rows={facts} columns={3} />
    {/if}
  {/if}
</Section>
