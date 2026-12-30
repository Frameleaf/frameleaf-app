<script lang="ts">
  /**
   * Same Photo? (FL-2467, after prototype `settings-v2/care/same-photo.jsx`):
   * Missing photos beside found files on the drive that are probably them. Frameleaf never decides
   * these automatically: it groups them by evidence (Strong, Likely, Possible) and each person
   * answers for their own photos. Administrators see only anonymized counts of other people's
   * waiting pairs — never pictures, names, or file names.
   */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Dialog from '$lib/components/frameleaf/Dialog.svelte';
  import EmptyRow from '$lib/components/frameleaf/EmptyRow.svelte';
  import InlineError from '$lib/components/frameleaf/InlineError.svelte';
  import ListSkeleton from '$lib/components/frameleaf/ListSkeleton.svelte';
  import SegmentedControl from '$lib/components/frameleaf/SegmentedControl.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import Said from '$lib/components/frameleaf/settings/kit/Said.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import { backupWhen } from '$lib/frameleaf/backup-overview';
  import { formatDateTime } from '$lib/frameleaf/date-format';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { locale } from '$lib/stores/preferences.store';
  import { getAssetMediaUrl } from '$lib/utils';
  import { withBase } from '$lib/utils/base-path';
  import { getByteUnitString } from '$lib/utils/byte-units';
  import {
    AssetMediaSize,
    confirmAllStrongSamePhotos,
    confirmSamePhoto,
    getSamePhotoAnswered,
    getSamePhotoPairs,
    getSamePhotoSummary,
    rejectSamePhoto,
    SamePhotoBlockedReason,
    SamePhotoDecisionKind,
    SamePhotoGroup,
    undoSamePhotoBatch,
    undoSamePhotoDecision,
    type SamePhotoAnsweredListResponseDto,
    type SamePhotoCandidateFileDto,
    type SamePhotoPairDto,
    type SamePhotoSummaryResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiCheck,
    mdiCheckAll,
    mdiCheckCircleOutline,
    mdiChevronLeft,
    mdiChevronRight,
    mdiImageOffOutline,
    mdiImageSearchOutline,
    mdiInformationOutline,
    mdiLockOutline,
    mdiMinus,
    mdiShieldAlertOutline,
    mdiShieldCheckOutline,
  } from '@mdi/js';
  import { onMount } from 'svelte';
  import { t, type Translations } from 'svelte-i18n';

  const PAGE_SIZE = 50;
  type Tab = 'strong' | 'likely' | 'possible' | 'answered';
  type GroupTab = Exclude<Tab, 'answered'>;
  const GROUP_ENUM: Record<GroupTab, SamePhotoGroup> = {
    strong: SamePhotoGroup.Strong,
    likely: SamePhotoGroup.Likely,
    possible: SamePhotoGroup.Possible,
  };

  type PairList = { items: SamePhotoPairDto[]; total: number };
  const emptyList = (): PairList => ({ items: [], total: 0 });

  const isAdmin = $derived(authManager.user.isAdmin);

  let tab = $state<Tab>('strong');
  let summary = $state<SamePhotoSummaryResponseDto>();
  let lists = $state<Record<GroupTab, PairList>>({
    strong: emptyList(),
    likely: emptyList(),
    possible: emptyList(),
  });
  let answered = $state<SamePhotoAnsweredListResponseDto>({ batches: [], items: [], total: 0 });
  /** Selected candidate file index per missing assetId when multiple files may match. */
  let picked = $state<Record<string, number>>({});
  let loaded = $state(false);
  let failed = $state(false);
  let retrying = $state(false);
  let working = $state(false);
  let said = $state('');
  let lastAction = $state<{ words: string; undo: () => Promise<void> } | null>(null);
  let openAssetId = $state<string | null>(null);
  let askingStrong = $state(false);

  let loadRun = 0;
  const load = async () => {
    const run = ++loadRun;
    try {
      const [sum, strong, likely, possible, ans] = await Promise.all([
        getSamePhotoSummary(),
        getSamePhotoPairs({ group: SamePhotoGroup.Strong, take: PAGE_SIZE }),
        getSamePhotoPairs({ group: SamePhotoGroup.Likely, take: PAGE_SIZE }),
        getSamePhotoPairs({ group: SamePhotoGroup.Possible, take: PAGE_SIZE }),
        getSamePhotoAnswered({ take: PAGE_SIZE }),
      ]);
      if (run !== loadRun) {
        return;
      }
      summary = sum;
      lists = { strong, likely, possible };
      answered = ans;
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
  });

  const retry = async () => {
    retrying = true;
    await load();
    retrying = false;
  };

  const strongCount = $derived(summary?.strong ?? 0);
  const togetherCount = $derived(summary?.together ?? 0);
  const likelyCount = $derived(summary?.likely ?? 0);
  const possibleCount = $derived(summary?.possible ?? 0);
  const totalWaiting = $derived(summary?.total ?? 0);
  const answeredCount = $derived(summary?.answered ?? 0);
  const otherPeople = $derived(isAdmin ? summary?.otherPeople : null);

  const tabs = $derived([
    { value: 'strong', label: $t('frameleaf_same_photo_tab_strong', { values: { count: strongCount } }) },
    { value: 'likely', label: $t('frameleaf_same_photo_tab_likely', { values: { count: likelyCount } }) },
    { value: 'possible', label: $t('frameleaf_same_photo_tab_possible', { values: { count: possibleCount } }) },
    { value: 'answered', label: $t('frameleaf_same_photo_tab_answered', { values: { count: answeredCount } }) },
  ]);

  const SECTION: Record<Tab, { title: Translations; description: Translations }> = {
    strong: {
      title: 'frameleaf_same_photo_group_strong_title',
      description: 'frameleaf_same_photo_group_strong_description',
    },
    likely: {
      title: 'frameleaf_same_photo_group_likely_title',
      description: 'frameleaf_same_photo_group_likely_description',
    },
    possible: {
      title: 'frameleaf_same_photo_group_possible_title',
      description: 'frameleaf_same_photo_group_possible_description',
    },
    answered: {
      title: 'frameleaf_same_photo_group_answered_title',
      description: 'frameleaf_same_photo_group_answered_description',
    },
  };

  const currentList = $derived(tab === 'answered' ? emptyList() : lists[tab]);
  const openPair = $derived(
    openAssetId && tab !== 'answered' ? lists[tab].items.find((p) => p.assetId === openAssetId) : undefined,
  );
  const openIndex = $derived(openPair && tab !== 'answered' ? lists[tab].items.indexOf(openPair) : -1);

  const foundFileUrl = (file: Pick<SamePhotoCandidateFileDto, 'foundFileId' | 'addedAssetId'>, large = false) =>
    file.addedAssetId
      ? getAssetMediaUrl({ id: file.addedAssetId, size: large ? AssetMediaSize.Preview : AssetMediaSize.Thumbnail })
      : withBase(`/api/same-photo/files/${encodeURIComponent(file.foundFileId)}/file`);

  const missingPreviewUrl = (assetId: string, large = false) =>
    getAssetMediaUrl({ id: assetId, size: large ? AssetMediaSize.Preview : AssetMediaSize.Thumbnail });

  const pickedFile = (pair: SamePhotoPairDto) => pair.files[picked[pair.assetId] ?? 0] ?? pair.files[0];

  const formatDate = (iso: string | null) => {
    if (!iso) {
      return null;
    }
    try {
      return formatDateTime(
        iso,
        {
          day: 'numeric',
          month: 'short',
          year: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        },
        $locale,
      );
    } catch {
      return iso;
    }
  };

  const formatDimensions = (width: number | null, height: number | null) =>
    width && height ? `${width} × ${height}` : null;

  const formatSize = (bytes: number | null) => (bytes !== null ? getByteUnitString(bytes, $locale) : null);

  const when = (iso: string) => {
    const words = backupWhen(new Date(iso), { locale: $locale });
    return $t(words.key, { values: words.values });
  };

  const keepsSummary = (pair: SamePhotoPairDto) => {
    const parts: string[] = [];
    if (pair.keeps.albumCount > 0) {
      parts.push($t('frameleaf_same_photo_keeps_albums', { values: { count: pair.keeps.albumCount } }));
    }
    if (pair.keeps.personCount > 0) {
      parts.push($t('frameleaf_same_photo_keeps_people', { values: { count: pair.keeps.personCount } }));
    }
    if (pair.keeps.isEdited) {
      parts.push($t('frameleaf_same_photo_keeps_edited'));
    }
    if (pair.keeps.isFavorite) {
      parts.push($t('frameleaf_same_photo_keeps_favorite'));
    }
    return parts.join(' · ') || $t('frameleaf_same_photo_keeps_none');
  };

  const blockedMessage = (file: SamePhotoCandidateFileDto): string | null => {
    if (!file.added) {
      return null;
    }
    if (file.blockedReason === SamePhotoBlockedReason.InAlbum) {
      return file.blockedAlbumName
        ? $t('frameleaf_same_photo_added_blocked_album', { values: { album: file.blockedAlbumName } })
        : $t('frameleaf_same_photo_added_blocked_album_unnamed');
    }
    if (file.blockedReason === SamePhotoBlockedReason.Edited) {
      return $t('frameleaf_same_photo_added_blocked_edited');
    }
    if (file.blockedReason === SamePhotoBlockedReason.Favorited) {
      return $t('frameleaf_same_photo_added_blocked_favorited');
    }
    return $t('frameleaf_same_photo_added_note');
  };

  const evidenceItems = (file: SamePhotoCandidateFileDto) => {
    const items: Array<{ key: string; same: boolean; label: string }> = [];
    if (file.same.time !== undefined) {
      items.push({
        key: 'time',
        same: file.same.time,
        label: $t(file.same.time ? 'frameleaf_same_photo_ev_time_same' : 'frameleaf_same_photo_ev_time_diff'),
      });
    }
    if (file.same.camera !== undefined) {
      items.push({
        key: 'camera',
        same: file.same.camera,
        label: $t(file.same.camera ? 'frameleaf_same_photo_ev_camera_same' : 'frameleaf_same_photo_ev_camera_diff'),
      });
    }
    if (file.same.pixels !== undefined) {
      items.push({
        key: 'pixels',
        same: file.same.pixels,
        label: $t(file.same.pixels ? 'frameleaf_same_photo_ev_pixels_same' : 'frameleaf_same_photo_ev_pixels_diff'),
      });
    }
    if (file.same.name !== undefined) {
      items.push({
        key: 'name',
        same: file.same.name,
        label: $t(file.same.name ? 'frameleaf_same_photo_ev_name_same' : 'frameleaf_same_photo_ev_name_diff'),
      });
    }
    if (file.same.size === true) {
      items.push({
        key: 'size',
        same: true,
        label: $t('frameleaf_same_photo_ev_size_same'),
      });
    }
    return items;
  };

  const showMore = async () => {
    if (tab === 'answered') {
      return;
    }
    const current = lists[tab];
    working = true;
    try {
      const next = await getSamePhotoPairs({
        group: GROUP_ENUM[tab],
        skip: current.items.length,
        take: PAGE_SIZE,
      });
      lists[tab] = { items: [...current.items, ...next.items], total: next.total };
    } catch {
      said = $t('frameleaf_files_load_failed');
    } finally {
      working = false;
    }
  };

  const answerPair = async (pair: SamePhotoPairDto, kind: 'yes' | 'no') => {
    const file = pickedFile(pair);
    if (!file || working) {
      return;
    }
    if (kind === 'yes' && file.blockedReason) {
      return;
    }

    // Advance open dialog to next pair
    if (openAssetId === pair.assetId && tab !== 'answered') {
      const items = lists[tab].items;
      const idx = items.findIndex((p) => p.assetId === pair.assetId);
      openAssetId = items[idx + 1]?.assetId ?? items[idx - 1]?.assetId ?? null;
    }

    working = true;
    try {
      const decision =
        kind === 'yes'
          ? await confirmSamePhoto({
              samePhotoAnswerDto: { assetId: pair.assetId, foundFileId: file.foundFileId },
            })
          : await rejectSamePhoto({
              samePhotoAnswerDto: { assetId: pair.assetId, foundFileId: file.foundFileId },
            });
      said = '';
      lastAction = {
        words:
          kind === 'yes'
            ? $t('frameleaf_same_photo_confirmed_one', { values: { name: pair.fileName } })
            : $t('frameleaf_same_photo_rejected_one', { values: { name: pair.fileName } }),
        undo: () => undoOne(decision.id),
      };
      await load();
    } catch {
      said = $t('frameleaf_found_failed');
    } finally {
      working = false;
    }
  };

  const undoOne = async (decisionId: string) => {
    if (working) {
      return;
    }
    working = true;
    try {
      await undoSamePhotoDecision({ id: decisionId });
      lastAction = null;
      said = $t('frameleaf_same_photo_undone_one');
      await load();
    } catch {
      said = $t('frameleaf_found_failed');
    } finally {
      working = false;
    }
  };

  const confirmAllStrong = async () => {
    if (working) {
      return;
    }
    askingStrong = false;
    working = true;
    try {
      const result = await confirmAllStrongSamePhotos();
      said = '';
      if (result.confirmed > 0 && result.batchId) {
        const batchId = result.batchId;
        lastAction = {
          words: $t('frameleaf_same_photo_confirmed_many', { values: { count: result.confirmed } }),
          undo: () => undoBatch(batchId),
        };
      } else {
        said = $t('frameleaf_same_photo_empty_group');
      }
      await load();
    } catch {
      said = $t('frameleaf_found_failed');
    } finally {
      working = false;
    }
  };

  const undoBatch = async (batchId: string) => {
    if (working) {
      return;
    }
    working = true;
    try {
      await undoSamePhotoBatch({ id: batchId });
      lastAction = null;
      said = $t('frameleaf_same_photo_undone_many');
      await load();
    } catch {
      said = $t('frameleaf_found_failed');
    } finally {
      working = false;
    }
  };

  const hideBroken = (event: Event) => {
    (event.currentTarget as HTMLImageElement).hidden = true;
  };

  const heroTone = $derived<'quiet' | 'warn' | 'good'>(
    !loaded ? 'quiet' : failed || totalWaiting > 0 ? 'warn' : 'good',
  );
</script>

{#snippet shot(src: string | null, alt: string, large: boolean)}
  <span class="shot" class:is-empty={!src} class:is-large={large}>
    {#if src}
      <img {src} {alt} loading="lazy" onerror={hideBroken} />
    {:else}
      <Icon icon={mdiImageOffOutline} size="24" aria-hidden />
      <span>{$t('frameleaf_same_photo_no_preview')}</span>
    {/if}
  </span>
{/snippet}

<KitPage>
  <Said message={said} onDismiss={() => (said = '')} />

  {#if lastAction}
    <div aria-live="polite">
      <Notice tone="info" icon={mdiCheckCircleOutline} title={lastAction.words}>
        {#snippet action()}
          <Button disabled={working} onclick={() => void lastAction?.undo()}>{$t('undo')}</Button>
        {/snippet}
      </Notice>
    </div>
  {/if}

  <Hero
    tone={heroTone}
    icon={failed ? mdiShieldAlertOutline : totalWaiting > 0 ? mdiImageSearchOutline : mdiCheckCircleOutline}
    title={!loaded
      ? $t('frameleaf_care_fix_loading')
      : failed
        ? $t('frameleaf_files_load_failed')
        : totalWaiting > 0
          ? $t('frameleaf_same_photo_hero_waiting_title', { values: { count: totalWaiting } })
          : $t('frameleaf_same_photo_hero_clear_title')}
    body={!loaded || failed
      ? undefined
      : totalWaiting > 0
        ? $t('frameleaf_same_photo_hero_waiting_body')
        : $t('frameleaf_same_photo_hero_clear_body')}
    label={$t('frameleaf_same_photo_title')}
  >
    {#snippet actions()}
      {#if loaded && !failed && togetherCount > 0}
        <Button variant="primary" disabled={working} onclick={() => (askingStrong = true)}>
          <Icon icon={mdiCheckAll} size="16" aria-hidden />
          {$t('frameleaf_same_photo_confirm_strong_button', { values: { count: togetherCount } })}
        </Button>
      {/if}
    {/snippet}
  </Hero>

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
        <div class="empty">
          <InlineError compact message={$t('frameleaf_state_load_failed_body')} onRetry={retry} {retrying} />
        </div>
      {:else if tab === 'answered'}
        {#if answered.batches.length === 0 && answered.items.length === 0}
          <div class="empty"><EmptyRow title={$t('frameleaf_same_photo_empty_answered')} /></div>
        {:else}
          <ItemList>
            {#each answered.batches as batch (batch.batchId)}
              <Item
                icon={mdiCheckAll}
                name={$t('frameleaf_same_photo_batch_name', { values: { count: batch.count } })}
                detail={$t('frameleaf_same_photo_batch_detail')}
                tone="good"
                status={$t('frameleaf_same_photo_status_confirmed')}
                note={when(batch.decidedAt)}
              >
                {#snippet action()}
                  <Button disabled={working} onclick={() => void undoBatch(batch.batchId)}>
                    {$t('frameleaf_same_photo_undo_all')}
                  </Button>
                {/snippet}
              </Item>
            {/each}
            {#each answered.items as item (item.id)}
              <Item
                name={item.assetFileName}
                detail={$t('frameleaf_same_photo_answered_detail', { values: { name: item.foundFileName } })}
                tone={item.decision === SamePhotoDecisionKind.Confirmed ? 'good' : 'off'}
                status={$t(
                  item.decision === SamePhotoDecisionKind.Confirmed
                    ? 'frameleaf_same_photo_status_confirmed'
                    : 'frameleaf_same_photo_status_rejected',
                )}
                note={when(item.decidedAt)}
              >
                {#snippet action()}
                  <Button
                    disabled={working}
                    label={$t('frameleaf_same_photo_undo_for', { values: { name: item.assetFileName } })}
                    onclick={() => void undoOne(item.id)}
                  >
                    {$t('undo')}
                  </Button>
                {/snippet}
              </Item>
            {/each}
          </ItemList>
        {/if}
      {:else if currentList.items.length === 0}
        <div class="empty"><EmptyRow title={$t('frameleaf_same_photo_empty_group')} /></div>
      {:else}
        <ul class="pairs">
          {#each currentList.items as pair (pair.assetId)}
            {@const file = pickedFile(pair)}
            {@const note = blockedMessage(file)}
            <li class="pair" aria-label={pair.fileName}>
              <button
                type="button"
                class="shots"
                aria-label={$t('frameleaf_same_photo_compare_aria', { values: { name: pair.fileName } })}
                onclick={() => (openAssetId = pair.assetId)}
              >
                <span>
                  {@render shot(
                    pair.hasPreview ? missingPreviewUrl(pair.assetId) : null,
                    $t('frameleaf_same_photo_saved_preview_alt', { values: { name: pair.fileName } }),
                    false,
                  )}
                  <small>{$t('frameleaf_same_photo_missing_label')}</small>
                  <strong>{pair.fileName}</strong>
                  <span>{keepsSummary(pair)}</span>
                </span>
                <span>
                  {@render shot(
                    foundFileUrl(file),
                    $t('frameleaf_same_photo_found_file_alt', { values: { name: file.fileName } }),
                    false,
                  )}
                  <small>{$t('frameleaf_same_photo_found_label')}</small>
                  <strong>{file.fileName}</strong>
                  <span>{file.displayPath}</span>
                </span>
              </button>

              {#if pair.files.length > 1}
                <fieldset class="choice">
                  <legend>{$t('frameleaf_same_photo_choose_file', { values: { count: pair.files.length } })}</legend>
                  {#each pair.files as candidate, idx (candidate.foundFileId)}
                    <label>
                      <input
                        type="radio"
                        name={`file-${pair.assetId}`}
                        checked={(picked[pair.assetId] ?? 0) === idx}
                        onchange={() => (picked = { ...picked, [pair.assetId]: idx })}
                      />
                      <span>
                        {candidate.displayPath}
                        {#if candidate.facts.sizeInBytes !== null}
                          · {formatSize(candidate.facts.sizeInBytes)}
                        {/if}
                      </span>
                    </label>
                  {/each}
                </fieldset>
              {/if}

              <ul class="evidence" aria-label={$t('frameleaf_same_photo_evidence_label')}>
                {#each evidenceItems(file) as ev (ev.key)}
                  <li class:is-same={ev.same}>
                    <Icon icon={ev.same ? mdiCheck : mdiMinus} size="14" aria-hidden />
                    {ev.label}
                  </li>
                {/each}
              </ul>

              {#if note}
                <p class="note">
                  <Icon icon={file.blockedReason ? mdiLockOutline : mdiInformationOutline} size="16" aria-hidden />
                  <span>{note}</span>
                </p>
              {/if}

              <div class="actions">
                <Button
                  variant="primary"
                  disabled={working || Boolean(file.blockedReason)}
                  label={$t('frameleaf_same_photo_yes_aria', { values: { name: pair.fileName } })}
                  onclick={() => void answerPair(pair, 'yes')}
                >
                  {$t('frameleaf_same_photo_yes')}
                </Button>
                <Button
                  disabled={working}
                  label={$t('frameleaf_same_photo_no_aria', { values: { name: pair.fileName } })}
                  onclick={() => void answerPair(pair, 'no')}
                >
                  {$t('frameleaf_same_photo_no')}
                </Button>
                <Button
                  label={$t('frameleaf_same_photo_compare_aria', { values: { name: pair.fileName } })}
                  onclick={() => (openAssetId = pair.assetId)}
                >
                  {$t('frameleaf_same_photo_compare')}
                </Button>
              </div>
            </li>
          {/each}
        </ul>
        {#if currentList.total > currentList.items.length}
          <div class="foot">
            <Button disabled={working} onclick={() => void showMore()}>
              {$t('frameleaf_files_show_more', { values: { count: currentList.total - currentList.items.length } })}
            </Button>
          </div>
        {/if}
      {/if}
    </Section>
  </div>

  {#if otherPeople && otherPeople.pairCount > 0}
    <Section
      title={$t('frameleaf_same_photo_others_title')}
      description={$t('frameleaf_same_photo_others_description')}
    >
      <ItemList>
        <Item
          icon={mdiLockOutline}
          quiet
          name={$t('frameleaf_same_photo_others_row_name', { values: { people: otherPeople.peopleCount } })}
          detail={$t('frameleaf_same_photo_others_row_detail')}
          tone="warn"
          status={$t('frameleaf_same_photo_others_row_status', { values: { count: otherPeople.pairCount } })}
        />
      </ItemList>
    </Section>
  {/if}

  <Notice icon={mdiShieldCheckOutline} title={$t('frameleaf_same_photo_pledge_title')}>
    {$t('frameleaf_same_photo_pledge_body')}
  </Notice>

  {#if openPair}
    {@const file = pickedFile(openPair)}
    {@const note = blockedMessage(file)}
    {@const factRows = [
      {
        label: $t('frameleaf_same_photo_fact_name'),
        left: openPair.fileName,
        right: file.fileName,
        same: file.same.name === true,
      },
      {
        label: $t('frameleaf_same_photo_fact_taken'),
        left: formatDate(openPair.facts.takenAt),
        right: formatDate(file.facts.takenAt),
        same: file.same.time === true,
      },
      {
        label: $t('frameleaf_same_photo_fact_camera'),
        left: openPair.facts.camera,
        right: file.facts.camera,
        same: file.same.camera === true,
      },
      {
        label: $t('frameleaf_same_photo_fact_dimensions'),
        left: formatDimensions(openPair.facts.width, openPair.facts.height),
        right: formatDimensions(file.facts.width, file.facts.height),
        same: file.same.pixels === true,
      },
      {
        label: $t('frameleaf_same_photo_fact_size'),
        left: formatSize(openPair.facts.sizeInBytes),
        right: formatSize(file.facts.sizeInBytes),
        same: file.same.size === true,
      },
    ]}
    <Dialog
      title={$t('frameleaf_same_photo_title')}
      closeLabel={$t('close')}
      open={true}
      wide
      onRequestClose={() => (openAssetId = null)}
      onClosed={() => (openAssetId = null)}
    >
      <div class="compare">
        <div class="compare-shots">
          <figure>
            {@render shot(
              openPair.hasPreview ? missingPreviewUrl(openPair.assetId, true) : null,
              $t('frameleaf_same_photo_saved_preview_alt', { values: { name: openPair.fileName } }),
              true,
            )}
            <figcaption>{$t('frameleaf_same_photo_compare_missing_caption')}</figcaption>
          </figure>
          <figure>
            {@render shot(
              foundFileUrl(file, true),
              $t('frameleaf_same_photo_found_file_alt', { values: { name: file.fileName } }),
              true,
            )}
            <figcaption>
              {$t('frameleaf_same_photo_compare_found_caption', { values: { path: file.displayPath } })}
            </figcaption>
          </figure>
        </div>

        {#if openPair.files.length > 1}
          <fieldset class="choice">
            <legend>{$t('frameleaf_same_photo_choose_file', { values: { count: openPair.files.length } })}</legend>
            {#each openPair.files as candidate, idx (candidate.foundFileId)}
              <label>
                <input
                  type="radio"
                  name={`dialog-file-${openPair.assetId}`}
                  checked={(picked[openPair.assetId] ?? 0) === idx}
                  onchange={() => (picked = { ...picked, [openPair.assetId]: idx })}
                />
                <span>
                  {candidate.displayPath}
                  {#if candidate.facts.sizeInBytes !== null}
                    · {formatSize(candidate.facts.sizeInBytes)}
                  {/if}
                </span>
              </label>
            {/each}
          </fieldset>
        {/if}

        <table class="facts">
          <thead>
            <tr>
              <th scope="col"><span class="sr-only">{$t('frameleaf_same_photo_fact_detail')}</span></th>
              <th scope="col">{$t('frameleaf_same_photo_missing_label')}</th>
              <th scope="col">{$t('frameleaf_same_photo_found_label')}</th>
            </tr>
          </thead>
          <tbody>
            {#each factRows as row (row.label)}
              <tr>
                <th scope="row">{row.label}</th>
                <td>{row.left ?? $t('frameleaf_same_photo_not_known')}</td>
                <td>
                  {row.right ?? $t('frameleaf_same_photo_not_known')}
                  {#if row.same}
                    <span class="tick">
                      <Icon icon={mdiCheck} size="14" aria-hidden />
                      {$t('frameleaf_same_photo_same_tick')}
                    </span>
                  {/if}
                </td>
              </tr>
            {/each}
          </tbody>
        </table>

        {#if note}
          <p class="note">
            <Icon icon={file.blockedReason ? mdiLockOutline : mdiInformationOutline} size="16" aria-hidden />
            <span>{note}</span>
          </p>
        {/if}

        <p class="dialog-quiet">
          {$t('frameleaf_same_photo_compare_footer', {
            values: {
              keeps: keepsSummary(openPair),
              index: openIndex + 1,
              total: currentList.total,
            },
          })}
        </p>
      </div>

      {#snippet actions()}
        <Button
          label={$t('previous')}
          disabled={openIndex <= 0}
          onclick={() => (openAssetId = currentList.items[openIndex - 1]?.assetId ?? null)}
        >
          <Icon icon={mdiChevronLeft} size="16" aria-hidden />
        </Button>
        <Button
          label={$t('next')}
          disabled={openIndex < 0 || openIndex >= currentList.items.length - 1}
          onclick={() => (openAssetId = currentList.items[openIndex + 1]?.assetId ?? null)}
        >
          <Icon icon={mdiChevronRight} size="16" aria-hidden />
        </Button>
        <Button disabled={working} onclick={() => void answerPair(openPair, 'no')}>
          {$t('frameleaf_same_photo_no')}
        </Button>
        <Button
          variant="primary"
          disabled={working || Boolean(file.blockedReason)}
          onclick={() => void answerPair(openPair, 'yes')}
        >
          {$t('frameleaf_same_photo_yes')}
        </Button>
      {/snippet}
    </Dialog>
  {/if}

  {#if askingStrong}
    <Dialog
      title={$t('frameleaf_same_photo_confirm_strong_title', { values: { count: togetherCount } })}
      closeLabel={$t('close')}
      bind:open={askingStrong}
    >
      <p class="dialog-text">{$t('frameleaf_same_photo_confirm_strong_body')}</p>
      {#if strongCount > togetherCount}
        <p class="dialog-text">
          {$t('frameleaf_same_photo_confirm_strong_skipped', {
            values: { count: strongCount - togetherCount },
          })}
        </p>
      {/if}
      <p class="dialog-quiet">{$t('frameleaf_same_photo_confirm_strong_undo_note')}</p>
      {#snippet actions()}
        <Button initialFocus onclick={() => (askingStrong = false)}>{$t('cancel')}</Button>
        <Button variant="primary" disabled={working} onclick={() => void confirmAllStrong()}>
          {$t('frameleaf_same_photo_confirm_strong_confirm', { values: { count: togetherCount } })}
        </Button>
      {/snippet}
    </Dialog>
  {/if}
</KitPage>

<style>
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
  .pairs {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 420px), 1fr));
    gap: var(--fl-space-6) var(--fl-space-6);
    margin: 0;
    padding: 0 0 var(--fl-space-5);
    list-style: none;
  }
  .pair {
    display: flex;
    flex-direction: column;
    gap: var(--fl-space-3);
    padding: var(--fl-space-4) 0 0;
    border-top: 1px solid var(--fl-border);
  }
  .shots {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--fl-space-3);
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    text-align: start;
    cursor: pointer;
  }
  .shots:focus-visible {
    outline: 2px solid var(--fl-accent);
    outline-offset: 3px;
    border-radius: var(--fl-radius-control);
  }
  .shots > span {
    display: grid;
    align-content: start;
    gap: var(--fl-space-1);
    min-width: 0;
  }
  .shots small,
  .shots strong + span {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .shots small {
    margin-top: var(--fl-space-1);
  }
  .shots strong {
    font-size: var(--fl-font-callout);
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .shot {
    position: relative;
    display: block;
    aspect-ratio: 4 / 3;
    border-radius: var(--fl-radius-control);
    overflow: hidden;
    background: var(--fl-border);
  }
  .shot img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .shot.is-large img {
    object-fit: contain;
  }
  .shot.is-empty {
    display: grid;
    place-content: center;
    justify-items: center;
    gap: var(--fl-space-2);
    padding: var(--fl-space-2);
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    text-align: center;
  }
  .evidence {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-1) var(--fl-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .evidence li,
  .tick {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-1);
  }
  .evidence .is-same :global(svg),
  .tick {
    color: var(--fl-accent);
  }
  .tick {
    margin-inline-start: var(--fl-space-3);
    font-size: var(--fl-font-small);
  }
  .note {
    display: flex;
    align-items: flex-start;
    gap: var(--fl-space-2);
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .note :global(svg) {
    flex: none;
    margin-top: var(--fl-space-half);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--fl-space-2);
    margin-top: auto;
  }
  .choice {
    display: grid;
    gap: var(--fl-space-1);
    margin: 0;
    padding: 0;
    border: 0;
    font-size: var(--fl-font-small);
  }
  .choice legend {
    padding: 0 0 var(--fl-space-1);
    color: var(--fl-muted);
  }
  .choice label {
    display: flex;
    align-items: center;
    gap: var(--fl-space-2);
    min-height: 24px;
    cursor: pointer;
  }
  .foot {
    padding: 0 0 var(--fl-space-5);
  }
  .compare {
    display: grid;
    gap: var(--fl-space-4);
  }
  .compare-shots {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--fl-space-3);
  }
  .compare-shots figure {
    display: grid;
    gap: var(--fl-space-2);
    margin: 0;
  }
  .compare-shots figcaption {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
  .facts {
    width: 100%;
    border-collapse: collapse;
    font-size: var(--fl-font-callout);
  }
  .facts th,
  .facts td {
    padding: var(--fl-space-2) var(--fl-space-3) var(--fl-space-2) 0;
    border-bottom: 1px solid var(--fl-border);
    text-align: start;
    overflow-wrap: anywhere;
  }
  .facts th {
    color: var(--fl-muted);
    font-weight: 400;
    overflow-wrap: normal;
  }
  .dialog-text {
    margin: 0 0 var(--fl-space-3);
    font-size: var(--fl-font-callout);
    line-height: 1.5;
  }
  .dialog-quiet {
    margin: 0;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    line-height: 1.5;
  }
  @media (max-width: 640px) {
    .compare-shots {
      gap: var(--fl-space-2);
    }
    .tick {
      margin-inline-start: 0;
    }
  }
</style>
