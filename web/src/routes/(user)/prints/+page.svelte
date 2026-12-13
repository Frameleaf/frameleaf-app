<script lang="ts">
  import PrintsBooks from '$lib/components/frameleaf/prints/PrintsBooks.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
</script>

<!-- FL-1066: Prints & books, one page whose tab and flow are in the address (lib/frameleaf/prints/route.ts). -->
<UserPageLayout scrollbar={false}>
  <PrintsBooks />
</UserPageLayout>
