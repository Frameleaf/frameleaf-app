<script lang="ts" module>
  export interface PersonTab {
    id: string;
    label: string;
    count?: number | string;
  }

  /** What the chosen tab shows: an element with this id, `role="tabpanel"` and `aria-labelledby={tabId(tab)}`. */
  export const PANEL = 'fl2-tabpanel';
  export const tabId = (id: string) => `fl2-tab-${id}`;

  /** The tab chosen last, while the page draws the row anew around it: the new row takes the focus back. */
  let refocus: string | undefined;
</script>

<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { t } from 'svelte-i18n';

  /** The parts of a person's or pet's page in Frameleaf 2.0 (FL-2486). */
  let { tabs, tab = $bindable(), panel }: { tabs: PersonTab[]; tab: string; panel?: string } = $props();

  let list: HTMLElement;
  const focus = (id: string) => {
    const index = tabs.findIndex((other) => other.id === id);
    (list.children[index] as HTMLElement | undefined)?.focus({ preventScroll: true });
  };
  onMount(() => {
    if (refocus !== undefined) {
      focus(refocus);
      refocus = undefined;
    }
  });

  const choose = async (id: string) => {
    refocus = id;
    tab = id;
    await tick();
    if (list?.isConnected) {
      refocus = undefined;
      focus(id);
    }
  };
  const onkeydown = (event: KeyboardEvent, index: number) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (step) {
      event.preventDefault();
      const forward = getComputedStyle(list).direction === 'rtl' ? -step : step;
      void choose(tabs[(index + forward + tabs.length) % tabs.length].id);
    }
  };
</script>

<div bind:this={list} class="fl2-pp-tabs" role="tablist" aria-label={$t('frameleaf_photography_show')}>
  {#each tabs as { id, label, count }, index (id)}
    <button
      type="button"
      role="tab"
      id={tabId(id)}
      aria-controls={tab === id ? panel : undefined}
      aria-selected={tab === id}
      tabindex={tab === id ? 0 : -1}
      onclick={() => void choose(id)}
      onkeydown={(event) => onkeydown(event, index)}
      >{label}{#if count}<small>{count}</small>{/if}</button
    >
  {/each}
</div>
