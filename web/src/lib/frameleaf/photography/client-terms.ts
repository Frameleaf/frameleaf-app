import type { MessageFormatter } from 'svelte-i18n';
import type { WorkflowConfig } from '$lib/frameleaf/photography/workflow-api';

type Terms = Pick<WorkflowConfig, 'additionalPrice' | 'collectionPrice'> & {
  bundles: unknown[];
  paymentTiming?: WorkflowConfig['paymentTiming'];
  turnaroundDays?: number;
};

/**
 * When a client pays, and when the photographs are ready, in the words the client reads. The studio sees the same
 * words where it publishes. No payment line when nothing costs anything, no days when none are given.
 */
export const clientTerms = (
  $t: MessageFormatter,
  { additionalPrice, bundles, collectionPrice, paymentTiming, turnaroundDays }: Terms,
) => [
  ...(paymentTiming && (additionalPrice > 0 || collectionPrice !== null || bundles.length > 0)
    ? [
        paymentTiming === 'before-editing'
          ? $t('frameleaf_photography_payment_before_editing')
          : $t('frameleaf_photography_payment_after_approval'),
      ]
    : []),
  ...(turnaroundDays ? [$t('frameleaf_photography_client_turnaround', { values: { days: turnaroundDays } })] : []),
];
