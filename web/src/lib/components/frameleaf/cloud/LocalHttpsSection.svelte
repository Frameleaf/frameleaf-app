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
  import { LOCAL_HTTPS_GUIDE, isPrivateIpv4, localHttpsOrigin } from '$lib/frameleaf/local-https';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import { LocalHttpsState, getLocalHttps, updateLocalHttps, type LocalHttpsStatusResponseDto } from '@frameleaf/sdk';
  import { onMount } from 'svelte';
  import { locale, t } from 'svelte-i18n';

  /** While the certificate is on its way, the section asks again this often. */
  const REFRESH_MS = 5000;

  let local = $state<LocalHttpsStatusResponseDto | null>(null);
  let busy = $state(false);
  let failure = $state('');
  /** A refused change draws the switch again, so it shows the saved choice rather than the click. */
  let refused = $state(0);

  const load = async () => {
    try {
      local = await getLocalHttps();
    } catch (error) {
      failure = getServerErrorMessage(error) ?? $t('frameleaf_cloud_action_failed');
    }
  };

  const change = async (enabled: boolean) => {
    busy = true;
    failure = '';
    try {
      local = await updateLocalHttps({ localHttpsUpdateDto: { enabled } });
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
      const settling =
        local?.enabled && (local.status === LocalHttpsState.Issuing || local.status === LocalHttpsState.Unknown);
      if (settling && !busy) {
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

  /** The secure address for where this page was opened from, else for the server's first home address. */
  const address = $derived.by(() => {
    if (!local?.suffix || local.status !== LocalHttpsState.Ready) {
      return '';
    }
    const names = { suffix: local.suffix, port: local.port };
    const here = typeof location === 'undefined' ? '' : location.hostname;
    if (here.endsWith(`.${local.suffix}`)) {
      return location.origin;
    }
    const home = isPrivateIpv4(here) ? here : local.addresses[0];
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
