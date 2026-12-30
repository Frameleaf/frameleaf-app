<script lang="ts">
  import { focusTrap } from '$lib/actions/focus-trap';
  import ViewSwitch from '$lib/components/frameleaf/look2/ViewSwitch.svelte';
  import { menuButtonId } from '$lib/components/shared-components/navigation-bar/NavigationBar.svelte';
  import { clientsGroups } from '$lib/frameleaf/look2-clients-pages';
  import { menuName } from '$lib/frameleaf/menu-name';
  import { isShootSection, studioPages, type ClientsSection } from '$lib/frameleaf/photography/pages';
  import { Route } from '$lib/route';
  import { sidebarStore } from '$lib/stores/sidebar.svelte';
  import { Icon } from '@frameleaf/ui';
  import { mdiArrowLeft, mdiCameraOutline, mdiClose, mdiFileImageOutline } from '@mdi/js';
  import type { Snippet } from 'svelte';
  import { t } from 'svelte-i18n';
  import { MediaQuery } from 'svelte/reactivity';

  /** Clients' own sidebar in 2.0, the same in Everyday and Advanced (owner, December 27). */
  let {
    section,
    prints,
    busy,
    removing,
    onOpen,
    onRemoveFromTopBar,
    studio,
    nav = $bindable(),
  }: {
    section: ClientsSection;
    /** Prints are turned on, so there is a print store. */
    prints: boolean;
    busy: boolean;
    removing: boolean;
    onOpen: (page: ClientsSection) => void;
    onRemoveFromTopBar?: () => void;
    /** The studio's mark and name. */
    studio: Snippet;
    nav?: HTMLElement;
  } = $props();

  const here = $derived(isShootSection(section) ? 'shoots' : section);
  const about = (id: string) =>
    studioPages.find((page) => page.id === id) ?? {
      name: 'frameleaf_photography_shoots' as const,
      icon: mdiCameraOutline,
    };

  /** On a phone this is the menu ☰ opens: it holds the keyboard while it is open, and gives it back. */
  const phone = new MediaQuery('max-width: 700px');
  const isDrawerOpen = $derived(phone.current && sidebarStore.isOpen);
  const close = () => {
    if (isDrawerOpen) {
      sidebarStore.reset();
      document.querySelector<HTMLElement>(`#${menuButtonId}`)?.focus();
    }
  };
</script>

<svelte:window onkeydown={(event) => event.key === 'Escape' && close()} />

{#if isDrawerOpen}
  <button type="button" class="fl2-cl-scrim" aria-label={$t('close')} onclick={close}></button>
{/if}
<aside class="fl2-cl-side" class:is-open={isDrawerOpen} use:focusTrap={{ active: isDrawerOpen }}>
  <div class="fl2-cl-switch"><ViewSwitch /></div>
  <a class="fl2-cl-link" href={Route.photos()}
    ><Icon icon={mdiArrowLeft} size="18" aria-hidden /><span>{$menuName('frameleaf_photography_back_to_library')}</span
    ></a
  >
  {@render studio()}
  <nav aria-label={$t('frameleaf_photography')} bind:this={nav}>
    {#each clientsGroups as group (group.name)}
      {#if group.name}<p class="fl2-cl-group">{$menuName(group.name)}</p>{/if}
      {#each group.pages.filter((id) => prints || id !== 'print-store') as id (id)}
        {@const page = about(id)}
        <button
          type="button"
          class="fl2-cl-link"
          aria-current={here === id ? 'page' : undefined}
          disabled={busy}
          onclick={() => {
            close();
            onOpen(id);
          }}><Icon icon={page.icon} size="18" aria-hidden /><span>{$menuName(page.name)}</span></button
        >
      {/each}
    {/each}
  </nav>
  <div class="fl2-cl-foot">
    <p class="fl2-cl-group">{$t('more')}</p>
    <a class="fl2-cl-link" href={Route.rawSupport()}
      ><Icon icon={mdiFileImageOutline} size="18" aria-hidden /><span
        >{$menuName('frameleaf_photography_raw_compatibility')}</span
      ></a
    >
    {#if onRemoveFromTopBar}
      <button type="button" class="fl2-cl-link" disabled={removing} onclick={onRemoveFromTopBar}
        ><Icon icon={mdiClose} size="18" aria-hidden /><span>{$menuName('frameleaf_clients_remove_from_top_bar')}</span
        ></button
      >
    {/if}
    <p class="fl2-cl-local">
      {$t('frameleaf_photography_originals_local')}
      {$t('frameleaf_photography_originals_local_detail')}
    </p>
  </div>
</aside>
