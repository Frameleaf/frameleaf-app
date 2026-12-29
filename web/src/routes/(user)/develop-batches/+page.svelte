<script lang="ts">
  import { headingName } from '$lib/components/frameleaf/settings/kit/heading-name';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
  import DevelopBatchPanel from '$lib/components/frameleaf/DevelopBatchPanel.svelte';
  import type { PageData } from './$types';
  import { t } from 'svelte-i18n';
  let { data }: { data: PageData } = $props();
</script>

<UserPageLayout
  ><div class="develop-batches fl2-page fl2-head">
    <!-- FL-1809: named as every way in names it; "Edit in another app" stays the selection's action. -->
    <h1>{$headingName($t('frameleaf_activity_edits_title'))}</h1>
    <DevelopBatchPanel initialBatchId={data.batchId} />
  </div></UserPageLayout
>

<style>
  /* The standard page gutter beside the rail, as RAW support and Activity; the column stays readable. */
  .develop-batches {
    max-inline-size: 60rem;
    padding: var(--fl-space-5) var(--fl-space-6) var(--fl-space-6);
  }
  /* The page title in the app's display style, as on RAW support and Library Care. */
  h1 {
    margin-block-end: var(--fl-space-6);
    font: var(--fl-type-display);
    letter-spacing: var(--fl-tracking-display);
  }
  @media (max-width: 700px) {
    /* With the page's own 8px, the 16px phone gutter. */
    .develop-batches {
      padding: var(--fl-space-4) var(--fl-space-2);
    }
  }
</style>
