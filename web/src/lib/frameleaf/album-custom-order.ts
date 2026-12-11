import type { AlbumTextCardResponseDto } from '@frameleaf/sdk';

/**
 * FL-869 custom photo order and FL-881 text cards: an album in Custom order is one sequence of photos and
 * cards, sorted by the position the server keeps for each (`GET /timeline/ordered?sort=custom` and
 * `GET /albums/{id}/text-cards`). These helpers turn that into what the page draws and into the placement a
 * move sends (`afterAssetId` / `afterTextCardId`, null for the start).
 */

export type OrderedPhoto<T> = { kind: 'asset'; id: string; position: number; asset: T };
export type OrderedCard = { kind: 'card'; id: string; position: number; card: AlbumTextCardResponseDto };
export type OrderedEntry<T> = OrderedPhoto<T> | OrderedCard;

/** Where a block goes: after a photo, after a card, or at the start (`afterAssetId: null`). */
export type Placement = { afterAssetId: string | null } | { afterTextCardId: string };

/** A run of photos under the card that starts it; the first run has no card. */
export type OrderedSection<T> = { card: AlbumTextCardResponseDto | null; assets: T[] };

/**
 * Photos and cards in one order. Photos come in the server's custom order; a photo without a position (added
 * while the order was being read) keeps its place after the photo before it. Cards go before the first photo
 * whose position is greater than theirs.
 */
export const mergeOrder = <T extends { id: string }>(
  photos: { asset: T; position: number | null | undefined }[],
  cards: AlbumTextCardResponseDto[],
): OrderedEntry<T>[] => {
  const sortedCards = [...cards].sort((a, b) => a.position - b.position);
  const entries: OrderedEntry<T>[] = [];
  let cardIndex = 0;
  let last = -Infinity;
  for (const { asset, position } of photos) {
    const at = position ?? last;
    while (cardIndex < sortedCards.length && sortedCards[cardIndex].position < at) {
      const card = sortedCards[cardIndex++];
      entries.push({ kind: 'card', id: card.id, position: card.position, card });
    }
    entries.push({ kind: 'asset', id: asset.id, position: at, asset });
    last = at;
  }
  for (const card of sortedCards.slice(cardIndex)) {
    entries.push({ kind: 'card', id: card.id, position: card.position, card });
  }
  return entries;
};

/** Each card starts a new run of photos (the grid draws a card across the full row, then its photos). */
export const orderSections = <T>(entries: OrderedEntry<T>[]): OrderedSection<T>[] => {
  const sections: OrderedSection<T>[] = [{ card: null, assets: [] }];
  for (const entry of entries) {
    if (entry.kind === 'card') {
      sections.push({ card: entry.card, assets: [] });
    } else {
      sections.at(-1)!.assets.push(entry.asset);
    }
  }
  // No empty run of photos before the first card.
  return sections[0].assets.length === 0 && sections.length > 1 ? sections.slice(1) : sections;
};

const placementAfter = <T>(entry: OrderedEntry<T> | undefined): Placement =>
  entry ? (entry.kind === 'card' ? { afterTextCardId: entry.id } : { afterAssetId: entry.id }) : { afterAssetId: null };

/** The placement that puts the moving items just before `targetId` (or just after it with `after`). */
export const placementAt = <T>(
  entries: OrderedEntry<T>[],
  movingIds: Iterable<string>,
  targetId: string,
  side: 'before' | 'after',
): Placement | null => {
  const moving = new Set(movingIds);
  if (moving.has(targetId)) {
    return null;
  }
  const rest = entries.filter(({ id }) => !moving.has(id));
  const index = rest.findIndex(({ id }) => id === targetId);
  if (index === -1) {
    return null;
  }
  return placementAfter(side === 'after' ? rest[index] : rest[index - 1]);
};

/**
 * Move earlier / Move later: the moving items, gathered into one block in their current order, go one place
 * before the item ahead of the first of them, or one place past the item after it. Null when already at that end.
 */
export const placementStep = <T>(
  entries: OrderedEntry<T>[],
  movingIds: Iterable<string>,
  direction: 'earlier' | 'later',
): Placement | null => {
  const moving = new Set(movingIds);
  const first = entries.findIndex(({ id }) => moving.has(id));
  if (first === -1) {
    return null;
  }
  const rest = entries.filter(({ id }) => !moving.has(id));
  // where the block sits now among the others: the count of others before its first item
  const slot = entries.slice(0, first).filter(({ id }) => !moving.has(id)).length;
  const gathered = entries.filter(({ id }) => moving.has(id)).every((entry, index) => entries[first + index] === entry);
  const target = direction === 'earlier' ? slot - 1 : gathered ? slot + 1 : slot;
  if (target < 0 || target > rest.length || (gathered && target === slot)) {
    return null;
  }
  return placementAfter(rest[target - 1]);
};

/** The sequence as it will be after the move, so the grid shows it at once (the server's answer follows). */
export const applyPlacement = <T>(
  entries: OrderedEntry<T>[],
  movingIds: Iterable<string>,
  placement: Placement,
): OrderedEntry<T>[] => {
  const moving = new Set(movingIds);
  const block = entries.filter(({ id }) => moving.has(id));
  const rest = entries.filter(({ id }) => !moving.has(id));
  const afterId = 'afterTextCardId' in placement ? placement.afterTextCardId : placement.afterAssetId;
  const index = afterId === null ? 0 : rest.findIndex(({ id }) => id === afterId) + 1;
  if (afterId !== null && index === 0) {
    return entries;
  }
  return [...rest.slice(0, index), ...block, ...rest.slice(index)];
};

/** The moving ids in the album's order, as the server wants them. */
export const inOrder = <T>(entries: OrderedEntry<T>[], ids: Iterable<string>) => {
  const wanted = new Set(ids);
  return entries.filter(({ id }) => wanted.has(id));
};

/**
 * FL-1936: where "Add text" sits on the seam between two photos. Each photo that follows another photo, mapped
 * to that photo, which a card added there goes after. The first photo of the album and of each run after a card
 * has no seam before it.
 */
export const photoSeams = <T>(entries: OrderedEntry<T>[]): Map<string, string> => {
  const seams = new Map<string, string>();
  for (const [index, entry] of entries.entries()) {
    const before = entries[index - 1];
    if (entry.kind === 'asset' && before?.kind === 'asset') {
      seams.set(entry.id, before.id);
    }
  }
  return seams;
};
