import {
  type ApiKeyResponseDto,
  getMyApiKey,
  getMyUser,
  init,
  isHttpError,
  isMalformedResponseError,
  Permission,
} from '@frameleaf/sdk';
import { convertPathToPattern, glob } from 'fast-glob';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, lstat, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { platform } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import yaml from 'yaml';

export interface BaseOptions {
  configDirectory: string;
  key?: string;
  url?: string;
}

export type AuthDto = { url: string; key: string };

export interface CrawlOptions {
  pathsToCrawl: string[];
  recursive?: boolean;
  includeHidden?: boolean;
  exclusionPattern?: string;
  extensions: string[];
}

const AUTH_FILENAME = 'auth.yml';
const AUTH_FILE_MODE = 0o600;
const WELL_KNOWN_DISCOVERY_PATH = '.well-known/immich';

/** Reject redirects on authenticated API requests so `x-api-key` is never forwarded across origins. */
const fetchWithoutRedirects: typeof fetch = (input, requestInit) => fetch(input, { ...requestInit, redirect: 'error' });

export const s = (count: number) => (count === 1 ? '' : 's');

export const getAuthFilePath = (dir: string) => join(dir, AUTH_FILENAME);

export const withError = async <T>(promise: Promise<T>): Promise<[Error, undefined] | [undefined, T]> => {
  try {
    return [undefined, await promise];
  } catch (error: unknown) {
    return [error as Error, undefined];
  }
};

export const logError = (error: unknown, message: string): void => {
  if (isHttpError(error)) {
    console.error(`${message}: ${error.status}`);
    console.error(JSON.stringify(error.data, undefined, 2));
  } else if (isMalformedResponseError(error)) {
    console.error(`${message}: ${error.message}`);
    console.error(
      'Check that the URL points at the Frameleaf API, and that nothing in front of it (reverse proxy, SSO portal) is answering instead.',
    );
  } else {
    console.error(`${message} - ${error}`);
  }
};

export const readAuthFile = async (dir: string): Promise<AuthDto> => {
  try {
    const raw = await readFile(getAuthFilePath(dir));
    const parsed: unknown = yaml.parse(raw.toString());
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid authentication file');
    }

    const record = parsed as Record<string, unknown>;
    const hasLegacyFields = Boolean(record.instanceUrl && record.apiKey);
    const url = hasLegacyFields ? record.instanceUrl : record.url;
    const key = hasLegacyFields ? record.apiKey : record.key;

    if (typeof url !== 'string' || !url.trim() || typeof key !== 'string' || !key.trim()) {
      throw new Error('Invalid authentication file');
    }

    return { url, key };
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      console.log('No auth file exists. Please login first.');
      process.exit(1);
    }
    throw error;
  }
};

export const writeAuthFile = async (dir: string, auth: AuthDto): Promise<void> => {
  const targetPath = getAuthFilePath(dir);
  await writeFile(targetPath, yaml.stringify(auth), { mode: AUTH_FILE_MODE });
  // Enforce owner-only permissions even when overwriting a pre-existing file.
  await chmod(targetPath, AUTH_FILE_MODE);
};

/**
 * Resolves the API endpoint advertised by `.well-known/immich` on the same origin.
 * Cross-origin endpoints are rejected to prevent API key exfiltration.
 */
export const discoverEndpoint = async (url: string): Promise<string | undefined> => {
  const discoveryUrl = new URL(WELL_KNOWN_DISCOVERY_PATH, url);
  let baseUrl = url;
  let resolvedEndpoint: URL;

  try {
    const response = await fetch(discoveryUrl);
    const document = (await response.json()) as { api?: { endpoint?: string } };
    if (!document?.api?.endpoint) {
      return undefined;
    }

    if (response.redirected) {
      const originUrl = new URL(url);
      const finalUrl = new URL(response.url);
      if (
        originUrl.protocol === 'http:' &&
        finalUrl.protocol === 'https:' &&
        originUrl.hostname === finalUrl.hostname
      ) {
        baseUrl = finalUrl.origin;
      }
    }

    resolvedEndpoint = new URL(document.api.endpoint, baseUrl);
  } catch {
    return undefined;
  }

  if (resolvedEndpoint.origin !== new URL(baseUrl).origin) {
    console.warn(
      `Ignoring the API endpoint ${resolvedEndpoint.origin} that ${discoveryUrl.origin}/${WELL_KNOWN_DISCOVERY_PATH} names: it is on a different origin`,
    );
    return undefined;
  }

  return resolvedEndpoint.href;
};

export const connect = async (url: string, key: string): Promise<AuthDto> => {
  const discovered = await discoverEndpoint(url);
  if (discovered && discovered !== url) {
    console.debug(`Discovered API at ${discovered}`);
  }
  const effectiveUrl = discovered ?? url;

  init({ baseUrl: effectiveUrl, apiKey: key, fetch: fetchWithoutRedirects });

  const [error] = await withError(getMyUser());
  if (error) {
    logError(error, `Failed to connect to server ${effectiveUrl}`);
    process.exit(1);
  }

  return { url: effectiveUrl, key };
};

export const authenticate = async (options: BaseOptions): Promise<AuthDto> => {
  const { configDirectory, url, key } = options;

  if (url && key) {
    return connect(url, key);
  }

  // Falling back to the stored login here would run the command, --delete included, against another server.
  if (url || key) {
    const [given, missing] = url ? ['URL', '--key (FRAMELEAF_API_KEY)'] : ['API key', '--url (FRAMELEAF_INSTANCE_URL)'];
    console.error(`Only the server ${given} was given. Add ${missing}, or give neither to use the stored login.`);
    process.exit(1);
  }

  const stored = await readAuthFile(configDirectory);
  const authenticated = await connect(stored.url, stored.key);
  if (authenticated.url !== stored.url) {
    await writeAuthFile(configDirectory, authenticated);
  }

  return authenticated;
};

export const keyPermissions = (
  key: Pick<ApiKeyResponseDto, 'permissions' | 'designPermissions' | 'mediaPermissions'>,
): Permission[] => [
  ...(key.permissions as string[] as Permission[]),
  ...((key.designPermissions ?? []) as string[] as Permission[]),
  ...((key.mediaPermissions ?? []) as string[] as Permission[]),
];

export const requirePermissions = async (permissions: Permission[]): Promise<void> => {
  const granted = keyPermissions(await getMyApiKey());
  if (granted.includes(Permission.All)) {
    return;
  }

  const missing = permissions.filter((permission) => !granted.includes(permission));
  if (missing.length > 0) {
    const formatted = missing.map((permission) => `"${permission}"`).join(', ');
    console.log(
      `Missing required permission${s(missing.length)}: ${formatted}.\nPlease make sure your API key has the correct permissions.`,
    );
    process.exit(1);
  }
};

const toPlatformGlobPath = (targetPath: string) =>
  platform() === 'win32' ? convertPathToPattern(targetPath) : targetPath;

/** Returns the literal directory prefix preceding the first glob metacharacter. */
export const globBase = (pattern: string): string | undefined => {
  const wildcardIndex = pattern.search(/[*?[\]{}()!]/);
  if (wildcardIndex < 0) {
    return undefined;
  }

  const literalPrefix = pattern.slice(0, wildcardIndex);
  const slashIndex = Math.max(literalPrefix.lastIndexOf('/'), literalPrefix.lastIndexOf('\\'));
  if (slashIndex < 0) {
    return undefined;
  }

  const directory = literalPrefix.slice(0, slashIndex);
  if (directory === '' || /^[A-Za-z]:$/.test(directory)) {
    return literalPrefix.slice(0, slashIndex + 1);
  }
  return directory;
};

const isPathWithinRoot = (candidate: string, root: string): boolean =>
  candidate === root || candidate.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

const filterFilesWithinRoots = async (files: string[], roots: string[]): Promise<string[]> => {
  const resolvedRoots = new Map<string, string>();
  for (const root of roots) {
    try {
      resolvedRoots.set(root, await realpath(root));
    } catch {
      // Unresolvable root cannot vouch for discovered files.
    }
  }
  if (resolvedRoots.size === 0) {
    return [];
  }

  const normalizedRoots: Array<{ nativeDeclared: string; real: string }> = [];
  for (const [declared, real] of resolvedRoots) {
    normalizedRoots.push({ nativeDeclared: resolve(declared), real });
  }

  const resolvedDirectories = new Map<string, string>();
  const admitted: string[] = [];

  for (const file of files) {
    const nativeFile = resolve(file);
    let deepestRoot: { nativeDeclared: string; real: string } | undefined;

    for (const rootEntry of normalizedRoots) {
      if (
        isPathWithinRoot(nativeFile, rootEntry.nativeDeclared) &&
        (!deepestRoot || rootEntry.nativeDeclared.length > deepestRoot.nativeDeclared.length)
      ) {
        deepestRoot = rootEntry;
      }
    }

    if (!deepestRoot) {
      continue;
    }

    const parentDir = dirname(nativeFile);
    let realParent = resolvedDirectories.get(parentDir);
    if (realParent === undefined) {
      try {
        realParent = await realpath(parentDir);
      } catch {
        realParent = '';
      }
      resolvedDirectories.set(parentDir, realParent);
    }

    if (realParent !== '' && isPathWithinRoot(realParent, deepestRoot.real)) {
      admitted.push(file);
    }
  }

  return admitted;
};

export const crawl = async (options: CrawlOptions): Promise<string[]> => {
  const { extensions: rawExtensions, recursive, pathsToCrawl, exclusionPattern, includeHidden } = options;
  if (pathsToCrawl.length === 0) {
    return [];
  }

  const extensions = rawExtensions.map((ext) => ext.replace('.', ''));
  const normalizedIgnore =
    platform() === 'win32' ? exclusionPattern?.replaceAll(/\\(?![!()+@[\]{}])/g, '/') : exclusionPattern;

  const directoryPatterns: string[] = [];
  const crawlRoots: string[] = [];
  const directFiles: string[] = [];

  for (const entryPath of pathsToCrawl) {
    try {
      const absolutePath = resolve(entryPath);
      const entryStat = await lstat(absolutePath);

      if (entryStat.isFile()) {
        directFiles.push(absolutePath);
      } else if (entryStat.isSymbolicLink()) {
        let targetStat;
        try {
          targetStat = await stat(absolutePath);
        } catch {
          // Treat broken symlinks as direct files so upload reports them normally.
        }
        if (targetStat?.isDirectory()) {
          directoryPatterns.push(toPlatformGlobPath(absolutePath));
          crawlRoots.push(absolutePath);
        } else {
          directFiles.push(absolutePath);
        }
      } else {
        directoryPatterns.push(toPlatformGlobPath(absolutePath));
        crawlRoots.push(absolutePath);
      }
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        directoryPatterns.push(toPlatformGlobPath(entryPath));
        const baseDir = globBase(resolve(entryPath));
        if (baseDir) {
          crawlRoots.push(baseDir);
        }
      } else {
        throw error;
      }
    }
  }

  if (directoryPatterns.length === 0) {
    return directFiles;
  }

  const globQueries = directoryPatterns.map((pattern) => {
    const escaped = pattern.replaceAll("'", "[']").replaceAll('"', '["]').replaceAll('`', '[`]');
    const prefix = recursive ? `${escaped}/**` : escaped;
    return `${prefix}/*.{${extensions.join(',')}}`;
  });

  const discovered = await glob(globQueries, {
    absolute: true,
    caseSensitiveMatch: false,
    dot: includeHidden,
    ignore: normalizedIgnore ? [`**/${normalizedIgnore}`] : [],
  });

  const safeFiles = await filterFilesWithinRoots(discovered, crawlRoots);
  safeFiles.push(...directFiles);
  return safeFiles.toSorted();
};

export const sha1 = (filepath: string): Promise<string> => {
  const digest = createHash('sha1');
  return new Promise<string>((resolvePromise, rejectPromise) => {
    const stream = createReadStream(filepath);
    stream.on('error', rejectPromise);
    stream.on('data', (chunk) => digest.update(chunk));
    stream.on('end', () => resolvePromise(digest.digest('hex')));
  });
};

/** Computes both SHA-1 and SHA-256 hex digests in a single file pass for duplicate detection. */
export const hashFile = (filepath: string): Promise<{ sha1: string; sha256: string }> => {
  const sha1Digest = createHash('sha1');
  const sha256Digest = createHash('sha256');
  return new Promise<{ sha1: string; sha256: string }>((resolvePromise, rejectPromise) => {
    const stream = createReadStream(filepath);
    stream.on('error', rejectPromise);
    stream.on('data', (chunk) => {
      sha1Digest.update(chunk);
      sha256Digest.update(chunk);
    });
    stream.on('end', () =>
      resolvePromise({
        sha1: sha1Digest.digest('hex'),
        sha256: sha256Digest.digest('hex'),
      }),
    );
  });
};

export const sha256 = (filepath: string, encoding: 'hex' | 'base64' = 'base64'): Promise<string> => {
  const digest = createHash('sha256');
  return new Promise<string>((resolvePromise, rejectPromise) => {
    const stream = createReadStream(filepath);
    stream.on('error', rejectPromise);
    stream.on('data', (chunk) => digest.update(chunk));
    stream.on('end', () => resolvePromise(digest.digest(encoding)));
  });
};

/** Collects items and flushes them in batches once a count threshold or debounce delay is reached. */
export class Batcher<T = unknown> {
  private buffer: T[] = [];
  private readonly batchSize: number;
  private readonly debounceTimeMs?: number;
  private readonly onBatch: (items: T[]) => Promise<void>;
  private timer?: NodeJS.Timeout;

  constructor(options: { batchSize: number; debounceTimeMs?: number; onBatch: (items: T[]) => Promise<void> }) {
    this.batchSize = options.batchSize;
    this.debounceTimeMs = options.debounceTimeMs;
    this.onBatch = options.onBatch;
  }

  add(item: T): void {
    this.buffer.push(item);
    clearTimeout(this.timer);
    this.timer = undefined;

    if (this.buffer.length >= this.batchSize) {
      this.scheduleFlush();
    } else if (this.debounceTimeMs) {
      this.timer = setTimeout(() => this.scheduleFlush(), this.debounceTimeMs);
    }
  }

  async flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.buffer.length === 0) {
      return;
    }

    const batch = this.buffer;
    this.buffer = [];
    await this.onBatch(batch);
  }

  private scheduleFlush(): void {
    void this.flush().catch((error) => console.error('Batch failed:', error));
  }
}
