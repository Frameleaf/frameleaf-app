<script lang="ts">
  /**
   * Background Work in 2.0 (FL-2491, prototype `BackgroundWork.jsx`): one list. What is working, what is waiting and
   * why, and what is up to date. Everyday stops there; in Advanced each feature opens to the server's own tasks. The
   * Job manager owns the queues and every command, and the two classic lists lend their parts (`parts`, `kit`).
   */
  import '$lib/frameleaf/look2-work.css';
  import Button from '$lib/components/frameleaf/Button.svelte';
  import type { AdvancedParts, AdvancedTask } from '$lib/components/frameleaf/jobs/JobsAdvancedList.svelte';
  import type { FeatureAction, FeatureParts } from '$lib/components/frameleaf/jobs/BackgroundWorkEveryday.svelte';
  import WorkBar from '$lib/components/frameleaf/look2/WorkBar.svelte';
  import { formatActivityDuration } from '$lib/frameleaf/activity';
  import { buildBackgroundWorkCards, buildWorkFeatureRows } from '$lib/frameleaf/background-work';
  import { isFeatureOff, isWorkOff } from '$lib/frameleaf/job-queues';
  import { workGroup, workPercent, type WorkGroup } from '$lib/frameleaf/look2-work';
  import {
    featureEtaSeconds,
    SPOKEN_WORDS_FEATURE,
    spokenWordsRow,
    type SpokenWordsWork,
  } from '$lib/frameleaf/work-answer';
  import { WORK_FEATURES, type WorkFeature, type WorkFeatureId } from '$lib/frameleaf/work-features';
  import { featureFlagsManager } from '$lib/managers/feature-flags-manager.svelte';
  import type { DurableRunningJobs, QueueName } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiChevronDown,
    mdiChevronRight,
    mdiChevronUp,
    mdiPause,
    mdiPlay,
    mdiUnfoldLessHorizontal,
    mdiUnfoldMoreHorizontal,
  } from '@mdi/js';
  import { tick, untrack, type Snippet } from 'svelte';
  import { locale, type Translations } from 'svelte-i18n';
  import { t } from '$lib/frameleaf/american';

  let {
    parts,
    kit,
    everyday,
    summary,
    spokenWords,
    busy,
    start,
    computersHref,
    onFeature,
    onSpoken,
    recent,
  }: {
    parts: AdvancedParts;
    kit: FeatureParts;
    everyday: boolean;
    /** The server's own summary, for the time left; null while the page shows one account's counts. */
    summary: DurableRunningJobs | null;
    spokenWords: SpokenWordsWork | null;
    /** A pause or start is on its way to the server; another press would be lost. */
    busy: boolean;
    /** The feature the page was opened for. */
    start: WorkFeatureId | undefined;
    computersHref: string;
    /** `only`: just these tasks, to start tonight's work now. */
    onFeature: (feature: WorkFeature, action: FeatureAction, only?: QueueName[]) => void;
    onSpoken: (paused: boolean) => void;
    /** What finished lately, in Advanced. */
    recent: Snippet;
  } = $props();

  type Row = {
    feature: WorkFeature;
    name: string;
    group: WorkGroup;
    running: boolean;
    paused: boolean;
    /** Tasks that wait for the night, when nothing of the feature runs: Start now brings them forward. */
    tonight: QueueName[];
    canPause: boolean;
    done: number;
    left: number;
    failed: number;
    line: string;
    tasks: AdvancedTask[];
  };

  const sum = (tasks: AdvancedTask[], key: 'active' | 'pending' | 'done' | 'failed') =>
    tasks.reduce((total, { counts }) => total + counts[key], 0);
  const timeLeft = (seconds: number | null) =>
    seconds === null
      ? kit.stateWords('running')
      : $t('frameleaf_activity_time_left', {
          values: { time: formatActivityDuration(seconds, $locale ?? undefined) },
        });
  /** Off by a setting: false until the server's settings have been read. */
  const isOff = ({ row }: AdvancedTask) => {
    try {
      return isFeatureOff(row.definition, featureFlagsManager.value);
    } catch {
      return false;
    }
  };
  const activityRows = $derived(summary ? buildWorkFeatureRows(buildBackgroundWorkCards(summary)) : []);

  const queueRow = (feature: WorkFeature): Row => {
    const tasks = parts.tasks.filter(({ row }) => feature.queues.includes(row.definition.name));
    const unknown = tasks.some(({ dash }) => dash);
    const running = tasks.some(({ state }) => state === 'running');
    const off = isWorkOff(feature, () => featureFlagsManager.value);
    // what waits for something turned off does nothing when it runs: it is not work that is left (FL-1872)
    const live = tasks.filter((task) => !isOff(task) || task.counts.active > 0);
    const left = tasks.reduce((total, task) => total + leftOf(task), 0);
    const failed = sum(tasks, 'failed');
    const paused = kit.stateOf(feature) === 'paused';
    // what holds the work that is left; a task held with nothing to do is not the reason
    const held = live.filter(({ state, counts }) => state === 'held' && counts.pending > 0);
    const own = activityRows.find((row) => row.feature.id === feature.id);
    return {
      feature,
      name: $t(`frameleaf_work_feature_${feature.id}` as Translations),
      group: workGroup({ running, left, paused, unknown, off }),
      running,
      paused,
      tonight:
        running || paused ? [] : held.filter(({ button }) => button === 'start').map(({ row }) => row.definition.name),
      // nothing to pause while it is off; what was paused before can still be resumed
      canPause: (!off || running || paused) && tasks.some(({ row }) => row.definition.canPause),
      done: sum(tasks, 'done'),
      left,
      failed,
      line: unknown
        ? $t('frameleaf_computers_cover_unknown')
        : running
          ? timeLeft(own ? featureEtaSeconds(own, summary) : null)
          : off
            ? kit.stateWords('off')
            : tasks.length === 0
              ? $t(`frameleaf_work_feature_${feature.id}_started` as Translations)
              : left > 0
                ? (held[0]?.line ?? kit.stateWords('waiting'))
                : paused
                  ? kit.stateWords('paused')
                  : failed > 0
                    ? $t('frameleaf_jobs_adv_failed', { values: { count: failed } })
                    : kit.stateWords('up-to-date'),
      tasks,
    };
  };
  const spokenRow = (work: SpokenWordsWork): Row => {
    const own = spokenWordsRow(work);
    const running = own.state === 'running';
    return {
      feature: SPOKEN_WORDS_FEATURE,
      name: $t('frameleaf_work_feature_spoken'),
      group: workGroup({ running, left: work.waiting, paused: work.isPaused, unknown: false }),
      running,
      paused: work.isPaused,
      tonight: [],
      canPause: true,
      done: work.done,
      left: work.waiting,
      failed: work.failed,
      line: running
        ? timeLeft(featureEtaSeconds(own, summary, work))
        : work.isPaused
          ? kit.stateWords('paused')
          : work.waiting > 0
            ? $t('frameleaf_jobs_adv_why_night')
            : work.failed > 0
              ? $t('frameleaf_jobs_adv_failed', { values: { count: work.failed } })
              : kit.stateWords('up-to-date'),
      tasks: [],
    };
  };
  const rows = $derived(
    WORK_FEATURES.flatMap((feature) =>
      feature.id === 'transcripts' && spokenWords ? [queueRow(feature), spokenRow(spokenWords)] : [queueRow(feature)],
    ),
  );

  // ---- what is open --------------------------------------------------------------------------------

  let open = $state<WorkFeatureId[]>(untrack(() => (start ? [start] : [])));
  let doneOpen = $state<boolean>();
  const showDone = $derived(
    !!parts.query || (doneOpen ?? rows.some((row) => row.feature.id === start && row.group === 'done')),
  );
  const openable = $derived(rows.filter((row) => row.tasks.length > 0));
  const allOpen = $derived(openable.every((row) => open.includes(row.feature.id)));
  const found = (row: Row) => row.tasks.some((task) => parts.matches(task));
  const visible = $derived(
    parts.query && !everyday
      ? rows.filter((row) => found(row) || parts.matches({ name: row.name, feature: '' }))
      : rows,
  );
  const isOpen = (row: Row) =>
    !everyday && row.tasks.length > 0 && (open.includes(row.feature.id) || (!!parts.query && found(row)));
  const toggle = ({ feature: { id } }: Row) =>
    (open = open.includes(id) ? open.filter((one) => one !== id) : [...open, id]);
  const toggleAll = () => {
    doneOpen = !allOpen;
    open = allOpen ? [] : openable.map((row) => row.feature.id);
  };
  /** What waits for something turned off does nothing when it runs: it is not work that is left (FL-1872). */
  const leftOf = (task: AdvancedTask) =>
    task.counts.active + (isOff(task) && task.counts.active === 0 ? 0 : task.counts.pending);
  /** A task with work, failures or a pause has a row, busiest first. The rest are named on one line, by what they say. */
  const splitTasks = (tasks: AdvancedTask[]) => {
    const busy = (task: AdvancedTask) => leftOf(task) + task.counts.failed > 0;
    const quiet = tasks.filter((task) => !busy(task) && !task.dash && !task.row.queue.isPaused);
    const paused = tasks.filter((task) => !busy(task) && !quiet.includes(task));
    return {
      shown: [...tasks.filter((task) => busy(task)), ...paused],
      quiet: [
        { line: $t('frameleaf_jobs_adv_nothing'), tasks: quiet.filter((task) => !isOff(task)) },
        { line: $t('frameleaf_jobs_adv_why_off'), tasks: quiet.filter((task) => isOff(task)) },
      ].filter(({ tasks }) => tasks.length > 0),
    };
  };
  const isFound = (task: AdvancedTask) => !!parts.query && parts.matches(task);
  /** A right-click opens the row's own menu; on a link it stays the browser's. */
  const openMenu = (event: MouseEvent & { currentTarget: HTMLElement }) => {
    const trigger = event.currentTarget.querySelector<HTMLElement>('[aria-haspopup]');
    if (trigger && !(event.target as Element).closest('a')) {
      event.preventDefault();
      if (trigger.getAttribute('aria-expanded') !== 'true') {
        trigger.click();
      }
    }
  };

  // a link to one feature lands on it
  const land = (node: HTMLElement, id: WorkFeatureId) => {
    if (id === start) {
      void tick().then(() => node.scrollIntoView({ block: 'center' }));
    }
  };

  const GROUPS: { id: WorkGroup; title: Translations }[] = [
    { id: 'now', title: 'frameleaf_bgwork_group_now' },
    { id: 'waiting', title: 'frameleaf_bgwork_group_waiting' },
    { id: 'off', title: 'frameleaf_bgwork_group_off' },
  ];
  const finished = $derived(visible.filter((row) => row.group === 'done'));
</script>

{#snippet featureRow(row: Row)}
  {@const { feature, name } = row}
  {@const shown = isOpen(row)}
  {@const does = $t(`frameleaf_work_feature_${feature.id}_does` as Translations)}
  {@const tonight = row.tonight.length > 0 || (feature.id === 'spoken' && !!spokenWords?.heldForNight && row.left > 0)}
  {@const starts = row.paused || tonight}
  <li class="fl2-bw-feature" class:is-running={row.running} data-feature={feature.id} use:land={feature.id}>
    <div class="fl2-bw-row" role="presentation" oncontextmenu={openMenu}>
      <Icon icon={feature.icon} size="22" aria-hidden />
      <span class="fl2-bw-name">
        {#if everyday || row.tasks.length === 0}
          <span title={does}>{name}</span>
        {:else}
          <button type="button" title={does} aria-expanded={shown} onclick={() => toggle(row)}>
            {name}
            <Icon icon={shown ? mdiChevronUp : mdiChevronDown} size="18" aria-hidden />
          </button>
        {/if}
        {#if row.failed > 0 && (row.left > 0 || row.paused)}
          <small class="is-look">{$t('frameleaf_jobs_adv_failed', { values: { count: row.failed } })}</small>
        {/if}
      </span>
      {@render going({
        name,
        line: row.line,
        done: row.done,
        left: row.left,
        running: row.running,
        look: row.failed > 0 && row.left === 0 && !row.paused,
      })}
      {#if !everyday}
        {#if feature.routed}
          <a class="fl2-bw-where" href={computersHref}>{kit.placeOf(feature)}</a>
        {:else}
          <span class="fl2-bw-where">{kit.placeOf(feature)}</span>
        {/if}
      {/if}
      {#if row.canPause}
        {@render act(name, row.paused ? 'resume' : tonight ? 'start' : 'pause', () =>
          feature.id === 'spoken'
            ? onSpoken(!starts)
            : onFeature(feature, starts ? 'resume' : 'pause', tonight ? row.tonight : undefined),
        )}
      {:else}
        <span></span>
      {/if}
      {#if feature.id === 'spoken'}
        <span></span>
      {:else}
        {@render kit.menu(feature)}
      {/if}
    </div>
    {#if shown}{@render taskRows(row)}{/if}
  </li>
{/snippet}

<!-- How it is going and how much is left, over the bar they are about. -->
{#snippet going({
  name,
  line,
  done,
  left,
  running,
  look = false,
}: {
  name: string;
  line: string;
  done: number;
  left: number;
  running: boolean;
  look?: boolean;
})}
  <span class="fl2-bw-going">
    <span>
      <span class:is-look={look}>{line}</span>
      {#if left > 0}<span>{$t('frameleaf_bgwork_left', { values: { count: left } })}</span>{/if}
    </span>
    {#if left > 0}
      <WorkBar
        label={$t('frameleaf_bgwork_progress', { values: { name } })}
        value={workPercent(done, left)}
        still={!running}
      />
    {/if}
  </span>
{/snippet}

<!-- Pause is a symbol everyone knows. Starting something again says so in words, because it is the thing to do. -->
{#snippet act(name: string, does: 'pause' | 'resume' | 'start', onclick: () => void)}
  {@const label = $t(
    does === 'pause'
      ? 'frameleaf_jobs_pause_named'
      : does === 'resume'
        ? 'frameleaf_jobs_resume_named'
        : 'frameleaf_jobs_adv_start_named',
    { values: { name } },
  )}
  <button
    type="button"
    class="fl2-bw-act"
    class:is-quiet={does === 'pause'}
    disabled={busy}
    aria-label={label}
    title={does === 'pause' ? label : undefined}
    {onclick}
  >
    <Icon icon={does === 'pause' ? mdiPause : mdiPlay} size="18" aria-hidden />
    {#if does !== 'pause'}
      {$t(does === 'resume' ? 'frameleaf_bgwork_resume' : 'frameleaf_bgwork_start_now')}
    {/if}
  </button>
{/snippet}

{#snippet taskRows(row: Row)}
  {@const { shown, quiet } = splitTasks(row.tasks)}
  <ul aria-label={row.name}>
    {#each shown as task (task.row.definition.name)}
      {@const { name, counts, button } = task}
      {@const queue = task.row.definition.name}
      <li class="fl2-bw-row fl2-bw-task" class:is-found={isFound(task)}>
        <span class="fl2-bw-name">
          <button type="button" onclick={() => parts.onOpen(queue)}>{name}</button>
          {#if counts.failed > 0}
            <button type="button" class="is-look" onclick={() => parts.onOpen(queue, 'failed')}>
              {$t('frameleaf_jobs_adv_failed', { values: { count: counts.failed } })}
            </button>
          {/if}
        </span>
        {@render going({
          name,
          line: task.line,
          done: counts.done,
          left: task.dash ? 0 : leftOf(task),
          running: task.state === 'running',
        })}
        <button
          type="button"
          class="fl2-bw-once"
          disabled={!parts.canChangeAtOnce}
          aria-label={$t('frameleaf_bgwork_at_once_aria', { values: { name, count: parts.atOnce(queue) } })}
          onclick={parts.onAtOnce}
        >
          {$t('frameleaf_jobs_adv_at_once', { values: { count: parts.atOnce(queue) } })}
        </button>
        {#if button}
          {@render act(name, button, () => parts.onCommand(button === 'pause' ? 'pause' : 'resume', task.row))}
        {:else}
          <span></span>
        {/if}
        <button
          type="button"
          class="fl2-bw-open"
          aria-label={$t('frameleaf_jobs_open_queue', { values: { name } })}
          onclick={() => parts.onOpen(queue)}
        >
          <Icon icon={mdiChevronRight} size="20" aria-hidden />
        </button>
      </li>
    {/each}
    {#each quiet as { line, tasks } (line)}
      <li class="fl2-bw-quiet">
        <span>{line}</span>
        <span>
          {#each tasks as task (task.row.definition.name)}
            <button type="button" class:is-found={isFound(task)} onclick={() => parts.onOpen(task.row.definition.name)}>
              {task.name}
            </button>
          {/each}
        </span>
      </li>
    {/each}
  </ul>
{/snippet}

<div class="fl2-bw" class:is-simple={everyday}>
  {@render parts.problems()}

  {#if !everyday}
    {@render parts.tools(showAll)}
  {/if}

  {#each GROUPS as group (group.id)}
    {@const list = visible.filter((row) => row.group === group.id)}
    {#if list.length > 0}
      <section class="fl2-bw-group" aria-labelledby="fl2-bw-{group.id}">
        <h2 id="fl2-bw-{group.id}">{$t(group.title)}</h2>
        <ul>
          {#each list as row (row.feature.id)}{@render featureRow(row)}{/each}
        </ul>
      </section>
    {/if}
  {/each}

  {#if finished.length > 0}
    <section class="fl2-bw-group" aria-labelledby="fl2-bw-done">
      <h2>
        <button id="fl2-bw-done" type="button" aria-expanded={showDone} onclick={() => (doneOpen = !showDone)}>
          {$t('frameleaf_bgwork_group_done')}
          <Icon icon={showDone ? mdiChevronUp : mdiChevronDown} size="20" aria-hidden />
        </button>
      </h2>
      {#if showDone}
        <ul>
          {#each finished as row (row.feature.id)}{@render featureRow(row)}{/each}
        </ul>
      {:else}
        <ul class="fl2-bw-done">
          {#each finished as row (row.feature.id)}
            <li>
              <Icon icon={row.feature.icon} size="18" aria-hidden />{row.name}
              {#if row.failed > 0}
                <small class="is-look">{$t('frameleaf_jobs_adv_failed', { values: { count: row.failed } })}</small>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  {/if}

  {#if visible.length === 0}
    <p class="fl2-bw-hint">{$t('frameleaf_bgwork_no_match', { values: { query: parts.query } })}</p>
  {/if}
  <p class="fl2-bw-hint">{$t('frameleaf_bgwork_everyone')}</p>

  {#if !everyday}
    {@render recent()}
  {/if}
</div>

{#snippet showAll()}
  <Button onclick={toggleAll}>
    <Icon icon={allOpen ? mdiUnfoldLessHorizontal : mdiUnfoldMoreHorizontal} size="18" aria-hidden />
    {$t(allOpen ? 'frameleaf_bgwork_hide_tasks' : 'frameleaf_bgwork_show_tasks')}
  </Button>
{/snippet}
