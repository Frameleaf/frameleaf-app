import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { TrimmedContentCredentialManifest } from 'src/utils/content-credentials.js';
import {
  CONTENT_CREDENTIALS_MAX_MANIFEST_BYTES,
  CONTENT_CREDENTIALS_READ_VERSION,
  contentCredentialsMimeType,
  deriveValidationState,
  parseManifestStore,
  readContentCredentials,
  readContentCredentialsOutcome,
  trimManifestToLimit,
} from 'src/utils/content-credentials.js';

const FIXTURES_DIR = resolve(import.meta.dirname, '../../test/fixtures/c2pa');
const fixture = (name: string) => join(FIXTURES_DIR, name);

describe('content-credentials', () => {
  describe('contentCredentialsMimeType', () => {
    it.each([
      ['/photos/a.jpg', 'image/jpeg'],
      ['/photos/a.JPEG', 'image/jpeg'],
      ['/photos/a.heic', 'image/heic'],
      ['/photos/a.heif', 'image/heif'],
      ['/photos/a.png', 'image/png'],
      ['/photos/a.webp', 'image/webp'],
      ['/photos/a.avif', 'image/avif'],
      ['/videos/a.mp4', 'video/mp4'],
      ['/videos/a.mov', 'video/quicktime'],
    ])('recognizes supported container %s as %s', (path, expected) => {
      expect(contentCredentialsMimeType(path)).toBe(expected);
    });

    it.each(['/photos/a.cr2', '/photos/a.dng', '/photos/a.txt', '/photos/a.gif', '/photos/no-extension'])(
      'returns null for unsupported file %s',
      (path) => {
        expect(contentCredentialsMimeType(path)).toBeNull();
      },
    );
  });

  describe('readContentCredentials', () => {
    it('reads valid camera credentials', async () => {
      const result = await readContentCredentials(fixture('valid-camera.jpg'));

      expect(result).not.toBeNull();
      expect(result?.validationOk).toBe(true);
      expect(result?.validationErrors).toEqual([]);
      expect(result?.activeManifest.validationState).toBe('valid');
      expect(result?.signer).toBe('Test Camera Corp');
      expect(result?.claimGenerator).toBe('Test Camera 1.0');
      expect(result?.isAiGenerated).toBe(false);
      expect(result?.isAiEdited).toBe(false);
      expect(result?.readVersion).toBe(CONTENT_CREDENTIALS_READ_VERSION);
      expect(Buffer.byteLength(JSON.stringify(result?.activeManifest), 'utf8')).toBeLessThanOrEqual(
        CONTENT_CREDENTIALS_MAX_MANIFEST_BYTES,
      );
    });

    it('detects AI-generated credentials', async () => {
      const result = await readContentCredentials(fixture('ai-generated.jpg'));

      expect(result).not.toBeNull();
      expect(result?.validationOk).toBe(true);
      expect(result?.isAiGenerated).toBe(true);
      expect(result?.isAiEdited).toBe(false);
      expect(result?.signer).toBe('Example AI Service');
      expect(result?.claimGenerator).toBe('Example AI Generator 2.0');
    });

    it('detects AI-edited credentials and resolves ingredient provenance tree', async () => {
      const result = await readContentCredentials(fixture('ai-edited-with-ingredient.jpg'));

      expect(result).not.toBeNull();
      expect(result?.validationOk).toBe(true);
      expect(result?.isAiGenerated).toBe(false);
      expect(result?.isAiEdited).toBe(true);
      expect(result?.signer).toBe('Example Photo Studio');
      expect(result?.claimGenerator).toBe('Example Enhance 3.1');
      expect(result?.activeManifest.aiDescription).toBe('Made larger and sharper with AI');
      expect(result?.activeManifest.ingredients.length).toBeGreaterThanOrEqual(1);

      const parent = result?.activeManifest.ingredients.find((item) => item.claimGenerator === 'Test Camera 1.0');
      expect(parent).toMatchObject({
        signer: 'Test Camera Corp',
        claimGenerator: 'Test Camera 1.0',
        isAiGenerated: false,
        isAiEdited: false,
      });
      expect(result?.activeManifest.history.length).toBeGreaterThanOrEqual(2);
    });

    it('marks tampered files as invalid with hash mismatch errors', async () => {
      const result = await readContentCredentials(fixture('tampered.jpg'));

      expect(result).not.toBeNull();
      expect(result?.validationOk).toBe(false);
      expect(result?.activeManifest.validationState).toBe('tampered');
      expect(result?.validationErrors.some((code) => code.includes('Hash.mismatch'))).toBe(true);
    });

    it('distinguishes trusted and unknown signers when trust anchors are supplied', async () => {
      const trustAnchorsPem = readFileSync(fixture('test-ca.pem'), 'utf8');

      const trusted = await readContentCredentials(fixture('valid-camera.jpg'), { trustAnchorsPem });
      expect(trusted?.validationOk).toBe(true);
      expect(trusted?.activeManifest.validationState).toBe('valid');

      const unknown = await readContentCredentials(fixture('unknown-signer.jpg'), { trustAnchorsPem });
      expect(unknown?.validationOk).toBe(false);
      expect(unknown?.activeManifest.validationState).toBe('unknown');
      expect(unknown?.validationErrors).toContain('signingCredential.untrusted');
    });

    it('returns null quickly (< 10 ms warm overhead) for files without credentials', async () => {
      // Warm up native module initialization once before measuring steady-state overhead.
      expect(await readContentCredentials(fixture('no-credentials.jpg'))).toBeNull();

      const iterations = 10;
      const start = performance.now();
      for (let i = 0; i < iterations; i++) {
        expect(await readContentCredentials(fixture('no-credentials.jpg'))).toBeNull();
      }
      const averageMs = (performance.now() - start) / iterations;
      expect(averageMs).toBeLessThan(10);
    });

    it('never throws for missing files or unsupported extensions and distinguishes failure from none', async () => {
      await expect(readContentCredentials(fixture('does-not-exist.jpg'))).resolves.toBeNull();
      await expect(readContentCredentials(fixture('test-ca.pem'))).resolves.toBeNull();
      await expect(readContentCredentialsOutcome(fixture('does-not-exist.jpg'))).resolves.toEqual({
        status: 'failed',
        reason: 'error',
      });
      await expect(readContentCredentialsOutcome(fixture('no-credentials.jpg'))).resolves.toEqual({
        status: 'none',
      });
    });
  });

  describe('deriveValidationState', () => {
    it('classifies valid, unknown, cert-status, and tampered states', () => {
      expect(deriveValidationState(true, [])).toBe('valid');
      expect(deriveValidationState(false, ['signingCredential.untrusted'], 'Valid')).toBe('unknown');
      expect(deriveValidationState(false, ['signingCredential.ocsp.revoked'], 'Invalid')).toBe('unknown');
      expect(deriveValidationState(false, ['assertion.dataHash.mismatch'], 'Invalid')).toBe('tampered');
      expect(deriveValidationState(false, ['signingCredential.untrusted', 'claimSignature.mismatch'])).toBe('tampered');
    });
  });

  describe('parseManifestStore edge cases', () => {
    it('bounds total ingredient traversal on diamond DAG manifests', () => {
      // 8 layers where each manifest points to the next layer 10 times (10^7 paths without a total budget).
      const manifests: Record<string, any> = {};
      for (let level = 0; level < 8; level++) {
        manifests[`urn:c2pa:layer-${level}`] = {
          title: `layer-${level}.jpg`,
          claim_generator: `Tool ${level}`,
          ingredients:
            level < 7
              ? Array.from({ length: 10 }, (_, idx) => ({
                  title: `ref-${level}-${idx}.jpg`,
                  active_manifest: `urn:c2pa:layer-${level + 1}`,
                }))
              : [],
        };
      }

      const start = performance.now();
      const parsed = parseManifestStore({
        active_manifest: 'urn:c2pa:layer-0',
        manifests,
        validation_state: 'Valid',
      });
      const elapsedMs = performance.now() - start;

      expect(parsed).not.toBeNull();
      expect(parsed?.activeManifest.ingredientsTruncated).toBe(true);
      expect(elapsedMs).toBeLessThan(100);
    });

    it('classifies AI edits beyond action index 32, preserves both AI flags, and uses local AI flags for steps', () => {
      const fillerActions = Array.from({ length: 35 }, (_, idx) => ({
        action: `c2pa.cropped.${idx}`,
      }));
      const parsed = parseManifestStore({
        active_manifest: 'urn:c2pa:top',
        validation_state: 'Valid',
        manifests: {
          'urn:c2pa:parent': {
            title: 'parent.jpg',
            claim_generator: 'Gen Studio',
            assertions: [
              {
                label: 'c2pa.actions.v2',
                data: {
                  actions: [
                    {
                      action: 'c2pa.created',
                      digitalSourceType: 'https://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia',
                    },
                    ...fillerActions,
                    {
                      action: 'c2pa.edited',
                      digitalSourceType:
                        'https://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia',
                    },
                  ],
                },
              },
            ],
          },
          'urn:c2pa:top': {
            title: 'cropped.jpg',
            claim_generator: 'Plain Cropper',
            assertions: [
              {
                label: 'c2pa.actions.v2',
                data: {
                  actions: [{ action: 'c2pa.cropped' }],
                },
              },
            ],
            ingredients: [
              {
                title: 'parent.jpg',
                relationship: 'parentOf',
                active_manifest: 'urn:c2pa:parent',
              },
            ],
          },
        },
      });

      expect(parsed?.isAiGenerated).toBe(true);
      expect(parsed?.isAiEdited).toBe(true);
      // The top ordinary crop step keeps kind='edit' instead of mislabeling the cropper as AI.
      expect(parsed?.activeManifest.history.at(-1)?.kind).toBe('edit');
      expect(parsed?.activeManifest.history[0]?.kind).toBe('ai');
    });
  });

  describe('trimManifestToLimit', () => {
    it('trims oversized manifests to <= 64 KB', () => {
      const hugeActionDescription = 'x'.repeat(2000);
      const bigManifest: TrimmedContentCredentialManifest = {
        label: 'urn:c2pa:huge',
        title: 'huge.jpg',
        format: 'image/jpeg',
        claimGenerator: 'Example Tool',
        signer: 'Example Org',
        signedAt: '2026-10-01T12:00:00.000Z',
        validationState: 'valid',
        validationErrors: [],
        aiDescription: 'Edited with AI',
        actions: Array.from({ length: 30 }, (_, index) => ({
          action: `c2pa.edited.${index}`,
          digitalSourceType: 'https://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia',
          softwareAgent: 'Example Tool 1.0',
          when: '2026-10-01T12:00:00.000Z',
          description: hugeActionDescription,
        })),
        ingredients: Array.from({ length: 25 }, (_, index) => ({
          title: `source-${index}.jpg`,
          format: 'image/jpeg',
          relationship: 'componentOf',
          signer: 'Example Camera Corp',
          signedAt: '2026-09-01T12:00:00.000Z',
          claimGenerator: 'Example Camera',
          isAiGenerated: false,
          isAiEdited: false,
          actions: Array.from({ length: 10 }, () => ({
            action: 'c2pa.created',
            digitalSourceType: 'https://cv.iptc.org/newscodes/digitalsourcetype/digitalCapture',
            softwareAgent: 'Example Camera',
            when: '2026-09-01T12:00:00.000Z',
            description: hugeActionDescription,
          })),
          ingredients: [],
        })),
        history: Array.from({ length: 30 }, (_, index) => ({
          kind: 'edit' as const,
          label: `Step ${index}: ${'y'.repeat(1000)}`,
          when: '2026-10-01T12:00:00.000Z',
          detail: 'Example Tool',
        })),
      };

      expect(Buffer.byteLength(JSON.stringify(bigManifest), 'utf8')).toBeGreaterThan(
        CONTENT_CREDENTIALS_MAX_MANIFEST_BYTES,
      );

      const trimmed = trimManifestToLimit(bigManifest);
      expect(Buffer.byteLength(JSON.stringify(trimmed), 'utf8')).toBeLessThanOrEqual(
        CONTENT_CREDENTIALS_MAX_MANIFEST_BYTES,
      );
      expect(trimmed.signer).toBe('Example Org');
      expect(trimmed.claimGenerator).toBe('Example Tool');
    });
  });
});
