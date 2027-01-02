<script lang="ts">
  import { page } from '$app/state';
  import PrintsBooks from '$lib/components/frameleaf/prints/PrintsBooks.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
</script>

<!--
  FL-1066: Prints & books, one page whose tab and flow are in the address (lib/frameleaf/prints/route.ts).
  FL-2552: the designer takes the width of the library menu too.
-->
<UserPageLayout scrollbar={false} rail={page.url.searchParams.get('view') !== 'design'}>
  <PrintsBooks />
</UserPageLayout>
