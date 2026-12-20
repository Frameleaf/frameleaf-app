<script lang="ts">
  import { focusTrap } from '$lib/actions/focus-trap';

  type Props = {
    show: boolean;
    active?: boolean;
  };

  let { show = $bindable(), active = $bindable() }: Props = $props();

  const openTrap = () => {
    show = true;
  };

  const closeTrap = () => {
    show = false;
  };
</script>

<button type="button" onclick={openTrap}>Open</button>

{#if show}
  <div use:focusTrap={{ active }}>
    <div>
      <span>text</span>
      <button data-testid="one" type="button" onclick={closeTrap}>Close</button>
    </div>
    <input data-testid="two" disabled />
    <input data-testid="three" />
  </div>
{/if}
