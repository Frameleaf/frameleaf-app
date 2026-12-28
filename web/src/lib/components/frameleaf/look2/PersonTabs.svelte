<script lang="ts" module>
  export interface PersonTab {
    id: string;
    label: string;
    count?: number | string;
  }
</script>

<script lang="ts">
  import { t } from 'svelte-i18n';

  /** The parts of a person's or pet's page in Frameleaf 2.0 (FL-2486). */
  let { tabs, tab = $bindable() }: { tabs: PersonTab[]; tab: string } = $props();

  const onkeydown = (event: KeyboardEvent & { currentTarget: HTMLElement }, index: number) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (step) {
      event.preventDefault();
      const next = (index + step + tabs.length) % tabs.length;
      tab = tabs[next].id;
      (event.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
    }
  };
</script>

<div class="fl2-pp-tabs" role="tablist" aria-label={$t('frameleaf_photography_show')}>
  {#each tabs as { id, label, count }, index (id)}
    <button
      type="button"
      role="tab"
      aria-selected={tab === id}
      tabindex={tab === id ? 0 : -1}
      onclick={() => (tab = id)}
      onkeydown={(event) => onkeydown(event, index)}
      >{label}{#if count}<small>{count}</small>{/if}</button
    >
  {/each}
</div>
