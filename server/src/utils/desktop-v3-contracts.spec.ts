import { createHash } from 'node:crypto';
import {
  descriptionEntries,
  desktopDescriptionModel,
  desktopDescriptionRuntimeOptions,
} from 'src/utils/desktop-description.js';
import { desktopFaceRuntimeOptions, faceEntries } from 'src/utils/desktop-face.js';
import { desktopMlDisclosureSchema } from 'src/utils/desktop-ml-disclosure.js';
import { DESKTOP_OCR_SUPPORTED_MODELS, desktopOcrRuntimeOptions, ocrEntries } from 'src/utils/desktop-ocr.js';
import { assertDesktopBinaryResult, assertDesktopResult } from 'src/utils/desktop-result.js';

const sha256Hex = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

describe('Desktop GPU v3 utility contracts', () => {
  it('decouples OCR maxResolution=1280 small-print and language variants into runtimeOptions', () => {
    for (const model of [
      'PP-OCRv6_tiny',
      'PP-OCRv6_small',
      'PP-OCRv6_medium',
      'KOREAN__PP-OCRv5_mobile',
      'TH__PP-OCRv5_mobile',
    ]) {
      expect(DESKTOP_OCR_SUPPORTED_MODELS.has(model), model).toBe(true);
    }

    const opts = desktopOcrRuntimeOptions({
      modelName: 'KOREAN__PP-OCRv5_mobile',
      minDetectionScore: 0.45,
      minRecognitionScore: 0.8,
      maxResolution: 1280,
    });
    expect(opts).toEqual({
      detection: { minScore: 0.45, maxResolution: 1280 },
      recognition: { minScore: 0.8 },
      languageVariant: 'KOREAN',
    });
    expect(
      ocrEntries({ modelName: 'PP-OCRv6_small', minDetectionScore: 0.5, minRecognitionScore: 0.8, maxResolution: 1280 })
        .ocr.detection.options.maxResolution,
    ).toBe(1280);
  });

  it('decouples Face minScore presets and computeEyeScore into runtimeOptions', () => {
    expect(desktopFaceRuntimeOptions({ minScore: 0.7, computeEyeScore: true })).toEqual({
      detection: { minScore: 0.7 },
      recognition: { eyeScores: true },
    });
    expect(
      faceEntries({ modelName: 'antelopev2', minScore: 0.55 })['facial-recognition'].detection.options.minScore,
    ).toBe(0.55);
  });

  it('sanitizes structured Description runtimeOptions with names, look/never, tags, and promptKind', () => {
    expect(desktopDescriptionModel('Qwen/Qwen3.5-35B-A3B')).toBe('Qwen3.5-35B-A3B');
    expect(desktopDescriptionModel('Qwen/Qwen2.5-VL-3B-Instruct')).toBe('Qwen2.5-VL-3B-Instruct');
    expect(descriptionEntries('Qwen3.5-4B')['image-description-tagging'].visual.options).toEqual({});

    const sanitized = desktopDescriptionRuntimeOptions({
      length: 'medium',
      maxTokens: 512,
      names: ['Ada'],
      look: ['receipts', 'signs'],
      never: ['diagnoses'],
      tags: true,
      maxTags: 6,
      promptKind: 'video-moment',
      keyframes: 6,
    });
    expect(sanitized).toEqual({
      length: 'medium',
      maxTokens: 512,
      names: ['Ada'],
      look: ['receipts', 'signs'],
      never: ['diagnoses'],
      tags: true,
      maxTags: 6,
      promptKind: 'video-moment',
      keyframes: 6,
    });
  });

  it('validates v3 binary-base64 <= 8 MiB and artifact-upload results with SHA-256 checks', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const digest = sha256Hex(png);
    const payload = {
      kind: 'binary-base64',
      mimeType: 'image/png',
      base64: png.toString('base64'),
      sha256: digest,
      bytes: png.length,
    };

    expect(() =>
      assertDesktopResult({ modelKey: `inpaint:${'a'.repeat(64)}` }, payload, {
        resultKind: 'binary-base64',
        resultSha256: digest,
        resultBytes: png.length,
      }),
    ).not.toThrow();

    expect(() =>
      assertDesktopResult({ modelKey: `inpaint:${'a'.repeat(64)}` }, payload, {
        resultKind: 'binary-base64',
        resultSha256: '0'.repeat(64),
        resultBytes: png.length,
      }),
    ).toThrow('desktop_result_invalid');

    const over8MiB = Buffer.alloc(8 * 1024 * 1024 + 1, 1);
    expect(() =>
      assertDesktopResult(
        { modelKey: `inpaint:${'a'.repeat(64)}` },
        { base64: over8MiB.toString('base64'), sha256: sha256Hex(over8MiB), bytes: over8MiB.length },
        { resultKind: 'binary-base64' },
      ),
    ).toThrow('desktop_result_invalid');
    expect(() =>
      assertDesktopBinaryResult(
        { base64: over8MiB.toString('base64'), sha256: sha256Hex(over8MiB), bytes: over8MiB.length },
        'binary-base64',
      ),
    ).toThrow();

    const artifactId = '11111111-1111-4111-8111-111111111111';
    expect(() =>
      assertDesktopResult(
        { modelKey: `voice-cleanup:${'b'.repeat(64)}` },
        { kind: 'artifact-upload', artifactId, sha256: digest, bytes: 10 * 1024 * 1024 },
        { resultKind: 'artifact-upload', resultSha256: digest, resultBytes: 10 * 1024 * 1024 },
      ),
    ).not.toThrow();
  });

  it('keeps media-grant server path strictly inside server-only disclosure v6', () => {
    const disclosure = desktopMlDisclosureSchema.parse({
      version: 6,
      policyRevision: '22222222-2222-4222-8222-222222222222',
      destinationId: '11111111-1111-4111-8111-111111111111',
      kind: 'lan',
      endpointSha256: 'a'.repeat(64),
      modelName: 'parakeet-tdt-0.6b-v3',
      workload: 'speech-transcribe',
      modelKey: `speech-transcribe:${'b'.repeat(64)}`,
      inputGrant: {
        kind: 'media-grant',
        fileSha256: 'c'.repeat(64),
        bytes: 42_000_000,
        mimeType: 'audio/wav',
        path: '/library/private/secret.mov',
        expiresAt: '2026-12-16T21:00:00.000Z',
      },
    });
    expect(disclosure.version).toBe(6);
    if (disclosure.version === 6) {
      expect(disclosure.inputGrant?.path).toBe('/library/private/secret.mov');
    }
  });
});
