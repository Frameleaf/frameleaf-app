<script lang="ts">
  import { goto } from '$app/navigation';
  import SectionMenuItems from '$lib/components/frameleaf/look2/SectionMenuItems.svelte';
  import Menu from '$lib/components/frameleaf/Menu.svelte';
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import { LOOK_BLOCKS, LOOK_SPOTS, type LookSpot, spotOf } from '$lib/frameleaf/look-layout';
  import { look2Places as places } from '$lib/frameleaf/look2-places.svelte';
  import { Route } from '$lib/route';
  import { Icon } from '@frameleaf/ui';
  import {
    mdiAccountMultipleOutline,
    mdiArrowCollapseDown,
    mdiArrowDown,
    mdiArrowLeft,
    mdiArrowRight,
    mdiArrowUp,
    mdiDockTop,
    mdiEyeOffOutline,
    mdiFolderOpenOutline,
    mdiFormatListBulleted,
    mdiImageSearchOutline,
    mdiTuneVariant,
  } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /** The right-click menu of a page in the 2.0 sidebar, and of the Explore and Tools heading. */
  let { iconOnly = false }: { iconOnly?: boolean } = $props();

  const SPOT_ICONS: Partial<Record<LookSpot, string>> = {
    main: mdiFormatListBulleted,
    shared: mdiAccountMultipleOutline,
    explore: mdiImageSearchOutline,
    foot: mdiArrowCollapseDown,
    bar: mdiDockTop,
  };
  const target = $derived(places.menu);
  const name = $derived(
    target?.kind === 'page'
      ? $t(places.pages.get(target.id)?.labelKey ?? 'open')
      : $t(target ? (target.kind === 'section' ? LOOK_BLOCKS[target.id] : target.id) : 'open'),
  );
</script>

<Menu label={$t('frameleaf_albums_actions_for', { values: { name } })} hideTrigger bind:at={places.menuAt}>
  {#if target?.kind === 'section'}
    <SectionMenuItems section={target.id} />
  {:else if target?.kind === 'fixed'}
    <MenuItem onSelect={() => goto(target.id === 'library' ? Route.photos() : Route.userSettings())}>
      <Icon icon={mdiFolderOpenOutline} size="18" aria-hidden={true} />{$t('open')}
    </MenuItem>
    <MenuItem onSelect={() => void places.arrange()}>
      <Icon icon={mdiTuneVariant} size="18" aria-hidden={true} />{$t('frameleaf_look_arrange')}
    </MenuItem>
  {:else if target && places.pages.has(target.id)}
    {@const { id } = target}
    {@const spot = spotOf(places.layout, id)}
    {@const across = places.isAcross(id, iconOnly)}
    {@const rtl = document.documentElement.dir === 'rtl'}
    <MenuItem onSelect={() => goto(places.pages.get(id)!.href)}>
      <Icon icon={mdiFolderOpenOutline} size="18" aria-hidden={true} />{$t('open')}
    </MenuItem>
    <div class="fl2-menu-separator" role="separator"></div>
    {#each [-1, 1] as const as by (by)}
      {@const left = (by === -1) !== rtl}
      <MenuItem disabled={!places.canStep(id, by)} onSelect={() => places.stepPage(id, by)}>
        {#if across}
          <Icon icon={left ? mdiArrowLeft : mdiArrowRight} size="18" aria-hidden={true} />
          {$t(left ? 'frameleaf_look_move_left' : 'frameleaf_look_move_right')}
        {:else}
          <Icon icon={by === -1 ? mdiArrowUp : mdiArrowDown} size="18" aria-hidden={true} />
          {$t(by === -1 ? 'frameleaf_look_move_up' : 'frameleaf_look_move_down')}
        {/if}
      </MenuItem>
    {/each}
    {#each LOOK_SPOTS as to (to.id)}
      {#if SPOT_ICONS[to.id] && to.id !== spot}
        <MenuItem disabled={!places.canMoveTo(id, to.id)} onSelect={() => places.movePage(id, to.id)}>
          <Icon icon={SPOT_ICONS[to.id]!} size="18" aria-hidden={true} />
          {$t('frameleaf_look_move_to', { values: { place: $t(to.labelKey) } })}
        </MenuItem>
      {/if}
    {/each}
    <div class="fl2-menu-separator" role="separator"></div>
    <MenuItem onSelect={() => places.movePage(id, 'hidden')}>
      <Icon icon={mdiEyeOffOutline} size="18" aria-hidden={true} />{$t('frameleaf_look_take_off')}
    </MenuItem>
    <MenuItem onSelect={() => void places.arrange()}>
      <Icon icon={mdiTuneVariant} size="18" aria-hidden={true} />{$t('frameleaf_look_arrange')}
    </MenuItem>
  {/if}
</Menu>
