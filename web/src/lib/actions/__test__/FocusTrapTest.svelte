<script lang="ts">
  import { focusTrap } from '$lib/actions/focus-trap';

  type Props = {
    show: boolean;
    active?: boolean;
    initialFocus?: 'first' | 'container';
  };

  let { show = $bindable(), active = $bindable(), initialFocus }: Props = $props();

  const openTrap = () => {
    show = true;
  };

  const closeTrap = () => {
    show = false;
  };
</script>

<button type="button" onclick={openTrap}>Open</button>

{#if show}
  <div data-testid="trap" tabindex="-1" use:focusTrap={{ active, initialFocus }}>
    <div>
      <span>text</span>
      <button data-testid="one" type="button" onclick={closeTrap}>Close</button>
    </div>
    <input data-testid="two" disabled />
    <input data-testid="three" />
  </div>
{/if}
