<script lang="ts">
  /**
   * The Frameleaf brand mark (FL-135), and the one place its usage rules live.
   *
   * Sourced from the authorized `design/frameleaf/brand-kit` originals, plus the one light-surface
   * derivative described below; nothing here is redrawn, recolored or re-exported.
   *
   * Which artwork is drawn follows from three props:
   *
   * `variant`
   * - `symbol` (or the earlier name `icon`): the leaf-in-frame symbol alone, for compact
   *   branding. The transparent gradient symbol (`frameleaf-symbol.svg`) is safe on any surface.
   * - `lockup` (or `inline`): the symbol with the wordmark.
   *
   * `surface` (or the earlier name `theme`): what the mark sits on, not the app theme. The light and
   * dark versions of the logo, never in a box or plate (owner, 2026-10-16):
   * - `dark`: `frameleaf-logo-dark.svg`, the brand kit's logo for dark backgrounds, unmodified
   *   (white "Frame", green "leaf").
   * - `light`: `frameleaf-logo-on-light.svg`, the light version
   *   (design/frameleaf/derivatives/frameleaf-logo-light.svg, FL-135): the kit's dark logo with
   *   "Frame" in dark ink, because the kit ships no light-background wordmark. A white wordmark
   *   never goes on a light surface.
   * - `auto`: follows the app theme, for a mark that sits on the canvas or a panel.
   *
   * `mono`: the single-colour white artwork (`frameleaf-symbol-white.svg`,
   * `frameleaf-logo-white.svg`), for a dark surface where the gradient would compete: over a
   * photograph or the viewer. There is no mono artwork for a light surface, so `mono` is ignored
   * there and the light rules above apply.
   *
   * Size and space: `size` picks a height; `LOGO_MIN_HEIGHT` (tokens.ts) is enforced as a floor; `clearSpace`
   * pads the mark by a quarter of its height on every side so neighbours keep their distance.
   *
   * `arrive` fades the mark in once as it appears, for the moments Frameleaf introduces itself:
   * sign-in and first run. Never in the top bar, never on an error.
   *
   * `custom` (FL-1886): the server's own logo, an image an administrator chose in place of Frameleaf's. It
   * is drawn for either variant at the same height and at most five times as wide; `customName` is its
   * accessible name. Only the top bar, the sign-in page and
   * the public shared-link pages pass it: Frameleaf's own pages keep the mark.
   *
   * `decorative` marks the mark `aria-hidden`/`alt=""` for callers (e.g. `TopBar`) that already
   * wrap it in an element carrying its own accessible name, so the name is never announced twice.
   */
  import { LOGO_CLEAR_SPACE, LOGO_MIN_HEIGHT } from '$lib/frameleaf/tokens';
  import { Theme as AppTheme, themeManager } from '@frameleaf/ui';
  import logoDarkUrl from '../../assets/frameleaf/frameleaf-logo-dark.svg?url';
  import logoOnLightUrl from '../../assets/frameleaf/frameleaf-logo-on-light.svg?url';
  import logoWhiteUrl from '../../assets/frameleaf/frameleaf-logo-white.svg?url';
  import symbolWhiteUrl from '../../assets/frameleaf/frameleaf-symbol-white.svg?url';
  import symbolUrl from '../../assets/frameleaf/frameleaf-symbol.svg?url';

  // Matches @frameleaf/ui's `Logo` size scale so call sites that previously rendered the vendored
  // Immich mark at a given size render this mark at the same size.
  const sizeClasses = {
    tiny: 'h-8',
    small: 'h-10',
    medium: 'h-12',
    large: 'h-16',
    giant: 'h-24',
    landing: 'h-64',
  } as const;
  /** The same scale in px, to work out the clear space. */
  const sizeHeights = { tiny: 32, small: 40, medium: 48, large: 64, giant: 96, landing: 256 } as const;

  type Surface = 'light' | 'dark' | 'auto';

  type Props = {
    variant?: 'symbol' | 'lockup' | 'icon' | 'inline';
    surface?: Surface;
    /** The earlier name for `surface`; `surface` wins when both are given. */
    theme?: 'light' | 'dark';
    mono?: boolean;
    size?: keyof typeof sizeClasses;
    clearSpace?: boolean;
    /** Fade the mark in once as it appears (sign-in, first run). */
    arrive?: boolean;
    decorative?: boolean;
    /** The server's own logo (an image URL); empty draws the Frameleaf mark. */
    custom?: string;
    customName?: string;
    class?: string;
  };

  let {
    variant = 'symbol',
    surface,
    theme = 'dark',
    mono = false,
    size,
    clearSpace = false,
    arrive = false,
    decorative = false,
    custom = '',
    customName = '',
    class: className = '',
  }: Props = $props();

  const name = 'Frameleaf';
  /** The custom logo that would not draw; the Frameleaf mark stands in until another is chosen. */
  let failed = $state('');
  const sizedClass = $derived([size ? sizeClasses[size] : '', className].filter(Boolean).join(' '));
  const symbolOnly = $derived(variant === 'symbol' || variant === 'icon');
  const onDark = $derived.by(() => {
    const requested: Surface = surface ?? theme;
    return requested === 'auto' ? themeManager.value === AppTheme.Dark : requested === 'dark';
  });
  // Mono exists only as white artwork, so only on a dark surface.
  const white = $derived(mono && onDark);
  const padding = $derived(clearSpace ? `${sizeHeights[size ?? 'tiny'] * LOGO_CLEAR_SPACE}px` : undefined);
</script>

{#if custom && custom !== failed}
  <!-- An <img> never runs an SVG's scripts, so an uploaded SVG is safe here. -->
  <img
    src={custom}
    alt={decorative ? '' : customName}
    aria-hidden={decorative || undefined}
    class="fl-logo-custom {sizedClass}"
    onerror={() => (failed = custom)}
    class:fl-logo-arrive={arrive}
  />
{:else if symbolOnly}
  <img
    src={white ? symbolWhiteUrl : symbolUrl}
    alt={decorative ? '' : name}
    aria-hidden={decorative || undefined}
    class="fl-logo-symbol {sizedClass}"
    class:fl-logo-clear={clearSpace}
    class:fl-logo-arrive={arrive}
    style:min-height="{LOGO_MIN_HEIGHT.symbol}px"
    style:padding
  />
{:else}
  <img
    src={onDark ? (white ? logoWhiteUrl : logoDarkUrl) : logoOnLightUrl}
    alt={decorative ? '' : name}
    aria-hidden={decorative || undefined}
    class="fl-logo-lockup {sizedClass}"
    class:fl-logo-clear={clearSpace}
    class:fl-logo-arrive={arrive}
    style:min-height="{LOGO_MIN_HEIGHT.lockup}px"
    style:padding
  />
{/if}

<style>
  .fl-logo-symbol,
  .fl-logo-lockup {
    width: auto;
    max-width: 100%;
  }
  /* The server's own logo keeps its shape inside the mark's height. */
  .fl-logo-custom {
    width: auto;
    max-width: min(100%, 10rem);
    object-fit: contain;
  }
  /* Clear space is padding outside the drawn height (a quarter of it, set inline). */
  .fl-logo-clear {
    box-sizing: content-box;
  }
  /* The mark fades in once (base.css keyframes); important so it outranks the global clamp. */
  .fl-logo-arrive {
    animation: fl-fade-in var(--fl-motion-slow) var(--fl-ease) both;
  }
  @media (prefers-reduced-motion: reduce) {
    .fl-logo-arrive {
      animation: fl-fade-in var(--fl-duration-reduced) var(--fl-ease) both !important;
    }
  }
</style>
