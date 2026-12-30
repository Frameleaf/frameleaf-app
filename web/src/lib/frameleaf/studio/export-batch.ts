import type { StudioExportBatchCreateDto, StudioExportCreateDto } from '@frameleaf/sdk';
import { DateTime } from 'luxon';
import { newRequestKey } from '$lib/frameleaf/request-key';

/**
 * One "Export more than one shape" request. The batch API takes the reframed shapes only, so Original
 * is queued as an ordinary export beside it (FL-1120); each part keeps its own idempotency key.
 */
export type DeliveryRequest = {
  batch: Omit<StudioExportBatchCreateDto, 'requestKey'> | null;
  original: Omit<StudioExportCreateDto, 'requestKey'> | null;
};
export type DeliverySubmission = {
  projectId: string;
  batch: StudioExportBatchCreateDto | null;
  original: StudioExportCreateDto | null;
};

const withoutKey = <T extends { requestKey?: string; timeZone?: string }>(value: T | null) => {
  if (!value) {
    return null;
  }
  return { ...value, requestKey: undefined, timeZone: undefined };
};

/** FL-2511: the finished film is dated where the person is, not in UTC. */
const timeZone = () => DateTime.local().zoneName;

/** Keep the reviewed payload and keys after a lost response or partial admission. */
export function deliverySubmission(
  projectId: string,
  request: DeliveryRequest,
  previous: DeliverySubmission | null,
): DeliverySubmission {
  if (previous) {
    const prior = { batch: withoutKey(previous.batch), original: withoutKey(previous.original) };
    if (previous.projectId !== projectId || JSON.stringify(prior) !== JSON.stringify(request)) {
      throw new Error('studio_export_batch_changed');
    }
    return previous;
  }
  return {
    projectId,
    batch: request.batch && { ...request.batch, timeZone: timeZone(), requestKey: newRequestKey() },
    original: request.original && { ...request.original, timeZone: timeZone(), requestKey: newRequestKey() },
  };
}

/** One ordinary export: the same choice asked for again keeps its key, a different one is a new export. */
export function exportSubmission(
  projectId: string,
  original: Omit<StudioExportCreateDto, 'requestKey'>,
  previous: DeliverySubmission | null,
): DeliverySubmission {
  try {
    return deliverySubmission(projectId, { batch: null, original }, previous);
  } catch {
    return deliverySubmission(projectId, { batch: null, original }, null);
  }
}
