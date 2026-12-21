<script lang="ts" module>
  // Shared DOM identifier used by Sidebar to return focus when the mobile drawer closes.
  export const menuButtonId = 'top-menu-button';
</script>

<script lang="ts">
  import TopBar from '$lib/components/frameleaf/TopBar.svelte';

  interface Props {
    onUploadClick?: () => void;
    noBorder?: boolean;
    /** Controls whether the mobile navigation drawer trigger is shown. */
    hasRail?: boolean;
  }

  const { onUploadClick, noBorder = false, hasRail = true }: Props = $props();
</script>

<TopBar {onUploadClick} {noBorder} {hasRail} />
