<script lang="ts">
  /** How far some work has got, in 2.0. `still` draws it grey: nothing is moving. */
  let { label, value, still = false }: { label: string; value: number; still?: boolean } = $props();
</script>

<span
  class="fl2-work-bar"
  class:is-still={still}
  role="progressbar"
  aria-label={label}
  aria-valuemin={0}
  aria-valuemax={100}
  aria-valuenow={value}><i style:width="{Math.max(0, Math.min(100, value))}%"></i></span
>

<style>
  .fl2-work-bar {
    display: block;
    height: 6px;
    margin-top: var(--fl-space-2);
    overflow: hidden;
    border-radius: var(--fl-radius-pill);
    background: var(--fl-raised);
  }
  i {
    display: block;
    height: 100%;
    border-radius: inherit;
    background: var(--fl-accent);
  }
  .is-still i {
    background: var(--fl-muted);
  }
</style>
