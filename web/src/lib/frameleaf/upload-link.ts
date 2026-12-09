import { AssetTypeEnum, getBaseUrl, type SharedLinkUploadResponseDto } from '@frameleaf/sdk';
import { ApiError, uploadRequest } from '$lib/utils';
import { asQueryString } from '$lib/utils/shared-links';

/**
 * FL-887: upload-only links. The visitor's uploads, and the owner's log grouped into visits.
 */

/** How a run of uploads through the link ended. */
export type UploadRunResult = {
  sent: number;
  failed: File[];
  /** The link reached its item limit; nothing more was sent once it said so. */
  full: boolean;
  /** The link ended while the visitor was sending. */
  expired: boolean;
};

/** Uploads at once: enough to keep a phone's connection busy without starving it. */
const CONCURRENCY = 3;

const refusal = (error: unknown): 'full' | 'expired' | undefined => {
  if (!(error instanceof ApiError)) {
    return;
  }
  const details = error.details as unknown as { reason?: string } | undefined;
  if (error.statusCode === 403 && details?.reason === 'upload_limit') {
    return 'full';
  }
  if (error.statusCode === 401) {
    return 'expired';
  }
};

/**
 * Sends each file through the link, a few at a time. The server adds each to the album and records it with the
 * visitor's name; a refusal for the limit or the link ending stops what has not started yet.
 */
export const uploadThroughLink = async (
  files: File[],
  {
    key,
    slug,
    uploaderName,
    onSent,
  }: { key?: string; slug?: string; uploaderName?: string; onSent?: (sent: number) => void },
): Promise<UploadRunResult> => {
  const query = asQueryString({ key, slug });
  const result: UploadRunResult = { sent: 0, failed: [], full: false, expired: false };
  const queue = [...files];

  const sendOne = async (file: File) => {
    const at = new Date(file.lastModified || Date.now()).toISOString();
    const data = new FormData();
    data.append('fileCreatedAt', at);
    data.append('fileModifiedAt', at);
    data.append('isFavorite', 'false');
    if (uploaderName) {
      data.append('uploaderName', uploaderName);
    }
    data.append('assetData', new File([file], file.name));
    await uploadRequest({ url: `${getBaseUrl()}/assets${query ? `?${query}` : ''}`, data });
  };

  const worker = async () => {
    while (queue.length > 0 && !result.full && !result.expired) {
      const file = queue.shift()!;
      try {
        await sendOne(file);
        result.sent++;
        onSent?.(result.sent);
      } catch (error) {
        const reason = refusal(error);
        if (reason === 'full') {
          result.full = true;
        } else if (reason === 'expired') {
          result.expired = true;
        } else {
          result.failed.push(file);
        }
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, files.length) }, worker));
  return result;
};

/** One visit in the owner's log: what one visitor added in one sitting. */
export type UploadVisit = {
  key: string;
  name: string | null;
  at: string;
  assetIds: string[];
  photos: number;
  videos: number;
};

/** Items a visitor adds within this long of each other count as one visit. */
const VISIT_GAP_MS = 30 * 60 * 1000;

/** The log, newest first, as visits: consecutive items under the same name, close together in time. */
export const groupUploadVisits = (uploads: SharedLinkUploadResponseDto[]): UploadVisit[] => {
  const visits: UploadVisit[] = [];
  let last: { visit: UploadVisit; at: number } | undefined;
  for (const upload of uploads) {
    const at = new Date(upload.createdAt).getTime();
    const name = upload.uploaderName ?? null;
    if (!last || last.visit.name !== name || last.at - at > VISIT_GAP_MS) {
      const visit: UploadVisit = {
        key: upload.assetId,
        name,
        at: upload.createdAt,
        assetIds: [],
        photos: 0,
        videos: 0,
      };
      visits.push(visit);
      last = { visit, at };
    }
    last.visit.assetIds.push(upload.assetId);
    if (upload.type === AssetTypeEnum.Video) {
      last.visit.videos++;
    } else {
      last.visit.photos++;
    }
    last.at = at;
  }
  return visits;
};
