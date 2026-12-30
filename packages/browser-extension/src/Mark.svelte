<script lang="ts">
  /** The Frameleaf symbol. The name is always written beside it. */
  let { size = 24 }: { size?: number } = $props();
</script>

<svg
  class="mark"
  width={size}
  height={size}
  viewBox="16 16 96 96"
  aria-hidden="true"
  focusable="false"
  ><path
    fill="currentColor"
    fill-rule="evenodd"
    d="M46 16 H106 Q112 16 112 22 V82 A30 30 0 0 1 82 112 H22 Q16 112 16 106 V46 A30 30 0 0 1 46 16 Z M91 35 C62 31 35 48 35 80 C35 86 37 91 40 94 C47 79 58 67 74 58 A3.2 3.2 0 1 1 77.2 63.6 C63 72 53 82 47 95 C52 96 58 96 64 95 C88 90 98 66 95 40 Q94.5 35.5 91 35 Z"
  /></svg
>
