import type { Tag } from 'src/database.js';
import type { TagResponseDto } from 'src/dtos/tag.dto.js';
import { newUuidV7 } from 'test/small.factory.js';

const TAG_EPOCH_ISO = '2021-01-01T00:00:00.000Z';

function createTagDate(): Date {
  return new Date('2021-01-01T00:00:00Z');
}

function createTagEntity(overrides: Partial<Tag> & Pick<Tag, 'id' | 'value'>): Tag {
  return {
    createdAt: createTagDate(),
    updatedAt: createTagDate(),
    color: null,
    parentId: null,
    ...overrides,
  };
}

function createTagResponse(overrides: Partial<TagResponseDto> & Pick<TagResponseDto, 'id' | 'name' | 'value'>) {
  return Object.freeze<TagResponseDto>({
    createdAt: TAG_EPOCH_ISO,
    updatedAt: TAG_EPOCH_ISO,
    ...overrides,
  });
}

const parentTag = Object.freeze<Tag>(createTagEntity({ id: 'tag-parent', value: 'Parent' }));
const childTag = Object.freeze<Tag>(
  createTagEntity({ id: 'tag-child', value: 'Parent/Child', parentId: parentTag.id }),
);
const baseTag = createTagEntity({ id: 'tag-1', value: 'Tag1' });
const coloredTag = createTagEntity({ id: 'tag-1', value: 'Tag1', color: '#000000' });

const upsertMeta = {
  userId: 'tag-user',
  updateId: newUuidV7(),
};

export const tagStub = {
  tag: baseTag,
  tagCreate: { ...baseTag, ...upsertMeta },
  color: coloredTag,
  colorCreate: { ...coloredTag, ...upsertMeta },
  parentUpsert: { ...parentTag, ...upsertMeta },
  childUpsert: { ...childTag, ...upsertMeta },
};

export const tagResponseStub = {
  tag1: createTagResponse({
    id: 'tag-1',
    name: 'Tag1',
    value: 'Tag1',
  }),
  color1: createTagResponse({
    id: 'tag-1',
    name: 'Tag1',
    value: 'Tag1',
    color: '#000000',
  }),
};
