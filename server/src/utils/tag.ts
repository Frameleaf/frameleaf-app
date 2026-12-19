import { Tag } from 'src/database.js';
import { TagRepository } from 'src/repositories/tag.repository.js';

type UpsertRequest = { userId: string; tags: string[] };

/** The value `upsertTags` stores for a tag path: empty segments dropped, so `a//b/` is `a/b`. */
export const normalizeTagValue = (tag: string) => tag.split('/').filter(Boolean).join('/');

export const upsertTags = async <T extends Pick<Tag, 'id' | 'value'>>(
  repository: { upsertValue: (...args: Parameters<TagRepository['upsertValue']>) => Promise<T> },
  { userId, tags }: UpsertRequest,
) => {
  const leaves = [...new Set(tags)].map((tag) => normalizeTagValue(tag)).filter(Boolean);
  // Every tag and parent in one order (a parent sorts before its children), whatever order they were asked for in:
  // two jobs creating the same new tags would otherwise each wait for the other's.
  const paths = new Set(
    leaves.flatMap((leaf) => leaf.split('/').map((_, index, parts) => parts.slice(0, index + 1).join('/'))),
  );
  const created = new Map<string, T>();
  for (const value of [...paths].toSorted()) {
    const parent = created.get(value.slice(0, Math.max(0, value.lastIndexOf('/'))));
    created.set(value, await repository.upsertValue({ userId, value, parentId: parent?.id }));
  }

  return leaves.map((leaf) => created.get(leaf)!);
};
