import type { Selectable } from 'kysely';
import type { PartnerTable } from 'src/schema/tables/partner.table.js';
import type { FactoryBuilder, PartnerLike, UserLike } from 'test/factories/types.js';
import { build } from 'test/factories/builder.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { newDate, newUuid, newUuidV7 } from 'test/small.factory.js';

function createPartnerRow(
  overrides: PartnerLike,
  resolvedSharedById: string,
  resolvedSharedWithId: string,
): Selectable<PartnerTable> {
  return {
    sharedById: resolvedSharedById,
    sharedWithId: resolvedSharedWithId,
    inTimeline: true,
    shareLocation: true,
    createId: newUuidV7(),
    createdAt: newDate(),
    updateId: newUuidV7(),
    updatedAt: newDate(),
    ...overrides,
  };
}

export class PartnerFactory {
  readonly #row: Selectable<PartnerTable>;
  #sharer!: UserFactory;
  #recipient!: UserFactory;

  private constructor(row: Selectable<PartnerTable>) {
    this.#row = row;
  }

  static from(overrides: PartnerLike = {}): PartnerFactory {
    const resolvedSharedById = overrides.sharedById ?? newUuid();
    const resolvedSharedWithId = overrides.sharedWithId ?? newUuid();

    return new PartnerFactory(createPartnerRow(overrides, resolvedSharedById, resolvedSharedWithId))
      .sharedBy({ id: resolvedSharedById })
      .sharedWith({ id: resolvedSharedWithId });
  }

  static create(overrides: PartnerLike = {}) {
    return PartnerFactory.from(overrides).build();
  }

  sharedWith(overrides: UserLike = {}, configure?: FactoryBuilder<UserFactory>): this {
    const recipientFactory = build(UserFactory.from(overrides), configure);
    this.#recipient = recipientFactory;
    this.#row.sharedWithId = recipientFactory.build().id;
    return this;
  }

  sharedBy(overrides: UserLike = {}, configure?: FactoryBuilder<UserFactory>): this {
    const sharerFactory = build(UserFactory.from(overrides), configure);
    this.#sharer = sharerFactory;
    this.#row.sharedById = sharerFactory.build().id;
    return this;
  }

  build() {
    return {
      ...this.#row,
      sharedWith: this.#recipient.build(),
      sharedBy: this.#sharer.build(),
    };
  }
}
