<!-- eslint-disable @typescript-eslint/no-explicit-any -- Svelte's Component generic requires any for contravariant props and arbitrary exports/bindings -->
<script lang="ts" generics="ComponentProps extends Record<string, any> = any">
  import { TooltipProvider } from '@frameleaf/ui';
  import type { Component } from 'svelte';

  type WrapperProps = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    component: Component<ComponentProps, any, any>;
    componentProps: ComponentProps;
  };

  let { component: Target, componentProps }: WrapperProps = $props();
</script>

<TooltipProvider>
  <Target {...componentProps} />
</TooltipProvider>
