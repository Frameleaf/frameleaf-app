import { Tag } from 'src/database.js';
import { TagRepository } from 'src/repositories/tag.repository.js';

type TagUpsertInput = {
  userId: string;
  tags: string[];
};

export const normalizeTagValue = (tag: string): string => tag.split('/').filter(Boolean).join('/');

const expandAncestors = (normalizedPath: string): string[] => {
  const segments = normalizedPath.split('/');
  const hierarchy: string[] = [];
  for (let depth = 1; depth <= segments.length; depth++) {
    hierarchy.push(segments.slice(0, depth).join('/'));
  }
  return hierarchy;
};

export const upsertTags = async <T extends Pick<Tag, 'id' | 'value'>>(
  repository: { upsertValue: (...args: Parameters<TagRepository['upsertValue']>) => Promise<T> },
  { userId, tags }: TagUpsertInput,
): Promise<T[]> => {
  const leafPaths = [...new Set(tags)].map((raw) => normalizeTagValue(raw)).filter(Boolean);
  const allPaths = new Set(leafPaths.flatMap((leaf) => expandAncestors(leaf)));
  const resolvedByPath = new Map<string, T>();

  for (const pathValue of [...allPaths].toSorted()) {
    const separatorIndex = pathValue.lastIndexOf('/');
    const parentPath = separatorIndex > 0 ? pathValue.slice(0, separatorIndex) : '';
    const parentRecord = resolvedByPath.get(parentPath);
    const upserted = await repository.upsertValue({
      userId,
      value: pathValue,
      parentId: parentRecord?.id,
    });
    resolvedByPath.set(pathValue, upserted);
  }

  return leafPaths.map((leaf) => resolvedByPath.get(leaf)!);
};
