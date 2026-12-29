<script lang="ts">
  /**
   * One connected drive (FL-1016; the approved prototype's `Connected`, states 10a to 10d and 04e):
   * whether it is working, its folders, the daily check, what its recent checks did, and how to stop
   * using it. Disconnecting removes the connection and its sign-in only; the server keeps every photo
   * it brought in.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import ConfirmDialog from '$lib/components/frameleaf/ConfirmDialog.svelte';
  import DriveAllowed from '$lib/components/frameleaf/settings/imports/drives/DriveAllowed.svelte';
  import DriveLeftOut from '$lib/components/frameleaf/settings/imports/drives/DriveLeftOut.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import HistoryList from '$lib/components/frameleaf/settings/kit/HistoryList.svelte';
  import HistoryRow from '$lib/components/frameleaf/settings/kit/HistoryRow.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Pill, { type KitTone } from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import TextLink from '$lib/components/frameleaf/settings/kit/TextLink.svelte';
  import {
    cloudDriveUrl,
    driveChoice,
    driveIdentity,
    driveName,
    ERROR_SIGN_IN,
    isRunWorking,
    needsAttention,
    nightlyKey,
    rootName,
    runScreen,
    SIGN_IN_REQUIRED,
    type DriveSource,
  } from '$lib/frameleaf/cloud-drives';
  import { formatDate, formatDateTime } from '$lib/frameleaf/date-format';
  import { locale } from '$lib/stores/preferences.store';
  import {
    getImportConnectionFolders,
    TakeoutState,
    type ImportConnectionResponseDto,
    type TakeoutResponseDto,
  } from '@frameleaf/sdk';
  import {
    mdiAccountAlertOutline,
    mdiCloudCheckOutline,
    mdiFolderMultipleOutline,
    mdiFolderOutline,
    mdiFolderPlusOutline,
    mdiImageMultipleOutline,
    mdiKeyVariant,
  } from '@mdi/js';
  import { onMount } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { t } from '$lib/frameleaf/american';

  let {
    source,
    connection,
    runs = [],
    busy = false,
    onCheck,
    onChange,
    onDaily,
    onFix,
    onDisconnect,
  }: {
    source: DriveSource;
    connection: ImportConnectionResponseDto;
    /** The connection's checks and imports, newest first. */
    runs?: TakeoutResponseDto[];
    busy?: boolean;
    onCheck: () => void;
    /** Choose other folders; for Google Drive, in Google's own window. */
    onChange: () => void;
    onDaily: (daily: boolean) => void;
    /** Sign in again, or enter a new app password. */
    onFix: () => void;
    onDisconnect: () => Promise<void> | void;
  } = $props();

  /** Checks listed under "Recent checks". */
  const RECENT = 5;

  let asking = $state(false);
  /** What Google calls each picked folder: the connection only keeps their ids. */
  const names = new SvelteMap<string, string>();
  /** Photos at the top of the drive outside any folder, as the drive last said. */
  let outside = $state(0);
  const choice = $derived(
    source.picks ? { whole: false, loose: false, folders: connection.roots } : driveChoice(connection.roots),
  );
  const onlyFolders = $derived(!choice.whole && !choice.loose);

  onMount(async () => {
    if (!source.picks && !onlyFolders) {
      return;
    }
    try {
      const answer = await getImportConnectionFolders({ id: connection.id, path: '' });
      for (const folder of answer?.folders ?? []) {
        names.set(folder.path, folder.name);
      }
      outside = answer?.loose ?? 0;
    } catch {
      // What was chosen still lists; the drive is asked again the next time the page opens.
    }
  });

  const identity = $derived(driveIdentity(connection));
  const name = $derived(
    source.id === 'webdav' ? (identity.nextcloud ? 'Nextcloud' : $t('frameleaf_drive_your_webdav')) : source.name,
  );
  const expired = $derived(connection.status === SIGN_IN_REQUIRED);
  const daily = $derived(connection.dailyCheck);
  const last = $derived(connection.lastScanAt);
  const day = (value: string) => formatDate(new Date(value), { day: 'numeric', month: 'long' }, $locale);
  const working = $derived(runs.some((run) => isRunWorking(run)));

  const status = $derived.by(() => {
    if (!last) {
      return $t('frameleaf_drive_connected_never');
    }
    return daily
      ? $t('frameleaf_drive_connected_checked', {
          values: {
            date: formatDateTime(
              new Date(last),
              { day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' },
              $locale,
            ),
            count: connection.importedItems,
          },
        })
      : $t('frameleaf_drive_connected_once', {
          values: {
            // A run is made when its folders are checked; it last changes when its import ends.
            date: day(runs.find((run) => run.counts.imported > 0)?.updatedAt ?? last),
            count: connection.importedItems,
          },
        });
  });

  type Check = { run: TakeoutResponseDto; what: string; detail: string; tone: KitTone; status: string; open: boolean };
  const checks = $derived(
    runs.slice(0, RECENT).map((run): Check => {
      const added = run.counts.imported;
      const open = needsAttention(run);
      if (run.state === TakeoutState.Failed) {
        return {
          run,
          what: $t('frameleaf_drive_check_failed'),
          detail:
            run.errorCode === ERROR_SIGN_IN
              ? source.signIn
                ? $t('frameleaf_drive_check_sign_in')
                : $t('frameleaf_drive_check_password')
              : '',
          tone: 'warn',
          status: $t('frameleaf_drive_check_needs_you'),
          open,
        };
      }
      if (isRunWorking(run)) {
        return {
          run,
          what: $t('frameleaf_drive_check_working'),
          detail: '',
          tone: 'good',
          status: $t('frameleaf_drive_check_now'),
          open,
        };
      }
      if (run.state === TakeoutState.Review && open) {
        return {
          run,
          what: $t('frameleaf_drive_check_found', { values: { count: run.counts.ready } }),
          detail: '',
          tone: 'warn',
          status: $t('frameleaf_drive_check_waiting'),
          open,
        };
      }
      if (run.state === TakeoutState.Cancelled) {
        return {
          run,
          what: $t('frameleaf_drive_check_cancelled'),
          detail: '',
          tone: 'off',
          status: $t('frameleaf_drive_check_stopped'),
          open,
        };
      }
      if (run.counts.failed > 0 && runScreen(run) === 'done') {
        // Finished, with files it could not add: its page lists them and tries them again.
        return {
          run,
          what:
            added > 0
              ? $t('frameleaf_drive_check_added', { values: { count: added } })
              : $t('frameleaf_drive_missed_title'),
          detail: added > 0 ? $t('frameleaf_drive_missed_title') : '',
          tone: 'warn',
          status: $t('frameleaf_drive_check_needs_you'),
          open: true,
        };
      }
      return added > 0
        ? {
            run,
            what: $t('frameleaf_drive_check_added', { values: { count: added } }),
            detail: '',
            tone: 'good',
            status: $t('frameleaf_drive_check_status_added'),
            open,
          }
        : {
            run,
            what: $t('frameleaf_drive_check_nothing'),
            detail: '',
            tone: 'off',
            status: $t('frameleaf_drive_check_up_to_date'),
            open,
          };
    }),
  );
</script>

{#if expired}
  <Hero
    label={name}
    tone="warn"
    icon={source.signIn ? mdiAccountAlertOutline : mdiKeyVariant}
    title={source.signIn
      ? $t('frameleaf_drive_problem_sign_in_title', { values: { name } })
      : $t('frameleaf_drive_problem_password_title', { values: { name } })}
    body={last
      ? $t('frameleaf_drive_expired_body', { values: { date: day(last) } })
      : $t('frameleaf_drive_expired_body_never')}
  >
    {#snippet actions()}
      <Button variant="primary" onclick={onFix}>
        {source.signIn
          ? $t('frameleaf_drive_sign_in_to', { values: { name: source.name } })
          : $t('frameleaf_drive_new_password')}
      </Button>
    {/snippet}
  </Hero>
{:else}
  <Hero
    label={name}
    icon={mdiCloudCheckOutline}
    title={$t('frameleaf_drive_connected_title', { values: { name } })}
    body={status}
  >
    {#snippet actions()}
      <Button variant="primary" disabled={busy || working} onclick={onCheck}
        >{$t('frameleaf_drive_check_now_action')}</Button
      >
    {/snippet}
  </Hero>
{/if}

<Section
  title={onlyFolders ? $t('frameleaf_drive_folders_section') : $t('frameleaf_drive_what_section')}
  description={$t('frameleaf_drive_signed_in_as', { values: { account: identity.account } })}
>
  {#snippet action()}
    <Button disabled={expired || working} onclick={onChange}>
      {#if source.picks}
        {$t('frameleaf_drive_pick_in_google')}
      {:else}
        {onlyFolders ? $t('frameleaf_drive_change_folders') : $t('frameleaf_drive_change_choice')}
      {/if}
    </Button>
  {/snippet}
  <ItemList noMeasure>
    {#each choice.folders as root (root)}
      <Item
        icon={mdiFolderOutline}
        quiet
        name={source.picks ? (names.get(root) ?? $t('frameleaf_drive_google_item')) : rootName(root)}
        detail={source.picks || root === rootName(root) ? undefined : root}
        tone={expired ? 'off' : 'good'}
        status={expired ? $t('frameleaf_drive_check_waiting') : $t('frameleaf_drive_folder_included')}
      />
    {/each}
    {#if source.picks && connection.roots.length === 0}
      <Item
        icon={mdiFolderOutline}
        quiet
        name={$t('frameleaf_drive_google_none_title')}
        status={expired ? $t('frameleaf_drive_check_waiting') : $t('frameleaf_drive_google_none_note')}
      />
    {:else if !onlyFolders}
      <!-- The whole drive is one choice, so it reads as one line. -->
      <Item
        icon={choice.whole ? mdiFolderMultipleOutline : mdiImageMultipleOutline}
        quiet
        name={choice.whole
          ? $t('frameleaf_drive_everything', { values: { name: driveName(source, connection) } })
          : $t('frameleaf_drive_loose_name')}
        detail={choice.whole ? $t('frameleaf_drive_everything_included') : $t('frameleaf_drive_loose_detail')}
        tone={expired ? 'off' : 'good'}
        status={expired ? $t('frameleaf_drive_check_waiting') : $t('frameleaf_drive_folder_included')}
      />
    {/if}
  </ItemList>
  <Row
    label={$t('frameleaf_drive_daily_label')}
    help={daily
      ? source.picks
        ? $t('frameleaf_drive_daily_connected_google')
        : $t(nightlyKey(connection.roots), { values: { name: driveName(source, connection) } })
      : $t('frameleaf_drive_daily_connected_off')}
  >
    <Switch label={$t('frameleaf_drive_daily_label')} checked={daily} held={busy} onChange={onDaily} />
  </Row>
  {#if outside > 0 && onlyFolders && !source.picks}
    <div class="left-out">
      <DriveLeftOut
        count={outside}
        label={$t('frameleaf_drive_loose_add')}
        disabled={expired || working}
        onAdd={onChange}
      />
    </div>
  {/if}
  {#if source.picks}
    <div class="form">
      <Notice icon={mdiFolderPlusOutline} title={$t('frameleaf_drive_google_new_folder_title')}>
        {$t('frameleaf_drive_google_new_folder_body')}
      </Notice>
    </div>
  {/if}
</Section>

{#if checks.length > 0}
  <Section title={$t('frameleaf_drive_recent_title')}>
    <HistoryList>
      {#each checks as check (check.run.id)}
        <HistoryRow
          when={day(check.run.createdAt)}
          datetime={check.run.createdAt}
          what={check.what}
          detail={check.detail}
        >
          {#if check.open}
            <TextLink href={cloudDriveUrl({ source: source.id, connection: connection.id, run: check.run.id })}
              >{$t('frameleaf_drive_open')}</TextLink
            >
          {/if}
          <Pill tone={check.tone}>{check.status}</Pill>
        </HistoryRow>
      {/each}
    </HistoryList>
  </Section>
{/if}

<Section title={$t('frameleaf_drive_stop_title')}>
  <Row
    label={$t('frameleaf_drive_disconnect_named', { values: { name } })}
    help="{$t('frameleaf_drive_disconnect_help')} {$t('frameleaf_drive_kept')}"
  >
    <Button onclick={() => (asking = true)}>{$t('frameleaf_drive_disconnect_action')}</Button>
  </Row>
</Section>

<ConfirmDialog
  bind:open={asking}
  title={$t('frameleaf_drive_disconnect_title', { values: { name } })}
  confirmText={$t('frameleaf_drive_disconnect')}
  onConfirm={onDisconnect}
>
  {#snippet prompt()}
    <DriveAllowed
      rows={[
        { can: true, text: $t('frameleaf_drive_disconnect_stay', { values: { count: connection.importedItems } }) },
        { can: true, text: $t('frameleaf_drive_disconnect_source', { values: { name } }) },
        { can: false, text: $t('frameleaf_drive_disconnect_stops') },
      ]}
    />
  {/snippet}
</ConfirmDialog>

<style>
  .left-out {
    padding: var(--fl-space-2) 0 var(--fl-space-6);
  }
  .form {
    max-width: 640px;
    padding: var(--fl-space-2) 0 var(--fl-space-6);
  }
</style>
