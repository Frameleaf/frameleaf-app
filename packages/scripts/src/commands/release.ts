import { execSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import semver, { type SemVer } from 'semver';
import {
  JsonFile,
  RELEASE_TYPES,
  ReleaseError,
  ReleaseInputError,
  type ReleaseOptions,
  type ReleaseType,
  TextFile,
} from 'src/types.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../');
const WORKSPACE_PACKAGE_DIRS = ['web', 'packages/cli', 'packages/sdk', 'e2e', 'server'] as const;

const RELEASE_FILES = {
  rootManifest: join(REPO_ROOT, 'package.json'),
  workspaceManifests: WORKSPACE_PACKAGE_DIRS.map((dir) => join(REPO_ROOT, dir, 'package.json')),
  exampleEnv: join(REPO_ROOT, 'docker/example.env'),
  envDocs: join(REPO_ROOT, 'docs/docs/install/environment-variables.md'),
  upgradeDocs: join(REPO_ROOT, 'docs/docs/install/upgrading.md'),
};

function stripLeadingV(version: string): string {
  return version.startsWith('v') ? version.slice(1) : version;
}

function hasPrereleaseTag(version: SemVer): boolean {
  return version.prerelease.length > 0;
}

function isReleaseType(value: string): value is ReleaseType {
  return (RELEASE_TYPES as readonly string[]).includes(value);
}

function replaceInFile(filePath: string, pattern: RegExp, replacement: string): void {
  const file = new TextFile(filePath);
  file.write(file.read().replace(pattern, replacement));
}

function readCurrentVersion(): string {
  return new JsonFile<{ version: string }>(RELEASE_FILES.rootManifest).read().version;
}

function nextVersionString(current: SemVer, type: ReleaseType): string {
  if (type === 'release') {
    return `${current.major}.${current.minor}.${current.patch}`;
  }
  const incremented = semver.inc(current, type, {}, 'rc');
  if (!incremented) {
    throw new ReleaseInputError();
  }
  return stripLeadingV(incremented);
}

function isAllowedTransition(current: SemVer, candidate: SemVer, type: ReleaseType): boolean {
  const currentIsPre = hasPrereleaseTag(current);
  const candidateIsPre = hasPrereleaseTag(candidate);

  if (type === 'release' || type === 'prerelease') {
    if (!currentIsPre) {
      return false;
    }
  } else if (type !== 'preminor' && type !== 'premajor' && currentIsPre) {
    return false;
  }

  // Promoting a prerelease to stable must keep the same major.minor.patch tuple.
  if (currentIsPre && !candidateIsPre) {
    return (
      current.major === candidate.major &&
      current.minor === candidate.minor &&
      current.patch === candidate.patch
    );
  }

  return true;
}

export function getNewVersion(versionRaw: string, type: string): string {
  if (!versionRaw || !type || !isReleaseType(type)) {
    throw new ReleaseInputError();
  }

  const normalizedCurrent = stripLeadingV(versionRaw);
  const current = semver.parse(normalizedCurrent);
  if (!current) {
    throw new ReleaseInputError();
  }

  const candidateRaw = nextVersionString(current, type);
  const candidate = semver.parse(candidateRaw);
  if (!candidate) {
    throw new ReleaseInputError();
  }

  if (!isAllowedTransition(current, candidate, type)) {
    throw new ReleaseError({
      version: normalizedCurrent,
      newVersion: candidateRaw,
    });
  }

  return candidateRaw;
}

export function handleRelease({ type }: ReleaseOptions): string {
  const currentVersion = readCurrentVersion();
  const nextVersionRaw = getNewVersion(currentVersion, type);
  const parsedNext = semver.parse(stripLeadingV(nextVersionRaw));
  if (!parsedNext) {
    throw new ReleaseInputError();
  }

  for (const manifestPath of [RELEASE_FILES.rootManifest, ...RELEASE_FILES.workspaceManifests]) {
    replaceInFile(manifestPath, /^  "version": ".*"/m, `  "version": "${nextVersionRaw}"`);
  }

  execSync(`uv version --directory machine-learning ${nextVersionRaw}`, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });

  if (type === 'release') {
    const majorTag = `v${parsedNext.major}`;
    replaceInFile(RELEASE_FILES.exampleEnv, /^FRAMELEAF_VERSION=v\d+$/m, `FRAMELEAF_VERSION=${majorTag}`);
    replaceInFile(RELEASE_FILES.envDocs, /(`FRAMELEAF_VERSION`.*?)`v\d+`/, `$1\`${majorTag}\``);
    replaceInFile(RELEASE_FILES.upgradeDocs, /:v\d+/, `:${majorTag}`);
  }

  if (process.env.GITHUB_ENV) {
    appendFileSync(process.env.GITHUB_ENV, `FRAMELEAF_VERSION=v${nextVersionRaw}\n`);
  }

  return nextVersionRaw;
}
