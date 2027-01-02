<script lang="ts">
  import { page as location } from '$app/state';
  import PageIcon from '$lib/components/frameleaf/look2/PageIcon.svelte';
  import type { KitTone } from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import {
    openHere,
    settingsGroups,
    settingsPageUrl,
    type SettingsPage,
    type SettingsPageId,
  } from '$lib/frameleaf/look2-settings-pages';
  import { menuName } from '$lib/frameleaf/menu-name';
  import type { SettingsAreaId } from '$lib/frameleaf/settings-areas';
  import { Icon } from '@frameleaf/ui';
  import { mdiChevronRight } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /** Every page the Everyday view lists, with how it is doing where there is something to say. */
  let {
    areas,
    isAdmin,
    status = {},
    onOpen,
    onSeeAll,
  }: {
    areas: ReadonlySet<SettingsAreaId>;
    isAdmin: boolean;
    status?: Partial<Record<SettingsPageId, { tone: KitTone; words: string }>>;
    onOpen: (page: SettingsPage) => void;
    onSeeAll: () => void;
  } = $props();

  const groups = $derived(settingsGroups(look.view, areas, isAdmin));
</script>

<div class="fl2-set-home">
  {#each groups as group (group.id)}
    <section aria-label={$menuName(group.name)}>
      <h2>{$menuName(group.name)}</h2>
      <ul>
        {#each group.pages as page (page.id)}
          {@const state = status[page.id]}
          <li>
            <a href={settingsPageUrl(page, location.url)} onclick={(event) => openHere(event, page, onOpen)}>
              <PageIcon name={page.icon} />
              <span>
                <strong>{$menuName(page.name)}</strong>
                {#if page.about}<small>{$t(page.about)}</small>{/if}
              </span>
              {#if state}<em data-tone={state.tone}>{state.words}</em>{/if}
              <Icon icon={mdiChevronRight} size="18" aria-hidden />
            </a>
          </li>
        {/each}
      </ul>
    </section>
  {/each}
  {#if !look.isAdvanced}
    <button type="button" class="fl2-set-all" onclick={onSeeAll}>
      {$t('frameleaf_settings2_see_all')}
    </button>
  {/if}
</div>
