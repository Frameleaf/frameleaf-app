<script lang="ts">
  import { TooltipProvider } from '@frameleaf/ui';
  import TopBar from './TopBar.svelte';

  let { onUploadClick }: { onUploadClick?: () => void } = $props();
</script>

<TooltipProvider>
  <TopBar hasRail={false} {onUploadClick} />
</TooltipProvider>
