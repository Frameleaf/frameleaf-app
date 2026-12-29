<script lang="ts">
  /**
   * Search and recognition progress (FL-366, after the approved prototype `settings-v2/care/fixes.jsx`
   * `Progress`): what Frameleaf still has to read in the photos, one line per feature, and "Finish
   * now" when work is held. It replaces Library care → Enrichment completeness (two switches, a
   * paragraph and two buttons).
   *
   * The counts are the work queues the Job manager shows (`getQueues`): what is queued or being read
   * for each feature, plus Library Care's count of photos whose details have not been read yet. A
   * paused queue is the one held-up state the app knows; "Finish now" resumes it the way the Job
   * manager does, or queues the photo details still to read.
   *
   * FL-521: Visual search, Faces, Text in photos, Descriptions and Locked detection say "N of M read"
   * from the server (`getLibraryProgress`), with roughly how long the rest takes at the recent rate.
   * When the work is sent to another computer that cannot take it now, the row and the answer say
   * "Waiting for a computer" and name it (`getMlCapabilities`), with a way to Computers.
   *
   * The two switches are today's settings in the prototype's words: "Keep what I wrote myself"
   * (`libraryCare.manualMetadata`) and "Redo only what changed" (`libraryCare.incrementalEnrichment`).
   */
  import { goto } from '$app/navigation';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Hero from '$lib/components/frameleaf/settings/kit/Hero.svelte';
  import Item from '$lib/components/frameleaf/settings/kit/Item.svelte';
  import ItemList from '$lib/components/frameleaf/settings/kit/ItemList.svelte';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Meter from '$lib/components/frameleaf/settings/kit/Meter.svelte';
  import Notice from '$lib/components/frameleaf/settings/kit/Notice.svelte';
  import type { KitTone } from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import Row from '$lib/components/frameleaf/settings/kit/Row.svelte';
  import Said from '$lib/components/frameleaf/settings/kit/Said.svelte';
  import Section from '$lib/components/frameleaf/settings/kit/Section.svelte';
  import Switch from '$lib/components/frameleaf/settings/kit/Switch.svelte';
  import { isFeatureOff, jobCounts, jobQueue } from '$lib/frameleaf/job-queues';
  import { aboutTime, FEATURE_WORKLOAD, waitingFor } from '$lib/frameleaf/library-progress';
  import { backupWhen } from '$lib/frameleaf/backup-overview';
  import { locale } from '$lib/stores/preferences.store';
  import { pausedTitle, queueFacts, queueLeft, workStatus } from '$lib/frameleaf/work-status';
  import { commandCenterUrl } from '$lib/frameleaf/settings-areas';
  import { requireSystemConfigDraft } from '$lib/frameleaf/system-config-draft.svelte';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import { handleResumeQueue } from '$lib/services/queue.service';
  import { handleError } from '$lib/utils/handle-error';
  import {
    getLibraryProgress,
    getMlCapabilities,
    getQueues,
    getSummary,
    LibraryProgressFeature,
    QueueCommand,
    QueueName,
    runQueueCommandLegacy,
    runQueueOnOne,
    type LibraryProgressResponseDto,
    type MlCapabilitiesResponseDto,
    type QueueResponseDto,
  } from '@frameleaf/sdk';
  import { Icon, toastManager } from '@frameleaf/ui';
  import RunOneDialog from '$lib/components/frameleaf/RunOneDialog.svelte';
  import {
    mdiAlertCircleOutline,
    mdiCameraOutline,
    mdiCheckCircleOutline,
    mdiChevronRight,
    mdiCommentTextOutline,
    mdiDesktopTowerMonitor,
    mdiEyeOffOutline,
    mdiFaceRecognition,
    mdiImageMultipleOutline,
    mdiImageSearchOutline,
    mdiPlayOutline,
    mdiProgressClock,
    mdiTextRecognition,
  } from '@mdi/js';
  import { onMount } from 'svelte';
  import type { Translations } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';

  type Props = {
    /** How often the counts are read again; tests shorten it. */
    pollMs?: number;
  };
  let { pollMs = 5000 }: Props = $props();

  type FeatureId = 'search' | 'faces' | 'text' | 'captions' | 'locked' | 'details' | 'alike';
  type Feature = {
    id: FeatureId;
    icon: string;
    queues: QueueName[];
    href?: string;
    /** FL-521: the server counts how far this feature has got. */
    counted?: LibraryProgressFeature;
  };

  /** In the prototype's order, with the photo details every other feature starts from. */
  const FEATURES: readonly Feature[] = [
    {
      id: 'search',
      icon: mdiImageSearchOutline,
      queues: [QueueName.SmartSearch],
      href: commandCenterUrl('intelligence', 'smart-search'),
      counted: LibraryProgressFeature.Search,
    },
    {
      id: 'faces',
      icon: mdiFaceRecognition,
      queues: [QueueName.FaceDetection, QueueName.FacialRecognition, QueueName.PetRecognition],
      href: commandCenterUrl('intelligence', 'faces'),
      counted: LibraryProgressFeature.Faces,
    },
    {
      id: 'text',
      icon: mdiTextRecognition,
      queues: [QueueName.Ocr],
      href: commandCenterUrl('intelligence', 'documents'),
      counted: LibraryProgressFeature.Text,
    },
    {
      id: 'captions',
      icon: mdiCommentTextOutline,
      queues: [QueueName.ImageDescription],
      href: commandCenterUrl('intelligence', 'descriptions'),
      counted: LibraryProgressFeature.Captions,
    },
    {
      id: 'locked',
      icon: mdiEyeOffOutline,
      queues: [QueueName.NsfwDetection],
      href: commandCenterUrl('intelligence', 'sensitive-detection'),
      counted: LibraryProgressFeature.Locked,
    },
    { id: 'details', icon: mdiCameraOutline, queues: [QueueName.MetadataExtraction] },
    {
      id: 'alike',
      icon: mdiImageMultipleOutline,
      queues: [QueueName.DuplicateDetection, QueueName.VideoDuplicateDetection],
      href: commandCenterUrl('care', 'duplicates'),
    },
  ];
  const words = (id: FeatureId, part: string) => $t(`frameleaf_care_prog_${id}_${part}` as Translations);

  /** "Redo one…" (approved design, 2026-11-04): read one photo again now, with today's settings. */
  let redoing = $state<Feature | null>(null);
  let redoOpen = $state(false);
  const redoOne = async (asset: { id: string; originalFileName: string }) => {
    if (!redoing) {
      return;
    }
    await runQueueOnOne({ name: redoing.queues[0], queueRunOneDto: { assetId: asset.id } });
    toastManager.primary(
      $t('frameleaf_care_prog_redo_started', {
        values: { name: words(redoing.id, 'name'), file: asset.originalFileName },
      }),
    );
    await load();
  };

  // ---- the settings ----
  const settingsDraft = requireSystemConfigDraft();
  const held = $derived(featureFlagsManager.value.configFile);
  const care = $derived(settingsDraft.draft.libraryCare);
  const setKeepMine = (value: boolean) => {
    const draft = settingsDraft.draft;
    if (draft.libraryCare) {
      draft.libraryCare.manualMetadata = value;
    }
  };
  const setOnlyChanged = (value: boolean) => {
    const draft = settingsDraft.draft;
    if (draft.libraryCare) {
      draft.libraryCare.incrementalEnrichment = value;
    }
  };

  // ---- the counts ----
  let queues = $state<QueueResponseDto[]>();
  /** Photos whose details have not been read yet (Library Care). */
  let detailsPending = $state(0);
  let loaded = $state(false);
  let said = $state('');
  /** FL-521: N of M read with the recent rate, and whether the computer the work goes to can take it. */
  let reading = $state<LibraryProgressResponseDto>();
  let capabilities = $state<MlCapabilitiesResponseDto>();
  let finishing = $state(false);

  /** An answer, or nothing when the server could not give one. */
  const quietly = async <T,>(call: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await call();
    } catch {
      return undefined;
    }
  };

  const load = async () => {
    const [list, health, progress, abilities] = await Promise.all([
      getQueues().catch(() => undefined),
      getSummary({ allAccounts: true }).catch(() => undefined),
      quietly(getLibraryProgress),
      quietly(getMlCapabilities),
    ]);
    queues = list;
    reading = progress;
    capabilities = abilities;
    detailsPending = health?.queues.enrichmentPending ?? 0;
    loaded = true;
  };

  onMount(() => {
    void load();
    const interval = setInterval(() => void load(), pollMs);
    return () => clearInterval(interval);
  });

  type Progress = {
    off: boolean;
    /** Its paused tasks with photos waiting, and how many wait on them (FL-2108). */
    paused: QueueName[];
    pausedLeft: number;
    left: number;
    active: number;
    failed: number;
    /** The photo details still to read, when nothing has queued them yet. */
    unqueued: boolean;
    /** FL-521: how many are read of how many, and about how long the rest takes. */
    done?: number;
    total?: number;
    secondsLeft?: number | null;
    /** FL-521: the computer this work is sent to, when it cannot take it now. */
    waiting?: { name: string; since: string | null; cloud: boolean };
  };

  const progressOf = (feature: Feature): Progress => {
    const flags = featureFlagsManager.value;
    const isOffQueue = (name: QueueName) => {
      const definition = jobQueue(name);
      return definition ? isFeatureOff(definition, flags) : false;
    };
    const found = (queues ?? []).filter((queue) => feature.queues.includes(queue.name) && !isOffQueue(queue.name));
    // The first task is the feature itself; the others may hang on a switch of their own.
    const off = isOffQueue(feature.queues[0]);
    const pets = found.find((queue) => queue.name === QueueName.PetRecognition);
    const petsLeft = pets ? queueLeft(pets) : 0;
    let left = 0;
    let active = 0;
    let failed = 0;
    for (const queue of found) {
      const counts = jobCounts(queue.statistics);
      left += counts.pending + counts.active;
      active += counts.active;
      failed += counts.failed;
    }
    const unqueued = feature.id === 'details' && left === 0 && detailsPending > 0;
    if (feature.id === 'details') {
      left = Math.max(left, detailsPending);
    }
    // Pet recognition has a switch and a computer of its own, so it still counts with faces switched off.
    const isOff = off && left === 0 && feature.id !== 'details';
    const counted =
      feature.counted && !off ? reading?.features.find((item) => item.feature === feature.counted) : undefined;
    if (counted) {
      // The server's count includes what nothing has queued yet.
      left = Math.max(left, counted.total - counted.done);
    }
    const held = workStatus(queueFacts(found));
    // What nothing has queued yet starts with the feature's first task, so it waits on that one's pause.
    const first = found.find((queue) => queue.name === feature.queues[0] && queue.isPaused);
    const heldUnqueued = first ? Math.max(0, left - held.left - held.pausedLeft) : 0;
    return {
      off: isOff,
      paused: first && heldUnqueued > 0 ? [...new Set([first.name, ...held.paused])] : held.paused,
      pausedLeft: held.pausedLeft + heldUnqueued,
      left,
      active,
      failed,
      unqueued,
      done: counted?.done,
      total: counted?.total,
      secondsLeft: counted?.secondsLeft,
      waiting:
        feature.counted && !off && left > petsLeft
          ? waitingFor(capabilities, FEATURE_WORKLOAD[feature.counted])
          : undefined,
    };
  };

  const progress = $derived(loaded ? FEATURES.map((feature) => ({ feature, ...progressOf(feature) })) : []);
  const working = $derived(progress.filter((row) => !row.off));
  const left = $derived(working.reduce((sum, row) => sum + row.left, 0));
  const paused = $derived(working.flatMap((row) => row.paused));
  const pausedLeft = $derived(working.reduce((sum, row) => sum + row.pausedLeft, 0));
  const unqueued = $derived(working.some((row) => row.unqueued));
  /** FL-521: the computers work is waiting for, each named once. */
  const waitingOn = $derived([...new Set(working.flatMap((row) => (row.waiting ? [row.waiting.name] : [])))]);
  /** The photos the waiting work still has to read (the largest of the waiting features). */
  const waitingLeft = $derived(Math.max(0, ...working.filter((row) => row.waiting).map((row) => row.left)));
  const finishable = $derived(paused.length > 0 || unqueued);

  /** "Finish now": a held queue is resumed, as the Job manager does; photo details still to read are queued. */
  const finishNow = async () => {
    finishing = true;
    try {
      for (const name of new Set(paused)) {
        await handleResumeQueue({ name });
      }
      if (unqueued) {
        await runQueueCommandLegacy({
          name: QueueName.MetadataExtraction,
          queueCommandDto: { command: QueueCommand.Start, force: false },
        });
      }
      said = $t('frameleaf_care_prog_finish_started');
      await load();
    } catch (error) {
      handleError(error, $t('frameleaf_care_prog_finish_failed'));
    } finally {
      finishing = false;
    }
  };

  const when = (value: string) => {
    const said = backupWhen(new Date(value), { locale: $locale });
    return $t(said.key, { values: said.values });
  };
  const about = (seconds: number) => {
    const time = aboutTime(seconds);
    return $t(time.key, { values: time.values });
  };

  const hero = $derived.by(() => {
    if (waitingOn.length > 0) {
      return {
        tone: 'warn' as const,
        icon: mdiDesktopTowerMonitor,
        title: $t('frameleaf_care_prog_hero_waiting', { values: { name: waitingOn.join(', ') } }),
        body: $t('frameleaf_care_prog_hero_waiting_body', { values: { count: waitingLeft } }),
      };
    }
    if (paused.length > 0 && left > pausedLeft) {
      // some of it still runs, so only what is paused is named
      const title = pausedTitle(
        { paused, allPaused: false },
        {
          words: ({ key, values }) => $t(key, { values }),
          list: (names) => new Intl.ListFormat($locale ?? undefined, { type: 'conjunction' }).format(names),
        },
      );
      return {
        tone: 'warn' as const,
        icon: mdiAlertCircleOutline,
        title: $t(title.key, { values: title.values }),
        body: $t('frameleaf_bgwork_paused_body', { values: { count: pausedLeft } }),
      };
    }
    if (paused.length > 0) {
      return {
        tone: 'warn' as const,
        icon: mdiAlertCircleOutline,
        title: $t('frameleaf_care_prog_hero_paused'),
        body: $t('frameleaf_care_prog_hero_paused_body', { values: { count: pausedLeft } }),
      };
    }
    if (left > 0) {
      return {
        tone: 'good' as const,
        icon: mdiProgressClock,
        title: $t('frameleaf_care_prog_hero_reading', { values: { count: left } }),
        body: $t('frameleaf_care_prog_hero_reading_body'),
      };
    }
    return {
      tone: 'good' as const,
      icon: mdiCheckCircleOutline,
      title: $t('frameleaf_care_prog_hero_done'),
      body: $t('frameleaf_care_prog_hero_done_body'),
    };
  });

  /** The server counted how far this feature has got, so the row can say "N of M" with a bar. */
  const hasCount = (row: Progress) => row.done !== undefined && row.total !== undefined && row.total > 0;
  const rowState = (row: Progress): { tone: KitTone; status: string; note?: string } => {
    if (row.off) {
      return { tone: 'off', status: $t('frameleaf_care_prog_off'), note: $t('frameleaf_care_prog_off_note') };
    }
    if (row.paused.length > 0) {
      return {
        tone: 'warn',
        status: $t('frameleaf_care_prog_paused'),
        note: $t('frameleaf_care_prog_left', { values: { count: row.pausedLeft } }),
      };
    }
    if (row.waiting) {
      return {
        tone: 'warn',
        status: $t('frameleaf_care_prog_waiting_computer'),
        note: row.waiting.since
          ? $t('frameleaf_care_prog_waiting_since', {
              values: { name: row.waiting.name, when: when(row.waiting.since) },
            })
          : $t('frameleaf_care_prog_waiting_named', { values: { name: row.waiting.name } }),
      };
    }
    if (row.left > 0) {
      // With the measure column saying "N of M", the status says what is left (prototype `fixes.jsx`).
      const read = $t('frameleaf_care_prog_left', { values: { count: row.left } });
      const pace = row.active > 0 ? $t('frameleaf_care_prog_reading_now') : $t('frameleaf_care_prog_waiting_turn');
      return {
        tone: 'off',
        status: read,
        note: row.secondsLeft
          ? $t('frameleaf_care_prog_time_left', { values: { time: about(row.secondsLeft) } })
          : pace,
      };
    }
    if (row.failed > 0) {
      return {
        tone: 'warn',
        status: $t('frameleaf_care_prog_failed', { values: { count: row.failed } }),
        note: $t('frameleaf_care_prog_failed_note'),
      };
    }
    if (row.total !== undefined && row.total > 0) {
      return {
        tone: 'good',
        status: hasCount(row)
          ? $t('frameleaf_care_prog_all_read_short')
          : $t('frameleaf_care_prog_all_read', { values: { count: row.total } }),
      };
    }
    return { tone: 'good', status: $t('frameleaf_care_prog_none') };
  };
</script>

<KitPage>
  <!-- Always in the page, so a message that appears in the live region is announced. -->
  <Said message={said} onDismiss={() => (said = '')} />

  <Hero
    tone={loaded ? hero.tone : 'quiet'}
    icon={hero.icon}
    title={loaded ? hero.title : $t('frameleaf_care_prog_loading')}
    body={loaded ? hero.body : undefined}
    label={$t('frameleaf_care_prog_hero_label')}
  >
    {#snippet actions()}
      {#if loaded && waitingOn.length > 0}
        <Button variant="primary" onclick={() => goto(commandCenterUrl('processing', 'computers'))}>
          {$t('frameleaf_care_prog_open_computers')}
        </Button>
      {/if}
      {#if loaded && finishable}
        <Button variant="primary" disabled={finishing || held} onclick={finishNow}>
          <Icon icon={mdiPlayOutline} size="1em" aria-hidden />
          {$t('frameleaf_care_prog_finish')}
        </Button>
      {/if}
    {/snippet}
  </Hero>

  <Section title={$t('frameleaf_care_prog_list_title')} description={$t('frameleaf_care_prog_list_description')}>
    <ItemList>
      {#each progress as row (row.feature.id)}
        {@const state = rowState(row)}
        {@const name = words(row.feature.id, 'name')}
        <Item
          icon={row.feature.icon}
          off={row.off}
          {name}
          detail={words(row.feature.id, 'detail')}
          tone={state.tone}
          status={state.status}
          note={state.note}
        >
          {#snippet measure()}
            {#if !row.off && hasCount(row) && row.done !== undefined && row.total !== undefined}
              <Meter
                label={$t('frameleaf_care_prog_measure_label', { values: { name } })}
                value={$t('frameleaf_care_prog_measure_done', { values: { count: row.done } })}
                max={$t('frameleaf_care_prog_measure_of', { values: { count: row.total } })}
                fraction={row.done / row.total}
              />
            {/if}
          {/snippet}
          {#snippet action()}
            <div class="row-buttons">
              <Button
                label={$t('frameleaf_care_prog_redo_named', { values: { name } })}
                onclick={() => {
                  redoing = row.feature;
                  redoOpen = true;
                }}>{$t('frameleaf_care_redo_one')}</Button
              >
              <!-- Open keeps its column on every row, so "Redo one…" lines up down the list. -->
              <span class="open-slot">
                {#if row.feature.href}
                  {@const href = row.feature.href}
                  <Button label={$t('frameleaf_care_prog_open_named', { values: { name } })} onclick={() => goto(href)}>
                    {$t('frameleaf_care_prog_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
                  </Button>
                {/if}
              </span>
            </div>
          {/snippet}
        </Item>
      {/each}
    </ItemList>
  </Section>

  {#if redoing}<RunOneDialog
      bind:open={redoOpen}
      title={$t('frameleaf_care_prog_redo_title', { values: { name: words(redoing.id, 'name') } })}
      verb={$t('frameleaf_care_redo')}
      note={$t('frameleaf_care_prog_redo_note')}
      photosOnly={redoing.queues[0] === QueueName.NsfwDetection}
      onStart={redoOne}
    />{/if}

  <Section title={$t('frameleaf_care_prog_when_title')}>
    <Row label={$t('frameleaf_care_overnight')} help={$t('frameleaf_care_prog_overnight_help')}>
      <Button onclick={() => goto(commandCenterUrl('processing', 'nightly-tasks'))}>
        {$t('frameleaf_care_overnight_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
      </Button>
    </Row>
    <Row label={$t('frameleaf_care_prog_where')} help={$t('frameleaf_care_prog_where_help')}>
      <Button onclick={() => goto(commandCenterUrl('processing', 'computers'))}>
        {$t('frameleaf_care_prog_where_open')}<Icon icon={mdiChevronRight} size="1em" aria-hidden />
      </Button>
    </Row>
  </Section>

  {#if care}
    <Section title={$t('frameleaf_care_prog_again_title')} description={$t('frameleaf_care_prog_again_description')}>
      <Row label={$t('frameleaf_care_prog_keep')} help={$t('frameleaf_care_prog_keep_help')}>
        <Switch label={$t('frameleaf_care_prog_keep')} checked={care.manualMetadata} {held} onChange={setKeepMine} />
      </Row>
      {#if !care.manualMetadata}
        <Notice tone="warn" title={$t('frameleaf_care_prog_keep_off_title')}>
          {$t('frameleaf_care_prog_keep_off_body')}
        </Notice>
      {/if}
      <Row label={$t('frameleaf_care_prog_only_changed')} help={$t('frameleaf_care_prog_only_changed_help')}>
        <Switch
          label={$t('frameleaf_care_prog_only_changed')}
          checked={care.incrementalEnrichment}
          {held}
          onChange={setOnlyChanged}
        />
      </Row>
    </Section>
  {/if}
</KitPage>

<style>
  .open-slot {
    display: grid;
  }
  .open-slot:empty {
    visibility: hidden;
  }
  /* "Redo one…" starts at the same place on every row, with Open after it when the row has a page. */
  .row-buttons {
    display: grid;
    grid-template-columns: max-content 5.5rem;
    justify-content: end;
    gap: var(--fl-space-2);
  }
</style>
