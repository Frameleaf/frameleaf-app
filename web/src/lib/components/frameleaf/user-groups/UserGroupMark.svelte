<script lang="ts">
  /**
   * A group's mark (FL-805, prototype `GroupMark` in settings-v2/cloud/Groups.jsx): a rounded square in
   * the group's colour with its first letter. Group pictures are rounded squares, like people's.
   */
  import { groupColourValue } from '$lib/components/frameleaf/user-groups/user-groups';

  let { name, color, size = 44 }: { name: string; color?: string | null; size?: number } = $props();

  const letter = $derived(Array.from(name.trim())[0]?.toUpperCase() ?? '');
</script>

<span
  class="user-group-mark"
  style:width="{size}px"
  style:height="{size}px"
  style:font-size="{Math.round(size * 0.42)}px"
  style:background={groupColourValue(color)}
  aria-hidden="true">{letter}</span
>

<style>
  .user-group-mark {
    display: inline-grid;
    flex-shrink: 0;
    place-items: center;
    /* FL-1395: people and group pictures are rounded squares, never circles. */
    border-radius: 18%;
    color: white;
    font-weight: 600;
    line-height: 1;
  }
</style>
