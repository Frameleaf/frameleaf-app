import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CONTENT_CREDENTIAL_SIGNING_FAILED_CODE,
  buildUnsignedSigningFailureCredentials,
  generateContentCredentialSigningIdentity,
  openContentCredentialSigningKey,
  sealContentCredentialSigningKey,
  signFileWithContentCredentials,
} from 'src/utils/content-credential-signing.js';
import { readContentCredentials } from 'src/utils/content-credentials.js';

const FIXTURES_DIR = resolve(import.meta.dirname, '../../test/fixtures/c2pa');
const fixture = (name: string) => join(FIXTURES_DIR, name);

describe('content-credential-signing', () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'frameleaf-c2pa-sign-'));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it('generates a self-signed ES256 identity and round-trips through secret sealing', () => {
    const identity = generateContentCredentialSigningIdentity();

    expect(identity.privateKeyPem).toContain('BEGIN PRIVATE KEY');
    expect(identity.certificatePem).toContain('BEGIN CERTIFICATE');
    expect(identity.fingerprint).toMatch(/^[a-f0-9]{64}$/);

    const sealed = sealContentCredentialSigningKey('test-server-keyed-hash', identity);
    const opened = openContentCredentialSigningKey('test-server-keyed-hash', sealed);

    expect(opened).toEqual({
      privateKeyPem: identity.privateKeyPem,
      certificatePem: identity.certificatePem,
    });
    expect(openContentCredentialSigningKey('wrong-key', sealed)).toBeNull();
  });

  it('signs a JPEG AI edit and validates with c2pa-node Reader', async () => {
    const identity = generateContentCredentialSigningIdentity();
    const target = join(workDir, 'edited.jpg');
    await copyFile(fixture('no-credentials.jpg'), target);

    const result = await signFileWithContentCredentials(identity, {
      filePath: target,
      action: 'c2pa.edited',
      digitalSourceType: 'compositeWithTrainedAlgorithmicMedia',
      description: 'Generative fill',
      softwareAgent: 'Frameleaf',
      title: 'edited.jpg',
    });

    expect(result.status === 'failed' ? result.error : result.status).toBe('signed');
    if (result.status !== 'signed') return;

    expect(result.credentials.isAiEdited).toBe(true);
    expect(result.credentials.isAiGenerated).toBe(false);
    expect(result.credentials.validationErrors).toEqual([]);
    expect(result.credentials.validationOk).toBe(true);
    expect(result.credentials.claimGenerator).toBe('Frameleaf');
    expect(result.credentials.activeManifest.aiDescription).toBe('Generative fill');

    // Read back independently from disk with trust anchor = our generated self-signed cert.
    const verified = await readContentCredentials(target, { trustAnchorsPem: identity.certificatePem });
    expect(verified).not.toBeNull();
    expect(verified?.validationOk).toBe(true);
    expect(verified?.isAiEdited).toBe(true);
  });

  it('embeds the source photo as a parent ingredient when the source had credentials', async () => {
    const identity = generateContentCredentialSigningIdentity();
    const target = join(workDir, 'filled-from-camera.jpg');
    await copyFile(fixture('no-credentials.jpg'), target);

    const result = await signFileWithContentCredentials(identity, {
      filePath: target,
      action: 'c2pa.edited',
      digitalSourceType: 'compositeWithTrainedAlgorithmicMedia',
      description: 'Generative fill',
      softwareAgent: 'Frameleaf',
      title: 'filled-from-camera.jpg',
      ingredients: [
        {
          filePath: fixture('valid-camera.jpg'),
          title: 'valid-camera.jpg',
          relationship: 'parentOf',
        },
      ],
    });

    expect(result.status === 'failed' ? result.error : result.status).toBe('signed');
    if (result.status !== 'signed') return;

    expect(result.credentials.activeManifest.ingredients.length).toBeGreaterThanOrEqual(1);
    const parent = result.credentials.activeManifest.ingredients[0];
    expect(parent.title).toBe('valid-camera.jpg');
    expect(parent.relationship).toBe('parentOf');
    expect(parent.claimGenerator).toBe('Test Camera 1.0');
    expect(parent.signer).toBe('Test Camera Corp');
  });

  it('returns unsupported for non-C2PA containers without modifying the file', async () => {
    const identity = generateContentCredentialSigningIdentity();
    const target = join(workDir, 'audio.wav');
    await copyFile(fixture('no-credentials.jpg'), target);
    const before = await readFile(target);

    const result = await signFileWithContentCredentials(identity, {
      filePath: target,
      digitalSourceType: 'compositeWithTrainedAlgorithmicMedia',
      description: 'AI audio',
    });

    expect(result).toEqual({ status: 'unsupported' });
    expect(await readFile(target)).toEqual(before);
  });

  it('preserves the original file untouched when signing fails', async () => {
    const target = join(workDir, 'render.jpg');
    await copyFile(fixture('no-credentials.jpg'), target);
    const before = await readFile(target);

    const result = await signFileWithContentCredentials(
      { privateKeyPem: 'not-a-valid-key', certificatePem: 'not-a-valid-cert' },
      {
        filePath: target,
        digitalSourceType: 'compositeWithTrainedAlgorithmicMedia',
        description: 'Generative fill',
      },
    );

    expect(result.status).toBe('failed');
    expect(await readFile(target)).toEqual(before);
  });

  it('builds an unsigned signing-failure credential record for the detail panel', () => {
    const record = buildUnsignedSigningFailureCredentials({
      title: 'photo.jpg',
      format: 'image/jpeg',
      description: 'Generative fill',
      isAiEdited: true,
    });

    expect(record.validationOk).toBe(false);
    expect(record.validationErrors).toEqual([CONTENT_CREDENTIAL_SIGNING_FAILED_CODE]);
    expect(record.activeManifest.validationState).toBe('unsigned');
    expect(record.activeManifest.aiDescription).toBe('Generative fill');
    expect(record.isAiEdited).toBe(true);
    expect(record.signer).toBeNull();
  });
});
