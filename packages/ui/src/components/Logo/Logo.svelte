<script lang="ts">
  import { tv } from 'tailwind-variants';
  import { logoManager } from '../../services/logo-manager.svelte.js';
  import { themeManager } from '../../services/theme-manager.svelte.js';
  import type { LogoVariants, Size } from '../../types.js';
  import { cleanClass } from '../../utilities/internal.js';

  type Props = {
    size?: Size | 'landing';
    variant?: LogoVariants;
    class?: string;
  };

  const { variant = 'logo', size = 'medium', class: className }: Props = $props();

  const styles = tv({
    variants: {
      size: {
        tiny: 'h-8',
        small: 'h-10',
        medium: 'h-12',
        large: 'h-16',
        giant: 'h-24',
        landing: 'h-64',
      },
      variant: {
        stacked: '',
        inline: '',
        logo: 'bg-light aspect-square rounded-full shadow-lg',
        icon: 'aspect-square',
      },
    },
  });

  const src = $derived(logoManager.getLogo(variant, themeManager.value));
</script>

<img {src} class={cleanClass(styles({ size, variant }), className)} alt="Frameleaf logo" draggable="false" />
