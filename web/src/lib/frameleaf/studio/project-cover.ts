/**
 * A project's cover in Frameleaf 2.0 (FL-2495): the film's first picture the server accepts. Nothing
 * else sets one, so it follows the film each time the project is saved.
 *
 * The server refuses what is no library item (a frozen frame, an imported picture), what this session may
 * not place, and what is in the trash. Someone who has unlocked may get their own Locked photo as the
 * cover; the server shows it only while they are unlocked. A cover that goes to the trash later stays until
 * the project is next opened and saved, which gives it the next picture; deleted for good, it leaves the
 * project without a cover until then.
 */
import { isHttpError } from '@frameleaf/sdk';

const UUID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;

type Entry = { type?: unknown; from?: unknown; mediaId?: unknown; trackId?: unknown };

/** The film's pictures from its start on; where several lie over each other, the lowest first. */
export const coverAssetsOf = (graph: unknown): string[] => {
  const timeline = (graph as { timeline?: { items?: unknown; tracks?: unknown } } | null)?.timeline;
  const items = Array.isArray(timeline?.items) ? (timeline.items as Entry[]) : [];
  const tracks = Array.isArray(timeline?.tracks) ? (timeline.tracks as { id?: unknown; order?: unknown }[]) : [];
  const order = new Map(tracks.map((track) => [track.id, Number(track.order) || 0]));
  const height = (item: Entry) => order.get(item.trackId) ?? 0;
  const pictures = items
    .filter(
      (item) =>
        (item.type === 'video' || item.type === 'image') && typeof item.mediaId === 'string' && UUID.test(item.mediaId),
    )
    .sort((a, b) => Number(a.from) - Number(b.from) || height(b) - height(a))
    .map((item) => item.mediaId as string);
  return [...new Set(pictures)];
};

let turn = Promise.resolve();

/**
 * One change after another, over every Studio page this window opens: the last save of a page that was
 * left still gets its cover, and never over a newer one.
 */
export const inCoverTurn = (change: () => Promise<void>): Promise<void> => (turn = turn.then(change).catch(() => {}));

/**
 * Offers them in order until one is accepted, and answers with that one; `undefined` when the film has no
 * picture any more and the cover was taken away. A refused picture is remembered
 * and not offered again. Anything else that goes wrong stops here, for the next save to try again.
 */
export const offerCover = async (
  assetIds: readonly string[],
  refused: Set<string>,
  set: (assetId: string | null) => Promise<unknown>,
): Promise<string | null | undefined> => {
  if (assetIds.length === 0) {
    try {
      await set(null);
      return undefined;
    } catch {
      return null;
    }
  }
  for (const assetId of assetIds) {
    if (refused.has(assetId)) {
      continue;
    }
    try {
      await set(assetId);
      return assetId;
    } catch (error) {
      if (!isHttpError(error) || error.status !== 400) {
        return null;
      }
      refused.add(assetId);
    }
  }
  return null;
};
