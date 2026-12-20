import { join } from 'node:path';
import type { JobRepository } from 'src/repositories/job.repository.js';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import type { UserRepository } from 'src/repositories/user.repository.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { SystemConfig } from 'src/dtos/config.dto.js';
import { JobName, StorageFolder } from 'src/enum.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';

type ProfileImageDeps = {
  media: MediaRepository;
  crypto: CryptoRepository;
  storageCore: StorageCore;
};

type LockedProfileReplacementDeps = ProfileImageDeps & {
  user: Pick<
    UserRepository,
    'getLockedProfileImageSources' | 'getProfileImageReplacement' | 'replaceLockedProfileImage'
  >;
  job: Pick<JobRepository, 'queue'>;
  logger: Pick<LoggingRepository, 'warn'>;
};

export const generateProfileImage = async (
  { media, crypto, storageCore }: ProfileImageDeps,
  { image }: SystemConfig,
  userId: string,
  input: string | Buffer,
): Promise<string> => {
  const destination = join(
    StorageCore.getFolderLocation(StorageFolder.Profile, userId),
    `${crypto.randomUUID()}.${image.thumbnail.format}`,
  );
  storageCore.ensureFolders(destination);

  await media.generateThumbnail(
    input,
    {
      colorspace: image.colorspace,
      format: image.thumbnail.format,
      quality: image.thumbnail.quality,
      progressive: image.thumbnail.progressive,
      size: image.thumbnail.size,
      processInvalidImages: false,
    },
    destination,
  );

  return destination;
};

export const replaceLockedProfileImages = async (
  repos: LockedProfileReplacementDeps,
  getConfig: () => Promise<SystemConfig>,
): Promise<void> => {
  const affectedUsers = await repos.user.getLockedProfileImageSources();
  if (affectedUsers.length === 0) {
    return;
  }

  const config = await getConfig();
  for (const account of affectedUsers) {
    if (!account.profileImageAssetId) {
      continue;
    }

    const candidate = await repos.user.getProfileImageReplacement(account.id);
    let generatedPath = '';
    if (candidate) {
      try {
        generatedPath = await generateProfileImage(repos, config, account.id, candidate.path);
      } catch (error) {
        repos.logger.warn(`Unable to copy a new profile picture for user ${account.id}: ${error}`);
      }
    }

    const updated = await repos.user.replaceLockedProfileImage(account.id, account.profileImageAssetId, {
      profileImagePath: generatedPath,
      profileImageAssetId: generatedPath && candidate ? candidate.id : null,
    });

    const obsoletePath = updated ? account.profileImagePath : generatedPath;
    if (obsoletePath) {
      await repos.job.queue({ name: JobName.FileDelete, data: { files: [obsoletePath] } });
    }
  }
};
