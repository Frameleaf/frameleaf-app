import type { Selectable } from 'kysely';
import type { ClusterGroupTable } from 'src/schema/tables/cluster-group.table.js';
import type { ClusterGroupLike } from 'test/factories/types.js';
import { newDate, newUuid, newUuidV7 } from 'test/small.factory.js';

function createClusterGroupRow(overrides: ClusterGroupLike): Selectable<ClusterGroupTable> {
  return {
    id: newUuid(),
    name: null,
    createdAt: newDate(),
    updatedAt: newDate(),
    updateId: newUuidV7(),
    ...overrides,
  };
}

export class ClusterGroupFactory {
  readonly #row: Selectable<ClusterGroupTable>;

  private constructor(row: Selectable<ClusterGroupTable>) {
    this.#row = row;
  }

  static from(overrides: ClusterGroupLike = {}): ClusterGroupFactory {
    return new ClusterGroupFactory(createClusterGroupRow(overrides));
  }

  static create(overrides: ClusterGroupLike = {}) {
    return ClusterGroupFactory.from(overrides).build();
  }

  build(): Selectable<ClusterGroupTable> {
    return { ...this.#row };
  }
}
