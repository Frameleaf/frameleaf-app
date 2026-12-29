<script lang="ts">
  /**
   * FL-1082: the Create menu (prototype `CreateMenuItems`), from the viewer's toolbar and the selection bar. One
   * photo offers Animate and Restyle; several offer "Restyle each" with the total, and Animate says it works on
   * one photo at a time. Videos are left out and counted. The prices are the server's (`createPrices`); a line
   * whose price isn't known yet shows without one.
   *
   * It is fixed to the window beside the button that opened it, so no scrolling toolbar or frosted capsule clips
   * it. On a phone the viewer's menu opens above the bottom toolbar instead (create.css).
   */
  import { Route } from '$lib/route';
  import { batchTotal, CREATE_BATCH_LIMIT, type CreateKind } from '$lib/frameleaf/create';
  import { createPrices } from '$lib/frameleaf/create-prices.svelte';
  import { formatUsd } from '$lib/frameleaf/cloud-ml';
  import { Icon } from '@frameleaf/ui';
  import { mdiCreationOutline, mdiMotionPlayOutline, mdiPaletteOutline } from '@mdi/js';
  import { onMount, tick } from 'svelte';
  import { t } from '$lib/frameleaf/american';

  let {
    count = 1,
    videos = 0,
    hub = true,
    anchor,
    placement = 'below-end',
    viewer = false,
    onPick,
    onClose,
  }: {
    /** Photos Create can use. */
    count?: number;
    /** Videos in the selection, left out. */
    videos?: number;
    /** Offer "Open Create". */
    hub?: boolean;
    anchor?: HTMLElement;
    placement?: 'below-end' | 'above-start';
    /** The viewer's menu: dark like its toolbar, and above the bottom toolbar on phones. */
    viewer?: boolean;
    onPick: (kind: CreateKind) => void;
    onClose: () => void;
  } = $props();

  const photos = $derived(Math.min(count, CREATE_BATCH_LIMIT));
  const animateFrom = $derived(createPrices.animateFrom);
  const restyleUnit = $derived(createPrices.unit('restyle'));

  let menu = $state<HTMLElement>();
  let position = $state<{ top?: string; bottom?: string; left?: string; right?: string }>({});

  const place = () => {
    if (!anchor) {
      return;
    }
    const rect = anchor.getBoundingClientRect();
    const gap = 8;
    position =
      placement === 'below-end'
        ? { top: `${rect.bottom + gap}px`, right: `${Math.max(gap, window.innerWidth - rect.right)}px` }
        : {
            bottom: `${window.innerHeight - rect.top + gap + 2}px`,
            left: `${Math.max(gap, Math.min(rect.left, window.innerWidth - 320 - gap))}px`,
          };
  };

  const items = () => [...(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [])];

  onMount(() => {
    place();
    void tick().then(() => items()[0]?.focus());
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menu?.contains(target) && !anchor?.contains(target)) {
        onClose();
      }
    };
    document.addEventListener('pointerdown', outside, { capture: true });
    return () => document.removeEventListener('pointerdown', outside, true);
  });

  const onkeydown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      anchor?.focus();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      const all = items();
      const at = all.indexOf(document.activeElement as HTMLElement);
      const next = (at + (event.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length;
      all[next]?.focus();
    }
  };
</script>

<svelte:window onresize={place} />

<!-- svelte-ignore a11y_interactive_supports_focus -->
<div
  bind:this={menu}
  class="crt-menu fl-scope"
  class:is-viewer={viewer}
  class:is-bar={!viewer}
  role="menu"
  aria-label={$t('frameleaf_create_title')}
  style:top={position.top}
  style:bottom={position.bottom}
  style:left={position.left}
  style:right={position.right}
  {onkeydown}
  data-testid="create-menu"
>
  <div role="group" aria-label={$t('frameleaf_create_title')}>
    <button type="button" role="menuitem" disabled={photos !== 1} onclick={() => onPick('animate')}>
      <Icon icon={mdiMotionPlayOutline} size="18" aria-hidden />
      <span>
        <strong>{$t('frameleaf_create_animate')}</strong>
        <small>{$t(photos > 1 ? 'frameleaf_create_menu_animate_one' : 'frameleaf_create_menu_animate_line')}</small>
      </span>
      {#if photos === 1 && animateFrom !== null}
        <em>{$t('frameleaf_create_from_price', { values: { price: formatUsd(animateFrom) } })}</em>
      {/if}
    </button>
    <button type="button" role="menuitem" disabled={photos < 1} onclick={() => onPick('restyle')}>
      <Icon icon={mdiPaletteOutline} size="18" aria-hidden />
      <span>
        <strong>{$t(photos > 1 ? 'frameleaf_create_restyle_each' : 'frameleaf_create_restyle')}</strong>
        <small>
          {photos > 1
            ? $t('frameleaf_create_menu_restyle_each_line', { values: { count: photos } })
            : $t('frameleaf_create_menu_restyle_line')}
        </small>
      </span>
      {#if restyleUnit !== null}
        <em>
          {photos > 1
            ? formatUsd(batchTotal(restyleUnit, photos))
            : $t('frameleaf_create_price_a_photo', { values: { price: formatUsd(restyleUnit) } })}
        </em>
      {/if}
    </button>
  </div>
  <p class="crt-menu-note">
    {[
      videos > 0 ? $t('frameleaf_create_menu_videos_left_out', { values: { count: videos } }) : '',
      count > CREATE_BATCH_LIMIT ? $t('frameleaf_create_menu_limit', { values: { limit: CREATE_BATCH_LIMIT } }) : '',
      $t('frameleaf_create_menu_note'),
      createPrices.sample ? $t('frameleaf_create_sample_prices') : '',
    ]
      .filter(Boolean)
      .join(' ')}
  </p>
  {#if hub}
    <div role="group" aria-label={$t('more')}>
      <a role="menuitem" href={Route.create()} onclick={onClose}>
        <Icon icon={mdiCreationOutline} size="18" aria-hidden />
        <span><strong>{$t('frameleaf_create_open_create')}</strong></span>
      </a>
    </div>
  {/if}
</div>
