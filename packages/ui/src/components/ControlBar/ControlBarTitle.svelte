<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { Color, FontWeight, HeadingSize, HeadingTag } from '../../types.js';
  import Heading from '../Heading/Heading.svelte';

  type Props = {
    tag?: HeadingTag;
    class?: string;
    size?: HeadingSize;
    color?: Color;
    fontWeight?: FontWeight;
    children: Snippet;
  };

  const { size = 'small', fontWeight = 'medium', color, tag, class: className, children }: Props = $props();
</script>

<Heading {tag} {size} {color} {fontWeight} class={className}>
  {@render children?.()}
</Heading>
