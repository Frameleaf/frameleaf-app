import { BadRequestException } from '@nestjs/common';
import sanitize from 'sanitize-filename';
import type { Insertable } from 'kysely';
import type { UserAdmin } from 'src/database.js';
import type { ClusterGroupRepository } from 'src/repositories/cluster-group.repository.js';
import type { ConfigRepository } from 'src/repositories/config.repository.js';
import type { CryptoRepository } from 'src/repositories/crypto.repository.js';
import type { EventRepository } from 'src/repositories/event.repository.js';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import type { UserRepository } from 'src/repositories/user.repository.js';
import type { UserTable } from 'src/schema/tables/user.table.js';
import { SALT_ROUNDS } from 'src/constants.js';
import { UserMetadataKey } from 'src/enum.js';
import { usernameProblem } from 'src/validation.js';

export interface UserProvisioningDeps {
  configRepository: ConfigRepository;
  userRepository: UserRepository;
  cryptoRepository: CryptoRepository;
  clusterGroupRepository: ClusterGroupRepository;
  eventRepository: EventRepository;
  logger: LoggingRepository;
}

/** Returns whether initial administrator setup is permitted and no admin account exists yet. */
export async function checkSetupAvailable(
  deps: Pick<UserProvisioningDeps, 'configRepository' | 'userRepository'>,
): Promise<boolean> {
  const { setup } = deps.configRepository.getEnv();
  return setup.allow && !(await deps.userRepository.hasAdmin());
}

/** Throws if initial administrator setup is unavailable. */
export async function assertSetupAvailable(isAvailable: () => Promise<boolean>): Promise<void> {
  if (!(await isAvailable())) {
    throw new BadRequestException('Admin setup is not available');
  }
}

/** Validates credentials/identifiers, hashes secrets, allocates a cluster group, and creates a new user account. */
export async function provisionUserAccount(
  deps: Pick<
    UserProvisioningDeps,
    'userRepository' | 'cryptoRepository' | 'clusterGroupRepository' | 'eventRepository' | 'logger'
  >,
  dto: Omit<Insertable<UserTable>, 'clusterGroupId'>,
): Promise<UserAdmin> {
  const email = dto.email || null;
  const username = dto.username?.trim() || null;

  if (!email && !username) {
    throw new BadRequestException('Add an email address or a username');
  }

  if (email) {
    const existingByEmail = await deps.userRepository.getByEmail(email, { withDeleted: true });
    if (existingByEmail) {
      deps.logger.debug('User creation rejected: user already exists');
      throw new BadRequestException('Email is not available');
    }
  }

  if (username) {
    const problem = usernameProblem(username);
    if (problem) {
      throw new BadRequestException(problem);
    }
    const existingByUsername = await deps.userRepository.getByUsername(username, { withDeleted: true });
    if (existingByUsername) {
      throw new BadRequestException('Username is not available');
    }
  }

  const payload: Omit<Insertable<UserTable>, 'clusterGroupId'> = { ...dto, email, username };

  if (payload.importClaimPending) {
    payload.isAdmin = false;
    payload.password = null;
    payload.pinCode = null;
    payload.oauthId = null;
    payload.passwordLinkHash = null;
    payload.passwordLinkExpiresAt = null;
    payload.shouldChangePassword = false;
  }

  if (!payload.isAdmin) {
    const existingAdmin = await deps.userRepository.getAdmin();
    if (!existingAdmin) {
      throw new BadRequestException('The first registered account must be the administrator.');
    }
  }

  if (payload.password) {
    payload.password = await deps.cryptoRepository.hashBcrypt(payload.password, SALT_ROUNDS);
  }

  if (payload.pinCode) {
    payload.pinCode = await deps.cryptoRepository.hashBcrypt(payload.pinCode, SALT_ROUNDS);
  }

  if (payload.storageLabel) {
    payload.storageLabel = sanitize(payload.storageLabel.replaceAll('.', ''));
    const duplicateLabel = await deps.userRepository.getByStorageLabel(payload.storageLabel, true);
    if (duplicateLabel) {
      throw new BadRequestException('Storage label already in use by another account');
    }
  }

  const clusterGroup = await deps.clusterGroupRepository.create();
  const user = await deps.userRepository.create({ ...payload, clusterGroupId: clusterGroup.id });
  // Frameleaf 2.0 is all this account has known, so it never gets the note about the new look.
  // The account is already stored, so a failure here must not fail its creation: the note would merely show once.
  try {
    await deps.userRepository.upsertMetadata(user.id, {
      key: UserMetadataKey.Preferences,
      value: { look: { noteSeen: true } },
    });
  } catch (error) {
    deps.logger.warn(`Unable to mark the note about the new look as seen for a new account: ${error}`);
  }

  await deps.eventRepository.emit('UserCreate', user);

  return user;
}
