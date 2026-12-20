import type { Selectable } from 'kysely';
import type { PersonGroupTable } from 'src/schema/tables/person-group.table.js';
import type { PersonGroupLike } from 'test/factories/types.js';
import { newDate, newUuid, newUuidV7 } from 'test/small.factory.js';

function createPersonGroupRow(overrides: PersonGroupLike): Selectable<PersonGroupTable> {
  return {
    id: newUuid(),
    clusterGroupId: newUuid(),
    createId: newUuidV7(),
    createdAt: newDate(),
    updateId: newUuidV7(),
    updatedAt: newDate(),
    ...overrides,
  };
}

export class PersonGroupFactory {
  readonly #row: Selectable<PersonGroupTable>;

  private constructor(row: Selectable<PersonGroupTable>) {
    this.#row = row;
  }

  static from(overrides: PersonGroupLike = {}): PersonGroupFactory {
    return new PersonGroupFactory(createPersonGroupRow(overrides));
  }

  static create(overrides: PersonGroupLike = {}) {
    return PersonGroupFactory.from(overrides).build();
  }

  build(): Selectable<PersonGroupTable> {
    return { ...this.#row };
  }
}
