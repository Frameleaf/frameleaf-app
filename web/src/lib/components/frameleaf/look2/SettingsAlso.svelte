<script lang="ts">
  import KitPage from '$lib/components/frameleaf/settings/kit/KitPage.svelte';
  import Links from '$lib/components/frameleaf/settings/kit/Links.svelte';
  import { commandCenterUrl, type SettingsAreaId, type SettingsHostSection } from '$lib/frameleaf/settings-areas';

  /** Pages the classic look keeps in another area, which 2.0 lists at the foot of the page they belong with. */
  let { sections }: { sections: { area: SettingsAreaId; section: SettingsHostSection }[] } = $props();
</script>

<KitPage>
  <Links
    stacked
    rows={sections.map(({ area, section }) => ({
      icon: section.icon,
      title: section.title,
      body: section.subtitle,
      href: commandCenterUrl(area, section.key),
    }))}
  />
</KitPage>
