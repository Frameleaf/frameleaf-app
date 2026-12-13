<script lang="ts">
  /**
   * Google Drive's folders (FL-1016; the approved prototype's `GooglePicked`, state 04b). Google's own
   * window does the choosing (owner, 2026-11-22): it opens on Frameleaf Cloud's page
   * (`POST /import-connections/google-drive/pick`), and Frameleaf only ever sees what was picked
   * there. This page lists the picks, takes one away, and waits until something is picked, the person
   * presses Cancel or the window's time runs out; an open window can read as closed, so that is not asked. Picking
   * again adds to the list; nothing already picked is dropped.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import DriveEmpty from '$lib/components/frameleaf/settings/imports/drives/DriveEmpty.svelte';
  import DriveFoot from '$lib/components/frameleaf/settings/imports/drives/DriveFoot.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import { driveIdentity, type DriveSource } from '$lib/frameleaf/cloud-drives';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import {
    completeImportPick,
    getImportConnection,
    getImportConnectionFolders,
    setImportConnectionRoots,
    startImportPick,
    type ImportConnectionResponseDto,
  } from '@frameleaf/sdk';
  import { mdiFolderOutline } from '@mdi/js';
  import { onDestroy, onMount } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { t } from 'svelte-i18n';

  let {
    source,
    connection,
    albums = $bindable(true),
    busy = false,
    onChanged,
    onBack,
    onNext,
    pollMs = 2000,
  }: {
    source: DriveSource;
    connection: ImportConnectionResponseDto;
    albums?: boolean;
    busy?: boolean;
    /** The connection's picks changed. */
    onChanged: (connection: ImportConnectionResponseDto) => void;
    onBack: () => void;
    onNext: (roots: string[]) => void;
    pollMs?: number;
  } = $props();

  const who = $derived(source.signIn ?? source.name);
  const account = $derived(driveIdentity(connection).account);
  const roots = $derived(connection.roots);

  /** What each pick is called: Google names them, the connection only keeps their ids. */
  const names = new SvelteMap<string, string>();
  let picking = $state<{ url: string; token: string; expiresAt: number }>();
  let starting = $state(false);
  let failed = $state<string>();
  let removing = $state<string>();
  /** The picks were saved and are not shown yet: changing or checking the list waits for them. */
  let stale = $state(false);
  let unread = $state(false);

  let popup: Window | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let gone = false;
  let asking = false;

  const loadNames = async () => {
    try {
      const answer = await getImportConnectionFolders({ id: connection.id, path: '' });
      for (const folder of answer?.folders ?? []) {
        names.set(folder.path, folder.name);
      }
    } catch {
      // The picks still list, unnamed; the check says so if Google cannot be read.
    }
  };
  onMount(() => void loadNames());

  const stop = () => {
    clearInterval(timer);
    timer = undefined;
    picking = undefined;
    asking = false;
  };
  onDestroy(() => {
    gone = true;
    stop();
  });

  const openWindow = (url?: string) => {
    popup = window.open(url ?? '', 'frameleaf-drive-pick', 'popup,width=960,height=720');
    if (popup && url) {
      popup.opener = null;
    }
    return popup;
  };

  /** Bumped by every read of the picks, so an older answer never replaces a newer one. */
  let reads = 0;
  const refresh = async () => {
    const mine = ++reads;
    stale = true;
    unread = false;
    try {
      const fresh = await getImportConnection({ id: connection.id });
      await loadNames();
      if (mine !== reads || gone) {
        return;
      }
      stale = false;
      onChanged(fresh);
    } catch {
      if (mine === reads) {
        unread = true;
      }
    }
  };

  /** Stop waiting. An ask still out may have saved picks, so the saved ones are read before any is removed. */
  const giveUp = () => {
    const unanswered = asking;
    stop();
    if (unanswered) {
      void refresh();
    }
  };

  const ask = async () => {
    // An answer for a window that was cancelled, ran out or was opened again only says whether picks were saved.
    const mine = picking;
    if (!mine) {
      return;
    }
    if (asking) {
      if (Date.now() >= mine.expiresAt) {
        giveUp();
      }
      return;
    }
    asking = true;
    try {
      const answer = await completeImportPick({
        provider: source.id,
        importPickCompleteDto: { pickToken: mine.token },
      });
      const state = answer?.state ?? 'pending';
      if (picking !== mine) {
        if (state === 'picked' && !gone) {
          await refresh();
        }
        return;
      }
      if (state === 'picked') {
        stop();
        popup?.close();
        await refresh();
        return;
      }
      if (state !== 'pending' || Date.now() >= mine.expiresAt) {
        stop();
      }
    } catch (error) {
      if (picking !== mine) {
        return;
      }
      stop();
      popup?.close();
      failed = getServerErrorMessage(error) ?? $t('frameleaf_drive_google_failed');
    } finally {
      if (picking === mine) {
        asking = false;
      }
    }
  };

  const pick = async () => {
    if (starting) {
      return;
    }
    starting = true;
    failed = undefined;
    const opened = openWindow();
    try {
      const started = await startImportPick({
        provider: source.id,
        importPickStartDto: { connectionId: connection.id },
      });
      if (gone) {
        opened?.close();
        return;
      }
      if (opened) {
        opened.opener = null;
        opened.location.replace(started.pickerUrl);
      }
      picking = {
        url: started.pickerUrl,
        token: started.pickToken,
        expiresAt: Date.parse(started.expiresAt) || Date.now() + 10 * 60_000,
      };
      timer = setInterval(() => void ask(), pollMs);
    } catch (error) {
      opened?.close();
      failed = getServerErrorMessage(error) ?? $t('frameleaf_drive_google_failed');
    } finally {
      starting = false;
    }
  };

  const cancel = () => {
    giveUp();
    popup?.close();
  };

  const remove = async (root: string) => {
    removing = root;
    failed = undefined;
    try {
      const fresh = await setImportConnectionRoots({
        id: connection.id,
        // A pick that finishes meanwhile is in neither list, so the server keeps it.
        importConnectionRootsDto: { roots: roots.filter((other) => other !== root), previous: roots },
      });
      onChanged(fresh);
    } catch (error) {
      failed = getServerErrorMessage(error) ?? $t('frameleaf_drive_google_failed');
    } finally {
      removing = undefined;
    }
  };

  const nameOf = (root: string) => names.get(root) ?? $t('frameleaf_drive_google_item');
</script>

<Section
  title={$t('frameleaf_drive_google_title')}
  description={$t('frameleaf_drive_google_description', { values: { account } })}
>
  {#snippet action()}
    {#if !picking}
      <Button disabled={starting || busy} onclick={pick}
        >{roots.length > 0 ? $t('frameleaf_drive_google_change') : $t('frameleaf_drive_google_choose')}</Button
      >
    {/if}
  {/snippet}

  {#if failed}
    <Notice tone="warn" title={$t('frameleaf_drive_google_failed')}>{failed}</Notice>
  {:else if unread}
    <Notice tone="warn" title={$t('frameleaf_drive_folders_failed')}>
      {#snippet action()}
        <Button onclick={refresh}>{$t('refresh')}</Button>
      {/snippet}
    </Notice>
  {/if}

  {#if picking}
    <DriveEmpty
      waiting
      title={$t('frameleaf_drive_waiting_for', { values: { who } })}
      body={$t('frameleaf_drive_google_waiting_body')}
    >
      {#snippet actions()}
        <Button onclick={() => openWindow(picking?.url)}>{$t('frameleaf_drive_waiting_reopen')}</Button>
        <Button onclick={cancel}>{$t('cancel')}</Button>
      {/snippet}
    </DriveEmpty>
  {:else if roots.length > 0}
    <ItemList noMeasure>
      {#each roots as root (root)}
        <Item
          icon={mdiFolderOutline}
          quiet
          name={nameOf(root)}
          tone="good"
          status={$t('frameleaf_drive_google_picked')}
        >
          {#snippet action()}
            <Button
              disabled={busy || stale || removing !== undefined}
              label={$t('frameleaf_drive_google_remove_named', { values: { name: nameOf(root) } })}
              onclick={() => remove(root)}>{$t('frameleaf_drive_google_remove')}</Button
            >
          {/snippet}
        </Item>
      {/each}
    </ItemList>
  {:else}
    <DriveEmpty
      icon={mdiFolderOutline}
      title={$t('frameleaf_drive_google_none_title')}
      body={$t('frameleaf_drive_google_none_body')}
    >
      {#snippet actions()}
        <Button variant="primary" disabled={starting || busy} onclick={pick}
          >{$t('frameleaf_drive_google_choose_in')}</Button
        >
      {/snippet}
    </DriveEmpty>
  {/if}

  <Row
    label={$t('frameleaf_drive_albums_label')}
    help={albums ? $t('frameleaf_drive_albums_help') : $t('frameleaf_drive_albums_help_off')}
  >
    <Switch label={$t('frameleaf_drive_albums_label')} checked={albums} onChange={(value) => (albums = value)} />
  </Row>

  <DriveFoot>
    {#snippet back()}
      <Button onclick={onBack}>{$t('back')}</Button>
    {/snippet}
    <span class="note" role="status">
      {roots.length > 0
        ? $t('frameleaf_drive_folders_count', { values: { count: roots.length } })
        : $t('frameleaf_drive_google_none_note')}
    </span>
    <Button
      variant="primary"
      disabled={busy || removing !== undefined || stale || roots.length === 0 || !!picking}
      onclick={() => onNext(roots)}>{$t('frameleaf_drive_folders_check')}</Button
    >
  </DriveFoot>
</Section>
