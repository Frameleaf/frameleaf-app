import { ConflictException } from '@nestjs/common';
import AsyncLock from 'async-lock';
import { load as parseYaml } from 'js-yaml';
import { cloneDeep, get, isEmpty, isEqual, set, unset } from 'lodash-es';
import { createHash } from 'node:crypto';
import type { Transaction } from 'kysely';
import type { DB } from 'src/schema/index.js';
import type { DeepPartial, SystemMetadata } from 'src/types.js';
import {
  AdminConfigDto,
  LoginPageMessageFormat,
  SystemConfig,
  UserVisibility,
  defaults,
  effectiveUserVisibility,
  mapAdminConfig,
} from 'src/dtos/config.dto.js';
import { DatabaseLock, SystemMetadataKey } from 'src/enum.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { lockEffectiveConfig } from 'src/utils/effective-config-lock.js';
import { getKeysDeep, unsetDeep } from 'src/utils/misc.js';
import { canonicalJson } from 'src/utils/object.js';
import {
  type RecoveryMlBinding,
  type RecoveryMlConfig,
  applyRecoveryMlOverlay,
  recoveryAuthorityDigest,
  recoveryMlBindingSchema,
  recoveryMlConfigOf,
  recoveryMlOverlaySchema,
  recoveryMlRefusal,
  recoveryMlRegistrySchema,
} from 'src/utils/recovery-ml-authority.js';

export type RepoDeps = {
  configRepo: ConfigRepository;
  metadataRepo: SystemMetadataRepository;
  logger: LoggingRepository;
};

type EffectiveEpoch = SystemMetadata[SystemMetadataKey.EffectiveConfigEpoch];

type CachedFileSnapshot = {
  epoch: number;
  digest: string;
  config: SystemConfig;
};

export const SERVER_MANAGED_CONFIG_PATHS = [
  'machineLearning.imageDescription.pendingRequeueAt',
  'machineLearning.imageDescription.lastConfigChangeAt',
  'ffmpeg.softwareFallback',
] as const;

/**
 * Model choices that must stay explicitly persisted in `system-config` even when they match the
 * current release's defaults, so a later release that updates defaults never silently switches an
 * existing server's models (especially CLIP, which would wipe and re-embed the whole library).
 */
export const PINNED_MODEL_CONFIG_PATHS = [
  'machineLearning.clip.modelName',
  'machineLearning.facialRecognition.modelName',
  'machineLearning.ocr.modelName',
  'machineLearning.imageDescription.modelName',
  'machineLearning.imageDescription.fallbackModelName',
  'machineLearning.nsfwDetection.modelName',
  'machineLearning.speech.modelName',
] as const;

const PINNED_MODEL_CONFIG_PATH_SET = new Set<string>(PINNED_MODEL_CONFIG_PATHS);

export const SYSTEM_CONFIG_CHANGED_MESSAGE =
  'The system settings changed after they were loaded. Load the latest settings and try again.';

const ADDED_CONFIG_PATHS = [
  'machineLearning.clip.wildlife',
  'server.userVisibility',
  'connectedApps.allowMcp',
  'localFeatures.assistant',
] as const;

const RETIRED_CONFIG_KEYS = ['physicalDeduplication'] as const;

const FILE_SWITCH_REFUSED = 'FRAMELEAF_CONFIG_FILE is set, but the server cannot switch to the config file';
const FILE_SWITCH_KEEPS_DATABASE =
  'The settings saved in the database stay in effect and cannot be edited. Fix the file and restart the server, or remove FRAMELEAF_CONFIG_FILE.';
const FILE_IN_USE_REFUSED = 'The config file in FRAMELEAF_CONFIG_FILE cannot be used';
const FILE_IN_USE_KEEPS_LAST =
  'The server starts on the settings from the last time the file was used, and they cannot be edited. Fix the file and restart the server, or remove FRAMELEAF_CONFIG_FILE.';

const DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const HTML_SNIPPET_PATTERN = /<[a-z!/][^>]*>|&[a-z#\d]+;/i;

const readLock = new AsyncLock();
const fileSnapshotCache = new WeakMap<ConfigRepository, CachedFileSnapshot>();

let cachedConfig: SystemConfig | null = null;
let cachedEpochNumber: number | undefined;
let cacheGeneration = 0;

export const clearConfigCache = (): void => {
  cachedConfig = null;
  cacheGeneration++;
};

const computeDigest = (value: SystemConfig): string => createHash('sha256').update(canonicalJson(value)).digest('hex');

const createEpoch = (value: SystemConfig, sourceKind: EffectiveEpoch['sourceKind'], epoch: number): EffectiveEpoch => ({
  format: 1,
  epoch,
  sourceKind,
  digest: computeDigest(value),
  trashEnabled: value.trash.enabled,
});

const validateEpochStructure = (epoch: EffectiveEpoch): void => {
  const validSource = epoch.sourceKind === 'database' || epoch.sourceKind === 'file';
  if (
    epoch.format !== 1 ||
    !Number.isSafeInteger(epoch.epoch) ||
    epoch.epoch < 1 ||
    !validSource ||
    !DIGEST_PATTERN.test(epoch.digest) ||
    typeof epoch.trashEnabled !== 'boolean'
  ) {
    throw new ConflictException('effective_config_unavailable');
  }

  if (epoch.recoveryMl && !recoveryMlOverlaySchema.safeParse(epoch.recoveryMl).success) {
    throw recoveryMlRefusal();
  }
  if (epoch.recoveryMlBinding && !recoveryMlBindingSchema.safeParse(epoch.recoveryMlBinding).success) {
    throw recoveryMlRefusal();
  }
};

const verifyRecoveryRegistry = async (repos: RepoDeps, epoch: EffectiveEpoch): Promise<void> => {
  if (!epoch.recoveryMlBinding && !epoch.recoveryMl) {
    return;
  }

  const parsedRegistry = recoveryMlRegistrySchema.safeParse(
    await repos.metadataRepo.get(SystemMetadataKey.FrameleafRecoveryMlAuthority),
  );
  const binding = epoch.recoveryMlBinding ?? epoch.recoveryMl;

  if (
    !parsedRegistry.success ||
    !binding ||
    parsedRegistry.data.recoveryId !== binding.recoveryId ||
    parsedRegistry.data.preparedPlanDigest !== binding.preparedPlanDigest ||
    parsedRegistry.data.replacementIdentity !== binding.replacementIdentity
  ) {
    throw recoveryMlRefusal();
  }
};

const deepFreeze = <T extends object>(target: T): Readonly<T> => {
  for (const value of Object.values(target)) {
    if (value && typeof value === 'object') {
      deepFreeze(value);
    }
  }
  return Object.freeze(target);
};

const preserveRecoveryOverlay = (epoch: EffectiveEpoch, raw: SystemConfig) => {
  const existing = epoch.recoveryMl;
  if (!existing) {
    return;
  }
  if (recoveryAuthorityDigest(recoveryMlConfigOf(raw)) !== existing.rawAuthorityDigest) {
    return;
  }
  return { ...existing, rawDigest: recoveryAuthorityDigest(raw) };
};

const buildNextEpoch = (
  current: EffectiveEpoch,
  raw: SystemConfig,
  sourceKind: EffectiveEpoch['sourceKind'],
): EffectiveEpoch | undefined => {
  const overlay = preserveRecoveryOverlay(current, raw);
  if (current.recoveryMl && !overlay) {
    return undefined;
  }

  const effective = overlay ? applyRecoveryMlOverlay(raw, overlay) : raw;
  const next = createEpoch(effective, sourceKind, current.epoch + 1);
  if (overlay) {
    next.recoveryMl = overlay;
  }
  if (current.recoveryMlBinding) {
    next.recoveryMlBinding = current.recoveryMlBinding;
  }
  if (!Number.isSafeInteger(next.epoch)) {
    throw new ConflictException('effective_config_epoch_exhausted');
  }
  return next;
};

const extractStoredDiff = (config: SystemConfig): DeepPartial<SystemConfig> => {
  const diff: DeepPartial<SystemConfig> = {};
  for (const path of getKeysDeep(defaults)) {
    const currentValue = get(config, path);
    const defaultValue = get(defaults, path);
    const pinned = PINNED_MODEL_CONFIG_PATH_SET.has(path);
    if (
      currentValue === undefined ||
      currentValue === null ||
      currentValue === '' ||
      (!pinned && (currentValue === defaultValue || isEqual(currentValue, defaultValue)))
    ) {
      continue;
    }
    set(diff, path, currentValue);
  }

  const visibility = config.server?.userVisibility;
  if (visibility && get(diff, 'server.publicUsers') !== undefined) {
    set(diff, 'server.userVisibility', visibility);
  }
  return diff;
};

const syncMirroredDatabaseConfig = async (repos: RepoDeps, raw: SystemConfig): Promise<void> => {
  const storedDiff = extractStoredDiff(raw);
  if (raw.server.userVisibility === undefined) {
    const resolvedVisibility = effectiveUserVisibility(raw.server);
    if (resolvedVisibility !== defaults.server.userVisibility) {
      set(storedDiff, 'server.userVisibility', resolvedVisibility);
    }
  }
  const existing = await repos.metadataRepo.get(SystemMetadataKey.SystemConfig);
  if (isEqual(existing, storedDiff)) {
    return;
  }
  await repos.metadataRepo.set(SystemMetadataKey.SystemConfig, storedDiff);
};

const loadActivatedFileRaw = async (repos: RepoDeps, epoch: EffectiveEpoch): Promise<SystemConfig | undefined> => {
  if (epoch.sourceKind !== 'file') {
    return undefined;
  }
  try {
    const raw = await prepareFileConfig(repos);
    const effective = epoch.recoveryMl ? applyRecoveryMlOverlay(raw, epoch.recoveryMl) : raw;
    return computeDigest(effective) === epoch.digest ? raw : undefined;
  } catch {
    return undefined;
  }
};

const publishDatabaseFallbackEpoch = async (
  repos: RepoDeps,
  current: EffectiveEpoch,
): Promise<EffectiveEpoch | undefined> => {
  const dbRaw = await assembleConfig(repos, Boolean(current.recoveryMl), 'database');
  const next = buildNextEpoch(current, dbRaw, 'database');
  if (next) {
    await repos.metadataRepo.set(SystemMetadataKey.EffectiveConfigEpoch, next);
  }
  return next;
};

const bootstrapFileSource = async (repos: RepoDeps): Promise<void> => {
  const current = await repos.metadataRepo.getEffectiveConfigEpoch();
  if (!current) {
    await readConfig(repos);
    await syncMirroredDatabaseConfig(repos, await prepareFileConfig(repos));
    return;
  }

  validateEpochStructure(current);
  await verifyRecoveryRegistry(repos, current);

  const alreadyOnFile = current.sourceKind === 'file';
  const unchangedRaw = await loadActivatedFileRaw(repos, current);
  if (unchangedRaw) {
    await syncMirroredDatabaseConfig(repos, unchangedRaw);
    return;
  }

  const handleRefusal = async (reason: string): Promise<void> => {
    const fallbackEpoch = alreadyOnFile ? await publishDatabaseFallbackEpoch(repos, current) : undefined;
    if (alreadyOnFile && !fallbackEpoch) {
      repos.logger.error(
        `${FILE_IN_USE_REFUSED}: ${reason}. The settings saved in the database do not keep the machine learning settings a buddy backup recovery set either. Put back the config file the server last used and restart the server.`,
      );
      throw new ConflictException('effective_config_activation_required');
    }

    repos.logger.error(
      alreadyOnFile
        ? `${FILE_IN_USE_REFUSED}: ${reason}. ${FILE_IN_USE_KEEPS_LAST}`
        : `${FILE_SWITCH_REFUSED}: ${reason}. ${FILE_SWITCH_KEEPS_DATABASE}`,
    );

    if (fallbackEpoch && fallbackEpoch.digest !== current.digest) {
      repos.logger.warn(
        'The settings saved in the database are not exactly the ones the config file last had. Review them in Settings.',
      );
    }
  };

  let rawCandidate: SystemConfig;
  try {
    rawCandidate = await prepareFileConfig(repos);
  } catch (error) {
    if (!(error instanceof ConflictException)) {
      throw error;
    }
    return handleRefusal(`it is missing, unreadable or invalid (${error.message})`);
  }

  const next = buildNextEpoch(current, rawCandidate, 'file');
  if (!next) {
    return handleRefusal('a buddy backup recovery set the machine learning settings and the file changes them');
  }

  await repos.metadataRepo.set(SystemMetadataKey.EffectiveConfigEpoch, next);
  await syncMirroredDatabaseConfig(repos, rawCandidate);
  repos.logger.log(
    alreadyOnFile
      ? `The config file changed since it was last used. Its settings are now in effect (effective config epoch ${current.epoch} -> ${next.epoch}).`
      : `Settings now come from the config file in FRAMELEAF_CONFIG_FILE instead of the database (effective config epoch ${current.epoch} -> ${next.epoch}). They cannot be edited in the web app while the variable is set.`,
  );
};

const transitionFromFileToDatabase = async (repos: RepoDeps, current: EffectiveEpoch): Promise<void> => {
  validateEpochStructure(current);
  await verifyRecoveryRegistry(repos, current);

  const next = await publishDatabaseFallbackEpoch(repos, current);
  if (!next) {
    repos.logger.error(
      'FRAMELEAF_CONFIG_FILE was removed, but the settings saved in the database do not keep the machine learning settings a buddy backup recovery set. Set FRAMELEAF_CONFIG_FILE again and restart the server.',
    );
    throw new ConflictException('effective_config_source_changed');
  }

  repos.logger.log(
    `FRAMELEAF_CONFIG_FILE is no longer set: settings now come from the database (effective config epoch ${current.epoch} -> ${next.epoch}) and can be edited in the web app again. They hold the values the config file had when it was last activated (a file last activated by an older Frameleaf version leaves the settings saved before the file was used); review them in Settings.`,
  );
};

const readYamlFile = async (
  { metadataRepo, logger }: RepoDeps,
  filepath: string,
  suppressDetails = false,
): Promise<unknown> => {
  try {
    const content = await metadataRepo.readFile(filepath);
    return parseYaml(content) as unknown;
  } catch (error: Error | any) {
    // eslint-disable-next-line preserve-caught-error
    if (suppressDetails) throw new Error('effective_config_candidate_invalid');
    logger.error(`Unable to load configuration file: ${filepath}`);
    logger.error(error);
    throw error;
  }
};

const normalizeServerCompatFields = (partial: Record<string, unknown>): void => {
  for (const key of RETIRED_CONFIG_KEYS) {
    delete partial[key];
  }

  const serverSection = partial.server;
  if (!serverSection || typeof serverSection !== 'object') {
    return;
  }

  const server = serverSection as {
    loginPageMessage?: unknown;
    loginPageMessageFormat?: unknown;
    publicUsers?: unknown;
    userVisibility?: unknown;
  };

  if (
    server.loginPageMessageFormat === undefined &&
    typeof server.loginPageMessage === 'string' &&
    HTML_SNIPPET_PATTERN.test(server.loginPageMessage)
  ) {
    server.loginPageMessageFormat = LoginPageMessageFormat.Html;
  }

  if (server.userVisibility === undefined && typeof server.publicUsers === 'boolean') {
    server.userVisibility = server.publicUsers ? UserVisibility.Everyone : UserVisibility.Nobody;
  }
};

const normalizeExternalDomain = (rawDomain: string): string => {
  const parsed = new URL(rawDomain);
  return parsed.password && parsed.username
    ? `${parsed.protocol}//${parsed.username}:${parsed.password}@${parsed.host}`
    : parsed.origin;
};

const matchPriorApprovedFileConfig = async (
  metadataRepo: SystemMetadataRepository,
  config: SystemConfig,
  partial: unknown,
): Promise<SystemConfig> => {
  const epoch = await metadataRepo.getEffectiveConfigEpoch();
  const targetDigest = epoch?.recoveryMl?.rawDigest ?? epoch?.digest;
  if (epoch?.sourceKind !== 'file' || targetDigest === computeDigest(config)) {
    return config;
  }

  const withPriorDefaults = cloneDeep(config);
  const legacyDefaults: Record<string, unknown> = {
    'machineLearning.urls': [process.env.FRAMELEAF_MACHINE_LEARNING_URL || 'http://immich-machine-learning:3003'],
    'oauth.roleClaim': 'immich_role',
    'oauth.storageQuotaClaim': 'immich_quota',
  };
  for (const [path, defaultValue] of Object.entries(legacyDefaults)) {
    if (get(partial, path) === undefined) {
      set(withPriorDefaults, path, defaultValue);
    }
  }

  const candidates = [config, withPriorDefaults];
  if (get(partial, 'connectedApps.allowRegistration') === undefined) {
    candidates.push(...candidates.map((base) => set(cloneDeep(base), 'connectedApps.allowRegistration', true)));
  }
  // FL-2376: a file approved while SigLIP 384 was the search model keeps it, so the library is not embedded again.
  if (get(partial, 'machineLearning.clip.modelName') === undefined) {
    candidates.push(
      ...candidates.map((base) => set(cloneDeep(base), 'machineLearning.clip.modelName', 'ViT-B-16-SigLIP-384__webli')),
    );
  }

  for (const base of candidates) {
    if (computeDigest(base) === targetDigest) {
      return base;
    }
    const trimmed = cloneDeep(base);
    for (const addedPath of ADDED_CONFIG_PATHS) {
      if (get(partial, addedPath) === undefined) {
        unset(trimmed, addedPath);
        if (computeDigest(trimmed) === targetDigest) {
          return trimmed;
        }
      }
    }
  }

  return config;
};

const assembleConfig = async (
  repos: RepoDeps,
  suppressDetails = false,
  source: EffectiveEpoch['sourceKind'] = repos.configRepo.getEnv().configFile ? 'file' : 'database',
): Promise<SystemConfig> => {
  const { configRepo, metadataRepo, logger } = repos;
  const configFile = source === 'file' ? configRepo.getEnv().configFile : undefined;

  const partial = configFile
    ? await readYamlFile(repos, configFile, suppressDetails)
    : await metadataRepo.get(SystemMetadataKey.SystemConfig);

  if (partial && typeof partial === 'object') {
    normalizeServerCompatFields(partial as Record<string, unknown>);
  }

  const merged = cloneDeep(defaults);
  for (const path of getKeysDeep(partial)) {
    set(merged, path, get(partial, path));
  }

  const extraKeys = cloneDeep(merged);
  for (const path of getKeysDeep(defaults)) {
    unsetDeep(extraKeys, path);
  }

  if (!isEmpty(extraKeys)) {
    logger.warn(
      suppressDetails
        ? 'Unknown configuration keys ignored'
        : `Unknown keys found: ${JSON.stringify(extraKeys, null, 2)}`,
    );
  }

  const validation = AdminConfigDto.schema.safeParse(merged);
  if (!validation.success) {
    const lines = ['Invalid system config: '];
    for (const issue of validation.error.issues) {
      lines.push(`  - [${issue.path.join('.')}] ${issue.message}`);
    }
    if (suppressDetails) {
      throw new Error('effective_config_candidate_invalid');
    }
    if (configFile) {
      throw new Error(lines.join('\n'));
    }
    logger.error('Validation error', lines);
  }

  const resolved = (validation.success ? validation.data : merged) as SystemConfig;

  if (resolved.server.externalDomain.length > 0) {
    resolved.server.externalDomain = normalizeExternalDomain(resolved.server.externalDomain);
  }

  if (!resolved.ffmpeg.acceptedVideoCodecs.includes(resolved.ffmpeg.targetVideoCodec)) {
    resolved.ffmpeg.acceptedVideoCodecs.push(resolved.ffmpeg.targetVideoCodec);
  }
  if (!resolved.ffmpeg.acceptedAudioCodecs.includes(resolved.ffmpeg.targetAudioCodec)) {
    resolved.ffmpeg.acceptedAudioCodecs.push(resolved.ffmpeg.targetAudioCodec);
  }

  if (configFile) {
    return matchPriorApprovedFileConfig(metadataRepo, resolved, partial);
  }

  return resolved;
};

export const getConfig = async (repos: RepoDeps, { withCache }: { withCache: boolean }): Promise<SystemConfig> => {
  if (repos.configRepo.getEnv().configFile) {
    return readConfig(repos);
  }

  const observedEpoch = await repos.metadataRepo.getEffectiveConfigEpoch();
  if (observedEpoch?.recoveryMlBinding) {
    return readConfig(repos);
  }

  if (withCache && cachedConfig && cachedEpochNumber === observedEpoch?.epoch) {
    return cachedConfig;
  }

  const generationBeforeLock = cacheGeneration;
  return readLock.acquire(DatabaseLock[DatabaseLock.GetSystemConfig], async () => {
    if (generationBeforeLock !== cacheGeneration && cachedConfig && cachedEpochNumber === observedEpoch?.epoch) {
      return cachedConfig;
    }

    while (true) {
      const generationAtStart = cacheGeneration;
      const latestEpoch = (await repos.metadataRepo.getEffectiveConfigEpoch())?.epoch;
      const loaded = await readConfig(repos);
      if (generationAtStart !== cacheGeneration) {
        continue;
      }
      cachedConfig = loaded;
      cachedEpochNumber = latestEpoch;
      cacheGeneration++;
      return loaded;
    }
  });
};

export const readConfig = async (repos: RepoDeps): Promise<SystemConfig> => {
  const hasConfigFile = Boolean(repos.configRepo.getEnv().configFile);

  if (!hasConfigFile) {
    const epoch = await repos.metadataRepo.getEffectiveConfigEpoch();
    if (epoch && epoch.sourceKind !== 'database') {
      throw new ConflictException('effective_config_source_changed');
    }
    const base = await assembleConfig(repos, Boolean(epoch?.recoveryMl), 'database');
    if (!epoch) {
      return base;
    }
    validateEpochStructure(epoch);
    await verifyRecoveryRegistry(repos, epoch);
    return epoch.recoveryMl ? applyRecoveryMlOverlay(base, epoch.recoveryMl) : base;
  }

  let epoch = await repos.metadataRepo.getEffectiveConfigEpoch();
  if (!epoch) {
    const initialCandidate = await prepareFileConfig(repos);
    epoch = await repos.metadataRepo.withConfigTransaction(async (metadata) => {
      const existing = await metadata.getEffectiveConfigEpoch();
      if (existing) {
        return existing;
      }
      const firstEpoch = createEpoch(initialCandidate, 'file', 1);
      await metadata.set(SystemMetadataKey.EffectiveConfigEpoch, firstEpoch);
      return firstEpoch;
    });
    if (epoch.digest === computeDigest(initialCandidate) && epoch.sourceKind === 'file') {
      fileSnapshotCache.set(repos.configRepo, {
        epoch: epoch.epoch,
        digest: epoch.digest,
        config: initialCandidate,
      });
    }
  }

  validateEpochStructure(epoch);
  await verifyRecoveryRegistry(repos, epoch);

  if (epoch.sourceKind === 'database') {
    const fallback = await assembleConfig(repos, Boolean(epoch.recoveryMl), 'database');
    return epoch.recoveryMl ? applyRecoveryMlOverlay(fallback, epoch.recoveryMl) : fallback;
  }

  const snapshot = fileSnapshotCache.get(repos.configRepo);
  if (snapshot?.epoch === epoch.epoch && snapshot.digest === epoch.digest) {
    return cloneDeep(snapshot.config);
  }

  const rawFile = await prepareFileConfig(repos);
  const effective = epoch.recoveryMl ? applyRecoveryMlOverlay(rawFile, epoch.recoveryMl) : rawFile;
  if (computeDigest(effective) !== epoch.digest) {
    throw new ConflictException('effective_config_activation_required');
  }

  fileSnapshotCache.set(repos.configRepo, {
    epoch: epoch.epoch,
    digest: epoch.digest,
    config: effective,
  });
  return cloneDeep(effective);
};

export async function initializeEffectiveConfig(repos: RepoDeps): Promise<void> {
  if (repos.configRepo.getEnv().configFile) {
    await withEffectiveConfigWrite(repos, (bound) => bootstrapFileSource(bound));
    await readConfig(repos);
    return;
  }

  await withEffectiveConfigWrite(repos, async (bound) => {
    const previous = await bound.metadataRepo.getEffectiveConfigEpoch();
    if (previous?.sourceKind === 'file') {
      await transitionFromFileToDatabase(bound, previous);
      return;
    }

    const candidate = await readConfig(bound);
    const current = await bound.metadataRepo.getEffectiveConfigEpoch();
    if (!current) {
      await bound.metadataRepo.set(SystemMetadataKey.EffectiveConfigEpoch, createEpoch(candidate, 'database', 1));
      return;
    }

    validateEpochStructure(current);
    if (current.sourceKind !== 'database') {
      throw new ConflictException('effective_config_source_changed');
    }
    if (current.digest === computeDigest(candidate)) {
      return;
    }

    const next = createEpoch(candidate, 'database', current.epoch + 1);
    if (current.recoveryMl) {
      next.recoveryMl = current.recoveryMl;
    }
    if (current.recoveryMlBinding) {
      next.recoveryMlBinding = current.recoveryMlBinding;
    }
    if (!Number.isSafeInteger(next.epoch)) {
      throw new ConflictException('effective_config_epoch_exhausted');
    }
    await bound.metadataRepo.set(SystemMetadataKey.EffectiveConfigEpoch, next);
  });
}

export async function withEffectiveConfigRead<T>(
  repos: RepoDeps,
  tx: Transaction<DB>,
  callback: (snapshot: Readonly<SystemConfig>, epoch: Readonly<EffectiveEpoch>) => Promise<T>,
): Promise<T> {
  await lockEffectiveConfig(tx, 'read');
  const txRepos: RepoDeps = { ...repos, metadataRepo: new SystemMetadataRepository(tx) };
  const epoch = await txRepos.metadataRepo.getEffectiveConfigEpoch();
  if (!epoch) {
    throw new ConflictException('effective_config_unavailable');
  }

  validateEpochStructure(epoch);
  const snapshot = await readConfig(txRepos);
  if (computeDigest(snapshot) !== epoch.digest || snapshot.trash.enabled !== epoch.trashEnabled) {
    throw new ConflictException('effective_config_source_changed');
  }

  return callback(deepFreeze(cloneDeep(snapshot)), Object.freeze({ ...epoch }));
}

export const prepareFileConfig = async (repos: RepoDeps): Promise<SystemConfig> => {
  if (!repos.configRepo.getEnv().configFile) {
    throw new ConflictException('effective_config_file_required');
  }

  try {
    const candidate = await assembleConfig(repos, true);
    const toValidate = cloneDeep(candidate);
    for (const path of ADDED_CONFIG_PATHS) {
      if (get(toValidate, path) === undefined) {
        set(toValidate, path, cloneDeep(get(defaults, path)));
      }
    }

    const validation = AdminConfigDto.schema.safeParse(toValidate);
    if (!validation.success) {
      throw new Error('invalid');
    }

    const parsed = cloneDeep(validation.data) as SystemConfig;
    for (const path of ADDED_CONFIG_PATHS) {
      if (get(candidate, path) === undefined) {
        unset(parsed, path);
      }
    }
    return parsed;
  } catch {
    throw new ConflictException('effective_config_candidate_invalid');
  }
};

export async function withEffectiveConfigWrite<T>(
  repos: RepoDeps,
  callback: (repos: RepoDeps, tx: Transaction<DB>) => Promise<T>,
): Promise<T> {
  const outcome = await repos.metadataRepo.withConfigTransaction((metadataRepo, tx) =>
    callback({ ...repos, metadataRepo }, tx),
  );
  clearConfigCache();
  return outcome;
}

export async function prepareFileActivation(repos: RepoDeps) {
  const raw = await prepareFileConfig(repos);
  const epoch = await repos.metadataRepo.getEffectiveConfigEpoch();
  if (!epoch) {
    throw new ConflictException('effective_config_unavailable');
  }

  validateEpochStructure(epoch);
  await verifyRecoveryRegistry(repos, epoch);

  const overlay = preserveRecoveryOverlay(epoch, raw);
  return {
    epoch,
    raw,
    rawDigest: recoveryAuthorityDigest(raw),
    overlay,
    candidate: overlay ? applyRecoveryMlOverlay(raw, overlay) : raw,
  };
}

export async function activateFileConfig(
  repos: RepoDeps,
  candidate: SystemConfig,
  expectedEpoch: number,
  observed?: Awaited<ReturnType<typeof prepareFileActivation>>,
): Promise<EffectiveEpoch> {
  const current = await repos.metadataRepo.getEffectiveConfigEpoch();
  if (!current || current.format !== 1 || current.sourceKind !== 'file' || current.epoch !== expectedEpoch) {
    throw new ConflictException('effective_config_epoch_changed');
  }

  const next = createEpoch(candidate, 'file', current.epoch + 1);
  if (observed) {
    const rechecked = await prepareFileActivation(repos);
    if (canonicalJson(rechecked) !== canonicalJson(observed)) {
      throw new ConflictException('effective_config_epoch_changed');
    }
    if (observed.overlay) {
      next.recoveryMl = observed.overlay;
    }
  }
  if (current.recoveryMlBinding) {
    next.recoveryMlBinding = current.recoveryMlBinding;
  }
  if (!Number.isSafeInteger(next.epoch)) {
    throw new ConflictException('effective_config_epoch_exhausted');
  }

  await repos.metadataRepo.set(SystemMetadataKey.EffectiveConfigEpoch, next);
  if (observed) {
    await syncMirroredDatabaseConfig(repos, observed.raw);
  }
  return next;
}

export async function recoverEffectiveConfig(
  repos: RepoDeps,
  authority?: { binding: RecoveryMlBinding; config: RecoveryMlConfig; epoch?: number },
): Promise<{ config: SystemConfig; epoch: EffectiveEpoch }> {
  const isFileManaged = Boolean(repos.configRepo.getEnv().configFile);
  const raw = isFileManaged ? await prepareFileConfig(repos) : await assembleConfig(repos, true);
  const overlay = authority
    ? recoveryMlOverlaySchema.parse({
        ...authority.binding,
        rawDigest: recoveryAuthorityDigest(raw),
        rawAuthorityDigest: recoveryAuthorityDigest(recoveryMlConfigOf(raw)),
        authority: authority.config,
      })
    : undefined;

  const effective = overlay ? applyRecoveryMlOverlay(raw, overlay) : raw;
  const current = await repos.metadataRepo.getEffectiveConfigEpoch();
  const sourceKind: EffectiveEpoch['sourceKind'] = isFileManaged ? 'file' : 'database';

  const matchesAuthority =
    !authority ||
    (current?.recoveryMl?.recoveryId === authority.binding.recoveryId &&
      current.recoveryMl.preparedPlanDigest === authority.binding.preparedPlanDigest &&
      current.recoveryMl.replacementIdentity === authority.binding.replacementIdentity);

  const unchanged =
    matchesAuthority && current?.sourceKind === sourceKind && current.digest === computeDigest(effective);
  const baseEpochNumber = matchesAuthority ? (current?.epoch ?? 0) : (authority?.epoch ?? 0);
  const nextEpochNumber = unchanged ? current!.epoch : baseEpochNumber + 1;

  const epoch = createEpoch(effective, sourceKind, nextEpochNumber);
  if (overlay) {
    epoch.recoveryMl = overlay;
    epoch.recoveryMlBinding = authority!.binding;
  }

  validateEpochStructure(epoch);
  await repos.metadataRepo.set(SystemMetadataKey.EffectiveConfigEpoch, epoch);
  return { config: effective, epoch };
}

export function publishFileConfig(repos: RepoDeps, candidate: SystemConfig, epoch: EffectiveEpoch): void {
  fileSnapshotCache.set(repos.configRepo, {
    epoch: epoch.epoch,
    digest: epoch.digest,
    config: cloneDeep(candidate),
  });
  clearConfigCache();
}

export const getConfigRevision = (config: SystemConfig): string => {
  const comparable = cloneDeep(mapAdminConfig(config)) as unknown as Record<string, unknown>;
  for (const path of SERVER_MANAGED_CONFIG_PATHS) {
    set(comparable, path, undefined);
  }
  return createHash('sha256').update(canonicalJson(comparable)).digest('hex').slice(0, 32);
};

export const updateConfig = async (repos: RepoDeps, newConfig: SystemConfig): Promise<SystemConfig> => {
  const { metadataRepo } = repos;
  if (repos.configRepo.getEnv().configFile) {
    throw new ConflictException('effective_config_file_managed');
  }

  await metadataRepo.set(SystemMetadataKey.SystemConfig, extractStoredDiff(newConfig));

  const persisted = await assembleConfig(repos, true);
  const validation = AdminConfigDto.schema.safeParse(persisted);
  if (!validation.success) {
    throw new ConflictException('effective_config_candidate_invalid');
  }

  const current = await metadataRepo.getEffectiveConfigEpoch();
  if (current && current.sourceKind !== 'database') {
    throw new ConflictException('effective_config_source_changed');
  }

  const unchanged = current?.sourceKind === 'database' && current.digest === computeDigest(persisted);
  const nextEpochNumber = unchanged ? current.epoch : (current?.epoch ?? 0) + 1;
  const next = createEpoch(persisted, 'database', nextEpochNumber);

  if (current?.recoveryMlBinding) {
    next.recoveryMlBinding = current.recoveryMlBinding;
  }
  if (!Number.isSafeInteger(next.epoch)) {
    throw new ConflictException('effective_config_epoch_exhausted');
  }

  await metadataRepo.set(SystemMetadataKey.EffectiveConfigEpoch, next);
  return persisted;
};

export const readRawRecoveryConfig = (repos: RepoDeps): Promise<SystemConfig> => assembleConfig(repos, true);
