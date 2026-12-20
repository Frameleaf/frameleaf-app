import { SignJWT } from 'jose';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { StorageCore } from 'src/cores/storage.core.js';
import { MaintenanceAuthDto, MaintenanceDetectInstallResponseDto } from 'src/dtos/maintenance.dto.js';
import { StorageFolder } from 'src/enum.js';
import { StorageRepository } from 'src/repositories/storage.repository.js';
import { SENTINEL_FILE } from 'src/utils/library-fingerprint.js';

const MAINTENANCE_JWT_ALG = 'HS256';
const MAINTENANCE_JWT_EXPIRATION = '4h';
const SECRET_BYTE_LENGTH = 64;
const INTERNAL_MARKER_FILES = new Set(['.frameleaf', '.immich', SENTINEL_FILE]);

export async function createMaintenanceLoginUrl(
  baseUrl: string | undefined,
  auth: MaintenanceAuthDto,
  secret: string,
): Promise<string> {
  const token = await signMaintenanceJwt(secret, auth);
  return `${baseUrl ?? ''}/maintenance?token=${token}`;
}

export const maintenanceLoginHint = (url: string): string =>
  url.startsWith('/')
    ? 'Log in by opening this path on your server (no external domain is set)'
    : 'Log in using the following URL';

export async function signMaintenanceJwt(secret: string, data: MaintenanceAuthDto): Promise<string> {
  const key = new TextEncoder().encode(secret);
  return new SignJWT({ ...data })
    .setProtectedHeader({ alg: MAINTENANCE_JWT_ALG })
    .setIssuedAt()
    .setExpirationTime(MAINTENANCE_JWT_EXPIRATION)
    .sign(key);
}

export function generateMaintenanceSecret(): string {
  return randomBytes(SECRET_BYTE_LENGTH).toString('hex');
}

const inspectStorageFolder = async (storageRepository: StorageRepository, folder: StorageFolder) => {
  const basePath = StorageCore.getBaseFolder(folder);
  const entries = await storageRepository.readdir(basePath);
  const markerName = entries.includes('.frameleaf') ? '.frameleaf' : '.immich';
  const markerPath = join(basePath, markerName);

  let readable = false;
  let writable = false;

  try {
    await storageRepository.readFile(markerPath);
    readable = true;

    await storageRepository.overwriteFile(markerPath, Buffer.from(String(Date.now())));
    writable = true;
  } catch {
    // Storage mount marker is unavailable or read-only
  }

  const userFileCount = entries.filter((name) => !INTERNAL_MARKER_FILES.has(name)).length;

  return {
    folder,
    readable,
    writable,
    files: userFileCount,
  };
};

export async function detectPriorInstall(
  storageRepository: StorageRepository,
): Promise<MaintenanceDetectInstallResponseDto> {
  const folders = Object.values(StorageFolder);
  const storage = await Promise.all(folders.map((folder) => inspectStorageFolder(storageRepository, folder)));
  return { storage };
}
