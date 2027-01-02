<script lang="ts">
  /**
   * Things to fix (FL-366, after the approved prototype `settings-v2/care/fixes.jsx` `ThingsToFix`):
   * everything Frameleaf has found that needs a decision, in one list. It replaces Library care →
   * Repair suggestions, which was three switches and nothing else. Every account opens it: an
   * administrator sees the whole household, a member their own library.
   *
   * Each row says how many are waiting and opens its list. The two kinds of suggestion that can be
   * switched off (`libraryCare.livePhotoRepair`, `libraryCare.rawRecovery`) keep their switch on the
   * row, for administrators only: they are server settings. The look-alike switch is on Duplicates.
   *
   * The counts: for an administrator, the server's one source of findings (FL-520, a photo both
   * checkers report counted once, and the missing RAW originals to match); for a member, their own
   * Library Care queues. Look-alike groups and the Live Photo pairs found come from their own lists.
   *
   * FL-1338: "Fixed for you" is the Overview's own 7-day count (`getAttention().fileProblems.fixed`, an
   * administrator's reading), so the two screens never disagree about "this week". The hero's "{n} files need you"
   * is the Needs you list's total, the page its Review buttons open.
   */
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import type { KitTone } from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import TextLink from '$lib/components/frameleaf/settings/kit/TextLink.svelte';
  import { wrongDatesCount } from '$lib/frameleaf/date-doctor';
  import {
    fileProblemCounts,
    livePairsWaiting,
    lookingForLivePairs,
    thingsToFixCounts,
  } from '$lib/frameleaf/library-care';
  import { reviewGroupCount, reviewGroupsToReview } from '$lib/frameleaf/duplicate-group-count';
  import { processingFailureCounts } from '$lib/frameleaf/processing-failures';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { getSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { utilitiesUrl } from '$lib/frameleaf/utilities';
  import { authManager } from '$lib/managers/auth-manager.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import {
    FileProblemTab,
    getAttention,
    getFileProblems,
    getIntegrityOverview,
    getLivePhotoCandidates,
    getDuplicateReviewSummary,
    getRotationSuggestions,
    getSamePhotoSummary,
    getSummary,
    type DuplicateReviewSummaryDto,
    type IntegrityOverviewResponseDto,
    type LivePhotoCandidatesResponseDto,
    type MediaHealthSummaryResponseDto,
  } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAutoFix,
    mdiCalendarClock,
    mdiCheckCircleOutline,
    mdiChevronRight,
    mdiFileAlertOutline,
    mdiFileClockOutline,
    mdiFileQuestionOutline,
    mdiImageBrokenVariant,
    mdiImageMultipleOutline,
    mdiImageSearchOutline,
    mdiMotionPlayOutline,
    mdiRaw,
    mdiScreenRotation,
    mdiShieldAlertOutline,
    mdiWrenchOutline,
  } from '@mdi/js';
  import { t } from 'svelte-i18n';

  const isAdmin = $derived(authManager.user.isAdmin);
  const settingsDraft = getSystemConfigDraft();
  /** The switches are server settings: only an administrator, inside the settings page, has them. */
  const care = $derived(isAdmin ? settingsDraft?.draft.libraryCare : undefined);
  const held = $derived(featureFlagsManager.value.configFile);

  let summary = $state<MediaHealthSummaryResponseDto>();
  let integrity = $state<IntegrityOverviewResponseDto>();
  let live = $state<LivePhotoCandidatesResponseDto>();
  /** How many damaged or missing files Frameleaf fixed in the last 7 days (the Overview's count). */
  let fixedFiles = $state(0);
  /** How many are on the Needs you list. */
  let needsYou = $state(0);
  let loaded = $state(false);
  /** FL-862: files Frameleaf couldn't process, and how many of them are set aside. */
  let processing = $state<{ count: number; setAside: number }>();
  /** FL-943: photos the Date & Time Doctor thinks have the wrong date or zone; undefined when it can't be read. */
  let wrongDates = $state<number>();
  /** FL-2467: missing photos with candidate matches on the drive for the signed-in person. */
  let sameWaiting = $state(0);
  let sidewaysCount = $state<number>();

  /** FL-520: the one source of findings, or nothing when it cannot be read. */
  const overviewOf = async () => {
    try {
      return await getIntegrityOverview();
    } catch {
      return undefined;
    }
  };

  /** The file problems page's own total (FL-1337), so the hero and the page its buttons open always agree. */
  const totalOf = async (tab: FileProblemTab) => {
    try {
      return (await getFileProblems({ tab, take: 1 })).total;
    } catch {
      return 0;
    }
  };

  /** The Overview's count of what Frameleaf fixed in the last 7 days; it is an administrator's reading. */
  const fixedThisWeek = async () => {
    try {
      return (await getAttention()).fileProblems.fixed;
    } catch {
      return 0;
    }
  };

  /** FL-2130: the groups the review lists, which are this person's own; the server may take a while to count them. */
  let reviewLanes = $state<Pick<DuplicateReviewSummaryDto, 'same' | 'alike'>>();
  const lookAlikes = $derived(reviewLanes && reviewGroupCount(reviewLanes));
  let lookAlikesFailed = $state(false);
  $effect(() => {
    void (async () => {
      try {
        reviewLanes = await getDuplicateReviewSummary();
      } catch {
        lookAlikesFailed = true;
      }
    })();
  });

  $effect(() => {
    const admin = isAdmin;
    let current = true;
    loaded = false;
    void Promise.all([
      getSummary(admin ? { allAccounts: true } : {}).catch(() => undefined),
      admin ? overviewOf() : Promise.resolve(undefined),
      getLivePhotoCandidates().catch(() => undefined),
      admin ? fixedThisWeek() : Promise.resolve(0),
      totalOf(FileProblemTab.Needs),
      processingFailureCounts(),
      wrongDatesCount(),
      (async () => {
        try {
          return (await getSamePhotoSummary())?.total ?? 0;
        } catch {
          return 0;
        }
      })(),
      getRotationSuggestions()
        .then((result) => result.total)
        .catch(() => undefined),
    ]).then(([health, reports, pairs, fixed, needs, failures, dates, same, sideways]) => {
      if (!current) {
        return;
      }
      summary = health;
      integrity = reports;
      live = pairs;
      fixedFiles = fixed;
      needsYou = needs;
      processing = failures;
      wrongDates = dates;
      sameWaiting = same;
      sidewaysCount = sideways;
      loaded = true;
    });
    return () => {
      current = false;
    };
  });

  const queues = $derived(summary?.queues);
  // FL-520: one count per kind, from one source, for an administrator; a member's own queues otherwise.
  const problemCounts = $derived(fileProblemCounts(integrity, queues));
  const { missing, damaged, unreadable } = $derived(problemCounts);
  const rawToMatch = $derived(integrity?.rawToMatch);

  /** Whether Frameleaf looks for each switchable kind: the setting being edited, else what the server says. */
  const lookingForLive = $derived(lookingForLivePairs(care, live));
  const lookingForRaw = $derived(care ? care.rawRecovery : (summary?.care.rawRecovery ?? true));
  const pairs = $derived(livePairsWaiting(live, lookingForLive));

  const setLive = (value: boolean) => {
    const draft = settingsDraft?.draft;
    if (draft?.libraryCare) {
      draft.libraryCare.livePhotoRepair = value;
    }
  };
  const setRaw = (value: boolean) => {
    const draft = settingsDraft?.draft;
    if (draft?.libraryCare) {
      draft.libraryCare.rawRecovery = value;
    }
  };

  // FL-2235: the same counts Library care's "Things to fix" row shows.
  const { attention, suggestions } = $derived(
    thingsToFixCounts({
      problems: problemCounts,
      pairs,
      lookAlikes,
      wrongDates,
      samePhotos: sameWaiting,
      sideways: sidewaysCount,
    }),
  );
  const unprocessed = $derived(processing?.count ?? 0);

  const hero = $derived.by(() => {
    if (attention > 0) {
      // "need you" only when the Needs you list has them: a file someone kept as it is is not waiting for them
      const needing = fixedFiles > 0 && needsYou > 0;
      return {
        tone: 'warn' as const,
        icon: mdiShieldAlertOutline,
        title: needing
          ? $t('frameleaf_care_fix_fixed_hero_title', { values: { count: needsYou } })
          : $t('frameleaf_care_fix_hero_attention', { values: { count: attention } }),
        body: [
          needing
            ? $t('frameleaf_care_fix_fixed_hero_body', { values: { fixed: fixedFiles, missing, damaged } })
            : missing + damaged > 0
              ? $t('frameleaf_care_fix_hero_attention_body', { values: { missing, damaged } })
              : '',
          unreadable > 0 ? $t('frameleaf_care_files_unreadable_body', { values: { count: unreadable } }) : '',
          suggestions > 0 ? $t('frameleaf_care_fix_hero_also', { values: { count: suggestions } }) : '',
          unprocessed > 0 ? $t('frameleaf_care_fix_hero_process_also', { values: { count: unprocessed } }) : '',
          $t('frameleaf_care_fix_nothing_changes'),
        ]
          .filter(Boolean)
          .join(' '),
      };
    }
    if (unprocessed > 0) {
      return {
        tone: 'warn' as const,
        icon: mdiFileClockOutline,
        title: $t('frameleaf_processing_failure_hero', { values: { count: unprocessed } }),
        body: [
          $t('frameleaf_care_fix_hero_process_body'),
          suggestions > 0 ? $t('frameleaf_care_fix_hero_also', { values: { count: suggestions } }) : '',
        ]
          .filter(Boolean)
          .join(' '),
      };
    }
    if (suggestions > 0) {
      return {
        tone: 'good' as const,
        icon: mdiWrenchOutline,
        title: $t('frameleaf_care_fix_hero_waiting', { values: { count: suggestions } }),
        body: $t('frameleaf_care_fix_nothing_changes'),
      };
    }
    if (lookAlikes === undefined) {
      // "Nothing to fix" only once everything was read
      return {
        tone: 'quiet' as const,
        icon: mdiWrenchOutline,
        title: $t(lookAlikesFailed ? 'frameleaf_dupes_unread' : 'frameleaf_care_fix_loading'),
        body: undefined,
      };
    }
    return {
      tone: 'good' as const,
      icon: mdiCheckCircleOutline,
      title: $t('frameleaf_care_fix_hero_none'),
      body: $t('frameleaf_care_fix_hero_none_body'),
    };
  });

  type Row = {
    id: string;
    icon: string;
    name: string;
    detail: string;
    /** Undefined when the app keeps no count for this kind. */
    count?: number;
    unit: 'found' | 'waiting' | 'groups' | 'week' | 'files' | 'photos' | 'compare';
    note: string;
    tone: KitTone;
    /** The row's switch, for an administrator. */
    looking?: { on: boolean; set: (value: boolean) => void };
    /** Where Review goes; none when this reader has no list to open. */
    href?: string;
    duplicates?: boolean;
  };

  const rows = $derived.by((): Row[] => {
    // Damaged and missing files open their own page, which every account has (FL-1338).
    const needing = commandCenterUrl('care', 'files', { tab: FileProblemTab.Needs });
    const all: (Row | false)[] = [
      {
        id: 'missing',
        icon: mdiFileQuestionOutline,
        name: $t('frameleaf_care_fc_missing_name'),
        detail: $t('frameleaf_care_fc_missing_detail'),
        count: missing,
        unit: 'found',
        note: $t('frameleaf_care_fix_from_checks'),
        tone: 'warn',
        href: needing,
      },
      // FL-2467: near matches between found files and the signed-in person's missing photos.
      sameWaiting > 0 && {
        id: 'same-photo',
        icon: mdiImageSearchOutline,
        name: $t('frameleaf_same_photo_title'),
        detail: $t('frameleaf_same_photo_fixes_detail'),
        count: sameWaiting,
        unit: 'compare',
        note: $t('frameleaf_same_photo_fixes_note'),
        tone: 'warn',
        href: commandCenterUrl('care', 'same-photo'),
      },
      {
        id: 'damaged',
        icon: mdiFileAlertOutline,
        name: $t('frameleaf_care_fc_damaged_name'),
        detail: $t('frameleaf_care_fc_damaged_detail'),
        count: damaged,
        unit: 'found',
        note: $t('frameleaf_care_fix_from_checks'),
        tone: 'warn',
        href: needing,
      },
      unreadable > 0 && {
        id: 'unreadable',
        icon: mdiImageBrokenVariant,
        name: $t('frameleaf_care_files_unreadable_name'),
        detail: $t('frameleaf_care_files_unreadable_detail', { values: { count: unreadable } }),
        count: unreadable,
        unit: 'found',
        note: $t('frameleaf_care_fix_from_checks'),
        tone: 'warn',
        href: needing,
      },
      // FL-862: files Frameleaf couldn't finish (FL-845), including the ones set aside after 3 tries.
      {
        id: 'process',
        icon: mdiFileClockOutline,
        name: $t('frameleaf_care_fix_process_name'),
        detail: $t('frameleaf_care_fix_process_detail'),
        count: processing?.count,
        unit: 'files',
        note: processing?.setAside
          ? $t('frameleaf_care_fix_process_note', { values: { count: processing.setAside } })
          : '',
        tone: 'warn',
        href: commandCenterUrl('care', 'couldnt-process'),
      },
      // FL-943: the Date & Time Doctor (FL-912's findings), every account's own photos.
      {
        id: 'dates',
        icon: mdiCalendarClock,
        name: $t('frameleaf_date_doctor_row_name'),
        detail: $t('frameleaf_date_doctor_row_detail'),
        count: wrongDates,
        unit: 'photos',
        note: '',
        tone: 'warn',
        href: commandCenterUrl('care', 'dates'),
      },
      // FL-958: sideways or upside-down photos waiting for a one-tap rotation fix.
      {
        id: 'rotation',
        icon: mdiScreenRotation,
        name: $t('frameleaf_rotation_title'),
        detail: $t('frameleaf_rotation_row_detail'),
        count: sidewaysCount,
        unit: 'photos',
        note: '',
        tone: 'warn',
        href: commandCenterUrl('care', 'rotation'),
      },
      // the 7-day count is an administrator's reading, like the Overview it matches
      isAdmin && {
        id: 'fixed',
        icon: mdiAutoFix,
        name: $t('frameleaf_care_fix_fixed_name'),
        detail: $t('frameleaf_care_fix_fixed_detail'),
        count: fixedFiles,
        unit: 'week',
        note: '',
        tone: 'good',
        href: commandCenterUrl('care', 'files', { tab: FileProblemTab.Fixed }),
      },
      {
        id: 'live',
        icon: mdiMotionPlayOutline,
        name: $t('frameleaf_care_fix_live_name'),
        detail: $t('frameleaf_care_fix_live_detail'),
        count: pairs,
        unit: 'waiting',
        note: '',
        tone: 'warn',
        looking: { on: lookingForLive, set: setLive },
        href: utilitiesUrl('live-photos', { from: 'care' }),
      },
      // RAW originals are matched while missing files are searched for, which only an administrator can do.
      isAdmin && {
        id: 'raw',
        icon: mdiRaw,
        name: $t('frameleaf_care_fix_raw_name'),
        detail: $t('frameleaf_care_fix_raw_detail'),
        count: rawToMatch,
        unit: 'waiting',
        note: $t('frameleaf_care_fix_raw_note'),
        tone: 'warn',
        looking: { on: lookingForRaw, set: setRaw },
        href: utilitiesUrl('missing-media', { from: 'care' }),
      },
      {
        id: 'alike',
        icon: mdiImageMultipleOutline,
        name: $t('frameleaf_care_fix_alike_name'),
        detail: $t('frameleaf_care_fix_alike_detail'),
        count: lookAlikes,
        unit: 'groups',
        note: isAdmin ? $t('frameleaf_care_fix_alike_note') : '',
        tone: 'warn',
        href: utilitiesUrl('duplicates', { from: 'care' }),
        duplicates: isAdmin,
      },
    ];
    return all.filter((row): row is Row => row !== false);
  });

  const rowState = (row: Row): { tone: KitTone; status?: string; note?: string } => {
    if (row.looking && !row.looking.on) {
      return { tone: 'off', status: $t('frameleaf_care_fix_not_looking'), note: $t('frameleaf_care_fix_kept') };
    }
    if (row.id === 'alike' && row.count === undefined) {
      return { tone: 'off', status: lookAlikesFailed ? $t('frameleaf_dupes_unread') : undefined };
    }
    if (row.count === undefined) {
      return { tone: 'good', status: $t('frameleaf_care_fix_looking'), note: row.note || undefined };
    }
    if (row.count === 0) {
      return { tone: 'good', status: $t('frameleaf_care_fix_none'), note: row.note || undefined };
    }
    return {
      tone: row.tone,
      // FL-2321: the groups split as Duplicate review splits them, not all called look-alikes
      status:
        (row.id === 'alike' && reviewLanes && reviewGroupsToReview($t, reviewLanes)) ||
        $t(`frameleaf_care_fix_count_${row.unit}`, { values: { count: row.count } }),
      note: row.note || undefined,
    };
  };
</script>

<KitPage>
  <Hero
    tone={loaded ? hero.tone : 'quiet'}
    icon={hero.icon}
    title={loaded ? hero.title : $t('frameleaf_care_fix_loading')}
    body={loaded ? hero.body : undefined}
    label={$t('frameleaf_care_fix_title')}
  />

  <Section
    title={$t('frameleaf_care_fix_list_title')}
    description={care ? $t('frameleaf_care_fix_list_description') : $t('frameleaf_care_fix_list_description_member')}
  >
    <ItemList>
      {#each rows as row (row.id)}
        {@const state = rowState(row)}
        {@const off = !!row.looking && !row.looking.on}
        <Item
          icon={row.icon}
          {off}
          name={row.name}
          detail={row.detail}
          tone={loaded ? state.tone : 'off'}
          status={loaded ? state.status : undefined}
          note={loaded ? state.note : undefined}
        >
          {#snippet measure()}
            {#if care && row.looking}
              <Switch
                label={$t('frameleaf_care_fix_look_for', { values: { name: row.name } })}
                checked={row.looking.on}
                {held}
                onChange={row.looking.set}
              />
            {:else if row.duplicates}
              <TextLink href={commandCenterUrl('care', 'duplicates')}
                >{$t('frameleaf_care_fix_open_duplicates')}</TextLink
              >
            {/if}
          {/snippet}
          {#snippet action()}
            {#if row.href && !off && (row.count === undefined || row.count > 0)}
              {@const href = row.href}
              <Button
                label={$t('frameleaf_care_fix_review_named', { values: { name: row.name } })}
                onclick={() => goto(href)}
              >
                {$t('frameleaf_care_fix_review')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
              </Button>
            {/if}
          {/snippet}
        </Item>
      {/each}
    </ItemList>
  </Section>
</KitPage>
