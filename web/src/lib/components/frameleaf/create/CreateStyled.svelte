<script lang="ts">
  /**
   * FL-1082: a stand-in for a style at a strength, over the person's own photo (prototype `Styled`): CSS filters
   * (and the SVG filters in CreateLooks.svelte) at the strength's opacity. The real look comes from Frameleaf Cloud.
   */
  import { CREATE_STYLE_FILTERS, type CreateStyle } from '$lib/frameleaf/create';

  let { src, style, strength = 70 }: { src: string; style: CreateStyle; strength?: number } = $props();
</script>

<span
  class="crt-styled"
  class:is-watercolour={style === 'watercolour'}
  class:is-film={style === 'film'}
  class:is-sketch={style === 'sketch'}
  class:is-vintage={style === 'vintage'}
  class:is-comic={style === 'comic'}
>
  <img {src} alt="" draggable="false" />
  <img
    class="crt-styled-look"
    {src}
    alt=""
    draggable="false"
    style:filter={CREATE_STYLE_FILTERS[style]}
    style:opacity={strength / 100}
  />
  <span class="crt-styled-paper" style:opacity={strength / 100}></span>
</span>
