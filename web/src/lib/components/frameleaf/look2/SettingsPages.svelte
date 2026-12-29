<script lang="ts">
  import type { KitTone } from '$lib/components/frameleaf/settings/kit/Pill.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { settingsGroups, type SettingsPageId } from '$lib/frameleaf/look2-settings-pages';
  import { menuName } from '$lib/frameleaf/menu-name';
  import { commandCenterUrl, type SettingsAreaId } from '$lib/frameleaf/settings-areas';
  import { Route } from '$lib/route';
  import { LookView } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiChevronRight } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /** Every page the Everyday view lists, with how it is doing where there is something to say. */
  let {
    areas,
    isAdmin,
    status = {},
  }: {
    areas: ReadonlySet<SettingsAreaId>;
    isAdmin: boolean;
    status?: Partial<Record<SettingsPageId, { tone: KitTone; words: string }>>;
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
            <a href={page.id === 'automations' ? Route.automations() : commandCenterUrl(page.area, page.section)}>
              <Icon icon={page.icon} size="22" aria-hidden />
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
    <button type="button" class="fl2-set-all" onclick={() => void look.set({ view: LookView.Advanced })}>
      {$t('frameleaf_settings2_see_all')}
    </button>
  {/if}
</div>
