<script lang="ts" module>
  export type MachineKind =
    | 'nas'
    | 'tower'
    | 'studio'
    | 'mini'
    | 'laptop'
    | 'crate'
    | 'cloud'
    | 'queue'
    | 'any'
    | 'ask'
    | 'off'
    | 'add'
    | 'phone'
    | 'folder'
    | 'house';
  export type MachineState = 'good' | 'busy' | 'warn' | 'bad' | 'off';
</script>

<script lang="ts">
  /**
   * A line-and-fill drawing of a computer at home, for Computers and Work (FL-2542, prototype `Machines.jsx`).
   * One size, one light, colors from the theme. `state` lights its small lamp; it is never the only sign.
   */
  let {
    kind,
    state = 'good',
    full = 0,
    size = 96,
  }: {
    kind: MachineKind;
    state?: MachineState;
    /** How full the server's drives are, 0 to 1: its four bays fill from the left. */
    full?: number;
    size?: number;
  } = $props();

  const level = (bay: number) => Math.max(0, Math.min(1, full * 4 - bay));
</script>

{#snippet fan(y: number)}
  <g class="line">
    <circle cx="48" cy={y} r="8" />
    <circle cx="48" cy={y} r="2.2" />
    <path d="M48 {y - 2.4}v-4.4M50 {y + 1.2}l3.9 2.2M46 {y + 1.2}l-3.9 2.2" />
  </g>
{/snippet}

<svg class="fl2-machine" data-state={state} viewBox="0 0 96 72" width={size} height={size * 0.75} aria-hidden="true">
  {#if kind === 'nas'}
    <rect class="body" x="18" y="8" width="60" height="56" rx="7" />
    {#each [0, 1, 2, 3] as bay (bay)}
      <rect class="dark" x={25 + bay * 12} y="15" width="9" height="34" rx="2.5" />
      {#if level(bay) > 0}
        <rect
          class="full"
          x={25 + bay * 12}
          y={15 + 34 * (1 - level(bay))}
          width="9"
          height={34 * level(bay)}
          rx="2.5"
        />
      {/if}
    {/each}
    <circle class="lamp" cx="28" cy="57" r="2.4" />
    <path class="line" d="M58 57h13" />
    <path class="foot" d="M26 64v3M70 64v3" />
  {:else if kind === 'studio'}
    <rect class="body" x="20" y="30" width="56" height="35" rx="8" />
    <path class="line" d="M28 54h6M40 54h6" />
    <circle class="lamp" cx="68" cy="54" r="2.4" />
    <path class="foot" d="M30 65v2M66 65v2" />
  {:else if kind === 'mini'}
    <rect class="body" x="24" y="44" width="48" height="21" rx="7" />
    <path class="line" d="M32 55h7" />
    <circle class="lamp" cx="64" cy="55" r="2.4" />
  {:else if kind === 'laptop'}
    <rect class="body" x="22" y="18" width="52" height="38" rx="5" />
    <rect class="dark" x="26" y="22" width="44" height="30" rx="2" />
    <path class="body" d="M13 57h70v3a5 5 0 0 1-5 5H18a5 5 0 0 1-5-5z" />
    <circle class="lamp" cx="48" cy="61" r="1.9" />
  {:else if kind === 'crate'}
    <rect class="body" x="14" y="25" width="68" height="40" rx="4" />
    <path class="line" d="M24 32v26M34 32v26M44 32v26M54 32v26M64 32v26" />
    <circle class="lamp" cx="74" cy="58" r="2.4" />
  {:else if kind === 'cloud'}
    <path class="body" d="M30 62a14 14 0 0 1-2.4-27.8A20 20 0 0 1 66 29.5 16.4 16.4 0 0 1 66.5 62z" />
    <circle class="lamp" cx="48" cy="52" r="2.4" />
  {:else if kind === 'phone'}
    <rect class="body" x="52" y="17" width="23" height="44" rx="5" />
    <rect class="body" x="24" y="8" width="29" height="56" rx="6" />
    <rect class="dark" x="28" y="14" width="21" height="42" rx="2.5" />
    <circle class="lamp" cx="38.5" cy="60" r="1.7" />
  {:else if kind === 'folder'}
    <path class="body" d="M16 22a5 5 0 0 1 5-5h15l7 7h32a5 5 0 0 1 5 5v29a5 5 0 0 1-5 5H21a5 5 0 0 1-5-5z" />
    <path class="line" d="M16 33h64" />
    <circle class="lamp" cx="71" cy="54" r="2.4" />
  {:else if kind === 'house'}
    <path class="body" d="M16 34L45.3 9.3a4.2 4.2 0 0 1 5.4 0L80 34v26a5 5 0 0 1-5 5H21a5 5 0 0 1-5-5z" />
    <rect class="dark" x="35" y="36" width="26" height="22" rx="3" />
    <path class="line" d="M42 41v12M48 41v12M54 41v12" />
    <circle class="lamp" cx="27" cy="57" r="2.4" />
  {:else if kind === 'queue' || kind === 'any'}
    <rect class="ghost" x="52" y="24" width="24" height="38" rx="5" />
    <rect class="ghost" x="36" y="18" width="26" height="44" rx="5" />
    <rect class="body" x="18" y="12" width="30" height="50" rx="5" />
    {#if kind === 'queue'}
      <path class="line" d="M25 37l5 5 10-11" />
    {:else}
      <path class="line" d="M27 24h12M27 31h12" />
      <circle class="lamp" cx="33" cy="53" r="2.4" />
    {/if}
  {:else if kind === 'ask'}
    <path class="body" d="M26 12h44a8 8 0 0 1 8 8v24a8 8 0 0 1-8 8H46L33 63V52h-7a8 8 0 0 1-8-8V20a8 8 0 0 1 8-8z" />
    <path class="line" d="M42 27a6 6 0 1 1 8.5 5.4c-1.7.9-2.5 2-2.5 3.6M48 41v.4" />
  {:else if kind === 'off' || kind === 'add'}
    <rect class="ghost" x="28" y="5" width="40" height="60" rx="6" />
    {#if kind === 'add'}
      <path class="plus" d="M48 27v16M40 35h16" />
    {:else}
      <path class="line" d="M48 24v12M40 29a11 11 0 1 0 16 0" />
    {/if}
  {:else}
    <rect class="body" x="28" y="5" width="40" height="60" rx="6" />
    <rect class="dark" x="34" y="11" width="28" height="42" rx="4" />
    {@render fan(22)}
    {@render fan(42)}
    <circle class="lamp" cx="36" cy="59" r="2.4" />
    <path class="foot" d="M34 65v3M62 65v3" />
  {/if}
</svg>

<style>
  .fl2-machine {
    --lamp: var(--fl-accent);
    display: block;
    flex: none;
    overflow: visible;
  }
  [data-state='warn'] {
    --lamp: var(--fl-warning);
  }
  [data-state='bad'] {
    --lamp: var(--fl-danger);
  }
  [data-state='off'] {
    --lamp: var(--fl-border-strong);
  }
  .body {
    fill: var(--fl-raised);
    stroke: var(--fl-border-strong);
    stroke-width: 1.5;
  }
  .dark {
    fill: var(--fl-canvas);
  }
  .full {
    fill: var(--fl-accent);
    opacity: 0.62;
  }
  .line,
  .foot,
  .ghost,
  .plus {
    fill: none;
    stroke: var(--fl-muted);
    stroke-width: 1.5;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .foot {
    stroke: var(--fl-border-strong);
    stroke-width: 3;
  }
  .ghost {
    stroke-dasharray: 4 4;
  }
  .plus {
    stroke: var(--fl-accent);
    stroke-width: 2.5;
  }
  .lamp {
    fill: var(--lamp);
  }
</style>
