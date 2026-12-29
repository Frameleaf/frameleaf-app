<script lang="ts">
  import { page } from '$app/state';
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Links from '$lib/components/frameleaf/settings/kit/Links.svelte';
  import { commandCenterUrl, type SettingsAreaId, type SettingsHostSection } from '$lib/frameleaf/settings-areas';
  import { getMaintenanceStatus } from '@frameleaf/sdk';
  import { t } from 'svelte-i18n';

  /** Pages the classic look keeps in another area, which 2.0 lists at the foot of the page they belong with. */
  let { sections }: { sections: { area: SettingsAreaId; section: SettingsHostSection }[] } = $props();

  /** The classic look opens Maintenance on whether it is on, so its row here says so. */
  let maintenance = $state<string>();
  const listsMaintenance = $derived(sections.some(({ area }) => area === 'maintenance'));
  $effect(() => {
    if (listsMaintenance) {
      getMaintenanceStatus()
        .then(
          ({ active }) => (maintenance = $t(active ? 'frameleaf_carehome_maint_on' : 'frameleaf_carehome_maint_ok')),
        )
        // Its page says what is wrong; until then the row says what the page is for.
        .catch(() => {});
    }
  });
</script>

<KitPage>
  <Links
    stacked
    rows={sections.map(({ area, section }) => ({
      icon: section.icon,
      title: section.title,
      body: (area === 'maintenance' && maintenance) || section.subtitle,
      href: commandCenterUrl(area, section.key, { scope: page.url.searchParams.get('scope') ?? undefined }),
    }))}
  />
</KitPage>
