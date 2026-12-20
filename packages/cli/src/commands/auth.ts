import { getMyUser, Permission } from '@frameleaf/sdk';
import { existsSync } from 'node:fs';
import { mkdir, unlink } from 'node:fs/promises';
import {
  type BaseOptions,
  connect,
  getAuthFilePath,
  logError,
  requirePermissions,
  withError,
  writeAuthFile,
} from 'src/utils';

export const login = async (url: string, key: string, options: BaseOptions): Promise<void> => {
  console.log(`Logging in to ${url}`);

  const { configDirectory } = options;

  await connect(url, key);
  await requirePermissions([Permission.UserRead]);

  const [error, user] = await withError(getMyUser());
  if (error) {
    logError(error, 'Failed to load user info');
    process.exit(1);
  }

  console.log(`Logged in as ${user.email}`);

  await mkdir(configDirectory, { recursive: true });
  await writeAuthFile(configDirectory, { url, key });

  console.log(`Wrote auth info to ${getAuthFilePath(configDirectory)}`);
};

export const logout = async (options: BaseOptions): Promise<void> => {
  console.log('Logging out...');

  const authFile = getAuthFilePath(options.configDirectory);
  if (existsSync(authFile)) {
    await unlink(authFile);
    console.log(`Removed auth file: ${authFile}`);
  }

  console.log('Successfully logged out');
};
