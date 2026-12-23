<script lang="ts">
  import { TooltipProvider } from '@frameleaf/ui';
  import type { ComponentProps } from 'svelte';
  import Page from './+page.svelte';

  interface Props {
    data: ComponentProps<typeof Page>['data'];
  }

  const { data }: Props = $props();
</script>

<TooltipProvider>
  <Page {data} />
</TooltipProvider>
