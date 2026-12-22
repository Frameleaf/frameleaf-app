import type { DuplicateReviewSummaryDto } from '@frameleaf/sdk';
import type { MessageFormatter } from 'svelte-i18n';

type ReviewLanes = Pick<DuplicateReviewSummaryDto, 'same' | 'alike'>;

/**
 * FL-2130: how many groups the review lists, which every page that counts duplicates says. In a file of its own so
 * those pages don't load the whole review (`duplicate-review.ts`) for one sum.
 */
export const reviewGroupCount = ({ same, alike }: ReviewLanes) => same.groups + alike.groups;

/**
 * FL-2321: what waits in the review, split as its two tabs split it ("Same photo" and "Look-alikes"), so a row never
 * calls a copy of one photo a look-alike. Undefined when nothing waits.
 */
export const reviewGroupsToReview = ($t: MessageFormatter, { same, alike }: ReviewLanes): string | undefined => {
  if (same.groups > 0 && alike.groups > 0) {
    return $t('frameleaf_dupes_review_both', { values: { same: same.groups, alike: alike.groups } });
  }
  if (same.groups > 0) {
    return $t('frameleaf_dupes_review_same', { values: { count: same.groups } });
  }
  if (alike.groups > 0) {
    return $t('frameleaf_carehome_row_dupes_groups', { values: { count: alike.groups } });
  }
  return undefined;
};
