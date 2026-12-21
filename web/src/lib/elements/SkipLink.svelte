<script lang="ts">
  import { Button } from '@frameleaf/ui';
  import { t } from 'svelte-i18n';
  import { getTabbable } from '$lib/utils/focus-util';

  type Breakpoint = 'sm' | 'md' | 'lg' | 'xl' | '2xl';

  interface Props {
    /** CSS selector for the landmark container to receive focus. */
    target?: string;
    /** Custom button label; defaults to the localized skip-to-content string. */
    text?: string;
    /** Minimum responsive breakpoint at which the skip link is rendered. */
    breakpoint?: Breakpoint;
  }

  const BREAKPOINT_CLASSES: Record<Breakpoint, string> = {
    sm: 'hidden sm:block',
    md: 'hidden md:block',
    lg: 'hidden lg:block',
    xl: 'hidden xl:block',
    '2xl': 'hidden 2xl:block',
  };

  let { target = 'main', text, breakpoint }: Props = $props();

  let focused = $state(false);

  const label = $derived(text ?? $t('skip_to_content'));
  const visibilityClass = $derived(breakpoint ? BREAKPOINT_CLASSES[breakpoint] : '');

  const jumpToTarget = () => {
    const landmark = document.querySelector<HTMLElement>(target);
    if (!landmark) {
      return;
    }
    getTabbable(landmark)[0]?.focus();
  };
</script>

<div class="absolute inset-s-2 top-2 transition-transform {focused ? 'translate-y-0' : 'sr-only -translate-y-10'}">
  <Button
    size="small"
    onclick={jumpToTarget}
    class={visibilityClass}
    onfocus={() => (focused = true)}
    onblur={() => (focused = false)}
  >
    {label}
  </Button>
</div>
