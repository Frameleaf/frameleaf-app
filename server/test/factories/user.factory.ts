import { Selectable } from 'kysely';
import { UserStatus } from 'src/enum.js';
import { UserMetadataTable } from 'src/schema/tables/user-metadata.table.js';
import { UserTable } from 'src/schema/tables/user.table.js';
import { UserLike } from 'test/factories/types.js';
import { newDate, newUuid, newUuidV7 } from 'test/small.factory.js';

export class UserFactory {
  #metadata: Selectable<UserMetadataTable>[] = [];

  /** FL-790: reads send an account without email as an empty string, so a built user always has one. */
  private constructor(private value: Selectable<UserTable> & { email: string }) {}

  static create(dto: UserLike = {}) {
    return UserFactory.from(dto).build();
  }

  static from(dto: UserLike = {}) {
    return new UserFactory({
      id: newUuid(),
      clusterGroupId: newUuid(),
      email: 'test@example.com',
      password: '',
      pinCode: null,
      createdAt: newDate(),
      profileImagePath: '',
      profileImageAssetId: null,
      isAdmin: false,
      shouldChangePassword: false,
      avatarColor: null,
      deletedAt: null,
      oauthId: null,
      updatedAt: newDate(),
      storageLabel: null,
      name: 'Test User',
      quotaSizeInBytes: null,
      quotaUsageInBytes: 0,
      status: UserStatus.Active,
      profileChangedAt: newDate(),
      updateId: newUuidV7(),
      uploadsPaused: false,
      importClaimPending: false,
      importOperationId: null,
      passwordLinkHash: null,
      passwordLinkExpiresAt: null,
      username: null,
      accountKind: 'standard',
      accessEndsAt: null,
      ...dto,
    });
  }

  metadata(dto: Partial<Selectable<UserMetadataTable>> & Pick<Selectable<UserMetadataTable>, 'key' | 'value'>) {
    this.#metadata.push({
      updatedAt: newDate(),
      updateId: newUuid(),
      ...dto,
      userId: this.value.id,
    });

    return this;
  }

  build() {
    return {
      ...this.value,
      metadata: this.#metadata,
    };
  }
}
