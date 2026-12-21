<script lang="ts">
  import { appOrigin } from '$lib/utils/base-path';
  /**
   * Utilities › Mobile apps, first screen (FL-539, after the prototype's `PhoneApps` in
   * `settings-v2/library/utilities.jsx`): whether a phone is backing up, the two stores, a code to
   * scan that fills in this server's address (the app still signs in with each person's own account),
   * and "Your phones", each person seeing only their own. The apps come only from the stores (FL-1200).
   * Each phone carries its backup receipt in one line and opens it on Tools › Phones (FL-792).
   *
   * The code carries only this server's address (the public address when one is set, else the one
   * this page was opened at, unless only this computer can use it): never a password or a key.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import QrCode from '$lib/components/frameleaf/QrCode.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Said from '$lib/components/frameleaf/settings/kit/Said.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import { phonesBehind } from '$lib/components/frameleaf/settings/overview/overview';
  import { receiptLine } from '$lib/components/frameleaf/settings/utilities/receipt-words';
  import { allDevices, receiptScope, receiptState } from '$lib/frameleaf/backup-receipt';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { utilitiesUrl } from '$lib/frameleaf/utilities';
  import { goto } from '$app/navigation';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { serverConfigManager } from '$lib/managers/server-config-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { copyToClipboard } from '$lib/utils';
  import {
    getAppReleases,
    listBackupDevices,
    type BackupDeviceDto,
    type ServerAppReleasesResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiAndroid, mdiApple, mdiCellphone, mdiCellphoneCheck, mdiCellphoneRemove, mdiChevronRight } from '@mdi/js';
  import { DateTime } from 'luxon';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  let releases = $state<ServerAppReleasesResponseDto | null>(null);
  let phones = $state<BackupDeviceDto[] | null>(null);
  let said = $state('');
  let scoped = $state(false);
  const isAdmin = $derived(authManager.authenticated && authManager.user.isAdmin);

  onMount(() => {
    void getAppReleases()
      .then((answer) => (releases = answer))
      .catch(() => (releases = null));
    void (async () => {
      try {
        const devices = await allDevices((query) => listBackupDevices(query));
        scoped = await receiptScope(devices.find((device) => !device.lastCheck)?.id);
        phones = devices;
      } catch {
        phones = [];
      }
    })();
  });

  /** FL-2125: an address only this computer answers (`http://localhost:2283`) is no use to a phone. */
  const reachable = (address: string) => {
    const host = URL.canParse(address) ? new URL(address).hostname : address;
    return !!host && !/^(localhost|.+\.localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1?\])$/i.test(host);
  };
  const address = $derived([serverConfigManager.value.externalDomain, appOrigin()].find((each) => reachable(each)));
  const stores = $derived([
    {
      id: 'ios',
      icon: mdiApple,
      name: $t('frameleaf_mobile_ios'),
      body: $t('frameleaf_mobile_ios_body'),
      button: $t('frameleaf_mobile_ios_button'),
      url: releases?.ios.available ? releases.ios.url : undefined,
    },
    {
      id: 'android',
      icon: mdiAndroid,
      name: $t('frameleaf_mobile_android'),
      body: $t('frameleaf_mobile_android_body'),
      button: $t('frameleaf_mobile_android_button'),
      url: releases?.android.storeUrl,
    },
  ]);

  const ago = (iso: string | null) => (iso ? (DateTime.fromISO(iso, { locale: $locale }).toRelative() ?? '') : '');
  // FL-2247: a phone that has gone quiet is not "backing up"; the same rule as Phones and the Overview
  const quiet = $derived(phonesBehind(phones ?? []));
  const newest = $derived(
    (phones ?? [])
      .filter((phone) => phone.lastSuccessfulBackupAt)
      .sort((a, b) => (b.lastSuccessfulBackupAt ?? '').localeCompare(a.lastSuccessfulBackupAt ?? ''))[0],
  );
  const copy = async () => {
    if (address && (await copyToClipboard(address))) {
      said = $t('frameleaf_mobile_address_copied');
    }
  };
</script>

<KitPage>
  <Said message={said} onDismiss={() => (said = '')} />
  {#if phones !== null}
    <Hero
      label={$t('frameleaf_mobile_label')}
      icon={quiet.length > 0 ? mdiCellphoneRemove : phones.length > 0 ? mdiCellphoneCheck : mdiCellphone}
      tone={quiet.length > 0 ? 'warn' : phones.length > 0 ? 'good' : 'quiet'}
      title={quiet.length > 0
        ? $t('frameleaf_phones_behind', { values: { count: quiet.length } })
        : phones.length > 0
          ? $t('frameleaf_mobile_backing_up')
          : $t('frameleaf_mobile_none')}
      body={quiet.length > 0
        ? $t('frameleaf_mobile_backing_up_body', {
            values: { name: quiet[0].displayName, ago: ago(quiet[0].lastSuccessfulBackupAt) },
          })
        : phones.length > 0
          ? newest
            ? $t('frameleaf_mobile_backing_up_body', {
                values: { name: newest.displayName, ago: ago(newest.lastSuccessfulBackupAt) },
              })
            : $t('frameleaf_mobile_backing_up_body_unknown')
          : $t(address ? 'frameleaf_mobile_none_body' : 'frameleaf_mobile_none_body_no_code')}
    />
  {/if}

  <div class="stores">
    {#each stores as store (store.id)}
      <article>
        <span class="store-icon"><Icon icon={store.icon} size="1.375rem" aria-hidden /></span>
        <h3>{store.name}</h3>
        <p>{store.body}</p>
        {#if store.url}
          <a class="button primary" href={store.url} target="_blank" rel="noreferrer">{store.button}</a>
        {:else}
          <p class="hint">{$t('frameleaf_mobile_store_missing')}</p>
        {/if}
      </article>
    {/each}
  </div>

  <Section
    title={$t(address ? 'frameleaf_mobile_scan_title' : 'frameleaf_drive_address_server')}
    description={address ? $t('frameleaf_mobile_scan_description') : undefined}
  >
    {#if address}
      <div class="scan">
        <QrCode
          value={address}
          size={148}
          label={$t('frameleaf_mobile_scan_label')}
          copyLabel={$t('frameleaf_mobile_copy_address')}
          downloadLabel={$t('frameleaf_remote_qr_download')}
          errorLabel={$t('frameleaf_remote_qr_error')}
          showActions={false}
        />
        <div>
          <strong>{$t('frameleaf_mobile_cant_scan')}</strong>
          <p>{$t('frameleaf_mobile_type_address')}</p>
          <p class="mono">{address}</p>
          <Button onclick={copy}>{$t('frameleaf_mobile_copy_address')}</Button>
        </div>
      </div>
    {:else}
      <div class="no-address">
        <Notice tone="warn" title={$t('frameleaf_mobile_address_local')}>
          {$t(isAdmin ? 'frameleaf_mobile_address_local_admin' : 'frameleaf_mobile_address_local_member')}
          {#snippet action()}
            {#if isAdmin}
              <Button onclick={() => goto(commandCenterUrl('server', 'server'))}
                >{$t('frameleaf_mobile_address_set')}</Button
              >
            {/if}
          {/snippet}
        </Notice>
      </div>
    {/if}
  </Section>

  <Section title={$t('frameleaf_mobile_phones')} description={$t('frameleaf_mobile_phones_description')}>
    <ItemList>
      {#if phones && phones.length > 0}
        {#each phones as phone (phone.id)}
          <Item
            icon={mdiCellphone}
            name={phone.displayName}
            detail={receiptLine($t, phone, receiptState(phone, scoped))}
            tone={phone.quietForDays !== null && phone.quietForDays >= 7 ? 'warn' : 'good'}
            status={phone.quietForDays !== null && phone.quietForDays >= 7
              ? $t('frameleaf_mobile_phone_quiet')
              : $t('frameleaf_mobile_phone_ok')}
            note={phone.lastSuccessfulBackupAt
              ? $t('frameleaf_mobile_phone_last', { values: { ago: ago(phone.lastSuccessfulBackupAt) } })
              : undefined}
          >
            {#snippet action()}
              <Button
                label={$t('frameleaf_phones_open', { values: { name: phone.displayName } })}
                onclick={() => goto(utilitiesUrl('phones', { phone: phone.id }))}
              >
                {$t('frameleaf_phones_manage')}
                <Icon icon={mdiChevronRight} size="18" aria-hidden />
              </Button>
            {/snippet}
          </Item>
        {/each}
      {:else}
        <Item
          icon={mdiCellphone}
          quiet
          off
          name={$t('frameleaf_mobile_phones_none')}
          detail={$t('frameleaf_mobile_phones_none_detail')}
        />
      {/if}
    </ItemList>
  </Section>
</KitPage>

<style>
  .no-address {
    padding: var(--fl-space-4);
  }
  .stores {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr));
    gap: var(--fl-space-3);
  }
  .stores article {
    display: grid;
    align-content: start;
    justify-items: start;
    gap: var(--fl-space-2);
    padding: var(--fl-space-4);
    background: var(--fl-panel);
    border: 1px solid var(--fl-border);
    border-radius: var(--fl-radius-card);
  }
  .store-icon {
    display: inline-grid;
    place-items: center;
    width: 2.5rem;
    height: 2.5rem;
    border-radius: var(--fl-radius-control);
    background: var(--fl-raised);
  }
  h3 {
    margin: 0;
    font-size: var(--fl-font-callout);
  }
  p {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .scan {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-4);
    align-items: center;
  }
  .scan > div {
    display: grid;
    justify-items: start;
    gap: var(--fl-space-2);
  }
  .mono {
    color: var(--fl-text);
    font-family: inherit;
    font-variant-numeric: tabular-nums;
    word-break: break-all;
  }
</style>
