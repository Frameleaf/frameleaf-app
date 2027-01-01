<script lang="ts">
  /** One kind of work (FL-2542): how it is going, what it can be told to do, and where it runs. */
  import Button from '$lib/components/frameleaf/Button.svelte';
  import Machine, { type MachineKind } from '$lib/components/frameleaf/computers/Machine.svelte';
  import WorkBar from '$lib/components/frameleaf/look2/WorkBar.svelte';
  import type { FeatureAction } from '$lib/components/frameleaf/jobs/BackgroundWorkEveryday.svelte';
  import type { OverviewTask } from '$lib/components/frameleaf/jobs/BackgroundWorkOverview.svelte';
  import type { AdvancedParts } from '$lib/components/frameleaf/jobs/JobsAdvancedList.svelte';
  import { t } from '$lib/frameleaf/american';
  import { locale } from 'svelte-i18n';
  import { workPercent } from '$lib/frameleaf/look2-work';
  import type { FeatureRow } from '$lib/frameleaf/look2-work-rows';
  import type { LaneKey } from '$lib/frameleaf/work-map';
  import { Icon } from '@frameleaf/ui';
  import { mdiCheck, mdiPause, mdiPlay } from '@mdi/js';
  import type { Snippet } from 'svelte';

  export type PlaceChoice = {
    lane: LaneKey;
    name: string;
    drawn: MachineKind;
    can: boolean;
    words: string;
    fix?: () => void;
  };

  let {
    name,
    about,
    row,
    tasks,
    parts,
    places,
    at,
    everyday,
    busy,
    settingsHref,
    onPause,
    onAction,
    onTask,
    onMove,
    children,
  }: {
    name: string;
    about: string;
    row?: FeatureRow;
    /** Its tasks; Locked-content detection has one of Descriptions' tasks. */
    tasks: FeatureRow['tasks'];
    parts: AdvancedParts;
    /** Empty for work that always runs where it is. */
    places: PlaceChoice[];
    at: LaneKey;
    everyday: boolean;
    busy: boolean;
    settingsHref?: string;
    onPause: () => void;
    onAction: (action: FeatureAction) => void;
    onTask: (task: OverviewTask) => void;
    onMove: (lane: LaneKey) => void;
    /** Finer choices that belong to this work. */
    children?: Snippet;
  } = $props();

  const id = $derived(row?.feature.id);
  const starts = $derived(!!row && (row.paused || row.tonight.length > 0));
  const number = (value: number) => value.toLocaleString($locale ?? undefined);
</script>

<p>{about}</p>
<div class="now">
  <strong>{row ? row.line : $t('frameleaf_server2_started_by_you')}</strong>
  {#if row && row.left > 0}
    <WorkBar
      label={$t('frameleaf_bgwork_progress', { values: { name } })}
      value={workPercent(row.done, row.left)}
      still={!row.running}
    />
    <small>{$t('frameleaf_server2_progress', { values: { done: number(row.done), left: number(row.left) } })}</small>
  {/if}
  {#if row && row.failed > 0}
    <small class="is-look">{$t('frameleaf_jobs_adv_failed', { values: { count: row.failed } })}</small>
  {/if}
</div>
{#if row}
  <div class="fl2-sv-does">
    {#if row.canPause}
      <Button disabled={busy} onclick={onPause}>
        <Icon icon={starts ? mdiPlay : mdiPause} size="16" aria-hidden />
        {$t(row.paused ? 'frameleaf_bgwork_resume' : starts ? 'frameleaf_bgwork_start_now' : 'frameleaf_bgwork_pause')}
      </Button>
    {/if}
    {#if tasks.some((task) => task.row.definition.run)}
      <Button onclick={() => onAction('run')}>{$t('frameleaf_bgwork_catch_up_missing')}</Button>
    {/if}
    {#if id === 'descriptions'}
      <Button onclick={() => onTask('descriptions')}>{$t('frameleaf_bgwork_redo_all_ask')}</Button>
      <Button onclick={() => onTask('smart-albums')}>{$t('frameleaf_bgwork_task_smart_albums')}</Button>
    {:else if tasks.some((task) => task.row.definition.force)}
      <Button onclick={() => onAction('force')}>{$t('frameleaf_bgwork_redo_all_ask')}</Button>
    {/if}
    {#if id === 'upkeep'}
      <Button onclick={() => onTask('damage')}>{$t('frameleaf_bgwork_task_damage')}</Button>
      <Button onclick={() => onTask('count')}>{$t('frameleaf_bgwork_task_count')}</Button>
    {/if}
  </div>
{/if}

<h3>{$t('frameleaf_server2_runs_on')}</h3>
{#if places.length === 0}
  <p>{$t('frameleaf_server2_always_server')}</p>
{:else}
  <div class="fl2-sv-places" role="radiogroup" aria-label={$t('frameleaf_workruns_where', { values: { name } })}>
    {#each places as place (place.lane)}
      {@const here = at === place.lane}
      <button
        type="button"
        role="radio"
        aria-checked={here}
        disabled={!place.can || busy}
        onclick={() => !here && onMove(place.lane)}
      >
        <Machine kind={place.drawn} state={here ? 'good' : 'off'} size={48} />
        <span><strong>{place.name}</strong><small>{place.words}</small></span>
        {#if here}<Icon icon={mdiCheck} size="20" aria-hidden />{/if}
      </button>
      {#if place.fix}
        <button type="button" class="fl2-sv-link" onclick={place.fix}>{$t('frameleaf_server2_everyone_photos')}</button>
      {/if}
    {/each}
  </div>
{/if}
{@render children?.()}

{#if !everyday && tasks.length > 0}
  <h3>{$t('frameleaf_server2_its_tasks')}</h3>
  <ul class="tasks">
    {#each tasks as task (task.row.definition.name)}
      {@const queue = task.row.definition.name}
      <li>
        <button type="button" onclick={() => parts.onOpen(queue, task.counts.failed > 0 ? 'failed' : undefined)}>
          <strong>{task.name}</strong>
          <small class:is-look={task.counts.failed > 0}>
            {task.counts.failed > 0
              ? $t('frameleaf_jobs_adv_failed', { values: { count: task.counts.failed } })
              : task.line}
          </small>
        </button>
        <button
          type="button"
          class="once"
          disabled={!parts.canChangeAtOnce}
          aria-label={$t('frameleaf_bgwork_at_once_aria', { values: { name: task.name, count: parts.atOnce(queue) } })}
          onclick={parts.onAtOnce}
        >
          {$t('frameleaf_jobs_adv_at_once', { values: { count: parts.atOnce(queue) } })}
        </button>
      </li>
    {/each}
  </ul>
{/if}
{#if settingsHref}
  <a class="fl2-sv-link" href={settingsHref}>{$t('frameleaf_server2_settings_for', { values: { name } })}</a>
{/if}

<style>
  .now {
    display: grid;
    gap: var(--fl-space-1h);
  }
  .now strong {
    font-weight: 600;
  }
  .tasks li {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--fl-space-3);
  }
  .tasks li + li {
    border-top: 1px solid var(--fl-border);
  }
  .tasks button {
    min-height: 48px;
    padding: var(--fl-space-1h) 0;
    color: var(--fl-text);
    font: inherit;
    text-align: start;
    background: none;
    border: 0;
    cursor: pointer;
  }
  .tasks button:hover:not(:disabled) strong,
  .tasks .once:hover:not(:disabled) {
    color: var(--fl-accent);
  }
  .tasks button:focus-visible {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .tasks strong {
    display: block;
    font-size: var(--fl-font-callout);
    font-weight: 550;
  }
  .tasks .once {
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
  }
</style>
