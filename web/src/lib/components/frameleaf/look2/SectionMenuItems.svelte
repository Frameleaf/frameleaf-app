<script lang="ts">
  import MenuItem from '$lib/components/frameleaf/MenuItem.svelte';
  import { look2Places as places } from '$lib/frameleaf/look2-places.svelte';
  import type { SidebarSection } from '@frameleaf/sdk';
  import { Icon } from '@frameleaf/ui';
  import { mdiArrowDown, mdiArrowUp, mdiTuneVariant } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /** What every section heading's menu ends with: move the section, or arrange the whole sidebar. */
  let { section }: { section: SidebarSection } = $props();
</script>

<MenuItem disabled={!places.canStepSection(section, -1)} onSelect={() => places.stepSection(section, -1)}>
  <Icon icon={mdiArrowUp} size="18" aria-hidden={true} />{$t('frameleaf_look_section_up')}
</MenuItem>
<MenuItem disabled={!places.canStepSection(section, 1)} onSelect={() => places.stepSection(section, 1)}>
  <Icon icon={mdiArrowDown} size="18" aria-hidden={true} />{$t('frameleaf_look_section_down')}
</MenuItem>
<MenuItem onSelect={() => void places.arrange()}>
  <Icon icon={mdiTuneVariant} size="18" aria-hidden={true} />{$t('frameleaf_look_arrange')}
</MenuItem>
