<script lang="ts">
  import { goto } from '$app/navigation';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import BoardsLibraryItem from '$lib/components/frameleaf/look2/BoardsLibraryItem.svelte';
  import { menuPoint } from '$lib/frameleaf/boards2-menu';
  import { creatorsHref } from '$lib/frameleaf/creators';
  import { creatorsStore } from '$lib/frameleaf/creators-store.svelte';
  import { Icon } from '@frameleaf/ui';
  import { mdiAccountGroupOutline, mdiAccountOutline } from '@mdi/js';
  import { menuName } from '$lib/frameleaf/menu-name';
  import { t } from 'svelte-i18n';

  /**
   * The menu of a creator, wherever one is drawn (`data-creator-menu="<id>"`), and of every creator (an empty id).
   * One for the page: the sidebar, the row on Boards and the cards all open this one.
   */
  let id = $state('');
  let at = $state<{ x: number; y: number } | null>(null);
  const creator = $derived(creatorsStore.creators.find((item) => item.id === id));
  const name = $derived(creator?.name ?? $menuName('frameleaf_boards2_all_creators'));

  const open = (event: MouseEvent | KeyboardEvent) => {
    const holder = event.target instanceof Element && event.target.closest<HTMLElement>('[data-creator-menu]');
    const point = holder && menuPoint(event, holder);
    if (!point) {
      return;
    }
    const asked = holder.dataset.creatorMenu ?? '';
    if (asked && !creatorsStore.creators.some((item) => item.id === asked)) {
      return;
    }
    event.preventDefault();
    id = asked;
    at = point;
  };
</script>

<svelte:document oncontextmenu={open} onkeydown={open} />

<Menu label={$t('frameleaf_albums_actions_for', { values: { name } })} hideTrigger bind:at>
  <MenuItem onSelect={() => void goto(creatorsHref(id ? { creator: id } : {}))}>
    <Icon icon={id ? mdiAccountOutline : mdiAccountGroupOutline} size="18" aria-hidden />{$t('open')}
  </MenuItem>
  <BoardsLibraryItem target={id ? { creatorId: id } : { allCreators: true }} {name} />
</Menu>
