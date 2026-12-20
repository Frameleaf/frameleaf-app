import { render } from '@testing-library/svelte';
import type { Component, ComponentProps } from 'svelte';
import TestWrapper from '$lib/components/TestWrapper.svelte';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Svelte's ComponentProps<K> requires Component<any, any, any>
export const renderWithTooltips = <K extends Component<any, any, any>>(component: K, props: ComponentProps<K>) => {
  return render(TestWrapper as Component<{ component: K; componentProps: ComponentProps<K> }>, {
    component,
    componentProps: props,
  });
};
