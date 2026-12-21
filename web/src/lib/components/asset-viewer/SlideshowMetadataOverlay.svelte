<script lang="ts">
  import type { AssetResponseDto } from '@frameleaf/sdk';
  import { Text } from '@frameleaf/ui';
  import { DateTime } from 'luxon';
  import { formatApproximateDate } from '$lib/frameleaf/approximate-date';
  import { formatLuxon } from '$lib/frameleaf/date-format';
  import { SlideshowMetadataOverlayMode, slideshowStore } from '$lib/stores/slideshow.store';
  import { placeNamesLine } from '$lib/utils/place-names';
  import { fromISODateTime, fromISODateTimeUTC } from '$lib/utils/timeline-util';

  interface Props {
    asset: AssetResponseDto;
  }

  const { asset }: Props = $props();

  const { slideshowShowMetadataOverlay, slideshowMetadataOverlayMode } = slideshowStore;
  const OVERLAY_SCRIM_ALPHA = 0.7;

  const caption = $derived(asset.exifInfo?.description?.trim() ?? '');
  const descriptionOnly = $derived($slideshowMetadataOverlayMode === SlideshowMetadataOverlayMode.DescriptionOnly);

  const formattedDate = $derived.by(() => {
    const approximate = formatApproximateDate(asset.localDateTime, asset.dateAccuracy, undefined, { heading: true });
    if (approximate) {
      return approximate;
    }
    const exif = asset.exifInfo;
    const moment =
      exif?.timeZone && exif.dateTimeOriginal
        ? fromISODateTime(exif.dateTimeOriginal, exif.timeZone)
        : fromISODateTimeUTC(asset.localDateTime);
    return formatLuxon(moment, DateTime.DATE_MED_WITH_WEEKDAY);
  });

  const placeSummary = $derived(placeNamesLine(asset.exifInfo));

  const visible = $derived.by(() => {
    if (!$slideshowShowMetadataOverlay) {
      return false;
    }
    if (descriptionOnly) {
      return caption.length > 0;
    }
    return Boolean(caption || formattedDate || placeSummary);
  });

  const scrimGradient = `linear-gradient(to top, rgba(0, 0, 0, ${OVERLAY_SCRIM_ALPHA}) 0%, rgba(0, 0, 0, ${OVERLAY_SCRIM_ALPHA * 0.8}) 100%)`;
</script>

{#if visible}
  <div class="absolute inset-x-0 bottom-0 z-10">
    <div
      class="w-full px-6 pt-4"
      style:padding-bottom="calc(var(--fl-viewer-toolbar-offset, 0px) + 16px)"
      style:background={scrimGradient}
    >
      <div class="flex flex-col gap-2 text-white">
        {#if caption}
          <Text fontWeight="medium" class="leading-relaxed wrap-break-word whitespace-pre-wrap">{caption}</Text>
        {/if}
        {#if !descriptionOnly}
          <div class="flex flex-col gap-1 text-sm opacity-90">
            {#if formattedDate}
              <Text>{formattedDate}</Text>
            {/if}
            {#if placeSummary}
              <Text>{placeSummary}</Text>
            {/if}
          </div>
        {/if}
      </div>
    </div>
  </div>
{/if}
