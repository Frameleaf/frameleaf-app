<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { HeadingSize, HeadingTag } from '../../types.js';
  import Heading from '../Heading/Heading.svelte';

  type Props = {
    tag?: HeadingTag;
    class?: string;
    size?: HeadingSize;
    children: Snippet;
  };

  const { size = 'small', tag, class: className, children }: Props = $props();
</script>

<Heading {tag} {size} class={className}>
  {@render children?.()}
</Heading>
