import { cloneDeep } from 'lodash-es';
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UserVisibility, assistantSettings, defaults, effectiveUserVisibility } from 'src/dtos/config.dto.js';
import { SystemMetadataKey } from 'src/enum.js';
import {
  clearConfigCache,
  getConfig,
  getConfigRevision,
  initializeEffectiveConfig,
  readConfig,
  recoverEffectiveConfig,
  updateConfig,
  withEffectiveConfigWrite,
} from 'src/utils/config.js';
import { canonicalJson } from 'src/utils/object.js';
import {
  applyRecoveryMlOverlay,
  recoveryAuthorityDigest,
  recoveryMlConfigOf,
} from 'src/utils/recovery-ml-authority.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import { getMocks } from 'test/utils.js';

describe('getConfigRevision (FL-66 settings revision)', () => {
  it('is the same for equal settings whatever their key order', () => {
    const reordered = Object.fromEntries(Object.entries(cloneDeep(defaults)).toReversed()) as typeof defaults;
    expect(getConfigRevision(reordered)).toBe(getConfigRevision(defaults));
  });

  it('changes when any saved setting changes', () => {
    const trash = cloneDeep(defaults);
    trash.trash.days = defaults.trash.days + 1;
    const smtp = cloneDeep(defaults);
    smtp.notifications.smtp.transport.password = 'another-password';
    const oauth = cloneDeep(defaults);
    oauth.oauth.clientSecret = 'rotated-secret';

    const revisions = new Set([defaults, trash, smtp, oauth].map((config) => getConfigRevision(config)));
    expect(revisions.size).toBe(4);
  });

  it('never digests write-only secrets, only whether they are set', () => {
    const first = cloneDeep(defaults);
    first.oauth.clientSecret = 'secret_first';
    first.notifications.smtp.transport.password = 'smtp_first';
    const second = cloneDeep(defaults);
    second.oauth.clientSecret = 'secret_second';
    second.notifications.smtp.transport.password = 'smtp_second';

    expect(getConfigRevision(first)).toBe(getConfigRevision(second));
    expect(getConfigRevision(first)).not.toBe(getConfigRevision(defaults));
  });

  it('ignores the re-queue bookkeeping the server writes on its own', () => {
    const deferred = cloneDeep(defaults);
    deferred.machineLearning.imageDescription.pendingRequeueAt = '2026-09-23T10:00:00.000Z';
    deferred.machineLearning.imageDescription.lastConfigChangeAt = '2026-09-22T10:00:00.000Z';

    expect(getConfigRevision(deferred)).toBe(getConfigRevision(defaults));
  });

  it('never changes the config it digests', () => {
    const config = cloneDeep(defaults);
    config.machineLearning.imageDescription.pendingRequeueAt = '2026-09-23T10:00:00.000Z';

    getConfigRevision(config);

    expect(config.machineLearning.imageDescription.pendingRequeueAt).toBe('2026-09-23T10:00:00.000Z');
  });

  it('is short, opaque text', () => {
    expect(getConfigRevision(defaults)).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('canonical system configuration storage', () => {
  let mocks: ReturnType<typeof getMocks>;
  let metadata: Map<SystemMetadataKey, unknown>;

  const repos = () => ({
    configRepo: mocks.config as never,
    metadataRepo: mocks.systemMetadata as never,
    logger: mocks.logger as never,
  });

  beforeEach(() => {
    mocks = getMocks();
    metadata = new Map();
    clearConfigCache();
    mocks.systemMetadata.get.mockImplementation((key) => Promise.resolve(cloneDeep(metadata.get(key)) as never));
    mocks.systemMetadata.set.mockImplementation((key, value) => {
      metadata.set(key, cloneDeep(value));
      return Promise.resolve();
    });
  });

  it('discards an in-flight configuration read invalidated before it finishes', async () => {
    const started = Promise.withResolvers<void>();
    const stale = Promise.withResolvers<unknown>();
    let reads = 0;
    mocks.systemMetadata.get.mockImplementation((key) => {
      if (key === SystemMetadataKey.SystemConfig && ++reads === 1) {
        started.resolve();
        return stale.promise as never;
      }
      return Promise.resolve(cloneDeep(metadata.get(key)) as never);
    });
    const pending = getConfig(repos(), { withCache: true });
    await started.promise;
    metadata.set(SystemMetadataKey.SystemConfig, { trash: { days: defaults.trash.days + 2 } });
    clearConfigCache();
    stale.resolve({ trash: { days: defaults.trash.days + 1 } });

    expect((await pending).trash.days).toBe(defaults.trash.days + 2);
    expect((await getConfig(repos(), { withCache: true })).trash.days).toBe(defaults.trash.days + 2);
    expect(reads).toBe(2);
  });

  it('coalesces concurrent forced refreshes even when the clock does not advance', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1234);
    const started = Promise.withResolvers<void>();
    const refresh = Promise.withResolvers<unknown>();
    let reads = 0;
    mocks.systemMetadata.get.mockImplementation((key) => {
      if (key === SystemMetadataKey.SystemConfig && ++reads === 2) {
        started.resolve();
        return refresh.promise as never;
      }
      return Promise.resolve(cloneDeep(metadata.get(key)) as never);
    });
    try {
      await getConfig(repos(), { withCache: true });
      const first = getConfig(repos(), { withCache: false });
      await started.promise;
      const second = getConfig(repos(), { withCache: false });
      await Promise.resolve();
      refresh.resolve({});
      const [a, b] = await Promise.all([first, second]);
      expect(a).toBe(b);
      expect(reads).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('releases the configuration lock after a read rejects', async () => {
    const failure = new Error('synthetic configuration read failure');
    mocks.systemMetadata.get.mockRejectedValueOnce(failure);
    await expect(getConfig(repos(), { withCache: false })).rejects.toBe(failure);
    expect(await getConfig(repos(), { withCache: true })).toEqual(defaults);
  });

  it('loads Frameleaf settings and ordinary settings from the same canonical document', async () => {
    metadata.set(SystemMetadataKey.SystemConfig, {
      smartAlbums: { enabled: true },
      frameleafCloud: { signIn: { buttonText: 'Sign in to the family library' } },
      trash: { days: defaults.trash.days + 1 },
    });

    const config = await getConfig(repos(), { withCache: false });

    expect(config.smartAlbums.enabled).toBe(true);
    expect(config.smartAlbums.builtIn).toEqual(defaults.smartAlbums.builtIn);
    expect(config.frameleafCloud.signIn.buttonText).toBe('Sign in to the family library');
    expect(config.frameleafCloud.remoteAccess).toEqual(defaults.frameleafCloud.remoteAccess);
    expect(config.trash.days).toBe(defaults.trash.days + 1);
    expect(mocks.systemMetadata.get).toHaveBeenCalledWith(SystemMetadataKey.SystemConfig);
  });

  it('preserves approved file defaults on upgrade and still refuses an unrelated file edit', async () => {
    const legacy = cloneDeep(defaults);
    legacy.machineLearning.urls = ['http://immich-machine-learning:3003'];
    legacy.oauth.roleClaim = 'immich_role';
    legacy.oauth.storageQuotaClaim = 'immich_quota';
    legacy.oauth.enabled = true;
    legacy.oauth.issuerUrl = 'https://issuer.example';
    legacy.oauth.clientId = 'existing-provider';
    const partial = { oauth: { enabled: true, issuerUrl: legacy.oauth.issuerUrl, clientId: legacy.oauth.clientId } };
    const epoch = {
      format: 1 as const,
      epoch: 1,
      sourceKind: 'file' as const,
      digest: createHash('sha256').update(canonicalJson(legacy)).digest('hex'),
      trashEnabled: legacy.trash.enabled,
    };
    mocks.config.getEnv.mockReturnValue({ ...mockEnvData({}), configFile: 'settings.json' });
    mocks.systemMetadata.readFile.mockResolvedValue(JSON.stringify(partial));
    mocks.systemMetadata.getEffectiveConfigEpoch.mockResolvedValue(epoch);

    expect(await readConfig(repos())).toEqual(legacy);
    expect(mocks.systemMetadata.set).not.toHaveBeenCalled();

    mocks.systemMetadata.readFile.mockResolvedValue(
      JSON.stringify({ ...partial, trash: { days: legacy.trash.days + 1 } }),
    );
    const restarted = getMocks().config;
    restarted.getEnv.mockReturnValue({ ...mockEnvData({}), configFile: 'settings.json' });
    await expect(readConfig({ ...repos(), configRepo: restarted as never })).rejects.toThrow(
      'effective_config_activation_required',
    );
  });

  it('keeps registration on for a file approved while that was the default (FL-1632)', async () => {
    const approved = cloneDeep(defaults);
    approved.connectedApps.allowRegistration = true;
    const epoch = (value: typeof defaults) => ({
      format: 1 as const,
      epoch: 1,
      sourceKind: 'file' as const,
      digest: createHash('sha256').update(canonicalJson(value)).digest('hex'),
      trashEnabled: value.trash.enabled,
    });
    mocks.config.getEnv.mockReturnValue({ ...mockEnvData({}), configFile: 'settings.json' });
    mocks.systemMetadata.readFile.mockResolvedValue(JSON.stringify({ trash: { days: defaults.trash.days } }));
    mocks.systemMetadata.getEffectiveConfigEpoch.mockResolvedValue(epoch(approved));

    expect((await readConfig(repos())).connectedApps.allowRegistration).toBe(true);
    expect(mocks.systemMetadata.set).not.toHaveBeenCalled();
    expect(defaults.connectedApps.allowRegistration).toBe(false);
  });

  it.each([false, true])(
    'keeps the search model of a file approved while SigLIP 384 was the default, registration on: %s (FL-2376)',
    async (allowRegistration) => {
      const approved = cloneDeep(defaults);
      approved.machineLearning.clip.modelName = 'ViT-B-16-SigLIP-384__webli';
      approved.connectedApps.allowRegistration = allowRegistration;
      const partial = { trash: { days: defaults.trash.days } };
      mocks.config.getEnv.mockReturnValue({ ...mockEnvData({}), configFile: 'settings.json' });
      mocks.systemMetadata.readFile.mockResolvedValue(JSON.stringify(partial));
      mocks.systemMetadata.getEffectiveConfigEpoch.mockResolvedValue({
        format: 1 as const,
        epoch: 1,
        sourceKind: 'file' as const,
        digest: createHash('sha256').update(canonicalJson(approved)).digest('hex'),
        trashEnabled: approved.trash.enabled,
      });

      expect(defaults.machineLearning.clip.modelName).toBe('ViT-B-16-SigLIP2__webli');
      await expect(readConfig(repos())).resolves.toEqual(approved);
      expect(mocks.systemMetadata.set).not.toHaveBeenCalled();

      // a file that names its search model is read as written, so the old approval no longer matches
      mocks.systemMetadata.readFile.mockResolvedValue(
        JSON.stringify({
          ...partial,
          machineLearning: { clip: { modelName: defaults.machineLearning.clip.modelName } },
        }),
      );
      const restarted = getMocks().config;
      restarted.getEnv.mockReturnValue({ ...mockEnvData({}), configFile: 'settings.json' });
      await expect(readConfig({ ...repos(), configRepo: restarted as never })).rejects.toThrow(
        'effective_config_activation_required',
      );
    },
  );

  it('keeps a file approved before "Who people can see when sharing" listing everyone (FL-865)', async () => {
    const approved = cloneDeep(defaults) as typeof defaults;
    delete (approved.server as Partial<typeof defaults.server>).userVisibility;
    // approved before FL-865, so before Birds and wildlife too
    delete (approved.machineLearning.clip as Partial<typeof defaults.machineLearning.clip>).wildlife;
    mocks.config.getEnv.mockReturnValue({ ...mockEnvData({}), configFile: 'settings.json' });
    mocks.systemMetadata.readFile.mockResolvedValue(JSON.stringify({ trash: { days: defaults.trash.days } }));
    mocks.systemMetadata.getEffectiveConfigEpoch.mockResolvedValue({
      format: 1 as const,
      epoch: 1,
      sourceKind: 'file' as const,
      digest: createHash('sha256').update(canonicalJson(approved)).digest('hex'),
      trashEnabled: approved.trash.enabled,
    });

    const config = await readConfig(repos());
    expect(config.server.userVisibility).toBeUndefined();
    expect(effectiveUserVisibility(config.server)).toBe(UserVisibility.Everyone);
    expect(mocks.systemMetadata.set).not.toHaveBeenCalled();
  });

  it('keeps a file approved just before Birds and wildlife, and still rejects an edit', async () => {
    const approved = cloneDeep(defaults) as typeof defaults;
    delete (approved.machineLearning.clip as Partial<typeof defaults.machineLearning.clip>).wildlife;
    mocks.config.getEnv.mockReturnValue({ ...mockEnvData({}), configFile: 'settings.json' });
    mocks.systemMetadata.readFile.mockResolvedValue(JSON.stringify({ trash: { days: defaults.trash.days } }));
    mocks.systemMetadata.getEffectiveConfigEpoch.mockResolvedValue({
      format: 1 as const,
      epoch: 1,
      sourceKind: 'file' as const,
      digest: createHash('sha256').update(canonicalJson(approved)).digest('hex'),
      trashEnabled: approved.trash.enabled,
    });

    await expect(readConfig(repos())).resolves.toEqual(approved);

    mocks.systemMetadata.readFile.mockResolvedValue(JSON.stringify({ trash: { days: defaults.trash.days + 1 } }));
    const restarted = getMocks().config;
    restarted.getEnv.mockReturnValue({ ...mockEnvData({}), configFile: 'settings.json' });
    await expect(readConfig({ ...repos(), configRepo: restarted as never })).rejects.toThrow(
      'effective_config_activation_required',
    );
  });

  it.each([false, true])('keeps a file approved before MCP, with Assistant present: %s', async (withAssistant) => {
    const approved = cloneDeep(defaults) as Partial<typeof defaults> & typeof defaults;
    delete approved.connectedApps.allowMcp;
    delete (approved.machineLearning.clip as Partial<typeof defaults.machineLearning.clip>).wildlife;
    // approved before MCP, so before FL-865's share-list setting too
    delete (approved.server as Partial<typeof defaults.server>).userVisibility;
    if (!withAssistant) {
      delete (approved.localFeatures as Partial<typeof defaults.localFeatures>).assistant;
    }
    const partial = { trash: { days: defaults.trash.days } };
    mocks.config.getEnv.mockReturnValue({ ...mockEnvData({}), configFile: 'settings.json' });
    mocks.systemMetadata.readFile.mockResolvedValue(JSON.stringify(partial));
    mocks.systemMetadata.getEffectiveConfigEpoch.mockResolvedValue({
      format: 1 as const,
      epoch: 1,
      sourceKind: 'file' as const,
      digest: createHash('sha256').update(canonicalJson(approved)).digest('hex'),
      trashEnabled: approved.trash.enabled,
    });

    const config = await readConfig(repos());
    expect(config).toEqual(approved);
    expect(assistantSettings(config)).toEqual(defaults.localFeatures.assistant);
    expect(mocks.systemMetadata.set).not.toHaveBeenCalled();

    mocks.systemMetadata.readFile.mockResolvedValue(JSON.stringify({ trash: { days: defaults.trash.days + 1 } }));
    const restarted = getMocks().config;
    restarted.getEnv.mockReturnValue({ ...mockEnvData({}), configFile: 'settings.json' });
    await expect(readConfig({ ...repos(), configRepo: restarted as never })).rejects.toThrow(
      'effective_config_activation_required',
    );
  });

  it.each([false, true])(
    'preserves restored file authority with an explicit canonical ML environment URL: %s',
    async (explicit) => {
      vi.stubEnv('FRAMELEAF_MACHINE_LEARNING_URL', explicit ? 'http://frameleaf-machine-learning:3003' : '');
      try {
        const legacy = cloneDeep(defaults);
        legacy.machineLearning.urls = [
          explicit ? 'http://frameleaf-machine-learning:3003' : 'http://immich-machine-learning:3003',
        ];
        legacy.oauth.roleClaim = 'immich_role';
        legacy.oauth.storageQuotaClaim = 'immich_quota';
        const binding = {
          format: 1 as const,
          recoveryId: '11111111-1111-4111-8111-111111111111',
          preparedPlanDigest: 'a'.repeat(64),
          replacementIdentity: 'b'.repeat(64),
        };
        const overlay = {
          ...binding,
          rawDigest: recoveryAuthorityDigest(legacy),
          rawAuthorityDigest: recoveryAuthorityDigest(recoveryMlConfigOf(legacy)),
          authority: { ...recoveryMlConfigOf(legacy), urls: ['http://replacement:3003'] },
        };
        const effective = applyRecoveryMlOverlay(legacy, overlay);
        metadata.set(SystemMetadataKey.FrameleafRecoveryMlAuthority, { ...binding, quarantine: {} });
        mocks.config.getEnv.mockReturnValue({ ...mockEnvData({}), configFile: 'restored-settings.json' });
        mocks.systemMetadata.readFile.mockResolvedValue('{}');
        mocks.systemMetadata.getEffectiveConfigEpoch.mockResolvedValue({
          format: 1,
          epoch: 2,
          sourceKind: 'file',
          digest: createHash('sha256').update(canonicalJson(effective)).digest('hex'),
          trashEnabled: effective.trash.enabled,
          recoveryMl: overlay,
          recoveryMlBinding: binding,
        });

        expect(await readConfig(repos())).toEqual(effective);
        expect(mocks.systemMetadata.set).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('round-trips a canonical save while keeping unrelated metadata and write-only credentials', async () => {
    const history = { entries: [{ id: 'history-is-separate' }] };
    metadata.set(SystemMetadataKey.SystemConfigHistory, history);
    const draft = cloneDeep(defaults);
    draft.smartAlbums.enabled = true;
    draft.frameleafCloud.signIn.buttonText = 'Sign in to the family library';
    draft.oauth.clientSecret = 'saved-oauth-secret';

    const saved = await withEffectiveConfigWrite(repos(), (bound) => updateConfig(bound, draft));

    const pinnedModels = {
      machineLearning: {
        clip: { modelName: defaults.machineLearning.clip.modelName },
        facialRecognition: { modelName: defaults.machineLearning.facialRecognition.modelName },
        ocr: { modelName: defaults.machineLearning.ocr.modelName },
        imageDescription: {
          modelName: defaults.machineLearning.imageDescription.modelName,
          ...(defaults.machineLearning.imageDescription.fallbackModelName
            ? { fallbackModelName: defaults.machineLearning.imageDescription.fallbackModelName }
            : {}),
        },
        nsfwDetection: { modelName: defaults.machineLearning.nsfwDetection.modelName },
        speech: { modelName: defaults.machineLearning.speech.modelName },
      },
    };
    expect(saved).toEqual(draft);
    expect(metadata.get(SystemMetadataKey.SystemConfig)).toEqual({
      ...pinnedModels,
      smartAlbums: { enabled: true },
      frameleafCloud: { signIn: { buttonText: 'Sign in to the family library' } },
      oauth: { clientSecret: 'saved-oauth-secret' },
    });
    expect(metadata.get(SystemMetadataKey.SystemConfigHistory)).toEqual(history);
    expect(mocks.systemMetadata.set).toHaveBeenCalledTimes(2);
    expect(metadata.get(SystemMetadataKey.EffectiveConfigEpoch)).toMatchObject({
      format: 1,
      sourceKind: 'database',
      trashEnabled: draft.trash.enabled,
    });
    expect(getConfigRevision(saved)).toBe(getConfigRevision(draft));
  });

  it('restores defaults and invalidates cached settings when the canonical save clears overrides', async () => {
    metadata.set(SystemMetadataKey.SystemConfig, { smartAlbums: { enabled: true } });
    expect((await getConfig(repos(), { withCache: true })).smartAlbums.enabled).toBe(true);

    await withEffectiveConfigWrite(repos(), (bound) => updateConfig(bound, cloneDeep(defaults)));

    expect(metadata.get(SystemMetadataKey.SystemConfig)).toEqual({
      machineLearning: {
        clip: { modelName: defaults.machineLearning.clip.modelName },
        facialRecognition: { modelName: defaults.machineLearning.facialRecognition.modelName },
        ocr: { modelName: defaults.machineLearning.ocr.modelName },
        imageDescription: {
          modelName: defaults.machineLearning.imageDescription.modelName,
          ...(defaults.machineLearning.imageDescription.fallbackModelName
            ? { fallbackModelName: defaults.machineLearning.imageDescription.fallbackModelName }
            : {}),
        },
        nsfwDetection: { modelName: defaults.machineLearning.nsfwDetection.modelName },
        speech: { modelName: defaults.machineLearning.speech.modelName },
      },
    });
    expect(await getConfig(repos(), { withCache: true })).toEqual(defaults);
  });

  it('pins ML model selections even when they match current defaults so later default updates do not override them', async () => {
    const draft = cloneDeep(defaults);
    await withEffectiveConfigWrite(repos(), (bound) => updateConfig(bound, draft));

    const stored = metadata.get(SystemMetadataKey.SystemConfig) as Record<string, any>;
    expect(stored.machineLearning.clip.modelName).toBe(defaults.machineLearning.clip.modelName);
    expect(stored.machineLearning.facialRecognition.modelName).toBe(
      defaults.machineLearning.facialRecognition.modelName,
    );
    expect(stored.machineLearning.ocr.modelName).toBe(defaults.machineLearning.ocr.modelName);
    expect(stored.machineLearning.imageDescription.modelName).toBe(defaults.machineLearning.imageDescription.modelName);
    expect(stored.machineLearning.nsfwDetection.modelName).toBe(defaults.machineLearning.nsfwDetection.modelName);
    expect(stored.machineLearning.speech.modelName).toBe(defaults.machineLearning.speech.modelName);
  });

  it('reloads a cached read once another process saved the settings, with no ConfigUpdate here', async () => {
    mocks.systemMetadata.getEffectiveConfigEpoch.mockImplementation(() =>
      Promise.resolve(cloneDeep(metadata.get(SystemMetadataKey.EffectiveConfigEpoch)) as never),
    );
    expect((await getConfig(repos(), { withCache: true })).trash.days).toBe(defaults.trash.days);
    // the CLI's save: the settings and their epoch change in that process; this one's cache is not cleared
    await updateConfig(repos(), {
      ...cloneDeep(defaults),
      trash: { ...defaults.trash, days: defaults.trash.days + 3 },
    });

    expect((await getConfig(repos(), { withCache: true })).trash.days).toBe(defaults.trash.days + 3);
  });

  it('fresh revision reads observe another writer while an ordinary cached read remains cached', async () => {
    const cached = await getConfig(repos(), { withCache: true });
    metadata.set(SystemMetadataKey.SystemConfig, { trash: { days: defaults.trash.days + 1 } });

    const current = await readConfig(repos());

    expect(current.trash.days).toBe(defaults.trash.days + 1);
    expect(getConfigRevision(current)).not.toBe(getConfigRevision(cached));
    expect((await getConfig(repos(), { withCache: true })).trash.days).toBe(defaults.trash.days);
  });
});

describe('switching between database settings and a config file (FL-1997)', () => {
  let mocks: ReturnType<typeof getMocks>;
  let metadata: Map<SystemMetadataKey, unknown>;
  let fileContents: string | Error;
  const FILE = '/private/frameleaf/settings.json';
  const UNUSABLE_FILES: Array<[string, () => string | Error]> = [
    ['invalid settings', () => JSON.stringify({ trash: { days: 'soon' } })],
    ['unparseable contents', () => '{ "trash": '],
    ['a missing file', () => Object.assign(new Error(`ENOENT: no such file, open '${FILE}'`), { code: 'ENOENT' })],
  ];

  /** A fresh process: its own config repository (no captured file snapshot), with or without the file. */
  const boot = (withFile: boolean) => {
    const configRepo = getMocks().config;
    configRepo.getEnv.mockReturnValue({ ...mockEnvData({}), ...(withFile ? { configFile: FILE } : {}) });
    return {
      configRepo: configRepo as never,
      metadataRepo: mocks.systemMetadata as never,
      logger: mocks.logger as never,
    };
  };
  const epoch = () => metadata.get(SystemMetadataKey.EffectiveConfigEpoch) as { epoch: number; sourceKind: string };
  const logged = (level: 'log' | 'warn' | 'error') =>
    mocks.logger[level].mock.calls.map(([message]) => String(message)).join('\n');

  beforeEach(() => {
    mocks = getMocks();
    metadata = new Map();
    fileContents = JSON.stringify({ trash: { days: 10 }, server: { loginPageMessage: 'From the file' } });
    clearConfigCache();
    mocks.systemMetadata.get.mockImplementation((key) => Promise.resolve(cloneDeep(metadata.get(key)) as never));
    mocks.systemMetadata.getEffectiveConfigEpoch.mockImplementation(() =>
      Promise.resolve(cloneDeep(metadata.get(SystemMetadataKey.EffectiveConfigEpoch)) as never),
    );
    mocks.systemMetadata.set.mockImplementation((key, value) => {
      metadata.set(key, cloneDeep(value));
      return Promise.resolve();
    });
    mocks.systemMetadata.readFile.mockImplementation(() =>
      fileContents instanceof Error ? Promise.reject(fileContents) : Promise.resolve(fileContents),
    );
    // an existing server: settings saved in the database, published as database epoch 1
    metadata.set(SystemMetadataKey.SystemConfig, { trash: { days: 45 } });
  });

  it('starts on a valid file over an existing database epoch and records a file epoch', async () => {
    await initializeEffectiveConfig(boot(false));
    expect(epoch()).toMatchObject({ epoch: 1, sourceKind: 'database' });

    const server = boot(true);
    await expect(initializeEffectiveConfig(server)).resolves.toBeUndefined();

    expect(epoch()).toMatchObject({ epoch: 2, sourceKind: 'file' });
    const config = await getConfig(server, { withCache: false });
    expect(config.trash.days).toBe(10);
    expect(config.server.loginPageMessage).toBe('From the file');
    expect(logged('log')).toMatch(/Settings now come from the config file .* epoch 1 -> 2/);
    expect(logged('error')).toBe('');
    // the web app stays read-only while the file is in use
    await expect(updateConfig(server, cloneDeep(defaults))).rejects.toThrow('effective_config_file_managed');
    await expect(
      withEffectiveConfigWrite(server, (bound) => readConfig(bound)).then((value) => value.trash.days),
    ).resolves.toBe(10);

    // a restart with the same file keeps the epoch
    await initializeEffectiveConfig(boot(true));
    expect(epoch()).toMatchObject({ epoch: 2, sourceKind: 'file' });
  });

  it('starts on the database with the last effective values once the variable is removed', async () => {
    await initializeEffectiveConfig(boot(false));
    await initializeEffectiveConfig(boot(true));
    expect(epoch()).toMatchObject({ epoch: 2, sourceKind: 'file' });

    const server = boot(false);
    await expect(initializeEffectiveConfig(server)).resolves.toBeUndefined();

    expect(epoch()).toMatchObject({ epoch: 3, sourceKind: 'database' });
    const config = await getConfig(server, { withCache: false });
    expect(config.trash.days).toBe(10);
    expect(config.server.loginPageMessage).toBe('From the file');
    expect(metadata.get(SystemMetadataKey.SystemConfig)).toMatchObject({
      trash: { days: 10 },
      server: { loginPageMessage: 'From the file' },
      machineLearning: {
        clip: { modelName: defaults.machineLearning.clip.modelName },
      },
    });
    expect(logged('log')).toMatch(/FRAMELEAF_CONFIG_FILE is no longer set: .* epoch 2 -> 3/);

    // editable again, and a later restart neither moves the epoch nor refuses it
    const saved = await withEffectiveConfigWrite(server, (bound) =>
      updateConfig(bound, { ...config, trash: { ...config.trash, days: 20 } }),
    );
    expect(saved.trash.days).toBe(20);
    await initializeEffectiveConfig(boot(false));
    expect(epoch()).toMatchObject({ sourceKind: 'database' });
    expect((await readConfig(boot(false))).trash.days).toBe(20);
  });

  it('starts on a valid file that was edited since its activation, as the next file epoch (FL-2087)', async () => {
    await initializeEffectiveConfig(boot(true));
    expect(epoch()).toMatchObject({ epoch: 1, sourceKind: 'file' });
    fileContents = JSON.stringify({ trash: { days: 11 } });

    // a reader outside bootstrap still never activates changed contents
    await expect(readConfig(boot(true))).rejects.toThrow('effective_config_activation_required');
    expect(epoch()).toMatchObject({ epoch: 1, sourceKind: 'file' });

    const server = boot(true);
    await expect(initializeEffectiveConfig(server)).resolves.toBeUndefined();
    expect(epoch()).toMatchObject({ epoch: 2, sourceKind: 'file' });
    expect((await getConfig(server, { withCache: false })).trash.days).toBe(11);
    expect(metadata.get(SystemMetadataKey.SystemConfig)).toMatchObject({
      trash: { days: 11 },
      machineLearning: {
        clip: { modelName: defaults.machineLearning.clip.modelName },
      },
    });
    expect(logged('log')).toMatch(/config file changed since it was last used.*epoch 1 -> 2/);
    expect(logged('error')).toBe('');

    // a restart without another edit keeps the epoch
    await initializeEffectiveConfig(boot(true));
    expect(epoch()).toMatchObject({ epoch: 2, sourceKind: 'file' });
  });

  it.each(UNUSABLE_FILES)(
    "starts on the active file's last settings when an edit leaves it with %s (FL-2087)",
    async (_, contents) => {
      const original = fileContents;
      await initializeEffectiveConfig(boot(true));
      fileContents = contents();

      for (let restart = 0; restart < 2; restart++) {
        const server = boot(true);
        await expect(initializeEffectiveConfig(server)).resolves.toBeUndefined();
        expect(epoch()).toMatchObject({ epoch: 2, sourceKind: 'database' });
        const config = await getConfig(server, { withCache: false });
        expect(config.trash.days).toBe(10);
        expect(config.server.loginPageMessage).toBe('From the file');
        await expect(updateConfig(server, cloneDeep(defaults))).rejects.toThrow('effective_config_file_managed');
      }
      expect(logged('error')).toMatch(/config file .* cannot be used: it is missing, unreadable or invalid/);
      expect(logged('error')).not.toContain(FILE);
      expect(logged('warn')).toBe('');

      // the next start uses the restored file again
      fileContents = original;
      const server = boot(true);
      await initializeEffectiveConfig(server);
      expect(epoch()).toMatchObject({ epoch: 3, sourceKind: 'file' });
      expect((await getConfig(server, { withCache: false })).trash.days).toBe(10);
    },
  );

  it('says so when the database copy is not what the unusable file last had (FL-2087)', async () => {
    await initializeEffectiveConfig(boot(true));
    // last used by a version that did not copy the file into the database
    metadata.set(SystemMetadataKey.SystemConfig, { trash: { days: 45 } });
    fileContents = '{ "trash": ';

    const server = boot(true);
    await initializeEffectiveConfig(server);
    expect((await readConfig(server)).trash.days).toBe(45);
    expect(logged('warn')).toMatch(/not exactly the ones the config file last had/);
  });

  describe('after a buddy backup recovery set the machine learning settings (FL-2087)', () => {
    const binding = {
      format: 1 as const,
      recoveryId: '00000000-0000-4000-8000-000000000001',
      preparedPlanDigest: 'a'.repeat(64),
      replacementIdentity: 'b'.repeat(64),
    };
    const REPLACEMENT = ['http://replacement:3003'];
    const file = (days: number, urls = ['http://recovered:3003']) =>
      JSON.stringify({ trash: { days }, machineLearning: { urls } });

    beforeEach(async () => {
      fileContents = file(10);
      const server = boot(true);
      await initializeEffectiveConfig(server);
      const raw = await readConfig(server);
      metadata.set(SystemMetadataKey.FrameleafRecoveryMlAuthority, { ...binding, quarantine: {} });
      await withEffectiveConfigWrite(server, (bound) =>
        recoverEffectiveConfig(bound, {
          binding,
          config: { ...recoveryMlConfigOf(raw), urls: REPLACEMENT },
          epoch: 1,
        }),
      );
      expect(epoch()).toMatchObject({ epoch: 2, sourceKind: 'file', recoveryMl: { authority: { urls: REPLACEMENT } } });
    });

    it('keeps the recovery settings over an edit to anything else', async () => {
      fileContents = file(11);
      const server = boot(true);
      await initializeEffectiveConfig(server);

      expect(epoch()).toMatchObject({ epoch: 3, sourceKind: 'file', recoveryMlBinding: binding });
      const config = await readConfig(server);
      expect(config.trash.days).toBe(11);
      expect(config.machineLearning.urls).toEqual(REPLACEMENT);
    });

    it.each([
      ['changes the machine learning settings', () => file(11, ['http://other:3003'])],
      ['cannot be read', () => '{ "trash": '],
    ])('starts on the last settings, with the recovery settings, when the edited file %s', async (_, contents) => {
      fileContents = contents();
      const server = boot(true);
      await expect(initializeEffectiveConfig(server)).resolves.toBeUndefined();

      expect(epoch()).toMatchObject({ epoch: 3, sourceKind: 'database', recoveryMlBinding: binding });
      const config = await readConfig(server);
      expect(config.trash.days).toBe(10);
      expect(config.machineLearning.urls).toEqual(REPLACEMENT);
      expect(logged('error')).toMatch(/cannot be used/);

      // the file it was recovered with is accepted again, still under the recovery settings
      fileContents = file(10);
      const restored = boot(true);
      await initializeEffectiveConfig(restored);
      expect(epoch()).toMatchObject({ epoch: 4, sourceKind: 'file', recoveryMlBinding: binding });
      expect((await readConfig(restored)).machineLearning.urls).toEqual(REPLACEMENT);
    });

    it('refuses to start only when the database copy would drop the recovery settings too', async () => {
      metadata.set(SystemMetadataKey.SystemConfig, { machineLearning: { urls: ['http://stale:3003'] } });
      fileContents = '{ "trash": ';

      await expect(initializeEffectiveConfig(boot(true))).rejects.toThrow('effective_config_activation_required');
      expect(epoch()).toMatchObject({ epoch: 2, sourceKind: 'file', recoveryMl: { authority: { urls: REPLACEMENT } } });
      expect(logged('error')).toMatch(/Put back the config file the server last used/);
    });
  });

  it.each(UNUSABLE_FILES)(
    'starts on the database settings, without crash-looping, when the file has %s',
    async (_, contents) => {
      await initializeEffectiveConfig(boot(false));
      fileContents = contents();

      for (let restart = 0; restart < 2; restart++) {
        const server = boot(true);
        await expect(initializeEffectiveConfig(server)).resolves.toBeUndefined();
        expect(epoch()).toMatchObject({ epoch: 1, sourceKind: 'database' });
        expect((await getConfig(server, { withCache: false })).trash.days).toBe(45);
        await expect(updateConfig(server, cloneDeep(defaults))).rejects.toThrow('effective_config_file_managed');
      }
      expect(logged('error')).toMatch(/cannot switch to the config file: .*database stay in effect/);
      expect(logged('error')).not.toContain(FILE);
      expect(metadata.get(SystemMetadataKey.SystemConfig)).toEqual({ trash: { days: 45 } });

      // once the file is fixed, the next start switches
      fileContents = JSON.stringify({ trash: { days: 10 } });
      await initializeEffectiveConfig(boot(true));
      expect(epoch()).toMatchObject({ epoch: 2, sourceKind: 'file' });
    },
  );
});
