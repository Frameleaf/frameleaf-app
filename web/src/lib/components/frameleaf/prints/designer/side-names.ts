import { t as translate, type Translations } from 'svelte-i18n';
import type { Readable } from 'svelte/store';
import type { DesignImage, DesignSide, DesignText, PrintDesign } from '$lib/frameleaf/prints/design';
import { monthNames } from '$lib/frameleaf/prints/prints';

type Translate = typeof translate extends Readable<infer Formatter> ? Formatter : never;

/** "Front", "Pages 2 and 3", "March 2027". */
export function sideName(
  t: Translate,
  design: PrintDesign,
  { areaId, page }: Pick<DesignSide, 'areaId' | 'page'>,
  locale?: string | null,
) {
  if (areaId === 'page') {
    // The lab's first page, inside the cover, stays blank.
    return t('frameleaf_prints_design_side_pages', { values: { from: page * 2 + 2, to: page * 2 + 3 } });
  }
  if (areaId === 'month' && design.calendar) {
    const { start, year } = design.calendar;
    return `${monthNames(locale)[(start + page) % 12]} ${year + Math.floor((start + page) / 12)}`;
  }
  return t(`frameleaf_prints_design_side_${areaId}` as Translations);
}

/** Which space it is, where a side has more than one: "left", "top right". */
export function placeName(t: Translate, element: DesignImage | DesignText, side: DesignSide) {
  if (side.elements.length < 2) {
    return '';
  }
  const [x, y] =
    element.t === 'image'
      ? [element.box[0] + element.box[2] / 2, element.box[1] + element.box[3] / 2]
      : [element.x, element.y];
  const across = x < 0.4 ? 'left' : x > 0.6 ? 'right' : '';
  const down = y < 0.4 ? 'top' : y > 0.6 ? 'bottom' : '';
  return [down, across]
    .filter(Boolean)
    .concat(down || across ? [] : ['middle'])
    .map((word) => t(`frameleaf_prints_design_place_${word}` as Translations))
    .join(' ');
}
