<script lang="ts">
  import { withBase } from '$lib/utils/base-path';
  /**
   * Import (FL-1808, the approved prototype's `settings-v2/library/importing.jsx` `ImportHome` behind
   * `nav=v2`): the one Import page, opened from the rail footer and shown beside the library rail. It
   * opens on what is coming in right now, then every way to bring photos in (your phone first, then
   * Google Photos, iCloud Photos, a folder on this server and an Eagle library), each saying its own
   * state and opening its existing flow, then how to take a copy out, and one line for the commonest
   * wrong turn: backups are in Backup. FL-1016: cloud drives and other photo apps have their own
   * sections under the list (`ImportConnectorTiles`).
   *
   * Readings are this account's own imports (`listTakeoutImports`) and iCloud connections, and, for an
   * administrator, the server's added folders.
   */
  import { goto } from '$app/navigation';
  import { formatDate } from '$lib/frameleaf/date-format';
  import { formatCount } from '$lib/frameleaf/number-format';
  import { exportFormatOf, exportPageUrl, isGoogleTakeout } from '$lib/frameleaf/service-imports';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import ImportConnectorTiles from '$lib/components/frameleaf/settings/imports/drives/ImportConnectorTiles.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Links, { type LinkRow } from '$lib/components/frameleaf/settings/kit/Links.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import { eagleImportUi } from '$lib/frameleaf/eagle/eagle-import-status.svelte';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { phonesBehind } from '$lib/components/frameleaf/settings/overview/overview';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import {
    getAllLibraries,
    listBackupDevices,
    listICloudConnections,
    listTakeoutImports,
    TakeoutState,
    type BackupDeviceDto,
    type ICloudConnectionsResponseDto,
    type LibraryResponseDto,
    type TakeoutResponseDto,
  } from '@frameleaf/sdk';
  import {
    mdiAlertCircleOutline,
    mdiCellphone,
    mdiCloudOutline,
    mdiExportVariant,
    mdiFolderOutline,
    mdiGoogle,
    mdiSync,
    mdiTrayArrowDown,
    mdiTruckOutline,
    mdiViewDashboardOutline,
  } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  const isAdmin = $derived(authManager.user.isAdmin);
  let everyImport = $state<TakeoutResponseDto[] | null>(null);
  /** FL-1045, FL-1048: Flickr and chat exports have their own pages; the Google Photos row is only Google's. */
  const imports = $derived(everyImport?.filter((item) => isGoogleTakeout(item)));
  let icloud = $state<ICloudConnectionsResponseDto | null>(null);
  let libraries = $state<LibraryResponseDto[] | null>(null);
  let phones = $state<BackupDeviceDto[] | null>(null);
  // FL-2247: a phone that has gone quiet is not "backing up"; the same rule as Phones and the Overview
  const quietPhones = $derived(phonesBehind(phones ?? []));

  onMount(() => {
    void listTakeoutImports()
      .then((value) => (everyImport = value))
      .catch(() => (everyImport = null));
    void listICloudConnections()
      .then((value) => (icloud = value))
      .catch(() => (icloud = null));
    // FL-1808: the phone row says how many phones back up, as the other rows say their own state.
    void listBackupDevices({ limit: 100 })
      .then((value) => (phones = value.devices))
      .catch(() => (phones = null));
    if (authManager.user.isAdmin) {
      void getAllLibraries({})
        .then((value) => (libraries = value.filter((library) => !library.deletedAt)))
        .catch(() => (libraries = null));
    }
  });

  const RUNNING = new Set<TakeoutState>([TakeoutState.Queued, TakeoutState.Scanning, TakeoutState.Importing]);
  const count = (value: number) => formatCount(value, $locale);
  const day = (value: string) => formatDate(new Date(value), { day: 'numeric', month: 'long' }, $locale);

  const running = $derived(imports?.find((item) => RUNNING.has(item.state)));
  const waiting = $derived(imports?.find((item) => item.state === TakeoutState.Review));
  const last = $derived(
    imports
      ?.filter((item) => item.state === TakeoutState.Completed)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0],
  );
  const fresh = $derived(everyImport?.length === 0);
  /** A Flickr or chat import at work, with the page that shows it. */
  const other = $derived.by(() => {
    const run = everyImport?.find((item) => RUNNING.has(item.state) && exportFormatOf(item));
    const format = run && exportFormatOf(run);
    if (!run || !format) {
      return;
    }
    return format === 'flickr'
      ? { name: 'Flickr', url: exportPageUrl('flickr', { import: run.id }) }
      : {
          name: format === 'telegram' ? 'Telegram' : 'WhatsApp',
          url: exportPageUrl('chat-export', { import: run.id, app: format }),
        };
  });

  const googleBody = $derived(
    running
      ? $t('frameleaf_import_google_running', {
          values: { done: count(running.processed), total: count(running.total ?? 0) },
        })
      : waiting
        ? $t('frameleaf_import_google_waiting')
        : last
          ? $t('frameleaf_import_google_last', { values: { date: day(last.updatedAt), count: count(last.processed) } })
          : $t('frameleaf_import_google_new'),
  );
  const connected = $derived(icloud?.connections.filter((connection) => connection.state === 'connected') ?? []);
  const icloudBody = $derived(
    connected.length > 0
      ? $t('frameleaf_import_icloud_connected', { values: { count: connected.length } })
      : $t('frameleaf_import_icloud_new'),
  );
  const folderBody = $derived(
    libraries && libraries.length > 0
      ? $t('frameleaf_import_folder_connected', { values: { count: libraries.length } })
      : $t('frameleaf_import_folder_new'),
  );

  const inRows = $derived<LinkRow[]>([
    {
      icon: mdiCellphone,
      title: $t('frameleaf_import_phone'),
      body:
        quietPhones.length > 0
          ? $t('frameleaf_import_phone_behind', { values: { count: quietPhones.length } })
          : phones && phones.length > 0
            ? $t('frameleaf_import_phone_connected', { values: { count: phones.length } })
            : $t('frameleaf_import_phone_body'),
      href: commandCenterUrl('utilities', 'downloads'),
    },
    {
      icon: mdiGoogle,
      title: $t('frameleaf_import_google'),
      body: googleBody,
      href: commandCenterUrl('backup', 'takeout'),
    },
    {
      icon: mdiCloudOutline,
      title: $t('frameleaf_import_icloud'),
      body: icloudBody,
      href: commandCenterUrl('utilities', 'icloud'),
    },
    ...(isAdmin
      ? [
          {
            icon: mdiFolderOutline,
            title: $t('frameleaf_import_folder'),
            body: folderBody,
            href: commandCenterUrl('libraries'),
          },
        ]
      : []),
    // Into Boards, with its folders and tags (FL-653): as the prototype, Boards opens with the import
    // dialog, so the import's progress shows in the Boards rail once the dialog is closed.
    {
      icon: mdiViewDashboardOutline,
      title: $t('frameleaf_import_eagle'),
      body: $t('frameleaf_import_eagle_body'),
      onSelect: async () => {
        await goto(withBase('/pro'));
        eagleImportUi.show();
      },
    },
  ]);
  const outRows = $derived<LinkRow[]>([
    {
      icon: mdiExportVariant,
      title: $t('frameleaf_import_export'),
      body: $t('frameleaf_import_export_body'),
      href: commandCenterUrl('backup', 'preservation'),
    },
    ...(isAdmin
      ? [
          {
            icon: mdiTruckOutline,
            title: $t('frameleaf_import_move'),
            body: $t('frameleaf_import_move_body'),
            href: commandCenterUrl('storage', 'migration'),
          },
        ]
      : []),
  ]);
</script>

<KitPage>
  {#if running}
    {@const total = running.total ?? 0}
    {@const pct = total > 0 ? Math.min(100, Math.round((running.processed / total) * 100)) : null}
    <Hero
      icon={mdiSync}
      label={$t('frameleaf_import_status')}
      title={$t('frameleaf_import_hero_running', {
        values: { done: count(running.processed), total: count(total) },
      })}
      body={$t('frameleaf_import_hero_running_body')}
    >
      {#snippet actions()}
        <Button onclick={() => goto(commandCenterUrl('backup', 'takeout'))}>{$t('frameleaf_import_open')}</Button>
      {/snippet}
      <div class="progress-wrap">
        <div
          class="progress-track"
          role="progressbar"
          aria-label={$t('frameleaf_import_progress_label')}
          aria-valuemin={0}
          aria-valuemax={total > 0 ? total : undefined}
          aria-valuenow={total > 0 ? running.processed : undefined}
        >
          <span class="progress-fill" class:indeterminate={pct === null} style:width={pct === null ? undefined : `${pct}%`}></span>
        </div>
        {#if pct !== null}
          <span class="progress-pct">{pct}%</span>
        {/if}
      </div>
    </Hero>
  {:else if other}
    {@const { name, url } = other}
    <Hero
      icon={mdiSync}
      label={$t('frameleaf_import_status')}
      title={$t('frameleaf_export_importing_title', { values: { name } })}
      body={$t('frameleaf_import_hero_running_body')}
    >
      {#snippet actions()}
        <Button onclick={() => goto(url)}>{$t('frameleaf_import_open')}</Button>
      {/snippet}
    </Hero>
  {:else if waiting}
    <Hero
      tone="warn"
      icon={mdiAlertCircleOutline}
      label={$t('frameleaf_import_status')}
      title={$t('frameleaf_import_hero_waiting')}
      body={$t('frameleaf_import_hero_waiting_body')}
    >
      {#snippet actions()}
        <Button variant="primary" onclick={() => goto(commandCenterUrl('backup', 'takeout'))}
          >{$t('frameleaf_import_open')}</Button
        >
      {/snippet}
    </Hero>
  {:else}
    <Hero
      icon={mdiTrayArrowDown}
      label={$t('frameleaf_import_status')}
      title={fresh ? $t('frameleaf_import_hero_new') : $t('frameleaf_import_hero_none')}
      body={fresh
        ? $t('frameleaf_import_hero_new_body')
        : last
          ? $t('frameleaf_import_hero_last', { values: { date: day(last.updatedAt), count: count(last.processed) } })
          : ''}
    />
  {/if}

  <Section title={$t('frameleaf_import_in_title')} description={$t('frameleaf_import_in_description')}>
    <Links rows={inRows} />
  </Section>

  <ImportConnectorTiles />

  <Section title={$t('frameleaf_import_out_title')}>
    <Links rows={outRows} />
    <div class="pad">
      <Notice title={$t('frameleaf_import_backups_title')}>
        {#snippet action()}
          <!-- Backup is the server's; a member's own part of it is what Cloud Backup keeps for them. -->
          <Button
            onclick={() =>
              goto(isAdmin ? commandCenterUrl('backups') : commandCenterUrl('backup', 'cloud-backup-choice'))}
            >{$t('frameleaf_import_open_backup')}</Button
          >
        {/snippet}
        {$t('frameleaf_import_backups_body')}
      </Notice>
    </div>
  </Section>
</KitPage>

<style>
  .pad {
    padding: var(--fl-space-4) 0 var(--fl-space-5);
  }
  .progress-wrap {
    display: flex;
    align-items: center;
    gap: var(--fl-space-3);
    padding: var(--fl-space-3) var(--fl-space-6) var(--fl-space-4);
    border-top: 1px solid var(--fl-border);
  }
  .progress-track {
    position: relative;
    flex: 1;
    height: 6px;
    overflow: hidden;
    border-radius: 999px;
    background: var(--fl-raised);
  }
  .progress-fill {
    display: block;
    height: 100%;
    border-radius: inherit;
    background: var(--fl-accent);
    transition: width 240ms ease;
  }
  .progress-fill.indeterminate {
    width: 35%;
    animation: fl-import-progress 1.4s ease-in-out infinite;
  }
  .progress-pct {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-variant-numeric: tabular-nums;
  }
  @keyframes fl-import-progress {
    0% {
      transform: translateX(-100%);
    }
    100% {
      transform: translateX(380%);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .progress-fill {
      transition: none;
    }
    .progress-fill.indeterminate {
      animation: none;
      width: 50%;
    }
  }
</style>
