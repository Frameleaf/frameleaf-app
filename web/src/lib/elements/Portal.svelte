<script module lang="ts">
  export { portal } from './portal';
</script>

<!--
@component
Mounts its children inside an alternate DOM container (`document.body` by default).
-->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import { portal as portalAction } from './portal';

  interface Props {
    /** Destination DOM element or CSS selector. */
    target?: HTMLElement | string;
    children?: Snippet;
  }

  let { target = 'body', children }: Props = $props();
</script>

<div use:portalAction={target} hidden>
  {@render children?.()}
</div>
