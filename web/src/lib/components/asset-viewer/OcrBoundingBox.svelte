<script lang="ts">
  import { mediaQueryManager } from '$lib/stores/media-query-manager.svelte';
  import { calculateBoundingBoxMatrix, calculateFittedFontSize, type OcrBox } from '$lib/utils/ocr-utils';

  interface Props {
    ocrBox: OcrBox;
  }

  const { ocrBox }: Props = $props();

  const coarsePointer = $derived(mediaQueryManager.pointerCoarse);
  const geometry = $derived(calculateBoundingBoxMatrix(ocrBox.points));
  const matrixTransform = $derived(`matrix3d(${geometry.matrix.join(',')})`);
  const fittedFontSize = $derived(
    `${calculateFittedFontSize(ocrBox.text, geometry.width, geometry.height, ocrBox.verticalMode)}px`,
  );

  const writingModeCss = $derived.by(() => {
    if (ocrBox.verticalMode === 'cjk') {
      return 'writing-mode: vertical-rl;';
    }
    if (ocrBox.verticalMode === 'rotated') {
      return 'writing-mode: vertical-rl; text-orientation: sideways;';
    }
    return '';
  });

  const inlineStyle = $derived(
    [
      `font-size: ${fittedFontSize}`,
      `width: ${geometry.width}px`,
      `height: ${geometry.height}px`,
      `transform: ${matrixTransform}`,
      'transform-origin: 0 0',
      'touch-action: none',
      writingModeCss,
    ]
      .filter(Boolean)
      .join('; '),
  );

  let pendingFrameId: number | undefined;

  const cancelPendingSelection = () => {
    if (pendingFrameId !== undefined) {
      cancelAnimationFrame(pendingFrameId);
      pendingFrameId = undefined;
    }
  };

  $effect(() => cancelPendingSelection);

  const scheduleTouchSelectAll = (event: Event) => {
    const host = event.currentTarget as HTMLElement;
    cancelPendingSelection();
    pendingFrameId = requestAnimationFrame(() => {
      pendingFrameId = undefined;
      if (!host.isConnected) {
        return;
      }
      // eslint-disable-next-line unicorn/no-unnecessary-global-this
      globalThis.getSelection()?.selectAllChildren(host);
    });
  };
</script>

<div
  class={[
    'pointer-events-auto absolute top-0 left-0 flex cursor-text items-center justify-center border-2 border-blue-500',
    'focus:z-1 focus:border-3 focus:border-blue-600 focus:outline-none',
    coarsePointer
      ? 'bg-black/60 text-white select-all'
      : 'bg-blue-500/10 text-transparent transition-colors select-text hover:z-1 hover:border-3 hover:border-blue-600 hover:bg-black/60 hover:text-white',
    ocrBox.verticalMode === 'none' ? 'px-2 py-1 whitespace-nowrap' : 'px-1 py-2',
  ]}
  style={inlineStyle}
  data-testid="ocr-box"
  data-overlay-interactive
  tabindex="0"
  role="button"
  aria-label={ocrBox.text}
  onselectstart={coarsePointer ? scheduleTouchSelectAll : undefined}
>
  {ocrBox.text}
</div>
