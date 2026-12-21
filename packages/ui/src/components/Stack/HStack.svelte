<script lang="ts">
  import type { HStackProps } from '../../types.js';
  import Stack from './Stack.svelte';

  const { class: className, children, ...props }: HStackProps = $props();
</script>

<Stack direction="row" align="center" class={className} {...props}>
  {@render children()}
</Stack>
