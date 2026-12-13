<script lang="ts">
  /**
   * What will and will not happen, one line each with a tick or a cross (`.ic-allowed`): what signing
   * in lets Frameleaf do, and what disconnecting keeps. The words carry the meaning; the mark repeats it.
   */
  import { Icon } from '@frameleaf/ui';
  import { mdiCheck, mdiClose } from '@mdi/js';

  let { rows }: { rows: { can: boolean; text: string }[] } = $props();
</script>

<ul class="drive-allowed">
  {#each rows as row (row.text)}
    <li class:is-never={!row.can}>
      <span class="mark" aria-hidden="true"><Icon icon={row.can ? mdiCheck : mdiClose} size="16" /></span>
      {row.text}
    </li>
  {/each}
</ul>

<style>
  .drive-allowed {
    display: grid;
    gap: var(--fl-space-3);
    margin: 0;
    padding: 0;
    font-size: var(--fl-font-callout);
    line-height: 1.45;
    list-style: none;
  }
  li {
    display: grid;
    grid-template-columns: 24px minmax(0, 1fr);
    align-items: start;
    gap: var(--fl-space-3);
  }
  .mark {
    display: grid;
    place-items: center;
    width: 22px;
    height: 22px;
    color: var(--fl-accent);
    background: var(--fl-accent-soft);
    border-radius: 50%;
  }
  .is-never .mark {
    color: var(--fl-muted);
    background: var(--fl-raised);
  }
</style>
