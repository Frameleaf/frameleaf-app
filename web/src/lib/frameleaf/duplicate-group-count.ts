import type { DuplicateReviewSummaryDto } from '@frameleaf/sdk';

/**
 * FL-2130: how many groups the review lists, which every page that counts duplicates says. In a file of its own so
 * those pages don't load the whole review (`duplicate-review.ts`) for one sum.
 */
export const reviewGroupCount = ({ same, alike }: Pick<DuplicateReviewSummaryDto, 'same' | 'alike'>) =>
  same.groups + alike.groups;
