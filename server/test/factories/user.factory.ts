import type { Selectable } from 'kysely';
import type { UserMetadataTable } from 'src/schema/tables/user-metadata.table.js';
import type { UserTable } from 'src/schema/tables/user.table.js';
import type { UserLike } from 'test/factories/types.js';
import { UserStatus } from 'src/enum.js';
import { newDate, newUuid, newUuidV7 } from 'test/small.factory.js';

type UserRowWithEmail = Selectable<UserTable> & { email: string };
type UserMetadataEntryInput = Partial<Selectable<UserMetadataTable>> &
  Pick<Selectable<UserMetadataTable>, 'key' | 'value'>;

function createUserRow(overrides: UserLike): UserRowWithEmail {
  return {
    id: newUuid(),
    clusterGroupId: newUuid(),
    email: 'test@example.com',
    username: null,
    name: 'Test User',
    password: '',
    pinCode: null,
    oauthId: null,
    isAdmin: false,
    accountKind: 'standard',
    status: UserStatus.Active,
    shouldChangePassword: false,
    uploadsPaused: false,
    importClaimPending: false,
    importOperationId: null,
    passwordLinkHash: null,
    passwordLinkExpiresAt: null,
    accessEndsAt: null,
    avatarColor: null,
    profileImagePath: '',
    profileImageAssetId: null,
    profileChangedAt: newDate(),
    storageLabel: null,
    quotaSizeInBytes: null,
    quotaUsageInBytes: 0,
    createdAt: newDate(),
    updatedAt: newDate(),
    deletedAt: null,
    updateId: newUuidV7(),
    ...overrides,
  };
}

export class UserFactory {
  readonly #row: UserRowWithEmail;
  #metadataRows: Selectable<UserMetadataTable>[] = [];

  private constructor(row: UserRowWithEmail) {
    this.#row = row;
  }

  static from(overrides: UserLike = {}): UserFactory {
    return new UserFactory(createUserRow(overrides));
  }

  static create(overrides: UserLike = {}) {
    return UserFactory.from(overrides).build();
  }

  metadata(entry: UserMetadataEntryInput): this {
    this.#metadataRows.push({
      updatedAt: newDate(),
      updateId: newUuid(),
      ...entry,
      userId: this.#row.id,
    });
    return this;
  }

  build() {
    return {
      ...this.#row,
      metadata: this.#metadataRows,
    };
  }
}
