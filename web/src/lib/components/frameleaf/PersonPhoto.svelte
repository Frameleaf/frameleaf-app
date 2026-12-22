<script lang="ts">
  import UserAvatar, { type Size } from '$lib/components/shared-components/UserAvatar.svelte';
  import type { ComponentProps } from 'svelte';

  /**
   * An account's photo in the September 24 shape: every people photo is a squircle
   * (apple-style.css "people photos: squircle everywhere"). The mask works in every engine, so it wraps the
   * existing avatar instead of re-implementing its image and fallback.
   */
  interface Props {
    user: ComponentProps<typeof UserAvatar>['user'];
    size?: Size;
  }

  let { user, size = 'sm' }: Props = $props();
</script>

<span class="person-photo" aria-hidden="true"><UserAvatar {user} {size} noTitle /></span>

<style>
  /* The shape is the shared people photo circle (app.css), through UserAvatar. */
  .person-photo {
    display: inline-flex;
    flex-shrink: 0;
  }
</style>
