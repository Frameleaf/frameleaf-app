<script lang="ts">
  /** The brand kit's 2.0 logo. Inline, because its lettering is text in the brand font. Named by the link around it. */
  let { symbolOnly = false }: { symbolOnly?: boolean } = $props();
</script>

<svg class="fl2-logo" viewBox={symbolOnly ? '20 28 72 72' : '20 24 412 80'} aria-hidden="true">
  <path
    class="fl2-logo-leaf"
    fill-rule="evenodd"
    transform="translate(8 16) scale(0.75)"
    d="M46 16 H106 Q112 16 112 22 V82 A30 30 0 0 1 82 112 H22 Q16 112 16 106 V46 A30 30 0 0 1 46 16 Z M91 35 C62 31 35 48 35 80 C35 86 37 91 40 94 C47 79 58 67 74 58 A3.2 3.2 0 1 1 77.2 63.6 C63 72 53 82 47 95 C52 96 58 96 64 95 C88 90 98 66 95 40 Q94.5 35.5 91 35 Z"
  />
  {#if !symbolOnly}
    <!-- Latin letters in every language, so it never mirrors. -->
    <text x="108" y="84" direction="ltr" font-size="60" font-weight="600" letter-spacing="-1.6"
      >Frameleaf<tspan dx="3" dy="-32" font-size="12" font-weight="500" letter-spacing="0" fill-opacity="0.72">®</tspan
      ></text
    >
  {/if}
</svg>
