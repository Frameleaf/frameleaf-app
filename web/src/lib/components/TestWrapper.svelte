<!-- eslint-disable @typescript-eslint/no-explicit-any -- Svelte's Component generic requires any for contravariant props and arbitrary exports/bindings -->
<script lang="ts">
  import { TooltipProvider } from '@frameleaf/ui';
  import type { Component } from 'svelte';

  type WrapperProps = {
    component: Component<any, any, any>;
    componentProps: Record<string, any>;
  };

  let { component: Target, componentProps }: WrapperProps = $props();
</script>

<TooltipProvider>
  <Target {...componentProps} />
</TooltipProvider>
