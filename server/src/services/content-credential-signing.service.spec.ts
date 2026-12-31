import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ContentCredentialRepository } from 'src/repositories/content-credential.repository.js';
import type { CryptoRepository } from 'src/repositories/crypto.repository.js';
import type { LoggingRepository } from 'src/repositories/logging.repository.js';
import type { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { StorageCore } from 'src/cores/storage.core.js';
import { SystemMetadataKey } from 'src/enum.js';
import { ContentCredentialSigningService } from 'src/services/content-credential-signing.service.js';
import { CONTENT_CREDENTIAL_SIGNING_FAILED_CODE } from 'src/utils/content-credential-signing.js';

const FIXTURES_DIR = resolve(import.meta.dirname, '../../test/fixtures/c2pa');
const fixture = (name: string) => join(FIXTURES_DIR, name);

describe('ContentCredentialSigningService', () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'frameleaf-c2pa-svc-'));
    StorageCore.setMediaLocation(workDir);
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  const makeService = () => {
    const store = new Map<string, unknown>();
    const logger = {
      setContext: vi.fn(),
      log: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    } as unknown as LoggingRepository;
    const cryptoRepository = {
      serverKeyedHash: vi.fn().mockResolvedValue('fixed-server-keyed-hash'),
    } as unknown as CryptoRepository;
    const systemMetadataRepository = {
      get: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
      set: vi.fn((key: string, value: unknown, overwrite = true) => {
        if (overwrite || !store.has(key)) {
          store.set(key, value);
        }
        return Promise.resolve();
      }),
    } as unknown as SystemMetadataRepository;
    const contentCredentialRepository = {
      upsert: vi.fn().mockResolvedValue(true),
    } as unknown as ContentCredentialRepository;

    const service = new ContentCredentialSigningService(
      logger,
      cryptoRepository,
      systemMetadataRepository,
      contentCredentialRepository,
    );

    return { service, store, logger, cryptoRepository, systemMetadataRepository, contentCredentialRepository };
  };

  it('generates and seals a signing key on first use and reuses it on subsequent calls', async () => {
    const { service, store, systemMetadataRepository } = makeService();

    const first = await service.getSigningIdentity();
    const second = await service.getSigningIdentity();

    expect(first).toEqual(second);
    expect(store.has(SystemMetadataKey.ContentCredentialSigningKey)).toBe(true);
    expect(systemMetadataRepository.set).toHaveBeenCalledTimes(1);
  });

  it('signs a generative-fill output with parent ingredient and records credentials on the asset', async () => {
    const { service, contentCredentialRepository } = makeService();
    const target = join(workDir, 'filled.jpg');
    await copyFile(fixture('no-credentials.jpg'), target);

    const result = await service.signFile({
      filePath: target,
      action: 'c2pa.edited',
      digitalSourceType: 'compositeWithTrainedAlgorithmicMedia',
      description: 'Generative fill',
      title: 'filled.jpg',
      ingredients: [{ filePath: fixture('valid-camera.jpg'), title: 'valid-camera.jpg', relationship: 'parentOf' }],
    });

    expect(result.status).toBe('signed');
    await service.recordSignedResult('00000000-0000-0000-0000-000000000099', result, {
      title: 'filled.jpg',
      description: 'Generative fill',
      isAiEdited: true,
    });

    expect(contentCredentialRepository.upsert).toHaveBeenCalledTimes(1);
    const [assetId, creds] = vi.mocked(contentCredentialRepository.upsert).mock.calls[0];
    expect(assetId).toBe('00000000-0000-0000-0000-000000000099');
    expect(creds.isAiEdited).toBe(true);
    expect(creds.validationErrors).toEqual([]);
    expect(creds.validationOk).toBe(true);
    expect(creds.activeManifest.ingredients[0]?.claimGenerator).toBe('Test Camera 1.0');
  });

  it('preserves the rendered file and records unsigned failure state when signing fails', async () => {
    const { service, cryptoRepository, contentCredentialRepository } = makeService();
    vi.mocked(cryptoRepository.serverKeyedHash).mockRejectedValueOnce(new Error('secret store locked'));

    const target = join(workDir, 'render.jpg');
    await copyFile(fixture('no-credentials.jpg'), target);
    const before = await readFile(target);

    const result = await service.signFile({
      filePath: target,
      digitalSourceType: 'compositeWithTrainedAlgorithmicMedia',
      description: 'Studio export with AI music',
    });

    expect(result.status).toBe('failed');
    expect(await readFile(target)).toEqual(before);

    await service.recordSignedResult('00000000-0000-0000-0000-000000000100', result, {
      title: 'render.jpg',
      description: 'Studio export with AI music',
      isAiEdited: true,
    });

    expect(contentCredentialRepository.upsert).toHaveBeenCalledTimes(1);
    const [, creds] = vi.mocked(contentCredentialRepository.upsert).mock.calls[0];
    expect(creds.validationOk).toBe(false);
    expect(creds.validationErrors).toEqual([CONTENT_CREDENTIAL_SIGNING_FAILED_CODE]);
    expect(creds.activeManifest.validationState).toBe('unsigned');
  });
});
