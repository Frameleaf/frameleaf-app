import { Injectable } from '@nestjs/common';
import { exiftool } from 'exiftool-vendored';
import { exec as execCallback } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { ReleaseChannel } from 'src/enum.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import {
  type FrameleafReleaseTag,
  type GitHubRelease,
  isReleaseOffered,
  newestFrameleafRelease,
  parseFrameleafFeedRelease,
  parseReleaseBodyFlags,
  releaseFeedChannel,
} from 'src/utils/frameleaf-release.js';

export interface VersionResponse {
  version: string;
  published_at: string;
}

export interface ServerBuildVersions {
  nodejs: string;
  ffmpeg: string;
  libvips: string;
  libraw: string;
  exiftool: string;
  imagemagick: string;
}

type BuildManifestEntry = {
  name: string;
  version: string;
};

type BuildManifest = {
  sources: BuildManifestEntry[];
  packages: BuildManifestEntry[];
};

const RELEASE_REQUEST_TIMEOUT_MS = 10_000;
const RELEASE_USER_AGENT = 'Frameleaf-Server';
const GITHUB_API_HEADERS = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
} as const;

const execAsync = promisify(execCallback);

const readFirstCommandLine = async (command: string): Promise<string> => {
  try {
    const { stdout } = await execAsync(command);
    return stdout.trim().split('\n', 1)[0] || '';
  } catch {
    return '';
  }
};

const findManifestVersion = (component: string, manifest?: BuildManifest): string | undefined => {
  if (!manifest) {
    return undefined;
  }

  const entries = [...(manifest.sources || []), ...(manifest.packages || [])];
  return entries.find((entry) => entry.name === component)?.version;
};

const formatReleaseHttpError = (response: Response): Error => {
  const parts = [`status ${response.status}`];
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) {
    parts.push(`Retry-After ${retryAfter}s`);
  }

  const resetEpoch = Number(response.headers.get('x-ratelimit-reset'));
  if (response.headers.get('x-ratelimit-remaining') === '0' && Number.isFinite(resetEpoch) && resetEpoch > 0) {
    parts.push(`rate limit resets at ${new Date(resetEpoch * 1000).toISOString()}`);
  }

  return new Error(`Release lookup failed with ${parts.join(', ')}`);
};

@Injectable()
export class ServerInfoRepository {
  buildVersions?: ServerBuildVersions;

  constructor(
    private configRepository: ConfigRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(ServerInfoRepository.name);
  }

  /**
   * Resolves the newest Frameleaf release offered to this server on `channel`, checking the primary
   * Frameleaf Cloud release feed before falling back to GitHub releases. Returns `null` when releases
   * exist but none is currently offered (withdrawn or outside the server's rollout cohort).
   */
  async getLatestRelease(channel: ReleaseChannel, rolloutSeed: string): Promise<VersionResponse | null> {
    const { versionCheck } = this.configRepository.getEnv();
    let skippedVersion: string | undefined;

    try {
      const feedRelease = await this.fetchFeedRelease(versionCheck.url, channel);
      if (isReleaseOffered(feedRelease, rolloutSeed, feedRelease.version)) {
        return { version: `v${feedRelease.version}`, published_at: feedRelease.publishedAt };
      }

      const reason = feedRelease.withdrawn ? 'withdrawn' : 'not yet offered to this server';
      if (feedRelease.fallback) {
        if (isReleaseOffered(feedRelease.fallback, rolloutSeed, feedRelease.fallback.version)) {
          this.logger.log(
            `Frameleaf release ${feedRelease.version} is ${reason}; offering ${feedRelease.fallback.version}`,
          );
          return { version: `v${feedRelease.fallback.version}`, published_at: feedRelease.fallback.publishedAt };
        }
        return null;
      }

      if (feedRelease.fallback === null) {
        this.logger.log(
          `Frameleaf release ${feedRelease.version} is ${reason}, and there is no earlier release to offer`,
        );
        return null;
      }

      skippedVersion = feedRelease.version;
      this.logger.log(`Frameleaf release ${feedRelease.version} is ${reason}; looking for an earlier release`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Frameleaf release feed unavailable, asking GitHub releases instead: ${detail}`);
    }

    try {
      return await this.fetchGitHubRelease(versionCheck.fallbackUrl, channel, rolloutSeed, skippedVersion);
    } catch (error) {
      if (skippedVersion) {
        return null;
      }
      throw new Error('Failed to fetch latest release', { cause: error });
    }
  }

  async getBuildVersions(): Promise<ServerBuildVersions> {
    if (this.buildVersions) {
      return this.buildVersions;
    }

    const { nodeVersion, resourcePaths } = this.configRepository.getEnv();
    const manifest = await this.readBuildManifest(resourcePaths.lockFile);

    const [nodejs, ffmpeg, imagemagick, libraw, exiftoolVersion] = await Promise.all([
      this.resolveToolVersion('node --version', undefined, nodeVersion),
      this.resolveToolVersion(
        'ffmpeg -version',
        (line) => line.replaceAll('ffmpeg version ', ''),
        findManifestVersion('ffmpeg', manifest),
      ),
      this.resolveToolVersion(
        'magick --version',
        (line) => line.replaceAll('Version: ImageMagick ', ''),
        findManifestVersion('imagemagick', manifest),
      ),
      this.resolveToolVersion('dcraw_emu -v 2>&1', undefined, findManifestVersion('libraw', manifest)),
      exiftool.version(),
    ]);

    // eslint-disable-next-line import-x/no-named-as-default-member
    const libvips = findManifestVersion('libvips', manifest) || sharp.versions.vips;

    this.buildVersions = {
      nodejs,
      exiftool: exiftoolVersion,
      ffmpeg,
      libvips,
      libraw,
      imagemagick,
    };

    return this.buildVersions;
  }

  private async fetchFeedRelease(baseUrl: string, channel: ReleaseChannel) {
    const endpoint = new URL(baseUrl);
    endpoint.searchParams.set('channel', releaseFeedChannel(channel));
    const payload = await this.requestJson(endpoint.href, { Accept: 'application/json' });
    const parsed = parseFrameleafFeedRelease(payload, channel);
    if (!parsed) {
      throw new Error('Release feed returned no release');
    }
    return parsed;
  }

  private async fetchGitHubRelease(
    baseUrl: string,
    channel: ReleaseChannel,
    rolloutSeed: string,
    excludedVersion?: string,
  ): Promise<VersionResponse | null> {
    const allowPrerelease = channel === ReleaseChannel.ReleaseCandidate;
    const isEligible = (release: GitHubRelease, tag: FrameleafReleaseTag) =>
      tag.version !== excludedVersion &&
      isReleaseOffered(parseReleaseBodyFlags(release.body), rolloutSeed, tag.version);

    let candidate = allowPrerelease
      ? undefined
      : newestFrameleafRelease(
          [(await this.requestGitHubReleases(`${baseUrl}/latest`)) as GitHubRelease],
          false,
          isEligible,
        );

    if (!candidate) {
      const payload = await this.requestGitHubReleases(`${baseUrl}?per_page=30`);
      const releases = Array.isArray(payload) ? payload : [payload];
      candidate = newestFrameleafRelease(releases, allowPrerelease, isEligible);
      if (!candidate && newestFrameleafRelease(releases, true)) {
        return null;
      }
    }

    if (!candidate) {
      throw new Error('No Frameleaf release tag found');
    }

    return {
      version: `v${candidate.tag.version}`,
      published_at: candidate.release.published_at ?? '',
    };
  }

  private requestGitHubReleases(url: string): Promise<GitHubRelease | GitHubRelease[]> {
    return this.requestJson(url, GITHUB_API_HEADERS) as Promise<GitHubRelease | GitHubRelease[]>;
  }

  private async requestJson(url: string, headers: Record<string, string>): Promise<unknown> {
    const response = await fetch(url, {
      headers: { ...headers, 'User-Agent': RELEASE_USER_AGENT },
      signal: AbortSignal.timeout(RELEASE_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw formatReleaseHttpError(response);
    }
    return response.json();
  }

  private async readBuildManifest(lockFilePath: string): Promise<BuildManifest | undefined> {
    try {
      const raw = await readFile(lockFilePath);
      return JSON.parse(raw.toString()) as BuildManifest;
    } catch {
      this.logger.warn(`Failed to read ${lockFilePath}`);
      return undefined;
    }
  }

  private async resolveToolVersion(
    command: string,
    normalize?: (line: string) => string,
    knownVersion?: string,
  ): Promise<string> {
    if (knownVersion) {
      return knownVersion;
    }

    const firstLine = await readFirstCommandLine(command);
    return normalize ? normalize(firstLine) : firstLine;
  }
}
