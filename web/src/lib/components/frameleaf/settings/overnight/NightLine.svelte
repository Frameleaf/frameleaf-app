<script lang="ts">
  /**
   * The night as a line (FL-2541, prototype `NightLine.jsx`): two handles set when work starts and stops. The
   * clean-up is as long as recent nights took; nothing else has a length, because the server doesn't measure it.
   */
  import {
    asTime,
    fromNoon,
    moveHandle,
    nightStretches,
    nightWindow,
    type NightWindow,
  } from '$lib/components/frameleaf/settings/overnight/overnight';
  import { t } from '$lib/frameleaf/american';

  let {
    start,
    stop,
    backup,
    usual,
    quiet,
    disabled = false,
    clock,
    onChange,
  }: {
    start: string;
    /** Empty when the work has no stop time. */
    stop: string;
    /** When the backups start, when they start at one time of day. */
    backup?: string;
    /** How long the clean-up usually takes, in minutes; null before a night has finished. */
    usual: number | null;
    quiet: boolean;
    disabled?: boolean;
    clock: (time: string) => string;
    onChange: (key: 'startTime' | 'stopTime', time: string) => void;
  } = $props();

  let line: HTMLElement;
  /** The hours on the line stay put while a handle is being dragged. */
  let held = $state<NightWindow | null>(null);
  const hours = $derived(held ?? nightWindow([start, stop || start, ...(backup ? [backup] : [])]));
  const share = (sinceNoon: number) => ((sinceNoon - hours.from) / hours.span) * 100;
  const at = (sinceNoon: number) => `${share(sinceNoon)}%`;
  const wide = (length: number) => `${(length / hours.span) * 100}%`;
  /** Words beside a block: after it, or before it late in the line, and past a handle they would run into. */
  const words = (from: number, length = 0) => {
    const room = hours.span * 0.25;
    const handles = [start, ...(stop ? [stop] : [])].map((time) => fromNoon(time));
    if ((from - hours.from) / hours.span > 0.6) {
      const edge = Math.min(from, ...handles.filter((handle) => handle <= from && from - handle < room));
      return `inset-inline-end: calc(${100 - share(edge)}% + 10px); text-align: end`;
    }
    const end = from + length;
    const edge = Math.max(end, ...handles.filter((handle) => handle >= end && handle - end < room));
    // A block with no length is still 8px wide.
    return `inset-inline-start: calc(${at(edge)} + ${edge === from ? 18 : 10}px)`;
  };
  const cleanUp = $derived(usual ? Math.min(usual, hours.from + hours.span - fromNoon(start)) : 0);
  const open = $derived(nightStretches(hours, start, stop));
  const longest = $derived(open.find(({ length }) => length === Math.max(...open.map((part) => part.length))));
  const near = $derived(!!stop && Math.abs(fromNoon(stop) - fromNoon(start)) / hours.span < 0.25);

  const first = $derived(stop && fromNoon(stop) < fromNoon(start) ? 'stop' : 'start');

  const set = (which: 'start' | 'stop', to: number) => {
    const next = moveHandle(which, to, hours, start, stop);
    if (!disabled && next) {
      onChange(which === 'start' ? 'startTime' : 'stopTime', next);
    }
  };
  const backwards = () => getComputedStyle(line).direction === 'rtl';
  const drag = (which: 'start' | 'stop', event: PointerEvent) => {
    if (!held) {
      return;
    }
    const box = line.getBoundingClientRect();
    const along = (backwards() ? box.right - event.clientX : event.clientX - box.left) / box.width;
    set(which, hours.from + along * hours.span);
  };
  const key = (which: 'start' | 'stop', event: KeyboardEvent) => {
    const side = backwards() ? -15 : 15;
    const step = { ArrowRight: side, ArrowLeft: -side, ArrowUp: 15, ArrowDown: -15, PageUp: 60, PageDown: -60 }[
      event.key
    ];
    if (step) {
      event.preventDefault();
      set(which, fromNoon(which === 'start' ? start : stop) + step);
    }
  };
</script>

{#snippet handle(which: 'start' | 'stop', time: string)}
  <div
    class="handle"
    class:is-first={which === first}
    role="slider"
    tabindex={disabled ? -1 : 0}
    aria-label={$t(which === 'start' ? 'frameleaf_overnight_start_label' : 'frameleaf_overnight_stop_label')}
    aria-disabled={disabled}
    aria-valuemin={hours.from}
    aria-valuemax={hours.from + hours.span}
    aria-valuenow={fromNoon(time)}
    aria-valuetext={clock(time)}
    style:inset-inline-start={at(fromNoon(time))}
    style:--at={(fromNoon(time) - hours.from) / hours.span}
    onpointerdown={(event) => {
      if (!disabled && event.button === 0) {
        event.currentTarget.setPointerCapture(event.pointerId);
        held = hours;
      }
    }}
    onpointermove={(event) => drag(which, event)}
    onlostpointercapture={() => (held = null)}
    onkeydown={(event) => key(which, event)}
  >
    <b>{clock(time)}</b>
  </div>
{/snippet}

<div class="night" class:near class:disabled role="group" aria-label={$t('frameleaf_overnight_line_label')}>
  <div class="line" bind:this={line}>
    <div class="ground">
      {#each open as { at: from, length } (from)}
        <div class="open" style:inset-inline-start={at(from)} style:width={wide(length)}></div>
      {/each}
    </div>
    <i
      class="block"
      class:is-unknown={!usual}
      style:inset-inline-start={at(fromNoon(start))}
      style:width={wide(cleanUp)}
    ></i>
    <span class="words" style={words(fromNoon(start), cleanUp)}>
      {$t('frameleaf_overnight_steps_title')}
      <small
        >{usual
          ? $t('frameleaf_overnight_line_done', { values: { time: clock(asTime(fromNoon(start) + usual)) } })
          : $t('frameleaf_overnight_line_unknown')}</small
      >
    </span>
    {#if backup}
      <i class="is-backup block" style:inset-inline-start={at(fromNoon(backup))}></i>
      <span class="words is-backup" style={words(fromNoon(backup))}>
        {$t('frameleaf_overnight_backups_title')}
        <small>{$t('frameleaf_overnight_starts_at', { values: { time: clock(backup) } })}</small>
      </span>
    {/if}
    {#if quiet && longest}
      <p class="heavy" style:inset-inline-start={at(longest.at)} style:width={wide(longest.length)}>
        {#if longest.length / hours.span > 0.2}{$t('frameleaf_overnight_line_heavy')}{/if}
      </p>
    {/if}
    {@render handle('start', start)}
    {#if stop}{@render handle('stop', stop)}{/if}
  </div>
  <ol class="hours" aria-hidden="true">
    {#each { length: 7 }, index (index)}
      {@const minute = (index * hours.span) / 6}
      <li class:is-odd={index % 2 === 1} style:inset-inline-start="{(index / 6) * 100}%">
        {clock(asTime(hours.from + minute))}
      </li>
    {/each}
  </ol>
</div>

<style>
  .night {
    padding-top: 44px; /* fl-tokens-allow: room for the times, which stand 44px above the line */
  }
  .line {
    position: relative;
    height: 176px;
    background: var(--fl-panel);
    border-radius: var(--fl-radius-card);
    container-type: inline-size;
  }
  .ground {
    position: absolute;
    inset: 0;
    overflow: hidden;
    border-radius: inherit;
  }
  .open {
    position: absolute;
    inset-block: 0;
    background: color-mix(in srgb, var(--fl-accent) 11%, transparent);
  }
  .block {
    position: absolute;
    top: 16px;
    min-width: 8px;
    height: 40px;
    background: var(--fl-accent);
    border-radius: 8px;
  }
  .block.is-unknown {
    background: none;
    border: 2px dashed var(--fl-accent);
  }
  .block.is-backup {
    background: var(--fl-muted);
  }
  .words {
    position: absolute;
    top: 16px;
    font-size: var(--fl-font-small);
    font-weight: 550;
    line-height: 20px;
    white-space: nowrap;
  }
  .is-backup {
    top: 72px;
  }
  small {
    display: block;
    color: var(--fl-muted);
    font-size: var(--fl-font-small);
    font-weight: 400;
  }
  .heavy {
    position: absolute;
    bottom: 12px;
    height: 28px;
    margin: 0;
    padding: 0 var(--fl-space-3);
    overflow: hidden;
    font-size: var(--fl-font-small);
    line-height: 28px;
    text-overflow: ellipsis;
    white-space: nowrap;
    background: color-mix(in srgb, var(--fl-accent) 24%, transparent);
    border-radius: 8px;
  }
  .handle {
    position: absolute;
    top: -44px;
    bottom: 0;
    width: 44px;
    margin-inline-start: -22px; /* fl-tokens-allow: half the handle, so its line is on the time */
    cursor: ew-resize;
    touch-action: none;
  }
  .handle::before {
    content: '';
    position: absolute;
    top: 34px;
    bottom: 0;
    left: 21px;
    width: 2px;
    background: var(--fl-text);
  }
  .handle b {
    position: absolute;
    top: 0;
    left: 50%;
    padding: 0 var(--fl-space-3);
    color: var(--fl-canvas);
    font-size: var(--fl-font-callout);
    font-weight: 600;
    line-height: 36px;
    white-space: nowrap;
    background: var(--fl-text);
    border-radius: 999px;
    /* Over its line, but never off the page. */
    --x: calc(var(--at) * 100cqw);
    --low: 42px;
    --high: 42px;
    --push: 0px;
    transform: translateX(
      calc(-50% + (clamp(var(--low), var(--x) + var(--push), 100cqw - var(--high)) - var(--x)) * var(--way, 1))
    );
  }
  :global([dir='rtl']) .handle b {
    --way: -1;
  }
  /* Two times close together stand back from each other. */
  .near .handle b {
    --push: 26px;
    --low: 128px;
  }
  .near .is-first b {
    --push: -26px;
    --low: 42px;
    --high: 128px;
  }
  .handle:focus-visible {
    outline: 0;
  }
  .handle:focus-visible b {
    outline: var(--fl-focus-ring);
    outline-offset: var(--fl-focus-offset);
  }
  .disabled .handle {
    cursor: default;
    opacity: 0.6;
  }
  .hours {
    position: relative;
    height: 28px;
    margin: 0;
    padding: 0;
    color: var(--fl-muted);
    font-size: 12px;
    list-style: none;
  }
  .hours li {
    position: absolute;
    top: var(--fl-space-2);
    white-space: nowrap;
    transform: translateX(-50%);
  }
  .hours li:first-child {
    transform: none;
  }
  .hours li:last-child {
    transform: translateX(-100%);
  }
  :global([dir='rtl']) .hours li {
    transform: translateX(50%);
  }
  :global([dir='rtl']) .hours li:first-child {
    transform: none;
  }
  :global([dir='rtl']) .hours li:last-child {
    transform: translateX(100%);
  }
  @container kit (max-width: 620px) {
    .hours .is-odd {
      display: none;
    }
    /* Said in the steps below. */
    .words {
      display: none;
    }
    .line {
      height: 148px;
    }
    .block {
      height: 32px;
    }
    .is-backup {
      top: 60px;
    }
  }
</style>
