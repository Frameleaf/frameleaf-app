import type { AuthDto } from 'src/dtos/auth.dto.js';
import type { ApiKeyLike, FactoryBuilder, SharedLinkLike, UserLike } from 'test/factories/types.js';
import { ApiKeyFactory } from 'test/factories/api-key.factory.js';
import { build } from 'test/factories/builder.factory.js';
import { SharedLinkFactory } from 'test/factories/shared-link.factory.js';
import { UserFactory } from 'test/factories/user.factory.js';
import { newUuid } from 'test/small.factory.js';

export class AuthFactory {
  readonly #userFactory: UserFactory;
  #sharedLinkFactory?: SharedLinkFactory;
  #apiKeyFactory?: ApiKeyFactory;
  #sessionContext?: AuthDto['session'];

  private constructor(userFactory: UserFactory) {
    this.#userFactory = userFactory;
  }

  static from(overrides: UserLike = {}): AuthFactory {
    return new AuthFactory(UserFactory.from(overrides));
  }

  static create(overrides: UserLike = {}): AuthDto {
    return AuthFactory.from(overrides).build();
  }

  apiKey(overrides: ApiKeyLike = {}, configure?: FactoryBuilder<ApiKeyFactory>): this {
    this.#apiKeyFactory = build(ApiKeyFactory.from(overrides), configure);
    return this;
  }

  sharedLink(overrides: SharedLinkLike = {}, configure?: FactoryBuilder<SharedLinkFactory>): this {
    this.#sharedLinkFactory = build(SharedLinkFactory.from(overrides), configure);
    return this;
  }

  session(overrides: Partial<AuthDto['session']> = {}): this {
    this.#sessionContext = {
      id: newUuid(),
      hasElevatedPermission: false,
      ...overrides,
    };
    return this;
  }

  build(): AuthDto {
    const builtUser = this.#userFactory.build();
    const accountKindFields = builtUser.accountKind === 'standard' ? {} : { accountKind: builtUser.accountKind };

    return {
      user: {
        id: builtUser.id,
        isAdmin: builtUser.isAdmin,
        name: builtUser.name,
        email: builtUser.email,
        quotaUsageInBytes: builtUser.quotaUsageInBytes,
        quotaSizeInBytes: builtUser.quotaSizeInBytes,
        ...accountKindFields,
      },
      sharedLink: this.#sharedLinkFactory?.build(),
      apiKey: this.#apiKeyFactory?.build(),
      session: this.#sessionContext,
    };
  }
}
