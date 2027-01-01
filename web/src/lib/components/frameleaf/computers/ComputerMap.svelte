<script lang="ts" module>
  import type { MachineKind, MachineState } from '$lib/components/frameleaf/computers/Machine.svelte';
  import type { KitTone } from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import type { LaneKey } from '$lib/frameleaf/work-map';

  /** One kind of work, as it is drawn on the computer that does it. */
  export type MapWork = {
    id: string;
    name: string;
    icon: string;
    /** How it is going, when there is something to say. */
    line?: string;
    /** How far it has got, 0 to 100, while it runs: the chip fills. */
    percent?: number;
    look?: boolean;
    /** It always runs where it is, so it can't be dragged. */
    fixed?: boolean;
  };
  export type MapLane = {
    key: LaneKey;
    drawn: MachineKind;
    lamp: MachineState;
    name: string;
    /** Its graphics card, or what the choice means. */
    about: string;
    status?: { tone: KitTone; words: string };
    /** Work is under way on it: its branch of the cable runs. */
    moving?: boolean;
    work: MapWork[];
    empty?: string;
  };
</script>

<script lang="ts">
  /**
   * Computers and Work, the picture (FL-2542, prototype `ServerWork.jsx`): every computer is a row on one cable, and
   * each kind of work sits on the computer that does it. Dragging work asks every row whether it can take it; the
   * answer stands in for the row's own two lines, so nothing moves under the pointer. Opening a kind of work offers
   * the same choices, for a keyboard or a phone.
   */
  import '$lib/frameleaf/look2-server.css';
  import Machine from '$lib/components/frameleaf/computers/Machine.svelte';
  import Pill from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import { t } from '$lib/frameleaf/american';
  import { Icon } from '@frameleaf/ui';
  import { mdiAlertCircleOutline } from '@mdi/js';

  let {
    home,
    away,
    shared,
    full,
    open,
    answer,
    onLane,
    onWork,
    onMenu,
    onMove,
    onAdd,
  }: {
    home: MapLane[];
    away: MapLane[];
    shared: MapLane[];
    /** How full the server's drives are, 0 to 1. */
    full: number;
    /** What is open beside the picture. */
    open: { lane?: LaneKey; work?: string };
    /** Whether a row can take a kind of work, and what to expect there or why not. */
    answer: (work: string, lane: LaneKey) => { can: boolean; words: string };
    onLane: (lane: LaneKey) => void;
    onWork: (work: string) => void;
    onMenu: (work: string, at: { x: number; y: number }) => void;
    onMove: (work: string, lane: LaneKey) => void;
    onAdd: () => void;
  } = $props();

  let dragging = $state<string>();
  let over = $state<LaneKey>();
  const stop = () => {
    dragging = undefined;
    over = undefined;
  };
</script>

{#snippet chip(work: MapWork)}
  <li>
    <button
      type="button"
      class="fl2-sv-work"
      class:is-running={work.percent !== undefined}
      class:is-look={work.look}
      class:is-fixed={work.fixed}
      draggable={!work.fixed}
      style:--done={work.percent === undefined ? undefined : `${work.percent}%`}
      aria-pressed={open.work === work.id}
      title={$t(work.fixed ? 'frameleaf_server2_always_here' : 'frameleaf_server2_drag_hint')}
      onclick={() => onWork(work.id)}
      oncontextmenu={(event) => {
        event.preventDefault();
        // the Menu key has no pointer: the menu opens at the work itself
        const box = event.currentTarget.getBoundingClientRect();
        const keyed = event.clientX === 0 && event.clientY === 0;
        onMenu(work.id, keyed ? { x: box.left, y: box.bottom } : { x: event.clientX, y: event.clientY });
      }}
      ondragstart={(event) => {
        if (event.dataTransfer) {
          event.dataTransfer.effectAllowed = 'move';
          event.dataTransfer.setData('text/plain', work.name);
        }
        dragging = work.id;
      }}
      ondragend={stop}
    >
      <Icon icon={work.look ? mdiAlertCircleOutline : work.icon} size="20" aria-hidden />
      <span>
        <strong>{work.name}</strong>
        {#if work.line}<small>{work.line}</small>{/if}
      </span>
    </button>
  </li>
{/snippet}

{#snippet row(lane: MapLane)}
  {@const says = dragging === undefined ? undefined : answer(dragging, lane.key)}
  {@const holds = !!dragging && lane.work.some(({ id }) => id === dragging)}
  <li
    class="fl2-sv-lane"
    class:is-open={open.lane === lane.key}
    class:is-moving={lane.moving}
    class:is-warn={lane.status?.tone === 'warn'}
    class:can-take={says?.can && !holds}
    class:cannot={says && !says.can}
    class:is-over={says?.can && !holds && over === lane.key}
    data-lane={lane.key}
    ondragover={(event) => {
      if (says?.can && !holds) {
        event.preventDefault();
        over = lane.key;
      }
    }}
    ondragleave={(event) => {
      if (over === lane.key && !event.currentTarget.contains(event.relatedTarget as Node | null)) {
        over = undefined;
      }
    }}
    ondrop={(event) => {
      event.preventDefault();
      // asked before the drag is over: then the row has no answer any more
      const work = says?.can && !holds ? dragging : undefined;
      stop();
      if (work) {
        onMove(work, lane.key);
      }
    }}
  >
    <button type="button" class="fl2-sv-machine" aria-pressed={open.lane === lane.key} onclick={() => onLane(lane.key)}>
      <Machine kind={lane.drawn} state={lane.lamp} {full} />
      <span>
        <strong>{lane.name}</strong>
        {#if says}
          <small class="fl2-sv-hint">{holds ? $t('frameleaf_server2_here_now') : says.words}</small>
        {:else}
          <small>{lane.about}</small>
          {#if lane.status}<Pill tone={lane.status.tone}>{lane.status.words}</Pill>{/if}
        {/if}
      </span>
    </button>
    <div class="fl2-sv-holds">
      {#if lane.work.length > 0}
        <ul aria-label={$t('frameleaf_server2_work_on', { values: { name: lane.name } })}>
          {#each lane.work as work (work.id)}{@render chip(work)}{/each}
        </ul>
      {:else if lane.empty}
        <p class:is-hidden={!!says}>{lane.empty}</p>
      {/if}
    </div>
  </li>
{/snippet}

<div class="fl2-sv-map">
  <h2>{$t('frameleaf_server2_at_home')}</h2>
  <ul class="is-wired">
    {#each home as lane (lane.key)}{@render row(lane)}{/each}
    <li class="fl2-sv-lane is-add">
      <button type="button" class="fl2-sv-machine" onclick={onAdd}>
        <Machine kind="add" state="off" />
        <span>
          <strong>{$t('frameleaf_computers_add')}</strong>
          <small>{$t('frameleaf_server2_add_help')}</small>
        </span>
      </button>
    </li>
  </ul>
  <h2>{$t('frameleaf_server2_away')}</h2>
  <ul>
    {#each away as lane (lane.key)}{@render row(lane)}{/each}
  </ul>
  {#if shared.length > 0}
    <h2>{$t('frameleaf_server2_shared')}</h2>
    <ul>
      {#each shared as lane (lane.key)}{@render row(lane)}{/each}
    </ul>
  {/if}
</div>
