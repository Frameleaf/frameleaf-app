<script lang="ts">
  /**
   * FL-1637: a large preview with the eye check drawn on it: while `on`, a box on every face, green for open and
   * sharp, amber for soft focus, red for closed eyes (the approved prototype's `EyeBoxes`). The boxes are
   * decoration; the face list beside the preview says the same in words.
   */
  import type { Snippet } from 'svelte';
  import { t } from 'svelte-i18n';
  import { eyeFaceState, eyeStateKeys } from '$lib/components/frameleaf/PhotographyEyeBadge.svelte';
  import { eyeLabelAbove, type PhotoEyes } from '$lib/frameleaf/photography/api';

  type Props = { eyes: PhotoEyes | undefined; on: boolean; children: Snippet };
  let { eyes, on, children }: Props = $props();
  const pct = (value: number) => `${(value * 100).toFixed(2)}%`;
  let previewHeight = $state(0);
</script>

<span class="phw-eye-preview" bind:clientHeight={previewHeight}>
  {@render children()}
  {#if on && eyes}<span class="phw-eye-boxes" aria-hidden="true"
      >{#each eyes.faces as face, index (index)}{#if face.box}<span
            class="phw-eye-box"
            data-eyes={eyeFaceState(face)}
            data-label={eyeLabelAbove(
              eyeFaceState(face) === 'soft' || eyeFaceState(face) === 'closed',
              face.box,
              previewHeight,
            )
              ? 'above'
              : 'below'}
            style:left={pct(face.box.x)}
            style:top={pct(face.box.y)}
            style:width={pct(face.box.width)}
            style:height={pct(face.box.height)}><small>{$t(eyeStateKeys[eyeFaceState(face)])}</small></span
          >{/if}{/each}</span
    >{/if}
</span>
