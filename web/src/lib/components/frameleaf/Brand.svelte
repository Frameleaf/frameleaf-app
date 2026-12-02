<script lang="ts">
  /**
   * The Frameleaf lockup for a page that stands outside the app shell: the full-screen error
   * page, a public share frame. It sits directly on the page, with the clear space the brand
   * asks for, and picks its artwork from the surface it is on (Logo.svelte holds the rules).
   *
   * `surface="auto"` follows the app theme, which is right for anything on the canvas. Pass
   * `dark` or `light` when the page draws its own background, and `mono` for the white artwork
   * over a photograph.
   */
  import Logo from '$lib/components/frameleaf/Logo.svelte';

  let {
    surface = 'auto',
    mono = false,
    size = 'tiny',
    arrive = false,
    custom = '',
    customName = '',
  }: {
    surface?: 'light' | 'dark' | 'auto';
    mono?: boolean;
    size?: 'tiny' | 'small' | 'medium';
    /** Fade the lockup in once as it appears (sign-in, first run). */
    arrive?: boolean;
    /** FL-1886: the server's own logo, in place of the Frameleaf lockup. */
    custom?: string;
    customName?: string;
  } = $props();
</script>

<span class="brand"><Logo variant="lockup" {surface} {mono} {size} {arrive} {custom} {customName} clearSpace /></span>

<style>
  .brand {
    display: inline-flex;
    align-items: center;
  }
</style>
