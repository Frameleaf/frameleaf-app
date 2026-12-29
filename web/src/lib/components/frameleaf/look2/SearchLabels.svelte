<script lang="ts">
  import type { DiscoveryQuery } from '$lib/components/discovery/query';
  import PersonAvatar from '$lib/components/frameleaf/PersonAvatar.svelte';
  import type { SearchLabel } from '$lib/frameleaf/search-picks';
  import type { PersonResponseDto } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiClose, mdiMinus, mdiPlus } from '@mdi/js';
  import { t } from 'svelte-i18n';

  type Props = {
    labels: SearchLabel[];
    people: PersonResponseDto[];
    onQuery: (query: DiscoveryQuery) => void;
  };

  /** What a search is looking for, one label each. Press one to leave it out or remove it. */
  let { labels, people, onQuery }: Props = $props();

  let openKey = $state<string>();
  let at = $state('');
  let opener: HTMLElement | undefined;
  let menu = $state<HTMLElement>();
  const open = $derived(labels.find(({ key }) => key === openKey));

  const show = (key: string, button: HTMLElement) => {
    if (openKey === key) {
      openKey = undefined;
      return;
    }
    // The labels scroll sideways when there are many, so the menu is placed on the page and not in the strip.
    const box = button.getBoundingClientRect();
    at = `top:${Math.round(box.bottom + 8)}px;left:${Math.round(Math.max(8, Math.min(box.left, innerWidth - 238)))}px`;
    opener = button;
    openKey = key;
  };
  const close = (focus = false) => {
    openKey = undefined;
    if (focus) {
      opener?.focus();
    }
  };
  $effect(() => {
    if (!menu) {
      return;
    }
    const element = menu;
    element.querySelector('button')?.focus();
    const away = (event: Event) => {
      if (!element.contains(event.target as Node) && !opener?.contains(event.target as Node)) {
        close();
      }
    };
    document.addEventListener('pointerdown', away);
    addEventListener('resize', away);
    return () => {
      document.removeEventListener('pointerdown', away);
      removeEventListener('resize', away);
    };
  });
  const run = (query: DiscoveryQuery) => {
    close();
    onQuery(query);
  };
  const onMenuKey = (event: KeyboardEvent) => {
    const items = [...(menu?.querySelectorAll('button') ?? [])];
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (step) {
      event.preventDefault();
      const next = items.indexOf(document.activeElement as HTMLButtonElement) + step;
      items[(next + items.length) % items.length]?.focus();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      close(true);
    } else if (event.key === 'Tab') {
      close();
    }
    event.stopPropagation();
  };
</script>

{#each labels as item (item.key)}
  {@const person = item.field === 'personIds' ? people.find(({ id }) => id === item.value) : undefined}
  {@const said = item.exclude ? $t('frameleaf_search_op_not', { values: { value: item.label } }) : item.label}
  <span class="fl2-label" class:is-out={item.exclude}>
    <button
      type="button"
      aria-haspopup="menu"
      aria-expanded={openKey === item.key}
      aria-label={$t('frameleaf_search2_change', { values: { name: said } })}
      onclick={(event) => show(item.key, event.currentTarget)}
    >
      {#if person}<PersonAvatar {person} size={24} />{/if}
      <span>{said}</span>
    </button>
    <button
      type="button"
      class="fl2-label-x"
      aria-label={$t('frameleaf_search_remove_filter', { values: { filter: said } })}
      onclick={() => run(item.remove)}
    >
      <Icon icon={mdiClose} size="14" aria-hidden />
    </button>
  </span>
{/each}
{#if open}
  <div
    class="fl2-label-menu"
    role="menu"
    tabindex="-1"
    aria-label={open.label}
    style={at}
    bind:this={menu}
    onkeydown={onMenuKey}
  >
    {#if open.flip}
      {@const flip = open.flip}
      <button type="button" role="menuitem" onclick={() => run(flip)}>
        <Icon icon={open.exclude ? mdiPlus : mdiMinus} size="18" aria-hidden />
        {$t(open.exclude ? 'frameleaf_search2_look_for' : 'frameleaf_search2_leave_out_short')}
      </button>
    {/if}
    <button type="button" role="menuitem" onclick={() => run(open.remove)}>
      <Icon icon={mdiClose} size="18" aria-hidden />
      {$t('remove')}
    </button>
  </div>
{/if}
