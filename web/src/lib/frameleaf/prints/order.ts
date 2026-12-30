import type { MessageFormatter } from 'svelte-i18n';
import type { PrintProduct, PrintSize } from '$lib/frameleaf/prints/api';
import type { PrintPhoto } from '$lib/frameleaf/prints/photos';

/** "4 × 6 in", the nearest inch size for people who think in inches (mock `sizeInches`). */
export const sizeInches = (size: Pick<PrintSize, 'short' | 'long'>, $t: MessageFormatter) =>
  $t('frameleaf_prints_size_inches', {
    values: { short: Math.round(size.short / 2.54), long: Math.round(size.long / 2.54) },
  });

/** Why a photo is left out of an order, in the reader's language (the server says so in English). */
export const unprintableText = (photo: Pick<PrintPhoto, 'isVideo' | 'partnerLocked'>, $t: MessageFormatter) =>
  photo.partnerLocked
    ? $t('frameleaf_prints_unprintable_partner')
    : photo.isVideo
      ? $t('frameleaf_prints_unprintable_video')
      : $t('frameleaf_prints_unprintable_small');

/** The low-resolution warning for one photo at one size, with the largest size that will look good. */
export const lowResolutionText = (
  photo: Pick<PrintPhoto, 'width' | 'height'>,
  product: Pick<PrintProduct, 'name'>,
  good: Pick<PrintSize, 'label'> | undefined,
  $t: MessageFormatter,
) =>
  `${$t('frameleaf_prints_low_res_pixels', { values: { width: photo.width, height: photo.height } })} ${
    good
      ? $t('frameleaf_prints_low_res_largest', { values: { size: good.label } })
      : $t('frameleaf_prints_low_res_none', { values: { product: product.name } })
  }`;
