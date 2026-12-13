<script lang="ts">
  import { page } from '$app/state';
  import FamilyTree from '$lib/components/frameleaf/people/FamilyTree.svelte';
  import UserPageLayout from '$lib/components/layouts/UserPageLayout.svelte';
  import { Route } from '$lib/route';
  import { gotoWithFocusAndScroll } from '$lib/utils/navigation';

  /** FL-981: People › Family tree. `?root=` is the person the tree starts from, so the address can be kept. */
  const rootId = $derived(page.url.searchParams.get('root') ?? undefined);
</script>

<UserPageLayout>
  <FamilyTree
    {rootId}
    onRootChange={(root) => gotoWithFocusAndScroll(Route.familyTree({ root }), { keepFocus: true })}
  />
</UserPageLayout>
