<script lang="ts">
  /** Which view Frameleaf 2.0 opens in. The switch stays at the top of the sidebar afterwards. */
  import ViewSwitch from '$lib/components/frameleaf/look2/ViewSwitch.svelte';
  import { look } from '$lib/frameleaf/look.svelte';
  import { t } from 'svelte-i18n';
</script>

<div class="su2-view">
  <div aria-live="polite">
    <strong>{$t('frameleaf_setup2_view')}</strong>
    <span>{look.isAdvanced ? $t('frameleaf_setup2_view_advanced') : $t('frameleaf_setup2_view_everyday')}</span>
  </div>
  <ViewSwitch />
</div>
