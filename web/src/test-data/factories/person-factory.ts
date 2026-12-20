import { faker } from '@faker-js/faker';
import type { PeopleListItemDto, PersonResponseDto } from '@frameleaf/sdk';
import { Sync } from 'factory.ts';

const buildPersonDefaults = (): Sync.Builder<PersonResponseDto> => ({
  id: faker.string.uuid(),
  name: faker.person.fullName(),
  birthDate: faker.date.past().toISOString(),
  isHidden: faker.datatype.boolean(),
  thumbnailPath: faker.system.filePath(),
  updatedAt: faker.date.recent().toISOString(),
});

export const personFactory = Sync.makeFactory<PersonResponseDto>(buildPersonDefaults);

// Person list item returned by GET /people with FL-37 asset counts and recency.
export const peopleListItemFactory = Sync.makeFactory<PeopleListItemDto>(() => ({
  ...personFactory.build(),
  assetCount: faker.number.int({ min: 1, max: 50 }),
  lastSeenAt: faker.date.past().toISOString(),
}));
