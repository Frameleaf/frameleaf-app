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

export async function login(url: string, key: string, options: BaseOptions): Promise<void> {
  console.log(`Logging in to ${url}`);

  await connect(url, key);
  await requirePermissions([Permission.UserRead]);

  const [error, currentUser] = await withError(getMyUser());
  if (error) {
    logError(error, 'Failed to load user info');
    process.exit(1);
  }

  console.log(`Logged in as ${currentUser.email}`);

  const { configDirectory } = options;
  await mkdir(configDirectory, { recursive: true });
  await writeAuthFile(configDirectory, { url, key });

  console.log(`Wrote auth info to ${getAuthFilePath(configDirectory)}`);
}

export async function logout(options: BaseOptions): Promise<void> {
  console.log('Logging out...');

  const authFilePath = getAuthFilePath(options.configDirectory);
  if (existsSync(authFilePath)) {
    await unlink(authFilePath);
    console.log(`Removed auth file: ${authFilePath}`);
  }

  console.log('Successfully logged out');
}
