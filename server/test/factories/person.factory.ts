import type { Selectable } from 'kysely';
import type { PersonTable } from 'src/schema/tables/person.table.js';
import type { PersonLike } from 'test/factories/types.js';
import { newDate, newUuid, newUuidV7 } from 'test/small.factory.js';

function createPersonRow(overrides: PersonLike): Selectable<PersonTable> {
  return {
    personGroupId: newUuid(),
    ownerId: newUuid(),
    linkedUserId: null,
    faceAssetId: null,
    name: 'person',
    birthDate: null,
    color: null,
    thumbnailPath: '/data/thumbs/person-thumbnail.jpg',
    isFavorite: false,
    isFeaturedFaceManual: false,
    isHidden: false,
    createdAt: newDate(),
    updatedAt: newDate(),
    updateId: newUuidV7(),
    ...overrides,
  };
}

export class PersonFactory {
  readonly #row: Selectable<PersonTable>;

  private constructor(row: Selectable<PersonTable>) {
    this.#row = row;
  }

  static from(overrides: PersonLike = {}): PersonFactory {
    return new PersonFactory(createPersonRow(overrides));
  }

  static create(overrides: PersonLike = {}) {
    return PersonFactory.from(overrides).build();
  }

  build(): Selectable<PersonTable> {
    return { ...this.#row };
  }
}
