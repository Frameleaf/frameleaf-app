<script lang="ts">
  import { TooltipProvider } from '@frameleaf/ui';
  import type { ComponentProps } from 'svelte';
  import ManagePeoplePage from './+page.svelte';

  type WrapperProps = {
    data: ComponentProps<typeof ManagePeoplePage>['data'];
  };

  let { data }: WrapperProps = $props();
</script>

<TooltipProvider>
  <ManagePeoplePage {data} />
</TooltipProvider>
