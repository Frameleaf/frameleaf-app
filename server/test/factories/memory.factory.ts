import type { Selectable } from 'kysely';
import type { MemoryTable } from 'src/schema/tables/memory.table.js';
import type { AssetLike, FactoryBuilder, MemoryLike } from 'test/factories/types.js';
import { MemoryType } from 'src/enum.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { build } from 'test/factories/builder.factory.js';
import { newDate, newUuid, newUuidV7 } from 'test/small.factory.js';

function createMemoryRow(overrides: MemoryLike): Selectable<MemoryTable> {
  return {
    id: newUuid(),
    ownerId: newUuid(),
    sourceSpaceId: null,
    type: MemoryType.OnThisDay,
    data: { year: 2024 },
    occasion: null,
    isSaved: false,
    memoryAt: newDate(),
    seenAt: null,
    showAt: newDate(),
    hideAt: newDate(),
    createdAt: newDate(),
    updatedAt: newDate(),
    deletedAt: null,
    updateId: newUuidV7(),
    ...overrides,
  };
}

export class MemoryFactory {
  readonly #row: Selectable<MemoryTable>;
  #assetFactories: AssetFactory[] = [];

  private constructor(row: Selectable<MemoryTable>) {
    this.#row = row;
  }

  static from(overrides: MemoryLike = {}): MemoryFactory {
    return new MemoryFactory(createMemoryRow(overrides));
  }

  static create(overrides: MemoryLike = {}) {
    return MemoryFactory.from(overrides).build();
  }

  asset(overrides: AssetLike, configure?: FactoryBuilder<AssetFactory>): this {
    this.#assetFactories.push(build(AssetFactory.from(overrides), configure));
    return this;
  }

  build() {
    return {
      ...this.#row,
      sourceSpace: null as { id: string; name: string } | null,
      assets: this.#assetFactories.map((entry) => entry.build()),
    };
  }
}
