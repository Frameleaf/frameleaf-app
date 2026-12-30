<script lang="ts">
  /**
   * Photos found on the drive (FL-1533, after the prototype `settings-v2/care/found-files.jsx`): the files
   * that were on the drive but in nobody's library, what each turned out to be and what Frameleaf did with
   * it, as pictures. Four tabs: Needs you (whole groups with one decision each), Put back, Added and Spare
   * copies. A tile opens the file's story (`FoundFileStory`), where what was done can be undone;
   * `?file=<id>` opens one from a link and `?tab=` chooses the tab. After an Undo the line that says so
   * offers to sort the file again (FL-1579): a file left alone is in no tab, so that line and its story
   * are where it can be asked for. The files that won't open can be downloaded in one archive.
   *
   * An administrator's page (the server sorts every account's folders), opened from File checks and kept
   * out of the navigation. Another account's picture is never shown, and never asked for: a lock stands
   * in its place. The two switches are server settings (`libraryCare.putBackFoundFiles`,
   * `libraryCare.clearGonePreviews`), bound to the settings being edited.
   */
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import EmptyRow from '$lib/components/frameleaf/EmptyRow.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import FoundFileStory from '$lib/components/frameleaf/settings/care/FoundFileStory.svelte';
  import {
    foundArchiveUrl,
    foundFileUrl,
    foundLeftoversArchiveUrl,
    foundPicture,
    LEFTOVERS_ARCHIVE,
    sortedAgainWords,
    WONT_OPEN_ARCHIVE,
  } from '$lib/components/frameleaf/settings/care/found-files';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Said from '$lib/components/frameleaf/settings/kit/Said.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Select from '$lib/components/frameleaf/settings/kit/Select.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import { backupWhen } from '$lib/frameleaf/backup-overview';
  import { formatDate } from '$lib/frameleaf/date-format';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { getSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { Route } from '$lib/route';
  import { locale } from '$lib/stores/preferences.store';
  import { downloadUrl, getAssetMediaUrl } from '$lib/utils';
  import { getByteUnitString } from '$lib/utils/byte-units';
  import { getServerErrorMessage } from '$lib/utils/handle-error';
  import {
    addFoundFileToLibrary,
    AssetMediaSize,
    deleteLeftoverFoundFiles,
    deleteSpareFoundFiles,
    FoundFileDecision,
    FoundFileOutcome,
    FoundFileReason,
    getFoundFiles,
    getFoundFilesSummary,
    getIntegrityOverview,
    getLeftoverFoundFiles,
    getSamePhotoSummary,
    IntegrityReport,
    isHttpError,
    resolveFoundFiles,
    searchUsersAdmin,
    sortFoundFileAgain,
    type FoundFileGroupDto,
    type FoundFileLeftoverResponseDto,
    type FoundFileResponseDto,
    type FoundFilesSummaryResponseDto,
    type SamePhotoSummaryResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountAlertOutline,
    mdiCheckCircleOutline,
    mdiFileAlertOutline,
    mdiFileDocumentEditOutline,
    mdiFileDocumentOutline,
    mdiFileOutline,
    mdiFolderAccountOutline,
    mdiImageSearchOutline,
    mdiImageSizeSelectLarge,
    mdiImageSyncOutline,
    mdiLockOutline,
    mdiPauseCircleOutline,
    mdiPlay,
    mdiShieldAlertOutline,
    mdiShieldCheckOutline,
    mdiSync,
  } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t, type Translations } from 'svelte-i18n';

  const PAGE_SIZE = 60;
  /** How many of a group's pictures its strip shows. */
  const STRIP = 5;
  type Tab = 'needs' | 'back' | 'added' | 'spare' | 'left' | 'leftovers';
  const TABS: Tab[] = ['needs', 'back', 'added', 'spare', 'left', 'leftovers'];
  type Listed = 'back' | 'added' | 'spare' | 'left';
  const OUTCOME: Record<Listed, FoundFileOutcome> = {
    back: FoundFileOutcome.Back,
    added: FoundFileOutcome.Added,
    spare: FoundFileOutcome.Spare,
    left: FoundFileOutcome.Left,
  };
  type List = { items: FoundFileResponseDto[]; nextCursor: string | null };
  type LeftoverList = { items: FoundFileLeftoverResponseDto[]; nextCursor: string | null };
  const none = (): List => ({ items: [], nextCursor: null });
  const noneLeftovers = (): LeftoverList => ({ items: [], nextCursor: null });

  const settingsDraft = getSystemConfigDraft();
  const care = $derived(settingsDraft?.draft.libraryCare);
  const held = $derived(featureFlagsManager.value.configFile);

  const asked = page.url.searchParams.get('tab');
  let tab = $state<Tab>(TABS.find((value) => value === asked) ?? 'needs');
  let summary = $state<FoundFilesSummaryResponseDto>();
  let lists = $state<Record<Listed, List>>({ back: none(), added: none(), spare: none(), left: none() });
  let leftoverList = $state<LeftoverList>(noneLeftovers());
  /** A group's files, by its key: the first few for its strip, all of them once "See all" was chosen. */
  let groupFiles = $state<Record<string, List>>({});
  let expanded = $state<Record<string, boolean>>({});
  /** The account chosen for a folder no account uses, by group key. */
  let chosen = $state<Record<string, string>>({});
  let users = $state<{ id: string; name: string }[]>([]);
  let sorting = $state(false);
  let loaded = $state(false);
  let failed = $state(false);
  let retrying = $state(false);
  let working = $state(false);
  let said = $state('');
  let openId = $state<string | null>(null);
  let asking = $state(false);
  let removingLeftovers = $state(false);
  let removedLeftovers = $state(false);
  /** FL-2467: Same Photo? summary for the signed-in administrator and anonymized count of others. */
  let sameSummary = $state<SamePhotoSummaryResponseDto>();
  /** FL-1579: the file an Undo left alone, offered again by the line that says it was undone. */
  let offer = $state<{ id: string; name: string; message: string } | null>(null);

  const groupKey = (group: FoundFileGroupDto) => [group.reason, group.ownerId ?? '', group.folder ?? ''].join('|');
  const filesOf = (group: FoundFileGroupDto, size: number, cursor?: string) =>
    getFoundFiles({
      outcome: FoundFileOutcome.Needs,
      reason: group.reason,
      folder: group.folder ?? undefined,
      ownerId: group.ownerId ?? undefined,
      size,
      cursor,
    });

  /** Only the newest read lands: an older one would bring back files a decision just moved. */
  const retry = async () => {
    retrying = true;
    await load();
    retrying = false;
  };
  let loadRun = 0;
  const load = async () => {
    const run = ++loadRun;
    try {
      const [counts, back, added, spare, left, leftoversPage] = await Promise.all([
        getFoundFilesSummary(),
        getFoundFiles({ outcome: FoundFileOutcome.Back, size: PAGE_SIZE }),
        getFoundFiles({ outcome: FoundFileOutcome.Added, size: PAGE_SIZE }),
        getFoundFiles({ outcome: FoundFileOutcome.Spare, size: PAGE_SIZE }),
        getFoundFiles({ outcome: FoundFileOutcome.Left, size: PAGE_SIZE }),
        getLeftoverFoundFiles({ size: PAGE_SIZE }),
      ]);
      if (run !== loadRun) {
        return;
      }
      summary = counts;
      lists = { back, added, spare, left };
      leftoverList = leftoversPage;
      const strips = await Promise.all(counts.groups.map((group) => filesOf(group, STRIP)));
      if (run !== loadRun) {
        return;
      }
      groupFiles = Object.fromEntries(counts.groups.map((group, index) => [groupKey(group), strips[index]]));
      expanded = {};
      failed = false;
    } catch {
      if (run === loadRun) {
        failed = true;
      }
    } finally {
      if (run === loadRun) {
        loaded = true;
      }
    }
  };

  onMount(() => {
    void load();
    // names for "whose library", and whether the check is still going: the page works without either
    searchUsersAdmin({ withDeleted: false })
      .then((found) => (users = found.map(({ id, name }) => ({ id, name }))))
      .catch(() => {});
    getIntegrityOverview()
      .then((overview) => (sorting = overview.running.some(({ type }) => type === IntegrityReport.UntrackedFile)))
      .catch(() => {});
    void (async () => {
      try {
        const sum = await getSamePhotoSummary();
        if (sum) {
          sameSummary = sum;
        }
      } catch {
        // optional Same Photo? group: page works without it
      }
    })();
  });

  const nameOf = (id: string | null) => users.find((user) => user.id === id)?.name;
  const size = (bytes: number) => getByteUnitString(bytes, $locale);
  const when = (value: string) => {
    const words = backupWhen(new Date(value), { locale: $locale });
    return $t(words.key, { values: words.values });
  };

  const fileParam = $derived(page.url.searchParams.get('file'));
  $effect(() => {
    if (fileParam) {
      openId = fileParam;
    }
  });
  const closeStory = () => {
    openId = null;
    if (page.url.searchParams.has('file')) {
      void goto(commandCenterUrl('care', 'found-files'), { replaceState: true, reset: false });
    }
  };
  const storyDone = (message: string, left?: { id: string; name: string }) => {
    said = message;
    offer = left ? { ...left, message } : null;
    void load();
  };
  /** Only the line that says a file was undone offers it; any later line does not. */
  const offered = $derived(offer && offer.message === said ? offer : null);
  const sortAgain = async () => {
    if (!offered) {
      return;
    }
    const { id, name } = offered;
    working = true;
    try {
      const sorted = await sortFoundFileAgain({ id });
      said = $t(sortedAgainWords(sorted.outcome), { values: { name } });
    } catch {
      said = $t('frameleaf_found_failed');
    } finally {
      offer = null;
      working = false;
      await load();
    }
  };

  const sortTileAgain = async (file: FoundFileResponseDto) => {
    working = true;
    offer = null;
    try {
      const sorted = await sortFoundFileAgain({ id: file.id });
      said = $t(sortedAgainWords(sorted.outcome), { values: { name: file.fileName } });
    } catch (error) {
      said =
        (isHttpError(error) && (error.status === 400 || error.status === 409)
          ? getServerErrorMessage(error)
          : undefined) ?? $t('frameleaf_found_failed');
    } finally {
      working = false;
      await load();
    }
  };
  const addTileToLibrary = async (file: FoundFileResponseDto) => {
    working = true;
    offer = null;
    try {
      await addFoundFileToLibrary({ id: file.id });
      said = $t('frameleaf_found_added_to_library', { values: { name: file.fileName } });
    } catch (error) {
      said =
        (isHttpError(error) && (error.status === 400 || error.status === 409)
          ? getServerErrorMessage(error)
          : undefined) ?? $t('frameleaf_found_failed');
    } finally {
      working = false;
      await load();
    }
  };

  const back = $derived(summary?.back ?? 0);
  const added = $derived(summary?.added ?? 0);
  const spare = $derived(summary?.spare ?? 0);
  const needs = $derived(summary?.needs ?? 0);
  const left = $derived(summary?.left ?? 0);
  const leftovers = $derived(summary?.leftovers ?? 0);
  const photos = $derived(back + added);
  const found = $derived(photos + spare + needs + left + leftovers);
  const tidied = $derived(summary?.tidied);

  const hero = $derived.by(() => {
    if (found === 0) {
      return sorting
        ? {
            tone: 'good' as const,
            icon: mdiSync,
            title: $t('frameleaf_found_hero_checking_title'),
            body: $t('frameleaf_found_hero_checking_body'),
          }
        : {
            tone: 'good' as const,
            icon: mdiCheckCircleOutline,
            title: $t('frameleaf_found_hero_none_title'),
            body: $t('frameleaf_found_hero_none_body'),
          };
    }
    if (sorting) {
      return {
        tone: 'good' as const,
        icon: mdiSync,
        title: $t('frameleaf_found_hero_sorting_title'),
        body: $t('frameleaf_found_hero_sorting_body', { values: { count: found } }),
      };
    }
    if (needs === 0) {
      return {
        tone: 'good' as const,
        icon: mdiCheckCircleOutline,
        title: $t('frameleaf_found_hero_clear_title'),
        body: $t('frameleaf_found_hero_clear_body', { values: { found, photos } }),
      };
    }
    return {
      tone: 'warn' as const,
      icon: mdiImageSearchOutline,
      title:
        photos > 0
          ? $t('frameleaf_found_hero_needs_title', { values: { count: photos } })
          : $t('frameleaf_found_hero_needs_title_none', { values: { count: needs } }),
      body: $t('frameleaf_found_hero_needs_body', { values: { found, needs } }),
    };
  });

  const tabs = $derived([
    { value: 'needs', label: $t('frameleaf_found_tab_needs', { values: { count: needs } }) },
    { value: 'back', label: $t('frameleaf_found_tab_back', { values: { count: back } }) },
    { value: 'added', label: $t('frameleaf_found_tab_added', { values: { count: added } }) },
    { value: 'spare', label: $t('frameleaf_found_tab_spare', { values: { count: spare } }) },
    { value: 'left', label: $t('frameleaf_found_tab_left', { values: { count: left } }) },
    { value: 'leftovers', label: $t('frameleaf_found_tab_leftovers', { values: { count: leftovers } }) },
  ]);
  const SECTION: Record<Tab, { title: Translations; description: Translations }> = {
    needs: { title: 'frameleaf_found_section_needs', description: 'frameleaf_found_section_needs_description' },
    back: { title: 'frameleaf_found_section_back', description: 'frameleaf_found_section_back_description' },
    added: { title: 'frameleaf_found_section_added', description: 'frameleaf_found_section_added_description' },
    spare: { title: 'frameleaf_found_section_spare', description: 'frameleaf_found_section_spare_description' },
    left: { title: 'frameleaf_found_section_left', description: 'frameleaf_found_section_left_description' },
    leftovers: {
      title: 'frameleaf_found_section_leftovers',
      description: 'frameleaf_found_section_leftovers_description',
    },
  };
  const totals = $derived<Record<Listed, number>>({ back, added, spare, left });

  const showMoreLeftovers = async () => {
    if (!leftoverList.nextCursor) {
      return;
    }
    const run = loadRun;
    working = true;
    try {
      const next = await getLeftoverFoundFiles({ size: PAGE_SIZE, cursor: leftoverList.nextCursor });
      if (run !== loadRun) {
        return;
      }
      leftoverList = { items: [...leftoverList.items, ...next.items], nextCursor: next.nextCursor };
    } catch {
      said = $t('frameleaf_files_load_failed');
    } finally {
      working = false;
    }
  };

  const showMore = async (which: Listed) => {
    const current = lists[which];
    if (!current.nextCursor) {
      return;
    }
    const run = loadRun;
    working = true;
    try {
      const next = await getFoundFiles({ outcome: OUTCOME[which], size: PAGE_SIZE, cursor: current.nextCursor });
      if (run !== loadRun) {
        return;
      }
      lists[which] = { items: [...current.items, ...next.items], nextCursor: next.nextCursor };
    } catch {
      said = $t('frameleaf_files_load_failed');
    } finally {
      working = false;
    }
  };

  /** "See all": the group's files as a grid, a page at a time. */
  const seeGroup = async (group: FoundFileGroupDto) => {
    const key = groupKey(group);
    const current = groupFiles[key] ?? none();
    const run = loadRun;
    working = true;
    try {
      const next = expanded[key]
        ? await filesOf(group, PAGE_SIZE, current.nextCursor ?? undefined)
        : await filesOf(group, PAGE_SIZE);
      if (run !== loadRun) {
        return;
      }
      groupFiles[key] = expanded[key]
        ? { items: [...current.items, ...next.items], nextCursor: next.nextCursor }
        : next;
      expanded[key] = true;
    } catch {
      said = $t('frameleaf_files_load_failed');
    } finally {
      working = false;
    }
  };

  /** One decision for a whole group. The server works through it a batch at a time. */
  const decide = async (group: FoundFileGroupDto, ownerId?: string) => {
    working = true;
    const done = { back: 0, added: 0, spare: 0, waiting: 0, skipped: 0 };
    try {
      let cursor: string | undefined;
      do {
        const step = await resolveFoundFiles({
          foundFilesResolveDto: {
            reason: group.reason as unknown as FoundFileDecision,
            folder: group.folder ?? undefined,
            ownerId: ownerId ?? group.ownerId ?? undefined,
            cursor,
          },
        });
        for (const key of ['back', 'added', 'spare', 'waiting', 'skipped'] as const) {
          done[key] += step[key];
        }
        cursor = step.nextCursor ?? undefined;
      } while (cursor);
      const left = done.waiting + done.skipped;
      said =
        $t('frameleaf_found_decided', { values: { count: done.back + done.added } }) +
        (done.spare > 0 ? ' ' + $t('frameleaf_found_decided_spare', { values: { count: done.spare } }) : '') +
        (left > 0 ? ' ' + $t('frameleaf_found_decided_left', { values: { count: left } }) : '');
    } catch {
      said = $t('frameleaf_found_failed');
    } finally {
      working = false;
      await load();
    }
  };

  const deleteSpares = async () => {
    // The dialog's button has no disabled state: a double press must not start two deleting passes.
    if (working) {
      return;
    }
    asking = false;
    working = true;
    const done = { deleted: 0, freedBytes: 0, kept: 0 };
    try {
      let cursor: string | undefined;
      do {
        const step = await deleteSpareFoundFiles({ foundFilesDeleteSpareDto: { cursor } });
        done.deleted += step.deleted;
        done.freedBytes += step.freedBytes;
        done.kept += step.kept;
        cursor = step.nextCursor ?? undefined;
      } while (cursor);
      said =
        $t('frameleaf_found_spare_deleted', { values: { count: done.deleted, size: size(done.freedBytes) } }) +
        (done.kept > 0 ? ' ' + $t('frameleaf_found_spare_kept', { values: { count: done.kept } }) : '');
    } catch {
      said = $t('frameleaf_found_failed');
    } finally {
      working = false;
      await load();
    }
  };

  const deleteLeftovers = async () => {
    if (working) {
      return;
    }
    removingLeftovers = false;
    working = true;
    const done = { deleted: 0, freedBytes: 0, kept: 0 };
    try {
      let cursor: string | undefined;
      do {
        const step = await deleteLeftoverFoundFiles({ foundFilesDeleteLeftoversDto: { cursor } });
        done.deleted += step.deleted;
        done.freedBytes += step.freedBytes;
        done.kept += step.kept;
        cursor = step.nextCursor ?? undefined;
      } while (cursor);
      removedLeftovers = done.deleted > 0;
      said =
        $t('frameleaf_found_leftovers_removed', { values: { count: done.deleted, size: size(done.freedBytes) } }) +
        (done.kept > 0 ? ' ' + $t('frameleaf_found_leftovers_kept', { values: { count: done.kept } }) : '');
    } catch {
      said = $t('frameleaf_found_failed');
    } finally {
      working = false;
      await load();
    }
  };

  const folderOf = (path: string) => {
    const parts = path.split('/').filter(Boolean);
    return parts.slice(0, -1).join(' › ');
  };

  const changedDate = (value: string) => formatDate(new Date(value), { dateStyle: 'medium' }, $locale);

  const groupWords = (group: FoundFileGroupDto) => {
    const values = { count: group.count, size: size(group.sizeInBytes), owner: nameOf(group.ownerId) ?? '' };
    switch (group.reason) {
      case FoundFileReason.NoOwner: {
        return {
          icon: mdiFolderAccountOutline,
          title: $t('frameleaf_found_group_no_owner', { values }),
          detail: $t('frameleaf_found_group_no_owner_detail', { values: { ...values, folder: group.folder ?? '' } }),
        };
      }
      case FoundFileReason.WontOpen: {
        return {
          icon: mdiFileAlertOutline,
          title: $t('frameleaf_found_group_wont_open', { values }),
          detail: $t('frameleaf_found_group_wont_open_detail', { values }),
        };
      }
      case FoundFileReason.OverLimit: {
        return {
          icon: mdiAccountAlertOutline,
          title: values.owner
            ? $t('frameleaf_found_group_over_limit', { values })
            : $t('frameleaf_found_group_over_limit_unnamed', { values }),
          detail: $t('frameleaf_found_group_over_limit_detail', { values }),
        };
      }
      case FoundFileReason.Asked: {
        return {
          icon: mdiPauseCircleOutline,
          title: $t('frameleaf_found_group_asked', { values }),
          detail: $t('frameleaf_found_group_asked_detail', { values }),
        };
      }
    }
  };

  const tileLine = (file: FoundFileResponseDto) =>
    file.outcome === FoundFileOutcome.Spare || file.outcome === FoundFileOutcome.Needs
      ? size(file.sizeInBytes)
      : when(file.sortedAt);

  const VIDEO_EXTS = new Set(['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', 'mts', 'm2ts', '3gp', 'insv']);
  const isVideoFile = (fileName: string) => VIDEO_EXTS.has(fileName.split('.').pop()?.toLowerCase() ?? '');

  const hideBroken = (event: Event) => {
    (event.currentTarget as HTMLImageElement).hidden = true;
  };

  const setPutBack = (value: boolean) => {
    const draft = settingsDraft?.draft;
    if (draft?.libraryCare) {
      draft.libraryCare.putBackFoundFiles = value;
    }
  };
  const setClearPreviews = (value: boolean) => {
    const draft = settingsDraft?.draft;
    if (draft?.libraryCare) {
      draft.libraryCare.clearGonePreviews = value;
    }
  };
</script>

{#snippet picture(file: FoundFileResponseDto)}
  {@const src = foundPicture(file)}
  {#if !file.viewable}
    <!-- Library care never shows one account another's pictures: not even a request for it. -->
    <span class="picture is-private">
      <Icon icon={mdiLockOutline} size="24" aria-hidden />
      <span>
        {nameOf(file.ownerId)
          ? $t('frameleaf_found_private', { values: { owner: nameOf(file.ownerId) } })
          : $t('frameleaf_found_private_unnamed')}
      </span>
    </span>
  {:else}
    <span class="picture">
      <Icon icon={mdiFileOutline} size="24" aria-hidden />
      {#if src}<img {src} alt="" loading="lazy" onerror={hideBroken} />{/if}
      {#if isVideoFile(file.fileName)}
        <span class="play-badge" aria-hidden="true"><Icon icon={mdiPlay} size="14" /></span>
      {/if}
    </span>
  {/if}
{/snippet}

{#snippet grid(files: FoundFileResponseDto[], isLeft = false)}
  <ul class="grid">
    {#each files as file (file.id)}
      <li>
        <button
          type="button"
          class="tile"
          aria-label={$t('frameleaf_files_what_happened_to', { values: { name: file.fileName } })}
          onclick={() => (openId = file.id)}
        >
          {@render picture(file)}
          <span class="tile-when">{tileLine(file)}</span>
          <small class="tile-filename" title={file.fileName}>{file.fileName}</small>
        </button>
        {#if isLeft && file.viewable}
          <span class="tile-actions">
            <Button
              disabled={working}
              label={$t('frameleaf_found_sort_again_aria', { values: { name: file.fileName } })}
              onclick={() => void sortTileAgain(file)}
            >
              {$t('frameleaf_found_again')}
            </Button>
            <Button
              disabled={working}
              label={$t('frameleaf_found_add_to_library_aria', { values: { name: file.fileName } })}
              onclick={() => void addTileToLibrary(file)}
            >
              {$t('frameleaf_found_add_to_library')}
            </Button>
          </span>
        {/if}
      </li>
    {/each}
  </ul>
{/snippet}

<KitPage>
  <Said
    message={said}
    onDismiss={() => (said = '')}
    actionLabel={offered ? $t('frameleaf_found_again') : undefined}
    onAction={() => void sortAgain()}
    actionDisabled={working}
  />

  <Hero
    tone={loaded && !failed ? hero.tone : 'quiet'}
    icon={failed ? mdiShieldAlertOutline : hero.icon}
    title={!loaded ? $t('frameleaf_care_fix_loading') : failed ? $t('frameleaf_files_load_failed') : hero.title}
    body={loaded && !failed ? hero.body : undefined}
    label={$t('frameleaf_cc_section_found_files')}
  />

  <div class="tabbed">
    <Section title={$t(SECTION[tab].title)} description={$t(SECTION[tab].description)}>
      {#snippet action()}
        <div class="contents" data-filter>
          <SegmentedControl label={$t('frameleaf_files_show')} options={tabs} bind:value={tab} />
        </div>
      {/snippet}
      {#if !loaded}
        <div class="empty"><ListSkeleton rows={3} /></div>
      {:else if failed}
        <!-- FL-1810: the hero says what failed; the place of the list offers Try again. -->
        <div class="empty">
          <InlineError compact message={$t('frameleaf_state_load_failed_body')} onRetry={retry} {retrying} />
        </div>
      {:else if tab === 'needs'}
        {@const sameTotal = sameSummary?.total ?? 0}
        {@const sameOthers = sameSummary?.otherPeople}
        {#if !summary || (summary.groups.length === 0 && sameTotal === 0 && !(sameOthers && sameOthers.pairCount > 0))}
          <div class="empty"><EmptyRow title={$t('frameleaf_found_empty_needs')} /></div>
        {:else}
          <ul class="groups">
            {#if sameTotal > 0 || (sameOthers && sameOthers.pairCount > 0)}
              <li class="group">
                <span class="group-icon"><Icon icon={mdiImageSearchOutline} size="20" aria-hidden /></span>
                <div class="group-main">
                  <strong>
                    {sameTotal > 0
                      ? $t('frameleaf_same_photo_found_group_title', { values: { count: sameTotal } })
                      : $t('frameleaf_same_photo_title')}
                  </strong>
                  <span>
                    {sameTotal > 0
                      ? $t('frameleaf_same_photo_found_group_detail', {
                          values: { strong: sameSummary?.strong ?? 0 },
                        })
                      : $t('frameleaf_same_photo_others_description')}
                  </span>
                  {#if sameSummary && sameSummary.previewAssetIds.length > 0}
                    <div class="strip" aria-hidden="true">
                      {#each sameSummary.previewAssetIds as assetId (assetId)}
                        <img
                          src={getAssetMediaUrl({ id: assetId, size: AssetMediaSize.Thumbnail })}
                          alt=""
                          loading="lazy"
                          onerror={hideBroken}
                        />
                      {/each}
                      {#if sameTotal > sameSummary.previewAssetIds.length}
                        <span>+{sameTotal - sameSummary.previewAssetIds.length}</span>
                      {/if}
                    </div>
                  {/if}
                  {#if sameTotal > 0}
                    <div class="choices">
                      <Button variant="primary" onclick={() => goto(commandCenterUrl('care', 'same-photo'))}>
                        {$t('frameleaf_same_photo_compare_them')}
                      </Button>
                    </div>
                  {/if}
                  {#if sameOthers && sameOthers.pairCount > 0}
                    <span class="same-others-note">
                      <Icon icon={mdiLockOutline} size="16" aria-hidden />
                      <span>
                        {$t('frameleaf_same_photo_found_others_note', {
                          values: { people: sameOthers.peopleCount, count: sameOthers.pairCount },
                        })}
                      </span>
                    </span>
                  {/if}
                </div>
              </li>
            {/if}
            {#each summary.groups as group (groupKey(group))}
              {@const key = groupKey(group)}
              {@const words = groupWords(group)}
              {@const files = groupFiles[key] ?? none()}
              {@const shown = files.items.filter((file) => file.viewable && foundPicture(file))}
              <li class="group">
                <span class="group-icon"><Icon icon={words.icon} size="20" aria-hidden /></span>
                <div class="group-main">
                  <strong>{words.title}</strong>
                  <span>{words.detail}</span>
                  {#if expanded[key]}
                    {@render grid(files.items)}
                  {:else if shown.length > 0}
                    <div class="strip" aria-hidden="true">
                      {#each shown.slice(0, STRIP) as file (file.id)}
                        <img src={foundPicture(file)} alt="" loading="lazy" onerror={hideBroken} />
                      {/each}
                      {#if group.count > shown.length}<span>+{group.count - Math.min(shown.length, STRIP)}</span>{/if}
                    </div>
                  {/if}
                  <div class="choices">
                    {#if group.reason === FoundFileReason.NoOwner}
                      <Select
                        label={$t('frameleaf_found_whose')}
                        value={chosen[key] ?? ''}
                        options={[
                          { value: '', label: $t('frameleaf_found_whose_choose') },
                          ...users.map((user) => ({
                            value: user.id,
                            label: $t('frameleaf_found_whose_library', { values: { owner: user.name } }),
                          })),
                        ]}
                        disabled={working}
                        onChange={(value) => (chosen[key] = value)}
                      />
                      <Button
                        variant="primary"
                        disabled={working || (chosen[key] ?? '') === ''}
                        onclick={() => void decide(group, chosen[key])}
                      >
                        {$t('frameleaf_found_add', { values: { count: group.count } })}
                      </Button>
                    {:else if group.reason === FoundFileReason.OverLimit}
                      <Button variant="primary" disabled={working} onclick={() => void decide(group)}>
                        {$t('frameleaf_found_add_anyway')}
                      </Button>
                      {#if group.ownerId}
                        <Button onclick={() => void goto(Route.viewUser({ id: group.ownerId! }))}>
                          {nameOf(group.ownerId)
                            ? $t('frameleaf_found_change_limit', { values: { owner: nameOf(group.ownerId) } })
                            : $t('frameleaf_found_change_limit_unnamed')}
                        </Button>
                      {/if}
                    {:else if group.reason === FoundFileReason.Asked}
                      <Button variant="primary" disabled={working} onclick={() => void decide(group)}>
                        {$t('frameleaf_found_put_back_now', { values: { count: group.count } })}
                      </Button>
                    {:else if group.reason === FoundFileReason.WontOpen && files.items.some((file) => file.viewable)}
                      <!-- Another account's files are never sent, so they are not offered either. -->
                      <Button onclick={() => downloadUrl(foundArchiveUrl(group), WONT_OPEN_ARCHIVE)}>
                        {$t('frameleaf_found_download_them')}
                      </Button>
                    {/if}
                    {#if !expanded[key] || files.nextCursor}
                      <Button disabled={working} onclick={() => void seeGroup(group)}>
                        {expanded[key]
                          ? $t('frameleaf_found_show_more')
                          : $t('frameleaf_found_see_all', { values: { count: group.count } })}
                      </Button>
                    {/if}
                  </div>
                </div>
              </li>
            {/each}
          </ul>
        {/if}
      {:else if tab === 'leftovers'}
        {#if leftoverList.items.length === 0}
          <div class="empty">
            <EmptyRow
              title={$t(removedLeftovers ? 'frameleaf_found_leftovers_empty_removed' : 'frameleaf_found_empty')}
            />
          </div>
        {:else}
          <p class="leftovers-hint">
            {$t('frameleaf_found_leftovers_hint', {
              values: { count: leftovers, size: size(summary?.leftoverSizeInBytes ?? 0) },
            })}
          </p>
          <ItemList>
            {#each leftoverList.items as file (file.id)}
              <Item
                icon={mdiFileDocumentOutline}
                quiet
                name={file.fileName}
                detail={folderOf(file.path)}
                status={size(file.sizeInBytes)}
                note={!file.viewable
                  ? nameOf(file.ownerId)
                    ? $t('frameleaf_found_leftovers_folder_of', { values: { owner: nameOf(file.ownerId) } })
                    : $t('frameleaf_found_leftovers_folder_other')
                  : $t('frameleaf_found_leftovers_changed', {
                      values: { date: changedDate(file.modifiedAt ?? file.sortedAt) },
                    })}
              >
                {#snippet action()}
                  {#if file.viewable}
                    <Button
                      label="{$t('frameleaf_found_download')} {file.fileName}"
                      onclick={() => downloadUrl(foundFileUrl(file.id), file.fileName)}
                    >
                      {$t('frameleaf_found_download')}
                    </Button>
                  {/if}
                {/snippet}
              </Item>
            {/each}
          </ItemList>
          <div class="foot">
            {#if leftoverList.nextCursor}
              <Button disabled={working} onclick={() => void showMoreLeftovers()}>
                {$t('frameleaf_files_show_more', {
                  values: { count: Math.max(leftovers - leftoverList.items.length, 0) },
                })}
              </Button>
            {/if}
            <Button variant="danger" disabled={working} onclick={() => (removingLeftovers = true)}>
              {$t('frameleaf_found_leftovers_remove_all', { values: { count: leftovers } })}
            </Button>
          </div>
        {/if}
      {:else}
        {@const list = lists[tab]}
        {#if list.items.length === 0}
          <div class="empty"><EmptyRow title={$t('frameleaf_found_empty')} /></div>
        {:else}
          {@render grid(list.items, tab === 'left')}
          {#if tab === 'left'}
            <p class="left-hint">{$t('frameleaf_found_left_hint')}</p>
          {/if}
          {#if list.nextCursor || tab === 'spare'}
            <div class="foot">
              {#if list.nextCursor}
                <Button disabled={working} onclick={() => void showMore(tab as Listed)}>
                  {$t('frameleaf_files_show_more', {
                    values: { count: Math.max(totals[tab] - list.items.length, 0) },
                  })}
                </Button>
              {/if}
              {#if tab === 'spare'}
                <Button variant="danger" disabled={working} onclick={() => (asking = true)}>
                  {$t('frameleaf_found_spare_delete', { values: { count: spare } })}
                </Button>
              {/if}
            </div>
          {/if}
        {/if}
      {/if}
    </Section>
  </div>

  {#if tidied && tidied.previews + tidied.sidecars > 0}
    <Section title={$t('frameleaf_found_tidied_title')} description={$t('frameleaf_found_tidied_description')}>
      <ItemList>
        {#if tidied.previews > 0}
          <Item
            icon={mdiImageSizeSelectLarge}
            quiet
            name={$t('frameleaf_found_tidied_previews', { values: { count: tidied.previews } })}
            detail={$t('frameleaf_found_tidied_previews_detail')}
            tone="good"
            status={$t('frameleaf_found_tidied_previews_status')}
            note={$t('frameleaf_found_tidied_previews_note', { values: { size: size(tidied.previewSizeInBytes) } })}
          />
        {/if}
        {#if tidied.sidecars > 0}
          <Item
            icon={mdiFileDocumentEditOutline}
            quiet
            name={$t('frameleaf_found_tidied_sidecars', { values: { count: tidied.sidecars } })}
            detail={$t('frameleaf_found_tidied_sidecars_detail')}
            tone="good"
            status={$t('frameleaf_found_tidied_sidecars_status')}
            note={$t('frameleaf_found_tidied_sidecars_note')}
          />
        {/if}
      </ItemList>
    </Section>
  {/if}

  {#if care}
    <Section title={$t('frameleaf_files_auto_title')} description={$t('frameleaf_found_auto_description')}>
      <ItemList>
        <Item
          icon={mdiImageSyncOutline}
          name={$t('frameleaf_found_auto_put_back_name')}
          detail={(care.putBackFoundFiles ?? true)
            ? $t('frameleaf_found_auto_put_back_on')
            : $t('frameleaf_found_auto_put_back_off')}
        >
          {#snippet measure()}
            <Switch
              label={$t('frameleaf_found_auto_put_back_name')}
              checked={care.putBackFoundFiles ?? true}
              {held}
              onChange={setPutBack}
            />
          {/snippet}
        </Item>
        <Item
          icon={mdiImageSizeSelectLarge}
          name={$t('frameleaf_found_auto_previews_name')}
          detail={$t('frameleaf_found_auto_previews_detail')}
        >
          {#snippet measure()}
            <Switch
              label={$t('frameleaf_found_auto_previews_name')}
              checked={care.clearGonePreviews ?? true}
              {held}
              onChange={setClearPreviews}
            />
          {/snippet}
        </Item>
      </ItemList>
    </Section>
  {/if}

  <Notice icon={mdiShieldCheckOutline} title={$t('frameleaf_found_pledge')}>
    {$t('frameleaf_found_pledge_detail')}
  </Notice>

  {#if openId}
    {#key openId}
      <FoundFileStory id={openId} {users} onDone={storyDone} onClose={closeStory} />
    {/key}
  {/if}

  {#if asking}
    <Dialog
      title={$t('frameleaf_found_spare_ask_title', { values: { count: spare } })}
      closeLabel={$t('close')}
      bind:open={asking}
    >
      <p class="ask">{$t('frameleaf_found_spare_ask_body')}</p>
      <p class="ask is-quiet">
        {$t('frameleaf_found_spare_ask_note', { values: { size: size(summary?.spareSizeInBytes ?? 0) } })}
      </p>
      {#snippet actions()}
        <Button initialFocus onclick={() => (asking = false)}>{$t('cancel')}</Button>
        <Button variant="danger" onclick={() => void deleteSpares()}>
          {$t('frameleaf_found_spare_ask_confirm', { values: { count: spare } })}
        </Button>
      {/snippet}
    </Dialog>
  {/if}

  {#if removingLeftovers}
    <Dialog
      title={$t('frameleaf_found_leftovers_ask_title', { values: { count: leftovers } })}
      closeLabel={$t('close')}
      bind:open={removingLeftovers}
    >
      <p class="ask">{$t('frameleaf_found_leftovers_ask_body')}</p>
      <p class="ask is-quiet">
        {$t('frameleaf_found_leftovers_ask_note', { values: { size: size(summary?.leftoverSizeInBytes ?? 0) } })}
      </p>
      {#snippet actions()}
        <Button initialFocus onclick={() => (removingLeftovers = false)}>{$t('cancel')}</Button>
        {#if leftoverList.items.some((file) => file.viewable)}
          <Button onclick={() => downloadUrl(foundLeftoversArchiveUrl(), LEFTOVERS_ARCHIVE)}>
            {$t('frameleaf_found_leftovers_ask_download')}
          </Button>
        {/if}
        <Button variant="danger" onclick={() => void deleteLeftovers()}>
          {$t('frameleaf_found_leftovers_ask_confirm', { values: { count: leftovers } })}
        </Button>
      {/snippet}
    </Dialog>
  {/if}
</KitPage>

<style>
  /* care.css `.care-found-grid`: the photos first, as a visual-led grid of tiles. */
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
    gap: var(--fl-space-4);
    margin: 0;
    padding: 0 0 var(--fl-space-4);
    list-style: none;
  }
  .tile {
    display: grid;
    gap: var(--fl-space-1);
    width: 100%;
    padding: 0;
    color: inherit;
    font: inherit;
    text-align: start;
    background: none;
    border: 0;
    border-radius: var(--fl-radius-control);
    cursor: pointer;
  }
  .tile:focus-visible {
    outline: 2px solid var(--fl-accent);
    outline-offset: 3px;
  }
  .tile-when {
    font-size: var(--fl-font-callout);
    font-weight: 500;
  }
  .tile-filename {
    overflow: hidden;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    opacity: 0.75;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tile-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    margin-top: var(--fl-space-2);
  }
  .left-hint {
    margin: 0 0 var(--fl-space-4);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  /* care.css `.care-found-picture`. */
  .picture {
    position: relative;
    display: grid;
    place-items: center;
    aspect-ratio: 4 / 3;
    overflow: hidden;
    color: var(--fl-muted);
    background: var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .picture img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .play-badge {
    position: absolute;
    right: 6px;
    bottom: 6px;
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    border-radius: var(--fl-radius-pill);
    background: color-mix(in srgb, var(--fl-canvas) 82%, transparent);
    color: var(--fl-text);
  }
  .picture.is-private {
    place-content: center;
    justify-items: center;
    gap: var(--fl-space-1);
    padding: var(--fl-space-2);
    font-size: var(--fl-font-small);
    text-align: center;
  }
  /* Flat hairline-separated groups inside the section (no nested boxes-in-boxes). */
  .groups {
    display: grid;
    margin: 0;
    padding: 0 0 var(--fl-space-4);
    list-style: none;
  }
  .same-others-note {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-2);
    margin-top: var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .same-others-note :global(svg) {
    flex: none;
    margin-top: var(--fl-space-half);
  }
  .group {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: var(--fl-space-4);
    padding: var(--fl-space-4) 0;
    border-top: 1px solid var(--fl-border);
  }
  .group-icon {
    display: grid;
    place-items: center;
    width: 44px;
    height: 44px;
    color: var(--fl-muted);
    background: var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .group-main {
    display: grid;
    gap: var(--fl-space-3);
    min-width: 0;
  }
  .group-main > span {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
    overflow-wrap: anywhere;
  }
  .group-main .grid {
    padding-bottom: 0;
  }
  /* care.css `.care-found-strip`. */
  .strip {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    align-items: center;
  }
  .strip img {
    width: 56px;
    height: 56px;
    object-fit: cover;
    background: var(--fl-border);
    border-radius: var(--fl-radius-control);
  }
  .strip span {
    padding: 0 var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .choices,
  .foot {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-3);
    align-items: end;
  }
  .foot {
    padding: var(--fl-space-4) 0 var(--fl-space-5);
    border-top: 1px solid var(--fl-border);
  }
  .tabbed :global(.kit-section > .heading > .action) {
    flex-shrink: 1;
    min-width: 0;
    max-width: 100%;
  }
  .tabbed :global(.segments) {
    flex-wrap: wrap;
    max-width: 100%;
  }
  .empty {
    padding-bottom: var(--fl-space-5);
  }
  .leftovers-hint {
    margin: 0 0 var(--fl-space-3);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  .ask {
    margin: 0 0 var(--fl-space-3);
  }
  .ask.is-quiet {
    color: var(--fl-muted);
    font-size: var(--fl-font-callout);
  }
  @media (max-width: 520px) {
    .grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .group {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
