/**
 * A project's cover in Frameleaf 2.0 (FL-2495): the film's first picture. Nothing else sets one, so it
 * follows the film each time the project is saved.
 */
const UUID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;

type Entry = { type?: unknown; from?: unknown; mediaId?: unknown; trackId?: unknown };

/** The library item shown at the start of the film; where several lie over each other, the lowest. */
export const coverAssetOf = (graph: unknown): string | null => {
  const timeline = (graph as { timeline?: { items?: unknown; tracks?: unknown } } | null)?.timeline;
  const items = Array.isArray(timeline?.items) ? (timeline.items as Entry[]) : [];
  const tracks = Array.isArray(timeline?.tracks) ? (timeline.tracks as { id?: unknown; order?: unknown }[]) : [];
  const order = new Map(tracks.map((track) => [track.id, Number(track.order) || 0]));
  const height = (item: Entry) => order.get(item.trackId) ?? 0;
  const first = items
    .filter(
      (item) =>
        (item.type === 'video' || item.type === 'image') && typeof item.mediaId === 'string' && UUID.test(item.mediaId),
    )
    .sort((a, b) => Number(a.from) - Number(b.from) || height(b) - height(a))[0];
  return (first?.mediaId as string | undefined) ?? null;
};
