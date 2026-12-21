import type { OAuthProfile } from 'src/repositories/oauth.repository.js';
import type { OAuthProfileLike } from 'test/factories/types.js';
import { newUuid } from 'test/small.factory.js';

function createOAuthProfileData(overrides: OAuthProfileLike): OAuthProfile {
  const subjectId = newUuid();

  return {
    sub: subjectId,
    name: 'Name',
    given_name: 'Given',
    family_name: 'Family',
    email: `oauth-${subjectId}@example.com`,
    email_verified: true,
    ...overrides,
  };
}

export class OAuthProfileFactory {
  readonly #profile: OAuthProfile;

  private constructor(profile: OAuthProfile) {
    this.#profile = profile;
  }

  static from(overrides: OAuthProfileLike = {}): OAuthProfileFactory {
    return new OAuthProfileFactory(createOAuthProfileData(overrides));
  }

  static create(overrides: OAuthProfileLike = {}): OAuthProfile {
    return OAuthProfileFactory.from(overrides).build();
  }

  build(): OAuthProfile {
    return { ...this.#profile };
  }
}
