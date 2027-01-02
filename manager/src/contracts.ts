import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { GalleryPreview } from './gallery-preview.js';
import type { ImportShape } from './gallery-required.js';

export class Refusal extends Error {
  constructor(
    readonly code: string,
    readonly status = 409,
    /** Shown to the signed-in administrator beside the code, e.g. which container blocks a folder. */
    readonly detail?: string,
  ) {
    super(code);
  }
}
export const sha256 = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');
export const digest = (value: unknown): string => sha256(JSON.stringify(value));
export const identifier = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
export const containerId = z.string().regex(/^[a-f0-9]{64}$/);
export const releaseTag = z
  .string()
  .regex(/^frameleaf-v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
export const imageDigest = z
  .string()
  .regex(/^[a-z0-9./:_-]+@sha256:[a-f0-9]{64}$/);

export type Mount = {
  type: 'bind' | 'volume';
  source: string;
  target: string;
  readOnly: boolean;
};
export type Database = {
  container: string;
  host: string;
  port: number;
  name: string;
  user: string;
  password: string;
};
export type Source = {
  id: string;
  project: string | null;
  product: 'Immich' | 'Noodle Gallery' | 'Frameleaf';
  version: string;
  image: string;
  app: string;
  workers: string[];
  database: Database;
  mounts: Mount[];
  environment: Record<string, string>;
  settings: Record<string, unknown> | null;
  settingsAuthority: 'database' | 'file';
  unsupportedSettings: string[];
  /** Set when the administrator edited the settings: digest of the source settings the edit was made against. */
  settingsBase?: string;
  fingerprint: string;
  platform: 'docker' | 'unraid';
  /** Published host port of a detected Frameleaf server (e.g. 2283), when bound. */
  port?: number | null;
  /** Whether a detected Frameleaf server has a machine learning worker in its stack. */
  ml?: boolean;
  postgres: {
    major: number;
    version: string;
    extensions: { name: string; version: string }[];
    identity: string;
  };
  summary: {
    users: number;
    assets: number;
    albums: number;
    databaseBytes: number;
  };
  restart: Record<string, { Name: string; MaximumRetryCount: number }>;
  /** FL-1742: what a Noodle Gallery import brings across, counted in the running source. Absent when it could not be read. */
  gallery?: GalleryPreview;
  /** FL-2556: whether the importer can read this database. Absent when it could not be checked. */
  importShape?: ImportShape;
};
/** Reviewed Docker identities only; schema, ownership and privacy qualification remain source-specific. */
export type SourceFence = Pick<Source, 'id' | 'workers' | 'mounts' | 'fingerprint' | 'platform' | 'restart'> & {
  containers: string[];
  /** An export folder the owner made (Ente): nothing runs or stops; its contents' revision is the fence. */
  folder?: { path: string; revision: string };
};
export type Backup = {
  name: string;
  source: string;
  database: string;
  takenAt: number;
  verified: boolean;
  sha256: string;
};
export function recentBackup(
  backups: Backup[],
  source: Source,
  now = Date.now(),
): Backup | undefined {
  return backups
    .filter(
      (b) =>
        b.source === source.id &&
        b.database === source.postgres.identity &&
        b.verified &&
        now - b.takenAt >= 0 &&
        now - b.takenAt <= 86_400_000 &&
        /^[a-f0-9]{64}$/.test(b.sha256),
    )
    .sort((a, b) => b.takenAt - a.takenAt)[0];
}
export type OperationKind =
  | 'install'
  | 'import'
  | 'adopt'
  | 'update'
  | 'rollback'
  | 'backup'
  | 'restore'
  | 'start'
  | 'stop'
  | 'restart'
  | 'reconfigure'
  | 'recover-source'
  | 'move-library'
  | 'move-thumbnails'
  | 'thumbnails-home'
  | 'move-database';
export type Operation = {
  id: string;
  kind: OperationKind;
  state: 'running' | 'awaiting-review' | 'interrupted' | 'failed' | 'complete';
  step: string | null;
  completed: string[];
  error: string | null;
  /** The refusal's detail for the administrator, e.g. which container blocks the step. */
  detail?: string | null;
  createdAt: number;
  updatedAt: number;
  input: Record<string, unknown>;
  receipts: Record<string, unknown>;
};
export type Installation = {
  name?: string;
  id: string;
  project: string;
  release: string;
  port: number;
  /** Host port Manager picked for the server's HTTPS address (container port 2443), when the administrator set none. */
  httpsPort?: number | null;
  ml: boolean;
  origin: 'new_library' | 'new_import' | 'restored_library';
  /** Original Manager import identity carried by reviewed canonical restore lineage. */
  importInstallation?: string;
  /** Stable database-backup lineage, independent of the current Compose stack identity. */
  libraryId?: string;
  mounts: Mount[];
  sourceId: string | null;
  mayHaveWrittenMedia: boolean;
  databaseRoot: string;
  databasePath: string;
};
export type NasManifest = {
  schemaVersion: 3;
  tag: string;
  sourceCommit: string;
  buildRun: string;
  images: {
    server: string;
    machineLearning: string;
    machineLearningVariants: Record<string, string>;
    /** FL-997: the platforms each variant was built for; absent from releases before arm64 CUDA. */
    machineLearningVariantPlatforms?: Record<string, string[]>;
    postgres: string;
  };
  platforms: string[];
  minimumVersions: { synologyDsm: string; truenas: string; unraid: string };
  /**
   * Declared by release engineering (docker/postgres/database-image-change.json at bundle time) when this
   * release's database image may replace the listed previous images in place, without a logical restore.
   * Absent for every release that keeps the same image or moves the database by dump and restore.
   */
  databaseImageChange?: DatabaseImageChange;
};
export type DatabaseImageChange = {
  strategy: 'in-place';
  /** Image references (name:tag, no digest) this release may replace in place. */
  from: string[];
  /** This release's database image reference (name:tag, no digest). */
  to: string;
  /** Always true: Manager snapshots a checkpoint before the image changes. */
  requiresBackup: true;
  notes?: string;
};
/**
 * FL-1885: Docker Hub holds Frameleaf's images under the digests GHCR has, so the registry is not part of
 * which image it is. An installation on one registry and a release named on the other run the same image.
 */
const canonicalImage = (image: string) => image.replace(/^docker\.io\/frameleaf\//, 'ghcr.io/frameleaf/');
export const sameImage = (a: string, b: string) => canonicalImage(a) === canonicalImage(b);
/** PostgreSQL major of a frameleaf-postgres image reference, e.g. 19 for `…/frameleaf-postgres:19rc1-pgvector0.8.7@sha256:…`. */
export function postgresMajor(image: string): number | null {
  const match = /frameleaf-postgres:(\d+)(?:[^@]*)?(?:@sha256:[a-f0-9]{64})?$/.exec(image);
  return match ? Number(match[1]) : null;
}
/** The exact PostgreSQL version a frameleaf-postgres tag names, as `server_version` starts: `19rc1`, `19.0`. A major-only tag (`19-…`) names none, so callers compare majors. */
export function postgresVersion(image: string): string | null {
  return /frameleaf-postgres:(\d+(?:beta\d+|rc\d+|\.\d+))-[^@]*(?:@sha256:[a-f0-9]{64})?$/.exec(image)?.[1] ?? null;
}
/**
 * Whether an update may switch the running database image to this release's in place (review M2): only the
 * same PostgreSQL major, and only when the signed nas-manifest declares exactly this transition (a rebuild
 * whose data directory format is unchanged). Every other change moves the database by dump and restore
 * into a new folder (databaseImageMove).
 */
export function databaseImageChangeAllowed(current: string, release: Pick<NasManifest, 'images' | 'databaseImageChange'>): boolean {
  const target = release.images.postgres;
  if (sameImage(current, target)) return true;
  const change = release.databaseImageChange;
  const from = postgresMajor(current),
    to = postgresMajor(target);
  if (!change || from === null || to === null || from !== to) return false;
  // The signed declaration names GHCR; the installed or target image may be its Docker Hub copy.
  const reference = (image: string) => canonicalImage(image).split('@')[0];
  return (
    change.strategy === 'in-place' &&
    change.requiresBackup === true &&
    change.to === reference(target) &&
    Array.isArray(change.from) &&
    change.from.includes(reference(current))
  );
}
/**
 * FL-1265: whether an update moves the database to this release's frameleaf-postgres image by a logical dump
 * and restore into a new folder beside the current one (e.g. 19 beta 4 to 19 RC 1, whose catalogs differ).
 * Never to an older major, and never for an image Manager cannot identify.
 */
export function databaseImageMove(current: string, release: Pick<NasManifest, 'images' | 'databaseImageChange'>): boolean {
  if (databaseImageChangeAllowed(current, release)) return false;
  const from = postgresMajor(current),
    to = postgresMajor(release.images.postgres);
  return from !== null && to !== null && to >= from;
}
export function publicSource(source: Source) {
  const { database, environment, settings, restart, settingsBase, gallery, importShape: _, ...safe } = source;
  return {
    ...safe,
    // FL-1752: without counts the review has nothing true to list, so it keeps its no-preview notice.
    ...(gallery && !gallery.uncounted && { gallery }),
    settingsEdited: !!settingsBase,
    configuration: [
      {
        icon: 'database',
        title: `PostgreSQL ${source.postgres.major}`,
        detail: `Database: ${database.name} · ${source.postgres.extensions.map(({ name }) => name).join(', ')}`,
        status: database.password ? 'configured' : 'missing',
      },
      {
        icon: 'network',
        title: 'Database connection resolved',
        detail: `${database.host}:${database.port} · Settings from ${source.settingsAuthority === 'file' ? 'configuration file' : 'database'}`,
      },
    ],
    database: {
      name: database.name,
      user: database.user,
      host: database.host,
      port: database.port,
      credentials: database.password ? 'configured' : 'missing',
    },
    settings: Object.keys(settings ?? {}),
    environment: Object.keys(environment).sort(),
    backupScope: 'database-only' as const,
  };
}
const SECRET_ENV_NAME = /PASSWORD|PASSWD|SECRET|TOKEN|KEY|CREDENTIAL|CODE|^DB_URL$/i;
/** Values of a container's environment whose names mark them as secrets (not paths to secret files). */
export const secretEnvironmentValues = (env: string[]) =>
  env
    .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
    .filter(([name]) => SECRET_ENV_NAME.test(name) && !/_FILE$/i.test(name))
    .map(([, value]) => value);
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Logs are never a route to Docker inspection output, environment values or command arguments. */
export function redact(text: string, secrets: string[] = []): string {
  for (const value of secrets
    .filter((v) => v.length >= 3)
    .sort((a, b) => b.length - a.length))
    // A value of 8+ characters is removed wherever it appears; a shorter one only as a whole word,
    // so a short password like "all" cannot turn "Installed" into "Inst[redacted]ed".
    text =
      value.length >= 8
        ? text.split(value).join('[redacted]')
        : text.replace(new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(value)}(?![A-Za-z0-9])`, 'g'), '[redacted]');
  return text
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@')
    .replace(
      /((?:password|passwd|secret|token|authorization|cookie|api[_-]?key|recovery[_-]?key|(?:claim|setup)[_-]?code)["']?\s*[:=]\s*["']?)[^\s,;"']+/gi,
      '$1[redacted]',
    )
    .replace(/\b(Bearer|Basic)\s+[^\s]+/gi, '$1 [redacted]')
    .replace(/\bfll_[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
}
