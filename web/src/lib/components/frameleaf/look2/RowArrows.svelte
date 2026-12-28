<script lang="ts">
  import { prefersReducedMotion } from '$lib/frameleaf/motion';
  import { Icon } from '@frameleaf/ui';
  import { mdiChevronLeft, mdiChevronRight } from '@mdi/js';
  import { t } from 'svelte-i18n';

  /**
   * The two round arrows over a row of cards that runs past the edge. For a mouse only: a finger swipes and
   * the keyboard moves from card to card, so neither meets them. Wrap the row and this in `.fl2-arrow-row`.
   */
  let { row }: { row?: HTMLElement } = $props();

  let more = $state({ back: false, on: false });

  $effect(() => {
    const element = row;
    if (!element) {
      return;
    }
    const look = () => {
      // Right to left, scrollLeft runs from 0 down.
      const from = Math.abs(element.scrollLeft);
      more = { back: from > 4, on: from + element.clientWidth < element.scrollWidth - 4 };
    };
    look();
    // eslint-disable-next-line unicorn/prefer-observer-apis -- the arrows follow where the row is, not what it shows
    element.addEventListener('scroll', look, { passive: true });
    const size = new ResizeObserver(look);
    size.observe(element);
    return () => {
      element.removeEventListener('scroll', look);
      size.disconnect();
    };
  });

  const go = (way: -1 | 1) => {
    if (row) {
      const direction = getComputedStyle(row).direction === 'rtl' ? -way : way;
      row.scrollBy({
        left: direction * row.clientWidth * 0.8,
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      });
    }
  };
</script>

<button
  type="button"
  tabindex="-1"
  class="fl2-row-arrow is-back"
  aria-label={$t('previous')}
  disabled={!more.back}
  onclick={() => go(-1)}
>
  <Icon icon={mdiChevronLeft} size="24" aria-hidden />
</button>
<button
  type="button"
  tabindex="-1"
  class="fl2-row-arrow is-more"
  aria-label={$t('next')}
  disabled={!more.on}
  onclick={() => go(1)}
>
  <Icon icon={mdiChevronRight} size="24" aria-hidden />
</button>
