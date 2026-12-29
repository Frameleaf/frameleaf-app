<script lang="ts">
  import { TooltipProvider } from '@frameleaf/ui';
  import TopBar from './TopBar.svelte';

  let { onUploadClick, hasRail = false }: { onUploadClick?: () => void; hasRail?: boolean } = $props();
</script>

<TooltipProvider>
  <TopBar {hasRail} {onUploadClick} />
</TooltipProvider>
