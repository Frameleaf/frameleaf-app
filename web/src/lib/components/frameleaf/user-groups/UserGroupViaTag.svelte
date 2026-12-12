<script lang="ts">
  /**
   * "via Family" (FL-805, prototype `.hh-via`): on someone who has an album or a space because they are
   * in a group, with a dot in the group's colour. Hovering says how to take that access away.
   */
  import { groupColourValue } from '$lib/components/frameleaf/user-groups/user-groups';
  import { t } from 'svelte-i18n';

  let { name, color }: { name: string; color?: string | null } = $props();
</script>

<span class="via" title={$t('user_group_share_via_help', { values: { group: name } })}>
  <i style:background={groupColourValue(color)} aria-hidden="true"></i>
  {$t('user_group_share_via', { values: { group: name } })}
</span>

<style>
  .via {
    display: inline-flex;
    align-items: center;
    gap: var(--fl-space-2);
    width: fit-content;
    padding: var(--fl-space-1) var(--fl-space-2);
    border-radius: var(--fl-radius-pill);
    background: var(--fl-raised);
    color: var(--fl-muted);
    font-size: var(--fl-font-micro);
    font-weight: 500;
    line-height: 1.3;
    white-space: nowrap;
  }
  i {
    width: 8px;
    height: 8px;
    border-radius: 50%;
  }
</style>
