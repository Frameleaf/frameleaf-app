import { ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueueExecution } from 'src/queue/types.js';
import type { DesktopClipIndexRepository } from 'src/repositories/desktop-clip-index.repository.js';
import type { MlDestinationRepository, MlDestinationRow } from 'src/repositories/ml-destination.repository.js';
import { defaults } from 'src/config.js';
import { AssetRestorationMode } from 'src/dtos/asset-restoration.dto.js';
import {
  RESTORATION_PROTOCOL,
  RESTORATION_RESULT_HEADER,
  RestorationDynamicRange,
  RestorationWorkerErrorCode,
} from 'src/dtos/restoration-inference.dto.js';
import { MachineLearningHardwareAcceleration, MlDestinationKind, MlWorkload, PhoneModelFileName } from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import {
  CloudJobsUnavailableError,
  CustomClipModelRefusedError,
  CutoutUnavailableError,
  CutoutWorkerError,
  FRAMELEAF_CLOUD_ENDPOINT,
  MachineLearningBindingRefusedError,
  MachineLearningRepository,
  MlSelection,
  MlUsage,
  ModelTask,
  ModelType,
  RestorationWorkerError,
  parseMlContainerReport,
} from 'src/repositories/machine-learning.repository.js';
import { localPinnedProfile } from 'src/utils/cloud-model-identity.js';
import { parseDesktopModelCatalogue } from 'src/utils/desktop-model-catalogue.js';
import * as cloudDisclosure from 'src/utils/frameleaf-cloud.js';
import * as lockedRead from 'src/utils/locked-read.js';
import {
  RestorationInferenceInput,
  RestorationInferenceOptions,
  RestorationSelection,
  selectRestorationDestination,
} from 'src/utils/restoration.js';
import { mlDestinationStub, mlProbeStub } from 'test/fixtures/ml-destination.stub.js';

const qwenModelName = 'Qwen/Qwen2.5-VL-3B-Instruct';
const florenceModelName = 'microsoft/Florence-2-base-ft';
const boundProfile = parseDesktopModelCatalogue(
  JSON.parse(readFileSync(new URL('../../resources/desktop/model-catalogue.json', import.meta.url), 'utf8')),
).profiles[0];
const boundDimensions = boundProfile.embeddingDimensions;
if (boundDimensions === undefined) throw new Error('clip_fixture_required');

const localUrl = 'http://frameleaf-machine-learning:3003';
// The LAN restoration worker's port (FL-72 fixtures keep restoration on its own worker).
const lanUrl = 'https://workshop.lan:3004';

const description = {
  imageHeight: 120,
  imageWidth: 160,
  [ModelTask.IMAGE_DESCRIPTION]: {
    description: 'A beach scene.',
    people: [],
    environment: 'beach',
    objects: ['sand'],
    visible_text: [],
    context: '',
    tags: ['beach'],
  },
};

/** A model the restoration worker reports as available, weight-verified and qualified (FL-42). */
const qualifiedModel = {
  id: 'faithful-1',
  family: 'realbasicvsr',
  mode: 'faithful',
  displayName: 'Faithful',
  revision: 'abc',
  fingerprint: 'sha256:weights',
  state: 'available',
  reasons: [],
  nativeScale: 4,
  maxInputLongEdge: 1920,
  maxFrames: 120,
  dynamicRanges: ['sdr'],
  measured: [],
  qualificationId: 'qualification-1',
};

const restorationReport = (models: unknown[]) => ({
  protocol: RESTORATION_PROTOCOL,
  workloads: ['restoration-faithful'],
  models,
  gpus: [],
  configurationProblems: [],
  checkedAt: '2026-09-22T12:00:00.000Z',
});

const jsonResponse = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'content-type': 'application/json' } });

const selection = (
  kind: MlDestinationKind,
  url: string,
  record: (usage: MlUsage) => void = () => {},
  authToken?: string,
): MlSelection => ({
  destinationId: `destination-${kind}`,
  kind,
  workload: MlWorkload.Enrichment,
  endpoint: authToken ? { url, authToken } : { url },
  record,
});

/** FL-2056: a vector from this server's own AI of the default (pinned) model, with its producer key. */
const keyed = (embedding: string) => ({
  embedding,
  modelKey: localPinnedProfile(MlWorkload.Clip, defaults.machineLearning.clip.modelName)!.modelKey,
});

describe('ML container resource limits', () => {
  const container = {
    image: 'cpu',
    backend: 'CPU',
    gpus: [],
    driver: null,
    devices: { renderNodes: [], kfd: false, kfdAccessible: false, nvidia: false, nvidiaRequested: false },
  };

  it('preserves limited, unlimited and unavailable reports without inferring host capacity', () => {
    for (const memoryBytes of [
      { status: 'limited', value: 2 ** 30 },
      { status: 'limited', value: 0 },
      { status: 'unlimited', value: null },
      { status: 'unavailable', value: null },
    ]) {
      const resources = { memoryBytes, cpuCores: { status: 'limited', value: 0.5 } };
      expect(parseMlContainerReport({ container: { ...container, resources } })?.resources).toEqual(resources);
    }
  });

  it('accepts older workers without a resource report', () => {
    expect(parseMlContainerReport({ container })).toEqual({ ...container, nvidiaError: null });
  });

  it.each([
    { status: 'limited', value: null },
    { status: 'limited', value: -1 },
    { status: 'limited', value: Infinity },
    { status: 'limited', value: 2 ** 63 },
    { status: 'unavailable', value: 1024 },
    { status: 'unlimited', value: 0 },
  ])('refuses an inconsistent resource report: %j', (memoryBytes) => {
    expect(
      parseMlContainerReport({
        container: { ...container, resources: { memoryBytes, cpuCores: { status: 'unavailable', value: null } } },
      }),
    ).toBeNull();
  });
});

describe(MachineLearningRepository.name, () => {
  let sut: MachineLearningRepository;
  let imagePath: string;

  beforeEach(async () => {
    imagePath = join(tmpdir(), `frameleaf-machine-learning-${randomUUID()}.webp`);
    await writeFile(imagePath, Buffer.from([0, 1, 2, 3]));

    sut = new MachineLearningRepository(LoggingRepository.create());
    sut.setup({
      ...defaults.machineLearning,
      urls: [localUrl],
      availabilityChecks: { ...defaults.machineLearning.availabilityChecks, enabled: false },
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await rm(imagePath, { force: true });
  });

  describe('readBundledWorkerLogs', () => {
    it('reads the default private HTTP worker without credentials', async () => {
      vi.stubEnv('FRAMELEAF_ML_AUTH_TOKEN', '');
      const fetch = vi.fn().mockResolvedValue(new Response('log'));
      vi.stubGlobal('fetch', fetch);

      await expect(sut.readBundledWorkerLogs('')).resolves.toBe('log');
      expect(String(fetch.mock.calls[0][0])).toBe(`${localUrl}/logs?since=`);
      expect(new Headers(fetch.mock.calls[0][1].headers).has('Authorization')).toBe(false);
    });

    it('keeps the bearer token off HTTP and uses the configured bundled HTTPS worker', async () => {
      vi.stubEnv('FRAMELEAF_ML_AUTH_TOKEN', 'test-token');
      const fetch = vi.fn().mockResolvedValue(new Response('log'));
      vi.stubGlobal('fetch', fetch);
      await expect(sut.readBundledWorkerLogs('')).resolves.toBeUndefined();
      expect(fetch).not.toHaveBeenCalled();

      const secureUrl = 'https://frameleaf-machine-learning:3443/ml';
      sut.setup({ ...defaults.machineLearning, urls: [localUrl, 'https://other.example', secureUrl] });
      await expect(sut.readBundledWorkerLogs('2026-11-10T00:00:00.000Z')).resolves.toBe('log');
      expect(String(fetch.mock.calls[0][0])).toBe(`${secureUrl}/logs?since=2026-11-10T00%3A00%3A00.000Z`);
      expect(new Headers(fetch.mock.calls[0][1].headers).get('Authorization')).toBe('Bearer test-token');
      expect(fetch.mock.calls[0][1].redirect).toBe('error');
    });
  });

  describe('the search model for phones', () => {
    const file = { name: 'model.data', size: 3, sha256: 'a'.repeat(64) };

    it('is asked of the worker on this server', async () => {
      const fetch = vi.fn().mockResolvedValue(jsonResponse({ files: [file] }));
      vi.stubGlobal('fetch', fetch);
      await expect(sut.getPhoneModel('ViT-B-32__openai')).resolves.toEqual([file]);
      expect(String(fetch.mock.calls[0][0])).toBe(`${localUrl}/clip/phone-model`);
      expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toEqual({ modelName: 'ViT-B-32__openai' });
    });

    it('is missing when the worker has none, and refuses files it does not know', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ detail: 'Not Found' }, 404)));
      await expect(sut.getPhoneModel('someone/else')).resolves.toBeUndefined();
      await expect(sut.readPhoneModelFile('someone/else', PhoneModelFileName.Weights)).resolves.toBeUndefined();
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ files: [{ ...file, name: '../secret' }] })));
      await expect(sut.getPhoneModel('ViT-B-32__openai')).rejects.toThrow();
    });

    it('can be asked again when the worker is away or cannot make the files yet', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
      await expect(sut.getPhoneModel('ViT-B-32__openai')).rejects.toMatchObject({ status: 503 });
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ detail: 'download failed' }, 503)));
      await expect(sut.getPhoneModel('ViT-B-32__openai')).rejects.toMatchObject({ status: 503 });
    });

    it('streams a file with its size', async () => {
      const fetch = vi.fn().mockResolvedValue(new Response('abc', { headers: { 'content-length': '3' } }));
      vi.stubGlobal('fetch', fetch);
      const read = await sut.readPhoneModelFile('ViT-B-32__openai', PhoneModelFileName.Weights);
      expect(read?.size).toBe(3);
      await expect(text(read!.stream)).resolves.toBe('abc');
      expect(String(fetch.mock.calls[0][0])).toBe(`${localUrl}/clip/phone-model/ViT-B-32__openai/model.data`);
    });

    it('rejects invalid phone model names and unknown file names without calling the worker', async () => {
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      await expect(sut.readPhoneModelFile('..', PhoneModelFileName.Weights)).resolves.toBeUndefined();
      await expect(sut.readPhoneModelFile('.', PhoneModelFileName.Weights)).resolves.toBeUndefined();
      await expect(sut.readPhoneModelFile('', PhoneModelFileName.Weights)).resolves.toBeUndefined();
      await expect(
        sut.readPhoneModelFile('ViT-B-32__openai', '../secret' as PhoneModelFileName),
      ).resolves.toBeUndefined();
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  describe('getCustomClipDimSize', () => {
    const custom = 'someone/my-search-model';

    it('asks the worker and returns a validated integer size', async () => {
      const fetch = vi.fn().mockResolvedValue(jsonResponse({ dimSize: 640 }));
      vi.stubGlobal('fetch', fetch);

      await expect(sut.getCustomClipDimSize(selection(MlDestinationKind.Local, localUrl), custom)).resolves.toBe(640);

      expect(String(fetch.mock.calls[0][0])).toBe(`${localUrl}/clip/custom-model`);
      expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toEqual({ modelName: custom });
    });

    it.each([0, -512, 12.5, 2001, '512; drop table asset'])('refuses the unsafe size %s', async (dimSize) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ dimSize })));

      await expect(sut.getCustomClipDimSize(selection(MlDestinationKind.Local, localUrl), custom)).rejects.toThrow();
    });

    it('passes on the reason the worker refused a model', async () => {
      const detail = "The Hugging Face model 'someone/my-search-model' can't be used for search: it's missing x.";
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ detail }, 422)));

      await expect(sut.getCustomClipDimSize(selection(MlDestinationKind.Local, localUrl), custom)).rejects.toEqual(
        new CustomClipModelRefusedError(detail),
      );
    });
  });

  describe('predict', () => {
    it.each([
      ['ml_worker_busy', 'destination-capacity'],
      ['model_identity_unavailable', undefined],
    ])('only defers a structured worker capacity refusal (%s)', async (detail, expected) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ detail }, 503)));
      const context = {
        claim: { data: {}, safeToRetry: true },
        signal: new AbortController().signal,
      } as QueueExecution;
      await expect(
        queueExecution.run(context, () =>
          sut.encodeText(selection(MlDestinationKind.Local, localUrl), 'fixture', { modelName: 'synthetic' }),
        ),
      ).rejects.toThrow();
      expect(context.dependencyReason).toBe(expected);
    });

    it('defers audio memory pressure instead of treating it as a missing transcription model', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ detail: 'ml_worker_busy' }, 503)));
      const context = {
        claim: { data: {}, safeToRetry: true },
        signal: new AbortController().signal,
      } as QueueExecution;
      await expect(
        queueExecution.run(context, () =>
          sut.transcribe(
            selection(MlDestinationKind.Local, localUrl),
            imagePath,
            { language: null },
            context.signal,
            vi.fn(),
          ),
        ),
      ).rejects.toMatchObject({ reason: 'destination-capacity' });
      expect(context.dependencyReason).toBe('destination-capacity');
    });

    it('keeps structured transcription capacity distinct for durable operations outside SQL queue context', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ detail: 'ml_worker_busy' }, 503)));
      await expect(
        sut.transcribe(
          selection(MlDestinationKind.Local, localUrl),
          imagePath,
          { language: null },
          new AbortController().signal,
          vi.fn(),
        ),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it('does not try a fallback model when the worker is full', async () => {
      const fetch = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse({ detail: 'ml_worker_busy' }, 503)));
      vi.stubGlobal('fetch', fetch);
      await expect(
        sut.describeImageRun(selection(MlDestinationKind.Local, localUrl), imagePath, {
          modelName: 'primary',
          fallbackModelName: 'fallback',
          acceleration: MachineLearningHardwareAcceleration.Auto,
          device: 'AUTO',
        }),
      ).rejects.toMatchObject({ status: 503 });
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it.each([MlWorkload.Clip, MlWorkload.PetRecognition])(
      'binds NAS %s transport and returned vector to the exact producing profile',
      async (workload) => {
        const embedding = JSON.stringify(Array.from({ length: boundDimensions }, () => 0.1));
        const fetch = vi.fn().mockResolvedValue(
          jsonResponse({
            protocolVersion: 1,
            modelKey: boundProfile.modelKey,
            preprocessingSha256: boundProfile.spec.preprocessingSha256,
            result: { clip: embedding },
          }),
        );
        vi.stubGlobal('fetch', fetch);
        const assertAuthority = vi.fn().mockResolvedValue(undefined);
        const record = vi.fn();
        const chosen = selection(MlDestinationKind.Lan, lanUrl, record, 'synthetic-token');
        chosen.workload = MlWorkload.Clip;
        chosen.endpoint.assertAuthority = assertAuthority;
        expect(await sut.encodeBoundClip({ ...chosen, workload }, { text: 'frameleaf fixture' }, boundProfile)).toEqual(
          {
            embedding,
            modelKey: boundProfile.modelKey,
          },
        );
        expect(String(fetch.mock.calls[0][0])).toBe(`${lanUrl}/predict-bound`);
        const request = fetch.mock.calls[0][1];
        expect(new Headers(request.headers).get('authorization')).toBe('Bearer synthetic-token');
        expect(JSON.parse((request.body as FormData).get('binding') as string)).toEqual({
          protocolVersion: 1,
          modelKey: boundProfile.modelKey,
          models: boundProfile.spec.models,
          entries: boundProfile.spec.entries,
          preprocessingSha256: boundProfile.spec.preprocessingSha256,
        });
        expect(assertAuthority).toHaveBeenCalledTimes(2);
        expect(record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success' }));
      },
    );

    it.each(['wrong-key', 'wrong-preprocessing', 'wrong-dimensions', 'unexpected-image-metadata'])(
      'refuses %s producer output without accounting it as success',
      async (failure) => {
        const fetch = vi.fn().mockResolvedValue(
          jsonResponse({
            protocolVersion: 1,
            modelKey: failure === 'wrong-key' ? `clip:${'f'.repeat(64)}` : boundProfile.modelKey,
            preprocessingSha256:
              failure === 'wrong-preprocessing' ? 'e'.repeat(64) : boundProfile.spec.preprocessingSha256,
            result: {
              ...(failure === 'unexpected-image-metadata' && { imageWidth: 2 }),
              clip: JSON.stringify(
                Array.from({ length: failure === 'wrong-dimensions' ? 2 : boundDimensions }, () => 0.1),
              ),
            },
          }),
        );
        vi.stubGlobal('fetch', fetch);
        const record = vi.fn();
        const chosen = selection(MlDestinationKind.Local, localUrl, record);
        chosen.workload = MlWorkload.Clip;
        await expect(sut.encodeBoundClip(chosen, { text: 'fixture' }, boundProfile)).rejects.toThrow(
          'producer_result_invalid',
        );
        expect(record).toHaveBeenCalledTimes(1);
        expect(record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failure' }));
        expect(fetch).toHaveBeenCalledTimes(1);
      },
    );

    it('names a bound producer refusal, and sends nothing else for it', async () => {
      const fetch = vi.fn().mockResolvedValue(jsonResponse({ detail: 'model_identity_unavailable' }, 409));
      vi.stubGlobal('fetch', fetch);
      const chosen = selection(MlDestinationKind.Lan, lanUrl);
      chosen.workload = MlWorkload.Clip;
      await expect(sut.encodeBoundClip(chosen, { text: 'fixture' }, boundProfile)).rejects.toBeInstanceOf(
        MachineLearningBindingRefusedError,
      );
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(String(fetch.mock.calls[0][0])).toBe(`${lanUrl}/predict-bound`);
    });
    it('sends the request to the selected endpoint only and never to another URL when it fails', async () => {
      const fetch = vi.fn().mockResolvedValue(new Response('error', { status: 500, statusText: 'Internal Error' }));
      vi.stubGlobal('fetch', fetch);

      await expect(
        sut.encodeImage(selection(MlDestinationKind.Lan, lanUrl), imagePath, { ...defaults.machineLearning.clip }),
      ).rejects.toThrow(/lan destination destination-lan failed with status 500/);

      // One call, to the LAN worker; the local URL is untouched.
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(String(fetch.mock.calls[0][0])).toBe(`${lanUrl}/predict`);
    });

    it('does not fall through to the local URL when the chosen destination is down', async () => {
      const fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
      vi.stubGlobal('fetch', fetch);

      await expect(
        sut.encodeImage(
          selection(MlDestinationKind.Lan, lanUrl, () => {}, 'lan-token'),
          imagePath,
          {
            ...defaults.machineLearning.clip,
          },
        ),
      ).rejects.toThrow(/lan destination destination-lan failed: fetch failed/);

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(String(fetch.mock.calls[0][0])).toBe(`${lanUrl}/predict`);
    });

    it('never sends a Frameleaf Cloud request through the predict protocol or anywhere else (FL-159)', async () => {
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      const record = vi.fn();
      const cloud: MlSelection = {
        destinationId: 'destination-frameleaf-cloud',
        kind: MlDestinationKind.FrameleafCloud,
        workload: MlWorkload.Enrichment,
        endpoint: FRAMELEAF_CLOUD_ENDPOINT,
        record,
      };

      await expect(sut.encodeImage(cloud, imagePath, { ...defaults.machineLearning.clip })).rejects.toBeInstanceOf(
        CloudJobsUnavailableError,
      );
      expect(fetch).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    });

    it('encodes multiple images in one /predict-batch request and records usage', async () => {
      const fetch = vi.fn().mockResolvedValue(
        jsonResponse({
          results: [
            { clip: '[0.1,0.2]', imageWidth: 100, imageHeight: 80 },
            { clip: '[0.3,0.4]', imageWidth: 100, imageHeight: 80 },
            { clip: '[0.5,0.6]', imageWidth: 100, imageHeight: 80 },
          ],
        }),
      );
      vi.stubGlobal('fetch', fetch);
      const record = vi.fn();

      const embeddings = await sut.encodeImages(
        selection(MlDestinationKind.Lan, lanUrl, record),
        [imagePath, imagePath, imagePath],
        { ...defaults.machineLearning.clip },
      );

      // FL-2056: under the key Frameleaf Cloud vectors of the same pinned model get
      expect(embeddings).toEqual([keyed('[0.1,0.2]'), keyed('[0.3,0.4]'), keyed('[0.5,0.6]')]);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(String(fetch.mock.calls[0][0])).toBe(`${lanUrl}/predict-batch`);
      const form = fetch.mock.calls[0][1].body as FormData;
      expect(form.getAll('images')).toHaveLength(3);
      expect(record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success' }));
    });

    it.each([404, 405])(
      'falls back cleanly to per-image /predict when /predict-batch returns %i and remembers the unsupported worker',
      async (status) => {
        const fetch = vi.fn((url: URL | string) => {
          if (String(url).endsWith('/predict-batch')) {
            return Promise.resolve(new Response('Not Found', { status }));
          }
          return Promise.resolve(jsonResponse({ clip: '[0.9,0.8]', imageWidth: 100, imageHeight: 80 }));
        });
        vi.stubGlobal('fetch', fetch);

        const first = await sut.encodeImages(selection(MlDestinationKind.Lan, lanUrl), [imagePath, imagePath], {
          ...defaults.machineLearning.clip,
        });
        expect(first).toEqual([keyed('[0.9,0.8]'), keyed('[0.9,0.8]')]);
        expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
          `${lanUrl}/predict-batch`,
          `${lanUrl}/predict`,
          `${lanUrl}/predict`,
        ]);

        fetch.mockClear();
        const second = await sut.encodeImages(selection(MlDestinationKind.Lan, lanUrl), [imagePath, imagePath], {
          ...defaults.machineLearning.clip,
        });
        expect(second).toEqual([keyed('[0.9,0.8]'), keyed('[0.9,0.8]')]);
        expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([`${lanUrl}/predict`, `${lanUrl}/predict`]);

        fetch.mockClear();
        const progress = vi.fn().mockResolvedValue(undefined);
        const third = await sut.encodeImages(
          selection(MlDestinationKind.Lan, lanUrl),
          [imagePath, imagePath, imagePath],
          { ...defaults.machineLearning.clip },
          undefined,
          progress,
        );
        expect(third).toEqual([keyed('[0.9,0.8]'), keyed('[0.9,0.8]'), keyed('[0.9,0.8]')]);
        expect(progress).toHaveBeenCalledTimes(2);
      },
    );

    it('never encodes search text on Frameleaf Cloud, even when smart search is routed there (FL-455)', async () => {
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      const record = vi.fn();
      const cloud: MlSelection = {
        destinationId: 'destination-frameleaf-cloud',
        kind: MlDestinationKind.FrameleafCloud,
        workload: MlWorkload.Clip,
        endpoint: FRAMELEAF_CLOUD_ENDPOINT,
        record,
      };

      await expect(
        sut.encodeText(cloud, 'a dog on a beach', { modelName: defaults.machineLearning.clip.modelName }),
      ).rejects.toBeInstanceOf(CloudJobsUnavailableError);
      expect(fetch).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    });

    it("records the producer key of this server's own AI's vectors, none for a model the release does not pin (FL-2056)", async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(() => Promise.resolve(jsonResponse({ [ModelTask.SEARCH]: '[1,2,3]', imageHeight: 1, imageWidth: 1 }))),
      );
      await expect(
        sut.encodeImage(selection(MlDestinationKind.Lan, lanUrl), imagePath, { ...defaults.machineLearning.clip }),
      ).resolves.toEqual(keyed('[1,2,3]'));
      await expect(
        sut.encodeImage(selection(MlDestinationKind.Lan, lanUrl), imagePath, {
          ...defaults.machineLearning.clip,
          modelName: 'ViT-L-14__openai',
        }),
      ).resolves.toBe('[1,2,3]');
    });

    it('sends the bearer token of the selected endpoint', async () => {
      const fetch = vi
        .fn()
        .mockResolvedValue(jsonResponse({ [ModelTask.SEARCH]: '[1,2,3]', imageHeight: 1, imageWidth: 1 }));
      vi.stubGlobal('fetch', fetch);

      await sut.encodeImage(
        selection(MlDestinationKind.Lan, lanUrl, () => {}, 'lan-token'),
        imagePath,
        {
          ...defaults.machineLearning.clip,
        },
      );

      expect(fetch.mock.calls[0][1].headers).toEqual({ Authorization: 'Bearer lan-token' });
    });

    it("passes the model download key to this server's own ML service only (FL-1825)", async () => {
      const fetch = vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(jsonResponse({ [ModelTask.SEARCH]: '[1,2,3]', imageHeight: 1, imageWidth: 1 })),
        );
      vi.stubGlobal('fetch', fetch);
      const key = `hf_${'a'.repeat(34)}`;
      const clip = { ...defaults.machineLearning.clip };

      await sut.encodeImage(selection(MlDestinationKind.Local, localUrl), imagePath, clip);
      expect(new Headers(fetch.mock.calls[0][1].headers).get('x-frameleaf-model-download-key')).toBe('');

      sut.setModelDownloadKey(key);
      await sut.encodeImage(selection(MlDestinationKind.Local, localUrl), imagePath, clip);
      expect(new Headers(fetch.mock.calls[1][1].headers).get('x-frameleaf-model-download-key')).toBe(key);

      await sut.encodeImage(
        selection(MlDestinationKind.Lan, lanUrl, () => {}, 'lan-token'),
        imagePath,
        clip,
      );
      expect(new Headers(fetch.mock.calls[2][1].headers).has('x-frameleaf-model-download-key')).toBe(false);

      // never in plain text across the internet, even to a configured worker
      // eslint-disable-next-line unicorn/prefer-https -- the plain-HTTP case is the one under test
      const remote = 'http://ml.example.com:3003';
      sut.setup({ ...defaults.machineLearning, urls: [remote] });
      sut.setModelDownloadKey(key);
      await sut.encodeImage(selection(MlDestinationKind.Local, remote), imagePath, clip);
      const last = fetch.mock.lastCall!;
      expect(String(last[0])).toContain('ml.example.com');
      expect(new Headers(last[1].headers).has('x-frameleaf-model-download-key')).toBe(false);

      // a dotted name with a private-looking prefix can resolve anywhere
      // eslint-disable-next-line unicorn/prefer-https -- the plain-HTTP case is the one under test
      const lookalike = 'http://10.ml.example.com:3003';
      sut.setup({ ...defaults.machineLearning, urls: [lookalike] });
      sut.setModelDownloadKey(key);
      await sut.encodeImage(selection(MlDestinationKind.Local, lookalike), imagePath, clip);
      expect(new Headers(fetch.mock.lastCall![1].headers).has('x-frameleaf-model-download-key')).toBe(false);

      // a private IPv4 address on the home network
      const lan = 'http://192.168.1.20:3003';
      sut.setup({ ...defaults.machineLearning, urls: [lan] });
      sut.setModelDownloadKey(key);
      await sut.encodeImage(selection(MlDestinationKind.Local, lan), imagePath, clip);
      expect(new Headers(fetch.mock.lastCall![1].headers).get('x-frameleaf-model-download-key')).toBe(key);
    });

    it('records usage once per request with bytes sent, bytes received and the outcome', async () => {
      const fetch = vi
        .fn()
        .mockResolvedValue(jsonResponse({ [ModelTask.SEARCH]: '[1,2,3]', imageHeight: 1, imageWidth: 1 }));
      vi.stubGlobal('fetch', fetch);
      const record = vi.fn();

      await sut.encodeImage(selection(MlDestinationKind.Local, localUrl, record), imagePath, {
        ...defaults.machineLearning.clip,
      });

      expect(record).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({ bytesSent: 4, outcome: 'success', durationMs: expect.any(Number) }),
      );
      expect(record.mock.calls[0][0].bytesReceived).toBeGreaterThan(0);
    });

    it('records a failure when the endpoint answers with an error', async () => {
      const fetch = vi.fn().mockResolvedValue(new Response('boom', { status: 503, statusText: 'Unavailable' }));
      vi.stubGlobal('fetch', fetch);
      const record = vi.fn();

      await expect(
        sut.encodeText(selection(MlDestinationKind.Local, localUrl, record), 'sunset', { modelName: 'clip' }),
      ).rejects.toThrow(/failed with status 503/);

      expect(record).toHaveBeenCalledWith(expect.objectContaining({ bytesSent: 6, outcome: 'failure' }));
    });
  });

  describe('describeImage', () => {
    it('does not retry the Florence fallback model when OpenVINO acceleration is selected', async () => {
      const fetch = vi.fn().mockResolvedValue(new Response('error', { status: 500, statusText: 'Internal Error' }));
      vi.stubGlobal('fetch', fetch);

      await expect(
        sut.describeImage(selection(MlDestinationKind.Local, localUrl), imagePath, {
          modelName: qwenModelName,
          fallbackModelName: florenceModelName,
          acceleration: MachineLearningHardwareAcceleration.OpenVino,
          device: 'AUTO',
        }),
      ).rejects.toThrow('Machine learning request');

      expect(fetch).toHaveBeenCalledTimes(1);
      const formData = fetch.mock.calls[0][1].body as FormData;
      const entries = JSON.parse(String(formData.get('entries')));
      expect(entries[ModelTask.IMAGE_DESCRIPTION][ModelType.VISUAL].modelName).toBe(qwenModelName);
    });

    it('retries the Florence fallback model with automatic acceleration (CPU-only worker)', async () => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(new Response('error', { status: 500, statusText: 'Internal Error' }))
        .mockResolvedValueOnce(jsonResponse(description));
      vi.stubGlobal('fetch', fetch);

      const result = await sut.describeImage(selection(MlDestinationKind.Local, localUrl), imagePath, {
        modelName: qwenModelName,
        fallbackModelName: florenceModelName,
        acceleration: MachineLearningHardwareAcceleration.Auto,
        device: 'AUTO',
      });

      expect(result.description).toBe('A beach scene.');
      expect(fetch).toHaveBeenCalledTimes(2);
      const retry = JSON.parse(String((fetch.mock.calls[1][1].body as FormData).get('entries')));
      expect(retry[ModelTask.IMAGE_DESCRIPTION][ModelType.VISUAL].modelName).toBe(florenceModelName);
    });

    it('retries the fallback model on the same local destination with CUDA acceleration', async () => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(new Response('error', { status: 500, statusText: 'Internal Error' }))
        .mockResolvedValueOnce(jsonResponse(description));
      vi.stubGlobal('fetch', fetch);

      const result = await sut.describeImage(selection(MlDestinationKind.Local, localUrl), imagePath, {
        modelName: qwenModelName,
        fallbackModelName: florenceModelName,
        acceleration: MachineLearningHardwareAcceleration.Cuda,
        device: 'AUTO',
      });

      expect(result.description).toBe('A beach scene.');
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(String(fetch.mock.calls[0][0])).toBe(`${localUrl}/predict`);
      expect(String(fetch.mock.calls[1][0])).toBe(`${localUrl}/predict`);
      const retry = JSON.parse(String((fetch.mock.calls[1][1].body as FormData).get('entries')));
      expect(retry[ModelTask.IMAGE_DESCRIPTION][ModelType.VISUAL].modelName).toBe(florenceModelName);
    });

    it('says which model answered and where it ran, and keeps the device out of the stored result (FL-427)', async () => {
      const ranOn = {
        ...description,
        [ModelTask.IMAGE_DESCRIPTION]: { ...description[ModelTask.IMAGE_DESCRIPTION], device: 'cpu' },
      };
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(new Response('error', { status: 500, statusText: 'Internal Error' }))
        .mockResolvedValueOnce(jsonResponse(ranOn))
        .mockResolvedValueOnce(jsonResponse(ranOn));
      vi.stubGlobal('fetch', fetch);
      const options = {
        modelName: qwenModelName,
        fallbackModelName: florenceModelName,
        acceleration: MachineLearningHardwareAcceleration.Auto,
        device: 'AUTO',
      };

      const run = await sut.describeImageRun(selection(MlDestinationKind.Local, localUrl), imagePath, options);
      const result = await sut.describeImage(selection(MlDestinationKind.Local, localUrl), imagePath, options);

      expect(run).toEqual({
        result: description[ModelTask.IMAGE_DESCRIPTION],
        model: florenceModelName,
        device: 'cpu',
      });
      expect(result).not.toHaveProperty('device');
    });

    it('skips a model the worker cannot run and goes straight to the fallback (FL-676)', async () => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ detail: 'model_runtime_unavailable', reason: 'openvino-genai' }, 422))
        .mockImplementation(() => Promise.resolve(jsonResponse(description)));
      vi.stubGlobal('fetch', fetch);
      const options = {
        modelName: qwenModelName,
        fallbackModelName: florenceModelName,
        acceleration: MachineLearningHardwareAcceleration.Auto,
        device: 'AUTO',
      };
      const models = () =>
        fetch.mock.calls.map(
          ([, init]) =>
            JSON.parse(String((init.body as FormData).get('entries')))[ModelTask.IMAGE_DESCRIPTION][ModelType.VISUAL]
              .modelName,
        );

      for (let photo = 0; photo < 3; photo++) {
        const run = await sut.describeImageRun(selection(MlDestinationKind.Local, localUrl), imagePath, options);
        expect(run.model).toBe(florenceModelName);
      }
      expect(models()).toEqual([qwenModelName, florenceModelName, florenceModelName, florenceModelName]);

      // Another worker or another acceleration has not said so, and the answer expires.
      await sut.describeImageRun(selection(MlDestinationKind.Local, 'http://other-ml:3003'), imagePath, options);
      expect(models().at(-1)).toBe(qwenModelName);
      await sut.describeImageRun(selection(MlDestinationKind.Local, localUrl), imagePath, {
        ...options,
        acceleration: MachineLearningHardwareAcceleration.Cuda,
      });
      expect(models().at(-1)).toBe(qwenModelName);
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60 * 1000);
      await sut.describeImageRun(selection(MlDestinationKind.Local, localUrl), imagePath, options);
      expect(models().at(-1)).toBe(qwenModelName);
    });

    describe('the default model on a worker that cannot run it (FL-2374)', () => {
      const defaultModelName = 'Qwen/Qwen3.5-4B';
      const options = {
        modelName: defaultModelName,
        fallbackModelName: florenceModelName,
        acceleration: MachineLearningHardwareAcceleration.Auto,
        device: 'AUTO',
      };
      const runtimeUnavailable = () => jsonResponse({ detail: 'model_runtime_unavailable', reason: 'llama.cpp' }, 422);
      const models = (fetch: ReturnType<typeof vi.fn>) =>
        fetch.mock.calls.map(
          ([, init]) =>
            JSON.parse(String((init.body as FormData).get('entries')))[ModelTask.IMAGE_DESCRIPTION][ModelType.VISUAL]
              .modelName,
        );

      it('steps down to Qwen2.5-VL-3B and stops asking for the default', async () => {
        const fetch = vi
          .fn()
          .mockResolvedValueOnce(runtimeUnavailable())
          .mockImplementation(() => Promise.resolve(jsonResponse(description)));
        vi.stubGlobal('fetch', fetch);

        for (let photo = 0; photo < 2; photo++) {
          const run = await sut.describeImageRun(selection(MlDestinationKind.Local, localUrl), imagePath, options);
          expect(run.model).toBe(qwenModelName);
        }
        expect(models(fetch)).toEqual([defaultModelName, qwenModelName, qwenModelName]);
      });

      it('goes on to the fallback model when Qwen2.5-VL-3B cannot run either', async () => {
        const fetch = vi
          .fn()
          .mockResolvedValueOnce(runtimeUnavailable())
          .mockResolvedValueOnce(runtimeUnavailable())
          .mockImplementation(() => Promise.resolve(jsonResponse(description)));
        vi.stubGlobal('fetch', fetch);

        for (let photo = 0; photo < 2; photo++) {
          const run = await sut.describeImageRun(selection(MlDestinationKind.Local, localUrl), imagePath, options);
          expect(run.model).toBe(florenceModelName);
        }
        expect(models(fetch)).toEqual([defaultModelName, qwenModelName, florenceModelName, florenceModelName]);
      });

      it('still steps down to Qwen2.5-VL-3B when OpenVINO acceleration rules out Florence', async () => {
        const fetch = vi
          .fn()
          .mockResolvedValueOnce(runtimeUnavailable())
          .mockResolvedValueOnce(jsonResponse(description));
        vi.stubGlobal('fetch', fetch);

        const run = await sut.describeImageRun(selection(MlDestinationKind.Local, localUrl), imagePath, {
          ...options,
          acceleration: MachineLearningHardwareAcceleration.OpenVino,
        });

        expect(run.model).toBe(qwenModelName);
        expect(models(fetch)).toEqual([defaultModelName, qwenModelName]);
      });

      it('asks for the one model only when the request names no fallback', async () => {
        const fetch = vi.fn().mockImplementation(() => Promise.resolve(runtimeUnavailable()));
        vi.stubGlobal('fetch', fetch);

        await expect(
          sut.describeImageRun(selection(MlDestinationKind.Local, localUrl), imagePath, {
            ...options,
            fallbackModelName: '',
          }),
        ).rejects.toThrow();
        expect(models(fetch)).toEqual([defaultModelName]);
      });

      it('never steps down from a model the administrator chose instead', async () => {
        const fetch = vi
          .fn()
          .mockResolvedValueOnce(runtimeUnavailable())
          .mockResolvedValueOnce(jsonResponse(description));
        vi.stubGlobal('fetch', fetch);

        await sut.describeImageRun(selection(MlDestinationKind.Local, localUrl), imagePath, {
          ...options,
          modelName: 'Qwen/Qwen2.5-VL-7B-Instruct',
        });
        expect(models(fetch)).toEqual(['Qwen/Qwen2.5-VL-7B-Instruct', florenceModelName]);
      });
    });

    it.each([
      [1, 'destination-unavailable'],
      [4, 'destination-unavailable'],
      [5, undefined],
    ])('waits instead of failing when the worker drops the connection (claim %s)', async (attempt, expected) => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
      const context = {
        claim: { data: {}, safeToRetry: true, attempt },
        signal: new AbortController().signal,
      } as unknown as QueueExecution;
      await expect(
        queueExecution.run(context, () =>
          sut.describeImage(selection(MlDestinationKind.Local, localUrl), imagePath, {
            modelName: florenceModelName,
            fallbackModelName: florenceModelName,
            acceleration: MachineLearningHardwareAcceleration.Auto,
            device: 'AUTO',
          }),
        ),
      ).rejects.toThrow();
      expect(context.dependencyReason).toBe(expected);
    });

    it('does not wait when the worker answered with a response it could not use', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(new Response('{}', { headers: { 'content-length': String(64 * 1024 * 1024) } })),
      );
      const context = {
        claim: { data: {}, safeToRetry: true, attempt: 1 },
        signal: new AbortController().signal,
      } as unknown as QueueExecution;
      await expect(
        queueExecution.run(context, () =>
          sut.describeImage(selection(MlDestinationKind.Local, localUrl), imagePath, {
            modelName: florenceModelName,
            fallbackModelName: florenceModelName,
            acceleration: MachineLearningHardwareAcceleration.Auto,
            device: 'AUTO',
          }),
        ),
      ).rejects.toThrow('too large');
      expect(context.dependencyReason).toBeUndefined();
    });

    it('still waits when the configured model lost the connection and the fallback cannot run', async () => {
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockRejectedValueOnce(new TypeError('fetch failed'))
          .mockResolvedValueOnce(jsonResponse({ detail: 'model_runtime_unavailable' }, 422)),
      );
      const context = {
        claim: { data: {}, safeToRetry: true, attempt: 1 },
        signal: new AbortController().signal,
      } as unknown as QueueExecution;
      await expect(
        queueExecution.run(context, () =>
          sut.describeImage(selection(MlDestinationKind.Local, localUrl), imagePath, {
            modelName: qwenModelName,
            fallbackModelName: florenceModelName,
            acceleration: MachineLearningHardwareAcceleration.Auto,
            device: 'AUTO',
          }),
        ),
      ).rejects.toThrow();
      expect(context.dependencyReason).toBe('destination-unavailable');
    });

    it('does not wait on an ordinary error the worker returned', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('error', { status: 500 })));
      const context = {
        claim: { data: {}, safeToRetry: true, attempt: 1 },
        signal: new AbortController().signal,
      } as unknown as QueueExecution;
      await expect(
        queueExecution.run(context, () =>
          sut.describeImage(selection(MlDestinationKind.Local, localUrl), imagePath, {
            modelName: florenceModelName,
            fallbackModelName: florenceModelName,
            acceleration: MachineLearningHardwareAcceleration.Auto,
            device: 'AUTO',
          }),
        ),
      ).rejects.toThrow('failed with status 500');
      expect(context.dependencyReason).toBeUndefined();
    });

    it('never retries the fallback model on a cloud destination', async () => {
      const fetch = vi.fn().mockResolvedValue(new Response('error', { status: 500, statusText: 'Internal Error' }));
      vi.stubGlobal('fetch', fetch);

      await expect(
        sut.describeImage(
          { ...selection(MlDestinationKind.FrameleafCloud, ''), endpoint: FRAMELEAF_CLOUD_ENDPOINT },
          imagePath,
          {
            modelName: qwenModelName,
            fallbackModelName: florenceModelName,
            acceleration: MachineLearningHardwareAcceleration.Cuda,
            device: 'AUTO',
          },
        ),
      ).rejects.toBeInstanceOf(CloudJobsUnavailableError);

      expect(fetch).not.toHaveBeenCalled();
    });
  });

  describe('probe', () => {
    it('shares concurrent probes of the same endpoint and authority', async () => {
      const held = Promise.withResolvers<void>();
      const fetch = vi.fn().mockImplementation(async (url: URL) => {
        if (url.pathname === '/capabilities') {
          await held.promise;
          return jsonResponse({ workloads: ['face'] });
        }
        return url.pathname === '/ping' ? new Response('pong') : new Response('', { status: 404 });
      });
      vi.stubGlobal('fetch', fetch);
      const calls = Array.from({ length: 8 }, () => sut.probe({ url: localUrl }, { maxAgeMs: 10_000 }));
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
      held.resolve();
      const results = await Promise.all(calls);
      expect(results.every((probe) => probe.reachable)).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(3);
    });

    it('does not share in-flight observations between access tokens', async () => {
      const fetch = vi
        .fn()
        .mockImplementation((url: URL) =>
          url.pathname === '/ping'
            ? new Response('pong')
            : url.pathname === '/capabilities'
              ? jsonResponse({ workloads: ['face'] })
              : new Response('', { status: 404 }),
        );
      vi.stubGlobal('fetch', fetch);
      await Promise.all(['first', 'second'].map((authToken) => sut.probe({ url: localUrl, authToken })));
      expect(fetch).toHaveBeenCalledTimes(6);
    });

    it('reauthorizes each caller after a shared probe finishes', async () => {
      let allowed = true;
      const held = Promise.withResolvers<void>();
      const fetch = vi.fn().mockImplementation(async (url: URL) => {
        if (url.pathname === '/capabilities') {
          await held.promise;
          return jsonResponse({ workloads: ['face'] });
        }
        return url.pathname === '/ping' ? new Response('pong') : new Response('', { status: 404 });
      });
      vi.stubGlobal('fetch', fetch);
      const first = sut.probe({ url: localUrl });
      const second = sut.probe({
        url: localUrl,
        assertAuthority: () => (allowed ? Promise.resolve() : Promise.reject(new Error('synthetic authority revoked'))),
      });
      await vi.waitFor(() => expect(fetch.mock.calls.some(([url]) => url.pathname === '/capabilities')).toBe(true));
      allowed = false;
      held.resolve();
      const results = await Promise.allSettled([first, second]);
      expect(results[0].status).toBe('fulfilled');
      expect(results[1]).toMatchObject({ status: 'rejected', reason: { message: 'synthetic authority revoked' } });
      expect(fetch).toHaveBeenCalledTimes(3);
    });

    it('retries after a failed shared probe instead of retaining the settled promise', async () => {
      let healthy = false;
      const fetch = vi.fn().mockImplementation((url: URL) => {
        if (!healthy) return Promise.reject(new TypeError('synthetic offline'));
        return url.pathname === '/ping'
          ? new Response('pong')
          : url.pathname === '/capabilities'
            ? jsonResponse({ workloads: ['face'] })
            : new Response('', { status: 404 });
      });
      vi.stubGlobal('fetch', fetch);
      expect((await sut.probe({ url: localUrl })).reachable).toBe(false);
      healthy = true;
      expect((await sut.probe({ url: localUrl })).workloads).toEqual(['face']);
      expect(fetch).toHaveBeenCalledTimes(4);
    });

    it('does not fetch hardware during admission and still fetches it for a diagnostic probe', async () => {
      const fetch = vi
        .fn()
        .mockImplementation((url: URL) =>
          url.pathname === '/ping'
            ? new Response('pong')
            : url.pathname === '/capabilities'
              ? jsonResponse({ workloads: ['face'] })
              : new Response('', { status: 404 }),
        );
      vi.stubGlobal('fetch', fetch);
      expect((await sut.probe({ url: localUrl }, { maxAgeMs: 10_000, includeHardware: false })).workloads).toEqual([
        'face',
      ]);
      expect(fetch.mock.calls.some(([url]) => url.pathname === '/hardware')).toBe(false);
      await sut.probe({ url: localUrl }, { maxAgeMs: 10_000 });
      expect(fetch.mock.calls.some(([url]) => url.pathname === '/hardware')).toBe(true);
    });

    it.each(['policy', 'consent', 'quarantine-clear'])(
      're-probes unchanged URL/token after %s authority changes',
      async (transition) => {
        let authorityIdentity = 'original';
        const authority = {
          assertEndpointAuthority: vi.fn(() => Promise.resolve(authorityIdentity)),
        } as unknown as MlDestinationRepository;
        const repository = new MachineLearningRepository(LoggingRepository.create(), authority);
        repository.setup(defaults.machineLearning);
        const fetch = vi
          .fn()
          .mockImplementation((url: URL) =>
            Promise.resolve(
              url.pathname === '/ping'
                ? new Response('pong')
                : url.pathname === '/capabilities'
                  ? jsonResponse({ workloads: ['face'] })
                  : new Response('', { status: 404 }),
            ),
          );
        vi.stubGlobal('fetch', fetch);
        await repository.probe({ url: lanUrl, authToken: 'unchanged' }, { maxAgeMs: 10_000 });
        const count = fetch.mock.calls.length;
        await repository.probe({ url: lanUrl, authToken: 'unchanged' }, { maxAgeMs: 10_000 });
        expect(fetch).toHaveBeenCalledTimes(count);
        authorityIdentity = transition;
        await repository.probe({ url: lanUrl, authToken: 'unchanged' }, { maxAgeMs: 10_000 });
        expect(fetch).toHaveBeenCalledTimes(count * 2);
      },
    );
    it('reports an unreachable endpoint without claiming any workload', async () => {
      const fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
      vi.stubGlobal('fetch', fetch);

      const probe = await sut.probe({ url: lanUrl });

      expect(probe).toMatchObject({ reachable: false, workloads: [], hardware: null, error: 'fetch failed' });
    });

    it('takes served workloads from the worker and ignores values it does not know', async () => {
      const fetch = vi.fn().mockImplementation((url: URL) => {
        switch (url.pathname) {
          case '/ping': {
            return Promise.resolve(new Response('pong'));
          }
          case '/capabilities': {
            return Promise.resolve(jsonResponse({ workloads: ['face', 'restoration-faithful', 'teleport'] }));
          }
          case '/restoration/models': {
            return Promise.resolve(jsonResponse(restorationReport([qualifiedModel])));
          }
          default: {
            return Promise.resolve(new Response('', { status: 404 }));
          }
        }
      });
      vi.stubGlobal('fetch', fetch);

      const probe = await sut.probe({ url: lanUrl, authToken: 'lan-token' });

      expect(probe.reachable).toBe(true);
      expect(probe.workloads).toEqual([MlWorkload.Face, MlWorkload.RestorationFaithful]);
      expect(probe.error).toBeNull();
      expect(fetch.mock.calls[0][1].headers).toEqual({ Authorization: 'Bearer lan-token' });
    });

    it.each([
      ['no model report', null],
      ['an unqualified model', [{ ...qualifiedModel, qualificationId: null }]],
      ['unverified weights', [{ ...qualifiedModel, fingerprint: null }]],
      ['a model that is not available', [{ ...qualifiedModel, state: 'weights-missing' }]],
      ['a model for the other mode', [{ ...qualifiedModel, mode: 'creative' }]],
    ])('never admits a restoration claim backed by %s (FL-42)', async (_label, models) => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockImplementation((url: URL) => {
          switch (url.pathname) {
            case '/ping': {
              return Promise.resolve(new Response('pong'));
            }
            case '/capabilities': {
              return Promise.resolve(jsonResponse({ workloads: ['face', 'restoration-faithful'] }));
            }
            case '/restoration/models': {
              return Promise.resolve(
                models === null ? new Response('', { status: 404 }) : jsonResponse(restorationReport(models)),
              );
            }
            default: {
              return Promise.resolve(new Response('', { status: 404 }));
            }
          }
        }),
      );

      const probe = await sut.probe({ url: lanUrl, authToken: 'lan-token' });

      expect(probe.reachable).toBe(true);
      expect(probe.workloads).toEqual([MlWorkload.Face]);
    });

    it('credits a legacy predict container without a capabilities route with the library workloads only', async () => {
      const fetch = vi
        .fn()
        .mockImplementation((url: URL) =>
          Promise.resolve(url.pathname === '/ping' ? new Response('pong') : new Response('', { status: 404 })),
        );
      vi.stubGlobal('fetch', fetch);

      const probe = await sut.probe({ url: localUrl });

      expect(probe.workloads).toEqual([
        MlWorkload.Face,
        MlWorkload.Clip,
        MlWorkload.Ocr,
        MlWorkload.Enrichment,
        MlWorkload.PetRecognition,
      ]);
      expect(probe.workloads).not.toContain(MlWorkload.RestorationFaithful);
      expect(probe.workloads).not.toContain(MlWorkload.StudioAi);
    });

    it('never reuses an authenticated probe for different credentials at the same URL', async () => {
      const fetch = vi.fn().mockImplementation((url: URL, options: RequestInit) => {
        if ((options.headers as Record<string, string>).Authorization !== 'Bearer accepted') {
          return Promise.resolve(new Response('', { status: 401 }));
        }
        return Promise.resolve(url.pathname === '/ping' ? new Response('pong') : new Response('', { status: 404 }));
      });
      vi.stubGlobal('fetch', fetch);
      await sut.probe({ url: lanUrl, authToken: 'accepted' }, { maxAgeMs: 10_000 });
      const rejected = await sut.probe({ url: lanUrl, authToken: 'rejected' }, { maxAgeMs: 10_000 });
      expect(rejected.reachable).toBe(false);
      expect(rejected.workloads).toEqual([]);
    });

    const heldPing = () => {
      const deferred = Promise.withResolvers<Response>();
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockImplementation((url: URL) =>
            url.pathname === '/ping' ? deferred.promise : Promise.resolve(new Response('', { status: 404 })),
          ),
      );
      return deferred;
    };

    it('keeps a destination probe across an unrelated configuration change', async () => {
      const deferred = heldPing();
      const pending = sut.probe({ url: localUrl });
      sut.setup({ ...defaults.machineLearning });
      deferred.resolve(new Response('pong'));
      expect((await pending).reachable).toBe(true);
    });

    it('rejects oversized capability reports before admitting any workloads', async () => {
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockImplementation((url: URL) =>
            Promise.resolve(
              url.pathname === '/ping'
                ? new Response('pong')
                : jsonResponse({ workloads: ['face'], padding: 'x'.repeat(33_000) }),
            ),
          ),
      );
      const result = await sut.probe({ url: localUrl });
      expect(result.workloads).toEqual([]);
      expect(result.error).not.toBeNull();
    });

    it('treats malformed hardware as unknown and strips injected qualification fields', async () => {
      const hardware = {
        providers: [],
        openvinoDeviceIds: [],
        torchCudaAvailable: false,
        cudaDeviceCount: 0,
        preferredAcceleration: MachineLearningHardwareAcceleration.Auto,
        authenticatedRenderProof: true,
      };
      let invalid = true;
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockImplementation((url: URL) =>
            Promise.resolve(
              url.pathname === '/ping'
                ? new Response('pong')
                : jsonResponse(
                    url.pathname === '/capabilities'
                      ? { workloads: ['face'] }
                      : { ...hardware, cudaDeviceCount: invalid ? -1 : 0 },
                  ),
            ),
          ),
      );
      expect((await sut.probe({ url: localUrl })).hardware).toBeNull();
      expect((await sut.getHardware({ url: localUrl })).cudaDeviceCount).toBe(0);
      invalid = false;
      expect((await sut.probe({ url: localUrl })).hardware).not.toHaveProperty('authenticatedRenderProof');
    });

    it('rejects real HTTP redirects and times out a stalled capability body', async () => {
      let mode: 'redirect' | 'stalled' = 'redirect';
      let escaped = false;
      const server = createServer((request, response) => {
        if (request.url === '/escape') {
          escaped = true;
          response.end('pong');
        } else if (mode === 'redirect') {
          response.writeHead(302, { location: '/escape' });
          response.end();
        } else if (request.url === '/ping') {
          response.end('pong');
        } else {
          response.writeHead(200);
          response.write('{');
        }
      }).listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Missing fixture port');
      }
      const endpoint = { url: `http://127.0.0.1:${address.port}` };
      sut.setup({
        ...defaults.machineLearning,
        availabilityChecks: { enabled: false, timeout: 250, interval: 30_000 },
      });
      try {
        expect((await sut.probe(endpoint)).reachable).toBe(false);
        expect(escaped).toBe(false);
        mode = 'stalled';
        const result = await sut.probe(endpoint);
        expect(result.workloads).toEqual([]);
        expect(result.error).not.toBeNull();
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('reuses a fresh probe and re-probes once it is stale', async () => {
      const fetch = vi
        .fn()
        .mockImplementation((url: URL) =>
          Promise.resolve(url.pathname === '/ping' ? new Response('pong') : new Response('', { status: 404 })),
        );
      vi.stubGlobal('fetch', fetch);

      await sut.probe({ url: localUrl }, { maxAgeMs: 10_000 });
      await sut.probe({ url: localUrl }, { maxAgeMs: 10_000 });
      const callsAfterCached = fetch.mock.calls.length;
      await sut.probe({ url: localUrl });

      expect(callsAfterCached).toBe(3);
      expect(fetch.mock.calls.length).toBeGreaterThan(callsAfterCached);
    });
  });

  describe('getHardware', () => {
    it('asks the explicit endpoint and returns defaults when it does not answer', async () => {
      const fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
      vi.stubGlobal('fetch', fetch);

      const hardware = await sut.getHardware({ url: lanUrl });

      expect(String(fetch.mock.calls[0][0])).toBe(`${lanUrl}/hardware`);
      expect(hardware.preferredAcceleration).toBe(MachineLearningHardwareAcceleration.Auto);
    });
  });

  describe('restoration (FL-114)', () => {
    const original = Buffer.from('original video bytes');
    const restored = Buffer.from('restored video bytes');
    const sha256 = (value: Buffer) => createHash('sha256').update(value).digest('hex');

    let directory: string;
    let sourcePath: string;
    let outputPath: string;
    let recordAccounting: ReturnType<typeof vi.fn>;

    const result = (overrides: Record<string, unknown> = {}) => ({
      protocol: RESTORATION_PROTOCOL,
      requestId: 'operation-1:restored.mp4',
      mode: AssetRestorationMode.Faithful,
      model: {
        id: 'realbasicvsr-x4',
        family: 'realbasicvsr',
        mode: AssetRestorationMode.Faithful,
        revision: '0123456789abcdef0123456789abcdef01234567',
        fingerprint: 'a'.repeat(64),
        weights: [{ role: 'generator', sha256: 'b'.repeat(64) }],
        qualificationId: 'realbasicvsr-x4-2026-09',
      },
      output: {
        width: 1280,
        height: 720,
        frameRate: '30/1',
        frameCount: 150,
        durationMs: 5000,
        container: 'mp4',
        codec: 'h264',
        dynamicRange: RestorationDynamicRange.Sdr,
        bitDepth: 8,
        audio: 'copied',
        bytes: restored.length,
        sha256: sha256(restored),
      },
      timing: { decodeMs: 10, runtimeMs: 1000, encodeMs: 20, totalMs: 1100, framesPerSecond: 150 },
      peakVramBytes: null,
      seed: 0,
      warnings: [],
      ...overrides,
    });

    const answer = (body: unknown, content = restored) =>
      new Response(new Uint8Array(content), {
        status: 200,
        headers: {
          'content-type': 'video/mp4',
          [RESTORATION_RESULT_HEADER]: Buffer.from(JSON.stringify(body)).toString('base64url'),
        },
      });

    /** A selection admitted the only way restore accepts: through selectRestorationDestination. */
    const admit = async (
      destination: MlDestinationRow = mlDestinationStub.lan,
      confirmed = false,
      mode: AssetRestorationMode = AssetRestorationMode.Faithful,
    ) => {
      recordAccounting = vi.fn().mockResolvedValue(undefined);
      const mlDestinationRepository = {
        assertRecoveryAuthority: vi.fn().mockResolvedValue(undefined),
        getById: vi.fn().mockResolvedValue(destination),
        getSpend: vi.fn().mockResolvedValue(0),
        recordProbe: vi.fn().mockResolvedValue(undefined),
        recordAccounting,
        getRoute: vi.fn(),
        getRoutes: vi.fn().mockResolvedValue([]),
        getCloudModelChoice: vi.fn().mockResolvedValue(null),
      } as unknown as MlDestinationRepository;
      const machineLearningRepository = {
        probe: vi
          .fn()
          .mockResolvedValue(
            destination.kind === MlDestinationKind.FrameleafCloud
              ? mlProbeStub.frameleafCloud
              : mlProbeStub.restoration,
          ),
      } as unknown as MachineLearningRepository;
      return selectRestorationDestination(
        { mlDestinationRepository, machineLearningRepository },
        { mode, destinationId: destination.id, acknowledgeCloudUpload: confirmed },
      );
    };

    const input = (): RestorationInferenceInput => ({
      kind: 'video',
      path: sourcePath,
      width: 640,
      height: 360,
      durationSeconds: 5,
    });

    const options = (overrides: Partial<RestorationInferenceOptions> = {}): RestorationInferenceOptions => ({
      mode: AssetRestorationMode.Faithful,
      upscale: 2,
      keepGrain: false,
      maxWidth: 1280,
      maxHeight: 720,
      outputPath,
      jobId: 'operation-1',
      signal: new AbortController().signal,
      ...overrides,
    });

    const restore = async (overrides: Partial<RestorationInferenceOptions> = {}, selection?: RestorationSelection) =>
      sut.restore(selection ?? (await admit()), input(), options(overrides));

    beforeEach(async () => {
      directory = await mkdtemp(join(tmpdir(), 'immich-restoration-'));
      sourcePath = join(directory, 'original.mp4');
      outputPath = join(directory, 'restored.mp4');
      await writeFile(sourcePath, original);
    });

    afterEach(async () => {
      await rm(directory, { recursive: true, force: true });
    });

    it('writes the restored file as a new file and leaves the original untouched', async () => {
      const fetch = vi.fn().mockResolvedValue(answer(result()));
      vi.stubGlobal('fetch', fetch);

      const response = await restore();

      expect(response).toEqual({
        outputPath,
        width: 1280,
        height: 720,
        modelName: 'realbasicvsr-x4',
        modelVersion: '0123456789ab+aaaaaaaaaaaa',
      });
      expect(await readFile(outputPath)).toEqual(restored);
      expect(await readFile(sourcePath)).toEqual(original);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(String(fetch.mock.calls[0][0])).toBe(`${lanUrl}/restoration/restore`);
      expect(fetch.mock.calls[0][1].headers).toEqual({ Authorization: 'Bearer lan-token' });
      const form = fetch.mock.calls[0][1].body as FormData;
      expect(JSON.parse(String(form.get('request')))).toMatchObject({
        requestId: 'operation-1:restored.mp4',
        mode: 'faithful',
        kind: 'video',
        scale: 2,
        maxWidth: 1280,
        maxHeight: 720,
        source: { width: 640, height: 360, durationMs: 5000 },
      });
      expect(form.get('media')).toBeInstanceOf(Blob);
      expect(recordAccounting).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success', bytesReceived: 20 }));
    });

    it.each(['whole', 'uploaded'])('sends a photo to Frameleaf Desktop and writes its %s answer', async (kind) => {
      const size = { width: 1280, height: 720 };
      const base64 = restored.toString('base64');
      const desktopTask = vi
        .fn()
        .mockResolvedValue(kind === 'whole' ? { base64, ...size } : { base64, metadata: size });
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      const selection = Object.assign(await admit(), {
        desktopTask,
        desktopModelKey: `restoration-faithful:${'a'.repeat(64)}`,
      });
      const photo: RestorationInferenceInput = { kind: 'image', path: sourcePath, width: 640, height: 360 };

      await expect(sut.restore(selection, photo, options())).resolves.toEqual({
        outputPath,
        ...size,
        modelName: 'realesr-general-x4v3',
        modelVersion: `desktop+restoration-faithful:${'a'.repeat(64)}`,
      });
      expect(await readFile(outputPath)).toEqual(restored);
      expect(fetch).not.toHaveBeenCalled();
      expect(desktopTask).toHaveBeenCalledWith(
        expect.objectContaining({
          workload: 'restoration-faithful',
          config: { options: { scale: 2, maxWidth: 1280, maxHeight: 720 } },
          signal: expect.any(AbortSignal),
        }),
      );
      // never over a file that is already there
      await expect(sut.restore(selection, photo, options())).rejects.toThrow('EEXIST');
      await expect(sut.restore(selection, input(), options())).rejects.toThrow('cannot run this restoration');
    });

    it('sends a clip to Frameleaf Desktop for Smooth motion', async () => {
      const desktopTask = vi
        .fn()
        .mockResolvedValue({ base64: restored.toString('base64'), width: 640, height: 360, frames: 20 });
      const lan = { ...mlDestinationStub.lan, workloads: [MlWorkload.Interpolation] };
      const selection = Object.assign(await admit(lan, false, AssetRestorationMode.SmoothMotion), {
        desktopTask,
        desktopModelKey: `restoration-faithful:${'a'.repeat(64)}`,
      });
      const smooth = { mode: AssetRestorationMode.SmoothMotion, upscale: 1 as const, interpolationFactor: 2 as const };

      await expect(
        sut.restore(selection, input(), { ...options(), ...smooth, trailingContextFrame: true }),
      ).resolves.toMatchObject({
        outputPath,
        modelName: 'rife-4.25-onnx',
        modelVersion: `desktop+restoration-faithful:${'a'.repeat(64)}`,
      });
      expect(await readFile(outputPath)).toEqual(restored);
      expect(desktopTask).toHaveBeenCalledWith(
        expect.objectContaining({
          workload: 'restoration-faithful',
          input: { filePath: sourcePath, mimeType: 'video/mp4' },
          config: { options: expect.objectContaining({ interpolationFactor: 2, trailingContextFrame: true }) },
        }),
      );
    });

    it.each(['disable', 'quarantine', 'rebind'])(
      'refuses a delayed restoration body after %s and deletes its output',
      async () => {
        const observed = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let revoked = false;
        const server = createServer((request, response) => {
          request.resume();
          request.on('end', () => {
            response.writeHead(200, {
              'content-type': 'video/mp4',
              [RESTORATION_RESULT_HEADER]: Buffer.from(JSON.stringify(result())).toString('base64url'),
            });
            response.write(restored.subarray(0, 1));
            observed.resolve();
            void release.promise.then(() => response.end(restored.subarray(1)));
          });
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Expected owned loopback server');
        const selection = await admit();
        selection.endpoint.url = `http://127.0.0.1:${address.port}`;
        selection.endpoint.assertAuthority = () =>
          revoked ? Promise.reject(new Error('replacement_ml_authority_unavailable')) : Promise.resolve();
        try {
          const pending = restore({}, selection);
          const assertion = expect(pending).rejects.toThrow('replacement_ml_authority');
          await observed.promise;
          revoked = true;
          release.resolve();
          await assertion;
          expect(existsSync(outputPath)).toBe(false);
          expect(await readFile(sourcePath)).toEqual(original);
          expect(recordAccounting).not.toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success' }));
          expect(recordAccounting).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failure' }));
        } finally {
          release.resolve();
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      },
    );

    it('names the chosen model to the worker and refuses an answer from another one (FL-423)', async () => {
      const fetch = vi.fn().mockImplementation(() => Promise.resolve(answer(result())));
      vi.stubGlobal('fetch', fetch);

      await restore({ modelId: 'realbasicvsr-x4' });
      expect(JSON.parse(String((fetch.mock.calls[0][1].body as FormData).get('request')))).toMatchObject({
        modelId: 'realbasicvsr-x4',
      });

      // left out, the worker uses its own model for the mode
      await rm(outputPath, { force: true });
      await restore();
      expect(JSON.parse(String((fetch.mock.calls[1][1].body as FormData).get('request')))).not.toHaveProperty(
        'modelId',
      );

      await rm(outputPath, { force: true });
      await expect(restore({ modelId: 'seedvr2-3b' })).rejects.toThrow('a different request or model');
      expect(existsSync(outputPath)).toBe(false);
    });

    it('sends a still as an image request with no duration', async () => {
      const fetch = vi.fn().mockResolvedValue(answer(result()));
      vi.stubGlobal('fetch', fetch);
      const still: RestorationInferenceInput = { kind: 'image', path: sourcePath, width: 1024, height: 768 };

      await sut.restore(await admit(), still, options({ upscale: 4, maxWidth: 3840, maxHeight: 2880 }));

      const form = fetch.mock.calls[0][1].body as FormData;
      expect(JSON.parse(String(form.get('request')))).toMatchObject({
        kind: 'image',
        scale: 4,
        maxWidth: 3840,
        maxHeight: 2880,
        source: { width: 1024, height: 768, durationMs: null },
      });
    });

    it.each(['rife-4-25', 'rife-onnx-candidate'])(
      'asks a home restoration worker for Smooth motion using %s',
      async (modelId) => {
        const fingerprint = 'a'.repeat(64);
        const exact = modelId === 'rife-onnx-candidate';
        const fetch = vi.fn().mockResolvedValue(
          answer(
            result({
              mode: 'smooth_motion',
              model: {
                id: modelId,
                family: 'rife',
                mode: 'smooth_motion',
                revision: '0123456789abcdef0123456789abcdef01234567',
                fingerprint,
                weights: [{ role: 'flownet', sha256: 'b'.repeat(64) }],
                qualificationId: 'rife-4-25-2026-09',
              },
            }),
          ),
        );
        vi.stubGlobal('fetch', fetch);
        const selection = await admit(
          { ...mlDestinationStub.lan, workloads: [MlWorkload.Interpolation] },
          false,
          AssetRestorationMode.SmoothMotion,
        );

        const response = await sut.restore(
          selection,
          input(),
          options({
            mode: AssetRestorationMode.SmoothMotion,
            upscale: 1,
            interpolationFactor: 8,
            trailingContextFrame: true,
            modelId,
            ...(exact && { modelFingerprint: fingerprint }),
            maxWidth: 640,
            maxHeight: 360,
          }),
        );

        const form = fetch.mock.calls[0][1].body as FormData;
        expect(JSON.parse(String(form.get('request')))).toMatchObject({
          mode: 'smooth_motion',
          scale: 1,
          interpolationFactor: 8,
          trailingContextFrame: true,
          modelId,
          ...(exact && { modelFingerprint: fingerprint }),
        });
        expect(response.modelVersion).toBe(`0123456789ab+${exact ? fingerprint : fingerprint.slice(0, 12)}`);
      },
    );

    it('never writes over an existing file, the original included', async () => {
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);

      await expect(restore({ outputPath: sourcePath })).rejects.toThrow('never writes over its source');
      await writeFile(outputPath, 'an earlier derivative');
      await expect(restore()).rejects.toThrow(/EEXIST/);

      expect(fetch).not.toHaveBeenCalled();
      expect(await readFile(sourcePath)).toEqual(original);
      expect(await readFile(outputPath, 'utf8')).toBe('an earlier derivative');
    });

    it('refuses a selection that did not come from selectRestorationDestination', async () => {
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      const plainCloud = {
        ...selection(MlDestinationKind.Lan, lanUrl, () => {}, 'lan-token'),
        workload: MlWorkload.RestorationFaithful,
      } as MlSelection as RestorationSelection;

      await expect(restore({}, plainCloud)).rejects.toThrow(/admitted by selectRestorationDestination/);
      await expect(restore({}, { ...(await admit()) })).rejects.toThrow(/admitted by selectRestorationDestination/);
      expect(fetch).not.toHaveBeenCalled();
      expect(existsSync(outputPath)).toBe(false);
    });

    it('fails a Frameleaf Cloud restoration in place: worker protocol mechanics (disclosure policy mocked)', async () => {
      vi.spyOn(cloudDisclosure, 'hasPendingCloudDisclosure').mockReturnValue(false);
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);

      await expect(restore({}, await admit(mlDestinationStub.frameleafCloudConsented, true))).rejects.toBeInstanceOf(
        CloudJobsUnavailableError,
      );
      expect(fetch).not.toHaveBeenCalled();
      expect(existsSync(outputPath)).toBe(false);
    });

    it('refuses a selection admitted for another workload', async () => {
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);

      await expect(restore({ mode: AssetRestorationMode.Creative })).rejects.toThrow(/needs a restoration-creative/);
      expect(fetch).not.toHaveBeenCalled();
    });

    it('reports the worker refusal by code and removes the partial file', async () => {
      const refusal = { code: 'model-unavailable', message: 'no faithful model is available' };
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(refusal, { status: 409 })));

      const error = await restore().catch((error_: unknown) => error_);

      expect(error).toBeInstanceOf(RestorationWorkerError);
      expect((error as RestorationWorkerError).code).toBe(RestorationWorkerErrorCode.ModelUnavailable);
      expect(existsSync(outputPath)).toBe(false);
      expect(recordAccounting).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failure' }));
    });

    it('discards a file that does not match the reported hash', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer(result(), Buffer.from('tampered bytes'))));

      await expect(restore()).rejects.toMatchObject({ code: 'protocol-error' });
      expect(existsSync(outputPath)).toBe(false);
    });

    it('discards an answer for another request', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer(result({ requestId: 'operation-2:restored.mp4' }))));

      await expect(restore()).rejects.toMatchObject({ code: 'protocol-error' });
      expect(existsSync(outputPath)).toBe(false);
    });

    it('does not move the work elsewhere when the destination is unreachable', async () => {
      const fetch = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
      vi.stubGlobal('fetch', fetch);

      await expect(restore()).rejects.toMatchObject({ code: 'unreachable' });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(String(fetch.mock.calls[0][0])).toBe(`${lanUrl}/restoration/restore`);
      expect(existsSync(outputPath)).toBe(false);
    });

    it('reads the restoration report and drops workloads the server does not know', async () => {
      const report = {
        protocol: RESTORATION_PROTOCOL,
        workloads: ['restoration-faithful', 'restoration-teleport'],
        models: [],
        gpus: [{ name: 'GPU', memoryTotalBytes: 25_769_803_776, driverVersion: '550.0' }],
        configurationProblems: [],
        checkedAt: '2026-09-22T12:00:00.000Z',
      };
      const fetch = vi.fn().mockResolvedValue(jsonResponse(report));
      vi.stubGlobal('fetch', fetch);

      const parsed = await sut.getRestorationModels({ url: lanUrl, authToken: 'lan-token' });

      expect(String(fetch.mock.calls[0][0])).toBe(`${lanUrl}/restoration/models`);
      expect(parsed.workloads).toEqual([MlWorkload.RestorationFaithful]);
      expect(parsed.gpus[0].name).toBe('GPU');
    });

    it('says so when the destination does not run the restoration worker', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 404 })));

      await expect(sut.getRestorationModels({ url: localUrl })).rejects.toThrow('does not run the restoration worker');
    });
  });

  describe('subjectMatte (FL-639)', () => {
    const stream = (lines: unknown[]) =>
      new Response(lines.map((line) => JSON.stringify(line)).join('\n') + '\n', {
        status: 200,
        headers: { 'content-type': 'application/x-ndjson' },
      });
    const options = {
      seedKind: 'face' as const,
      seedBox: [0.4, 0.1, 0.6, 0.3] as [number, number, number, number],
      points: [{ frame: 1, x: 0.5, y: 0.5, label: 0 as const }],
      matteWidth: 192,
      matteHeight: 108,
    };

    it('sends the frames and the seed to the named home worker and reads one matte per frame', async () => {
      const fetch = vi
        .fn()
        .mockResolvedValue(
          stream([
            { type: 'progress', done: 0, total: 2, seedBox: [1, 2, 3, 4] },
            { type: 'frame', index: 0, png: Buffer.from('a').toString('base64') },
            { type: 'progress', done: 1, total: 2 },
            { type: 'frame', index: 1, png: Buffer.from('b').toString('base64') },
            { type: 'done' },
          ]),
        );
      vi.stubGlobal('fetch', fetch);
      const frames: Array<[number, string]> = [];
      const progress = vi.fn();
      const usage = vi.fn();
      await sut.subjectMatte(
        selection(MlDestinationKind.Lan, lanUrl, usage),
        [imagePath, imagePath],
        options,
        new AbortController().signal,
        (index, png) => {
          frames.push([index, png.toString()]);
        },
        progress,
      );
      expect(String(fetch.mock.calls[0][0])).toBe(`${lanUrl}/subject-matte`);
      const form = fetch.mock.calls[0][1].body as FormData;
      expect(JSON.parse(form.get('entries') as string)).toEqual({
        'subject-matte': { visual: { modelName: 'frameleaf-florence2-sam2.1', options } },
      });
      expect(form.getAll('frames')).toHaveLength(2);
      expect(frames).toEqual([
        [0, 'a'],
        [1, 'b'],
      ]);
      expect(progress).toHaveBeenLastCalledWith(1, 2);
      expect(usage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success' }));
    });

    it('says when the worker cannot cut out, could not find the subject, or stopped early', async () => {
      const run = () =>
        sut.subjectMatte(
          selection(MlDestinationKind.Local, localUrl),
          [imagePath],
          options,
          new AbortController().signal,
          vi.fn(),
          vi.fn(),
        );
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 404 })));
      await expect(run()).rejects.toBeInstanceOf(CutoutUnavailableError);
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(stream([{ type: 'error', message: 'No subject found in the first frame' }])),
      );
      await expect(run()).rejects.toThrow(new CutoutWorkerError('No subject found in the first frame'));
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(stream([{ type: 'done' }])));
      await expect(run()).rejects.toThrow('stopped before it finished');
    });

    it('never sends frames to Frameleaf Cloud', async () => {
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      await expect(
        sut.subjectMatte(
          {
            ...selection(MlDestinationKind.FrameleafCloud, FRAMELEAF_CLOUD_ENDPOINT.url),
            endpoint: FRAMELEAF_CLOUD_ENDPOINT,
          },
          [imagePath],
          options,
          new AbortController().signal,
          vi.fn(),
          vi.fn(),
        ),
      ).rejects.toBeInstanceOf(CloudJobsUnavailableError);
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  describe('request coalescing and CLIP micro-batching', () => {
    let extraImagePaths: string[];

    beforeEach(async () => {
      extraImagePaths = [];
      for (let i = 0; i < 4; i++) {
        const path = join(tmpdir(), `frameleaf-ml-coalesce-${i}-${randomUUID()}.webp`);
        // Distinct byte lengths so per-image bytesSent accounting is verifiable.
        await writeFile(path, Buffer.alloc(10 + i, i + 1));
        extraImagePaths.push(path);
      }
    });

    afterEach(async () => {
      vi.useRealTimers();
      sut.onModuleDestroy();
      await Promise.all(extraImagePaths.map((path) => rm(path, { force: true })));
    });

    const clipConfig = { ...defaults.machineLearning.clip };
    const faceConfig = { modelName: 'buffalo_l', minScore: 0.7 };
    const ocrConfig = {
      modelName: 'PP-OCRv5_mobile',
      minDetectionScore: 0.5,
      minRecognitionScore: 0.8,
      maxResolution: 736,
    };
    const nsfwConfig = { modelName: 'nsfw-model', threshold: 0.5, device: 'AUTO' };

    it('judges a desktop’s Locked-content score by the threshold here and refuses an answer without one', async () => {
      const answer = (value: unknown) => ({
        ...selection(MlDestinationKind.Local, localUrl, vi.fn()),
        desktopTask: vi.fn().mockResolvedValue(value),
      });
      const check = (value: unknown) => sut.detectNsfw(answer(value) as never, imagePath, nsfwConfig);
      await expect(check({ 'nsfw-detection': { isNsfw: false, score: 0.6, labels: {} } })).resolves.toEqual({
        isNsfw: true,
        score: 0.6,
        labels: {},
      });
      await expect(check({})).rejects.toThrow();
      await expect(check({ 'nsfw-detection': { isNsfw: false } })).rejects.toThrow();
    });

    it('reads a desktop’s spoken words under the identity the index compares', async () => {
      const chosen = {
        ...selection(MlDestinationKind.Local, localUrl, vi.fn()),
        desktopTask: vi.fn().mockResolvedValue({
          info: {
            type: 'info',
            model: 'the-worker-name',
            fingerprint: 'a'.repeat(64),
            language: 'en',
            languageProbability: 1,
            duration: 2,
          },
          segments: [{ type: 'segment', start: 0, end: 1, text: 'hello', words: [] }],
        }),
      } as never;
      const identity = await sut.transcriptionIdentity(chosen, 'parakeet-auto');
      const segments = vi.fn();
      const { info } = await sut.transcribe(
        chosen,
        imagePath,
        { language: null, modelName: 'parakeet-auto' },
        new AbortController().signal,
        segments,
      );
      expect(info).toMatchObject({ ...identity, language: 'en' });
      expect(segments).toHaveBeenCalledWith(expect.objectContaining({ text: 'hello' }));
    });

    it('saves a desktop’s music whether its length is beside the sound or in the upload’s details', async () => {
      const wav = `${imagePath}.wav`;
      extraImagePaths.push(wav);
      const base64 = Buffer.from('sound').toString('base64');
      const make = (value: unknown) =>
        sut.generateMusic(
          {
            ...selection(MlDestinationKind.Local, localUrl, vi.fn()),
            desktopTask: vi.fn().mockResolvedValue(value),
          } as never,
          { prompt: 'calm piano', durationSeconds: 3, seed: 1 },
          wav,
          new AbortController().signal,
          vi.fn(),
        );
      await expect(make({ base64, seconds: 3 })).resolves.toEqual({ seconds: 3 });
      await expect(make({ base64, metadata: { seconds: 4 } })).resolves.toEqual({ seconds: 4 });
      await expect(make({ base64 })).rejects.toThrow();
    });

    it('coalesces concurrent clip, face, ocr, and nsfw tasks on the same photo into one /predict call', async () => {
      const fetch = vi.fn().mockImplementation(() =>
        Promise.resolve(
          jsonResponse({
            imageWidth: 640,
            imageHeight: 480,
            [ModelTask.SEARCH]: '[0.1,0.2,0.3]',
            [ModelTask.FACIAL_RECOGNITION]: [
              { boundingBox: { x1: 1, y1: 2, x2: 30, y2: 40 }, embedding: '[0.4,0.5]', score: 0.99 },
            ],
            [ModelTask.OCR]: { text: ['HELLO'], box: [0, 0, 10, 10], boxScore: [0.95], textScore: [0.98] },
            [ModelTask.NSFW_DETECTION]: { isNsfw: false, score: 0.02, labels: { normal: 0.98, nsfw: 0.02 } },
          }),
        ),
      );
      vi.stubGlobal('fetch', fetch);

      const records = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
      const [clip, faces, ocr, nsfw] = await Promise.all([
        sut.encodeImage(selection(MlDestinationKind.Local, localUrl, records[0]), imagePath, clipConfig),
        sut.detectFaces(selection(MlDestinationKind.Local, localUrl, records[1]), imagePath, faceConfig),
        sut.ocr(selection(MlDestinationKind.Local, localUrl, records[2]), imagePath, ocrConfig),
        sut.detectNsfw(selection(MlDestinationKind.Local, localUrl, records[3]), imagePath, nsfwConfig),
      ]);

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(String(fetch.mock.calls[0][0])).toBe(`${localUrl}/predict`);
      const entries = JSON.parse(String((fetch.mock.calls[0][1].body as FormData).get('entries')));
      expect(Object.keys(entries).sort()).toEqual(
        [ModelTask.SEARCH, ModelTask.FACIAL_RECOGNITION, ModelTask.OCR, ModelTask.NSFW_DETECTION].sort(),
      );

      expect(clip).toEqual(keyed('[0.1,0.2,0.3]'));
      expect(faces).toEqual({
        imageWidth: 640,
        imageHeight: 480,
        faces: [{ boundingBox: { x1: 1, y1: 2, x2: 30, y2: 40 }, embedding: '[0.4,0.5]', score: 0.99 }],
      });
      expect(ocr).toEqual({ text: ['HELLO'], box: [0, 0, 10, 10], boxScore: [0.95], textScore: [0.98] });
      expect(nsfw).toEqual({ isNsfw: false, score: 0.02, labels: { normal: 0.98, nsfw: 0.02 } });

      let totalBytesSent = 0;
      for (const record of records) {
        expect(record).toHaveBeenCalledTimes(1);
        expect(record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success' }));
        totalBytesSent += (record.mock.calls[0][0] as MlUsage).bytesSent;
      }
      expect(totalBytesSent).toBe(4);
    });

    it('isolates per-task failures when a coalesced same-image /predict call returns 500', async () => {
      const fetch = vi.fn().mockImplementation((_url: URL | string, init: RequestInit) => {
        const entries = JSON.parse(String((init.body as FormData).get('entries')));
        const keys = Object.keys(entries);
        // Merged request fails because OCR is broken; individual CLIP and Face succeed, OCR fails.
        if (keys.length > 1 || keys.includes(ModelTask.OCR)) {
          return Promise.resolve(new Response('ocr model failed', { status: 500, statusText: 'Internal Error' }));
        }
        if (keys.includes(ModelTask.SEARCH)) {
          return Promise.resolve(jsonResponse({ imageWidth: 100, imageHeight: 80, [ModelTask.SEARCH]: '[0.7,0.8]' }));
        }
        return Promise.resolve(jsonResponse({ imageWidth: 100, imageHeight: 80, [ModelTask.FACIAL_RECOGNITION]: [] }));
      });
      vi.stubGlobal('fetch', fetch);

      const clipRecord = vi.fn();
      const faceRecord = vi.fn();
      const ocrRecord = vi.fn();

      const results = await Promise.allSettled([
        sut.encodeImage(selection(MlDestinationKind.Local, localUrl, clipRecord), imagePath, clipConfig),
        sut.detectFaces(selection(MlDestinationKind.Local, localUrl, faceRecord), imagePath, faceConfig),
        sut.ocr(selection(MlDestinationKind.Local, localUrl, ocrRecord), imagePath, ocrConfig),
      ]);

      expect(results[0]).toEqual({ status: 'fulfilled', value: keyed('[0.7,0.8]') });
      expect(results[1]).toEqual({ status: 'fulfilled', value: { imageWidth: 100, imageHeight: 80, faces: [] } });
      expect(results[2].status).toBe('rejected');
      expect((results[2] as PromiseRejectedResult).reason).toMatchObject({
        message: expect.stringMatching(/failed with status 500/),
      });

      // 1 merged attempt + 3 individual fallbacks; failed batch attempt is recorded before replay.
      expect(fetch).toHaveBeenCalledTimes(4);
      expect(clipRecord).toHaveBeenCalledTimes(2);
      expect(clipRecord).toHaveBeenNthCalledWith(1, expect.objectContaining({ outcome: 'failure' }));
      expect(clipRecord).toHaveBeenNthCalledWith(2, expect.objectContaining({ outcome: 'success' }));
      expect(faceRecord).toHaveBeenCalledTimes(2);
      expect(faceRecord).toHaveBeenNthCalledWith(1, expect.objectContaining({ outcome: 'failure' }));
      expect(faceRecord).toHaveBeenNthCalledWith(2, expect.objectContaining({ outcome: 'success' }));
      expect(ocrRecord).toHaveBeenCalledTimes(2);
      expect(ocrRecord).toHaveBeenNthCalledWith(1, expect.objectContaining({ outcome: 'failure' }));
      expect(ocrRecord).toHaveBeenNthCalledWith(2, expect.objectContaining({ outcome: 'failure' }));
    });

    it('falls back only for a task missing from a 200 coalesced response without re-running healthy tasks', async () => {
      const fetch = vi.fn().mockImplementation((_url: URL | string, init: RequestInit) => {
        const entries = JSON.parse(String((init.body as FormData).get('entries')));
        const keys = Object.keys(entries);
        if (keys.length > 1) {
          // Worker answered only clip, omitting ocr.
          return Promise.resolve(jsonResponse({ imageWidth: 100, imageHeight: 80, [ModelTask.SEARCH]: '[0.9]' }));
        }
        return Promise.resolve(
          jsonResponse({
            imageWidth: 100,
            imageHeight: 80,
            [ModelTask.OCR]: { text: ['RETRY'], box: [], boxScore: [], textScore: [] },
          }),
        );
      });
      vi.stubGlobal('fetch', fetch);

      const clipRecord = vi.fn();
      const ocrRecord = vi.fn();
      const [clip, ocr] = await Promise.all([
        sut.encodeImage(selection(MlDestinationKind.Local, localUrl, clipRecord), imagePath, clipConfig),
        sut.ocr(selection(MlDestinationKind.Local, localUrl, ocrRecord), imagePath, ocrConfig),
      ]);

      expect(clip).toEqual(keyed('[0.9]'));
      expect(ocr.text).toEqual(['RETRY']);
      // 1 merged + 1 solo fallback for OCR only (clip was NOT re-sent).
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(clipRecord).toHaveBeenCalledTimes(1);
      expect(clipRecord).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success' }));
      // OCR records its failed merged attempt share before succeeding on individual replay.
      expect(ocrRecord).toHaveBeenCalledTimes(2);
      expect(ocrRecord).toHaveBeenNthCalledWith(1, expect.objectContaining({ outcome: 'failure' }));
      expect(ocrRecord).toHaveBeenNthCalledWith(2, expect.objectContaining({ outcome: 'success' }));
    });

    it('never coalesces duplicate top-level task keys on the same photo or different auth tokens', async () => {
      const fetch = vi.fn().mockImplementation(() =>
        Promise.resolve(
          jsonResponse({
            imageWidth: 100,
            imageHeight: 80,
            [ModelTask.FACIAL_RECOGNITION]: [],
            [ModelTask.SEARCH]: '[0.1]',
          }),
        ),
      );
      vi.stubGlobal('fetch', fetch);

      await Promise.all([
        sut.detectFaces(selection(MlDestinationKind.Local, localUrl), imagePath, { modelName: 'm1', minScore: 0.5 }),
        sut.detectFaces(selection(MlDestinationKind.Local, localUrl), imagePath, { modelName: 'm2', minScore: 0.8 }),
      ]);
      expect(fetch).toHaveBeenCalledTimes(2);

      fetch.mockClear();
      await Promise.all([
        sut.encodeImage(
          selection(MlDestinationKind.Lan, lanUrl, () => {}, 'token-a'),
          imagePath,
          clipConfig,
        ),
        sut.detectFaces(
          selection(MlDestinationKind.Lan, lanUrl, () => {}, 'token-b'),
          imagePath,
          faceConfig,
        ),
      ]);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls.map(([, init]) => (init.headers as Record<string, string>).Authorization).sort()).toEqual(
        ['Bearer token-a', 'Bearer token-b'],
      );
    });

    it('reauthorizes each coalesced caller independently after a merged response arrives', async () => {
      let revoked = false;
      const gate = Promise.withResolvers<void>();
      const fetch = vi.fn().mockImplementation(async () => {
        await gate.promise;
        return jsonResponse({
          imageWidth: 100,
          imageHeight: 80,
          [ModelTask.SEARCH]: '[0.1]',
          [ModelTask.OCR]: { text: ['OK'], box: [], boxScore: [], textScore: [] },
        });
      });
      vi.stubGlobal('fetch', fetch);

      const clipRecord = vi.fn();
      const ocrRecord = vi.fn();
      const clipSel = selection(MlDestinationKind.Local, localUrl, clipRecord);
      const ocrSel = selection(MlDestinationKind.Local, localUrl, ocrRecord);
      ocrSel.endpoint.assertAuthority = () =>
        revoked ? Promise.reject(new Error('authority-revoked')) : Promise.resolve();

      const pending = Promise.allSettled([
        sut.encodeImage(clipSel, imagePath, clipConfig),
        sut.ocr(ocrSel, imagePath, ocrConfig),
      ]);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      revoked = true;
      gate.resolve();

      const [clipRes, ocrRes] = await pending;
      expect(clipRes).toEqual({ status: 'fulfilled', value: keyed('[0.1]') });
      expect(ocrRes.status).toBe('rejected');
      expect((ocrRes as PromiseRejectedResult).reason).toMatchObject({
        message: expect.stringContaining('authority-revoked'),
      });
      expect(clipRecord).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success' }));
      expect(ocrRecord).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failure' }));
    });

    it('micro-batches concurrent distinct-image encodeImage calls into one /predict-batch request preserving order', async () => {
      const fetch = vi.fn().mockImplementation((_url: URL | string, init: RequestInit) => {
        const blobs = (init.body as FormData).getAll('images') as Blob[];
        return Promise.resolve(
          jsonResponse({
            results: blobs.map((blob) => ({
              [ModelTask.SEARCH]: `[size:${blob.size}]`,
              imageWidth: 10,
              imageHeight: 10,
            })),
          }),
        );
      });
      vi.stubGlobal('fetch', fetch);

      const records = extraImagePaths.map(() => vi.fn());
      const embeddings = await Promise.all(
        extraImagePaths.map((path, index) =>
          sut.encodeImage(selection(MlDestinationKind.Local, localUrl, records[index]), path, clipConfig),
        ),
      );

      expect(embeddings).toEqual([keyed('[size:10]'), keyed('[size:11]'), keyed('[size:12]'), keyed('[size:13]')]);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(String(fetch.mock.calls[0][0])).toBe(`${localUrl}/predict-batch`);
      const form = fetch.mock.calls[0][1].body as FormData;
      expect(form.getAll('images')).toHaveLength(4);
      for (const [index, record] of records.entries()) {
        expect(record).toHaveBeenCalledTimes(1);
        expect(record).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success', bytesSent: 10 + index }));
      }
    });

    it.each([404, 405])(
      'falls back to individual /predict on /predict-batch %i and remembers batchUnsupported for concurrent encodeImage',
      async (status) => {
        const fetch = vi.fn().mockImplementation((url: URL | string) => {
          if (String(url).endsWith('/predict-batch')) {
            return Promise.resolve(new Response('Not Found', { status }));
          }
          return Promise.resolve(jsonResponse({ [ModelTask.SEARCH]: '[0.5]', imageWidth: 10, imageHeight: 10 }));
        });
        vi.stubGlobal('fetch', fetch);

        const first = await Promise.all(
          extraImagePaths
            .slice(0, 3)
            .map((path) => sut.encodeImage(selection(MlDestinationKind.Lan, lanUrl), path, clipConfig)),
        );
        expect(first).toEqual([keyed('[0.5]'), keyed('[0.5]'), keyed('[0.5]')]);
        expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
          `${lanUrl}/predict-batch`,
          `${lanUrl}/predict`,
          `${lanUrl}/predict`,
          `${lanUrl}/predict`,
        ]);

        fetch.mockClear();
        const second = await Promise.all(
          extraImagePaths
            .slice(0, 3)
            .map((path) => sut.encodeImage(selection(MlDestinationKind.Lan, lanUrl), path, clipConfig)),
        );
        expect(second).toEqual([keyed('[0.5]'), keyed('[0.5]'), keyed('[0.5]')]);
        expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
          `${lanUrl}/predict`,
          `${lanUrl}/predict`,
          `${lanUrl}/predict`,
        ]);
      },
    );

    it('isolates 1 corrupt image in a concurrent CLIP micro-batch so 3 healthy images still succeed', async () => {
      const fetch = vi.fn().mockImplementation((url: URL | string, init: RequestInit) => {
        if (String(url).endsWith('/predict-batch')) {
          return Promise.resolve(
            new Response('Batch contains an invalid image', { status: 400, statusText: 'Bad Request' }),
          );
        }
        const image = (init.body as FormData).get('image') as Blob;
        // Image index 1 has length 11 (corrupt); images 0, 2, 3 have lengths 10, 12, 13 (healthy).
        if (image.size === 11) {
          return Promise.resolve(new Response('Invalid image', { status: 400, statusText: 'Bad Request' }));
        }
        return Promise.resolve(
          jsonResponse({ [ModelTask.SEARCH]: `[size:${image.size}]`, imageWidth: 10, imageHeight: 10 }),
        );
      });
      vi.stubGlobal('fetch', fetch);

      const records = extraImagePaths.map(() => vi.fn());
      const settled = await Promise.allSettled(
        extraImagePaths.map((path, index) =>
          sut.encodeImage(selection(MlDestinationKind.Local, localUrl, records[index]), path, clipConfig),
        ),
      );

      expect(settled[0]).toEqual({ status: 'fulfilled', value: keyed('[size:10]') });
      expect(settled[1].status).toBe('rejected');
      expect((settled[1] as PromiseRejectedResult).reason).toMatchObject({
        message: expect.stringMatching(/failed with status 400/),
      });
      expect(settled[2]).toEqual({ status: 'fulfilled', value: keyed('[size:12]') });
      expect(settled[3]).toEqual({ status: 'fulfilled', value: keyed('[size:13]') });

      // 1 failed batch + 4 individual fallbacks.
      expect(fetch).toHaveBeenCalledTimes(5);
      expect(records[0]).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success' }));
      expect(records[1]).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failure' }));
      expect(records[2]).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success' }));
      expect(records[3]).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success' }));
    });

    it('propagates 503 ml_worker_busy to every caller queue context without fanning out retries', async () => {
      const fetch = vi.fn().mockResolvedValue(jsonResponse({ detail: 'ml_worker_busy' }, 503));
      vi.stubGlobal('fetch', fetch);

      const ctxA = {
        claim: { data: {}, safeToRetry: true },
        signal: new AbortController().signal,
      } as QueueExecution;
      const ctxB = {
        claim: { data: {}, safeToRetry: true },
        signal: new AbortController().signal,
      } as QueueExecution;

      const settled = await Promise.allSettled([
        queueExecution.run(ctxA, () =>
          sut.encodeImage(selection(MlDestinationKind.Local, localUrl), extraImagePaths[0], clipConfig),
        ),
        queueExecution.run(ctxB, () =>
          sut.encodeImage(selection(MlDestinationKind.Local, localUrl), extraImagePaths[1], clipConfig),
        ),
      ]);

      expect(settled.every((item) => item.status === 'rejected')).toBe(true);
      expect(ctxA.dependencyReason).toBe('destination-capacity');
      expect(ctxB.dependencyReason).toBe('destination-capacity');
      // Must NOT fan out retries against an already-full worker.
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('resolves isolated and concurrent calls under vi.useFakeTimers() with zero delay', async () => {
      vi.useFakeTimers();
      const fetch = vi.fn().mockImplementation((url: URL | string) => {
        if (String(url).endsWith('/predict-batch')) {
          return Promise.resolve(
            jsonResponse({
              results: [
                { [ModelTask.SEARCH]: '[a]', imageWidth: 10, imageHeight: 10 },
                { [ModelTask.SEARCH]: '[b]', imageWidth: 10, imageHeight: 10 },
              ],
            }),
          );
        }
        return Promise.resolve(jsonResponse({ [ModelTask.SEARCH]: '[solo]', imageWidth: 10, imageHeight: 10 }));
      });
      vi.stubGlobal('fetch', fetch);

      await expect(
        sut.encodeImage(selection(MlDestinationKind.Local, localUrl), extraImagePaths[0], clipConfig),
      ).resolves.toEqual(keyed('[solo]'));
      await expect(
        Promise.all([
          sut.encodeImage(selection(MlDestinationKind.Local, localUrl), extraImagePaths[0], clipConfig),
          sut.encodeImage(selection(MlDestinationKind.Local, localUrl), extraImagePaths[1], clipConfig),
        ]),
      ).resolves.toEqual([keyed('[a]'), keyed('[b]')]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('never coalesces desktop, cloud, or admitted-profile bound CLIP requests', async () => {
      const desktopFace = vi.fn().mockResolvedValue({ imageWidth: 10, imageHeight: 10, 'facial-recognition': [] });
      const desktopOcr = vi.fn().mockResolvedValue({
        imageWidth: 10,
        imageHeight: 10,
        ocr: { text: [], box: [], boxScore: [], textScore: [] },
      });
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);

      await Promise.all([
        sut.detectFaces({ ...selection(MlDestinationKind.Local, localUrl), desktopFace }, imagePath, faceConfig),
        sut.ocr({ ...selection(MlDestinationKind.Local, localUrl), desktopOcr }, imagePath, ocrConfig),
      ]);
      expect(desktopFace).toHaveBeenCalledTimes(1);
      expect(desktopOcr).toHaveBeenCalledTimes(1);
      expect(fetch).not.toHaveBeenCalled();

      desktopFace.mockClear();
      await sut.detectFaces({ ...selection(MlDestinationKind.Local, localUrl), desktopFace }, imagePath, {
        ...faceConfig,
        eyeScores: true,
      });
      expect(desktopFace).toHaveBeenCalledWith(
        { imagePath },
        expect.anything(),
        expect.objectContaining({ recognition: { eyeScores: true } }),
      );

      const eyeFetch = vi.fn().mockImplementation(() =>
        Promise.resolve(
          jsonResponse({
            imageWidth: 100,
            imageHeight: 80,
            [ModelTask.FACIAL_RECOGNITION]: [
              {
                boundingBox: { x1: 1, y1: 2, x2: 30, y2: 40 },
                embedding: '[0.4,0.5]',
                score: 0.99,
                eyesOpen: 0.91,
                eyeSharpness: 0.72,
              },
              {
                boundingBox: { x1: 35, y1: 2, x2: 65, y2: 40 },
                embedding: '[0.6,0.7]',
                score: 0.95,
                eyesOpen: 1.5,
                eyeSharpness: 0.4,
              },
            ],
          }),
        ),
      );
      vi.stubGlobal('fetch', eyeFetch);
      const inlineResult = await sut.detectFaces(selection(MlDestinationKind.Local, localUrl), imagePath, {
        ...faceConfig,
        eyeScores: true,
      });
      const sentEntries = JSON.parse(String((eyeFetch.mock.calls[0][1].body as FormData).get('entries')));
      expect(sentEntries[ModelTask.FACIAL_RECOGNITION].recognition.options).toEqual({ eyeScores: true });
      expect(inlineResult.faces[0]).toMatchObject({ eyesOpen: 0.91, eyeSharpness: 0.72 });
      expect(inlineResult.faces[1]).not.toHaveProperty('eyesOpen');
      expect(inlineResult.faces[1]).not.toHaveProperty('eyeSharpness');

      // When eyeScores was not requested, strip any unsolicited eye-score fields returned by HTTP workers.
      const unrequestedResult = await sut.detectFaces(
        selection(MlDestinationKind.Local, localUrl),
        imagePath,
        faceConfig,
      );
      expect(unrequestedResult.faces[0]).not.toHaveProperty('eyesOpen');
      expect(unrequestedResult.faces[0]).not.toHaveProperty('eyeSharpness');

      // When an HTTP worker fails with 503 because the optional landmark model could not load, retry without eyeScores.
      const fallbackFetch = vi
        .fn()
        .mockResolvedValueOnce(Response.json({ detail: 'landmark unavailable' }, { status: 503 }))
        .mockResolvedValueOnce(
          jsonResponse({
            imageWidth: 100,
            imageHeight: 80,
            [ModelTask.FACIAL_RECOGNITION]: [
              { boundingBox: { x1: 1, y1: 2, x2: 30, y2: 40 }, embedding: '[0.4,0.5]', score: 0.99 },
            ],
          }),
        );
      vi.stubGlobal('fetch', fallbackFetch);
      const fallbackResult = await sut.detectFaces(selection(MlDestinationKind.Local, localUrl), imagePath, {
        ...faceConfig,
        eyeScores: true,
      });
      expect(fallbackFetch).toHaveBeenCalledTimes(2);
      const retryEntries = JSON.parse(String((fallbackFetch.mock.calls[1][1].body as FormData).get('entries')));
      expect(retryEntries[ModelTask.FACIAL_RECOGNITION].recognition.options).toBeUndefined();
      expect(fallbackResult.faces).toHaveLength(1);
      vi.stubGlobal('fetch', fetch);

      const cloud: MlSelection = {
        destinationId: 'destination-frameleaf-cloud',
        kind: MlDestinationKind.FrameleafCloud,
        workload: MlWorkload.Clip,
        endpoint: FRAMELEAF_CLOUD_ENDPOINT,
        record: vi.fn(),
      };
      await expect(
        Promise.all([
          sut.encodeImage(cloud, extraImagePaths[0], clipConfig),
          sut.encodeImage(cloud, extraImagePaths[1], clipConfig),
        ]),
      ).rejects.toBeInstanceOf(CloudJobsUnavailableError);
      expect(fetch).not.toHaveBeenCalled();

      // Admitted desktop CLIP profile always routes to /predict-bound, never /predict-batch.
      const imageProfile = parseDesktopModelCatalogue(
        JSON.parse(readFileSync(new URL('../../resources/desktop/model-catalogue.json', import.meta.url), 'utf8')),
      ).profiles.find((profile) => profile.workload === 'clip' && profile.spec.fixtureKind === 'image')!;
      const boundEmbedding = JSON.stringify(Array.from({ length: imageProfile.embeddingDimensions! }, () => 0.1));
      const boundFetch = vi.fn().mockImplementation(() =>
        Promise.resolve(
          jsonResponse({
            protocolVersion: 1,
            modelKey: imageProfile.modelKey,
            preprocessingSha256: imageProfile.spec.preprocessingSha256,
            result: { imageWidth: 10, imageHeight: 10, clip: boundEmbedding },
          }),
        ),
      );
      vi.stubGlobal('fetch', boundFetch);
      const clipIndex = {
        selectProfile: vi.fn().mockResolvedValue({ binding: { revisionId: 'rev-1' }, profile: imageProfile }),
        assertCurrent: vi.fn().mockResolvedValue(undefined),
        getActive: vi.fn().mockResolvedValue(undefined),
      } as unknown as DesktopClipIndexRepository;
      const boundRepo = new MachineLearningRepository(
        LoggingRepository.create(),
        undefined,
        undefined,
        undefined,
        clipIndex,
      );
      boundRepo.setup({ ...defaults.machineLearning, urls: [localUrl] });

      const clipSel = { ...selection(MlDestinationKind.Local, localUrl), workload: MlWorkload.Clip };
      await Promise.all([
        boundRepo.encodeImage(clipSel, extraImagePaths[0], clipConfig),
        boundRepo.encodeImage(clipSel, extraImagePaths[1], clipConfig),
      ]);
      expect(boundFetch.mock.calls.map(([url]) => String(url))).toEqual([
        `${localUrl}/predict-bound`,
        `${localUrl}/predict-bound`,
      ]);
      boundRepo.onModuleDestroy();
    });

    it('rechecks authority after file I/O and prevents upload when revoked during reads or singleton fallback', async () => {
      const fetch = vi
        .fn()
        .mockResolvedValue(jsonResponse({ [ModelTask.SEARCH]: '[0.1]', imageWidth: 10, imageHeight: 10 }));
      vi.stubGlobal('fetch', fetch);

      let revoked = false;
      const readSpy = vi.spyOn(lockedRead, 'readPlainFile').mockImplementation(() => {
        revoked = true;
        return Promise.resolve(Buffer.alloc(10, 1));
      });
      try {
        const selA = selection(MlDestinationKind.Local, localUrl);
        const selB = selection(MlDestinationKind.Local, localUrl);
        selA.endpoint.assertAuthority = () =>
          revoked ? Promise.reject(new Error('revoked-during-read')) : Promise.resolve();
        selB.endpoint.assertAuthority = () =>
          revoked ? Promise.reject(new Error('revoked-during-read')) : Promise.resolve();

        const settled = await Promise.allSettled([
          sut.encodeImage(selA, extraImagePaths[0], clipConfig),
          sut.encodeImage(selB, extraImagePaths[1], clipConfig),
        ]);

        expect(settled.every((item) => item.status === 'rejected')).toBe(true);
        expect(fetch).not.toHaveBeenCalled();

        // Singleton fallback also rechecks authority right before upload and records 0 bytesSent.
        revoked = false;
        let authCalls = 0;
        const recordD = vi.fn();
        const selC = selection(MlDestinationKind.Local, localUrl);
        const selD = selection(MlDestinationKind.Local, localUrl, recordD);
        selC.endpoint.assertAuthority = () => Promise.reject(new Error('revoked-c'));
        selD.endpoint.assertAuthority = () => {
          authCalls++;
          // First check passes during batch prep; second check (inside predictDirect after file read) revokes.
          return authCalls >= 2 ? Promise.reject(new Error('revoked-on-singleton-fallback')) : Promise.resolve();
        };

        const fallbackSettled = await Promise.allSettled([
          sut.encodeImage(selC, extraImagePaths[0], clipConfig),
          sut.encodeImage(selD, extraImagePaths[1], clipConfig),
        ]);
        expect(fallbackSettled.every((item) => item.status === 'rejected')).toBe(true);
        expect(recordD).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failure', bytesSent: 0 }));
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        readSpy.mockRestore();
      }
    });

    it('keeps caller cancellation active through post-response authority waits', async () => {
      const fetch = vi.fn().mockResolvedValue(
        jsonResponse({
          results: [
            { [ModelTask.SEARCH]: '[a]', imageWidth: 10, imageHeight: 10 },
            { [ModelTask.SEARCH]: '[b]', imageWidth: 10, imageHeight: 10 },
          ],
        }),
      );
      vi.stubGlobal('fetch', fetch);

      const authGateB = Promise.withResolvers<void>();
      let authCallsB = 0;
      const recordA = vi.fn();
      const recordB = vi.fn();
      const selA = selection(MlDestinationKind.Local, localUrl, recordA);
      const selB = selection(MlDestinationKind.Local, localUrl, recordB);
      selB.endpoint.assertAuthority = async () => {
        authCallsB++;
        if (authCallsB === 2) {
          await authGateB.promise;
        }
      };

      const abortB = new AbortController();
      const ctxB = { claim: { data: {}, safeToRetry: true }, signal: abortB.signal } as QueueExecution;

      const pending = Promise.allSettled([
        sut.encodeImage(selA, extraImagePaths[0], clipConfig),
        queueExecution.run(ctxB, () => sut.encodeImage(selB, extraImagePaths[1], clipConfig)),
      ]);

      await vi.waitFor(() => expect(authCallsB).toBe(2));
      abortB.abort(new Error('canceled-during-post-auth'));
      authGateB.resolve();

      const [resA, resB] = await pending;
      expect(resA).toEqual({ status: 'fulfilled', value: keyed('[a]') });
      expect(resB.status).toBe('rejected');
      expect(recordA).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success' }));
      expect(recordB).toHaveBeenCalledTimes(1);
      expect(recordB).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'failure' }));
    });

    it('settles a canceled CLIP caller immediately while a sibling file read is still pending', async () => {
      const fetch = vi
        .fn()
        .mockResolvedValue(jsonResponse({ [ModelTask.SEARCH]: '[a]', imageWidth: 10, imageHeight: 10 }));
      vi.stubGlobal('fetch', fetch);

      const slowReadGate = Promise.withResolvers<void>();
      const originalReadPlainFile = lockedRead.readPlainFile;
      const readSpy = vi.spyOn(lockedRead, 'readPlainFile').mockImplementation(async (path) => {
        if (path === extraImagePaths[0]) {
          await slowReadGate.promise;
        }
        return originalReadPlainFile(path);
      });
      try {
        const abortB = new AbortController();
        const ctxB = { claim: { data: {}, safeToRetry: true }, signal: abortB.signal } as QueueExecution;

        const promiseA = sut.encodeImage(selection(MlDestinationKind.Local, localUrl), extraImagePaths[0], clipConfig);
        const promiseB = queueExecution.run(ctxB, () =>
          sut.encodeImage(selection(MlDestinationKind.Local, localUrl), extraImagePaths[1], clipConfig),
        );

        await vi.waitFor(() => expect(readSpy).toHaveBeenCalledWith(extraImagePaths[0]));
        abortB.abort(new Error('canceled-during-sibling-read'));
        // B must settle immediately without waiting for A's slow file read.
        await expect(promiseB).rejects.toThrow('canceled-during-sibling-read');

        slowReadGate.resolve();
        await expect(promiseA).resolves.toEqual(keyed('[a]'));
      } finally {
        slowReadGate.resolve();
        readSpy.mockRestore();
      }
    });

    it('checks caller authority concurrently before reporting 503 ml_worker_busy on coalesced batches', async () => {
      let revokedB = false;
      const fetch = vi.fn().mockImplementation(() => {
        revokedB = true;
        return Promise.resolve(jsonResponse({ detail: 'ml_worker_busy' }, 503));
      });
      vi.stubGlobal('fetch', fetch);

      const slowAuthA = Promise.withResolvers<void>();
      let authCallsA = 0;
      const ctxA = { claim: { data: {}, safeToRetry: true }, signal: new AbortController().signal } as QueueExecution;
      const ctxB = { claim: { data: {}, safeToRetry: true }, signal: new AbortController().signal } as QueueExecution;
      const ctxC = { claim: { data: {}, safeToRetry: true }, signal: new AbortController().signal } as QueueExecution;
      const selA = selection(MlDestinationKind.Local, localUrl);
      const selB = selection(MlDestinationKind.Local, localUrl);
      const selC = selection(MlDestinationKind.Local, localUrl);
      selA.endpoint.assertAuthority = async () => {
        authCallsA++;
        if (authCallsA === 2) {
          await slowAuthA.promise;
        }
      };
      selB.endpoint.assertAuthority = () =>
        revokedB ? Promise.reject(new Error('authority-revoked-before-busy')) : Promise.resolve();

      const promiseA = queueExecution.run(ctxA, () => sut.encodeImage(selA, extraImagePaths[0], clipConfig));
      const promiseB = queueExecution.run(ctxB, () => sut.encodeImage(selB, extraImagePaths[1], clipConfig));
      const promiseC = queueExecution.run(ctxC, () => sut.encodeImage(selC, extraImagePaths[2], clipConfig));

      // B (revoked) and C (busy) must settle immediately without waiting for A's pending authority check.
      await expect(promiseB).rejects.toThrow('authority-revoked-before-busy');
      await expect(promiseC).rejects.toThrow();
      expect(ctxB.dependencyReason).toBeUndefined();
      expect(ctxC.dependencyReason).toBe('destination-capacity');

      slowAuthA.resolve();
      await expect(promiseA).rejects.toThrow();
      expect(ctxA.dependencyReason).toBe('destination-capacity');
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('does not defer a healthy leader CLIP job when a sibling image fails with LockedKeyUnavailableError', async () => {
      const fetch = vi
        .fn()
        .mockResolvedValue(jsonResponse({ [ModelTask.SEARCH]: '[healthy]', imageWidth: 10, imageHeight: 10 }));
      vi.stubGlobal('fetch', fetch);

      const originalReadPlainFile = lockedRead.readPlainFile;
      const readSpy = vi.spyOn(lockedRead, 'readPlainFile').mockImplementation(async (path) => {
        if (path === extraImagePaths[1]) {
          const error = new lockedRead.LockedKeyUnavailableError(['owner-b']);
          lockedRead.deferForLockedKey(error);
          throw error;
        }
        return originalReadPlainFile(path);
      });
      try {
        const ctxA = {
          claim: { id: 'job-a', attempt: 1, data: {}, safeToRetry: true },
          signal: new AbortController().signal,
        } as unknown as QueueExecution;
        const ctxB = {
          claim: { id: 'job-b', attempt: 1, data: {}, safeToRetry: true },
          signal: new AbortController().signal,
        } as unknown as QueueExecution;

        const [resA, resB] = await Promise.allSettled([
          queueExecution.run(ctxA, () =>
            sut.encodeImage(selection(MlDestinationKind.Local, localUrl), extraImagePaths[0], clipConfig),
          ),
          queueExecution.run(ctxB, () =>
            sut.encodeImage(selection(MlDestinationKind.Local, localUrl), extraImagePaths[1], clipConfig),
          ),
        ]);

        expect(resA).toEqual({ status: 'fulfilled', value: keyed('[healthy]') });
        expect(resB.status).toBe('rejected');
        expect((resB as PromiseRejectedResult).reason).toBeInstanceOf(lockedRead.LockedKeyUnavailableError);
        expect(ctxA.dependencyReason).toBeUndefined();
        expect(ctxB.dependencyReason).toBe('locked-key-unavailable');
      } finally {
        readSpy.mockRestore();
        lockedRead.clearLockedDeferrals();
      }
    });

    it('excludes a CLIP image canceled during sibling file I/O before dispatching /predict-batch', async () => {
      const fetch = vi.fn().mockImplementation((_url: URL | string, init: RequestInit) => {
        const blobs = (init.body as FormData).getAll('images') as Blob[];
        return Promise.resolve(
          jsonResponse({
            results: blobs.map((blob) => ({
              [ModelTask.SEARCH]: `[size:${blob.size}]`,
              imageWidth: 10,
              imageHeight: 10,
            })),
          }),
        );
      });
      vi.stubGlobal('fetch', fetch);

      const abortB = new AbortController();
      const originalReadPlainFile = lockedRead.readPlainFile;
      const readSpy = vi.spyOn(lockedRead, 'readPlainFile').mockImplementation(async (path) => {
        const buf = await originalReadPlainFile(path);
        if (path === extraImagePaths[2]) {
          // Caller B aborts while C's image is being read (after B's image was already read).
          abortB.abort(new Error('canceled-before-dispatch'));
        }
        return buf;
      });
      try {
        const ctxB = { claim: { data: {}, safeToRetry: true }, signal: abortB.signal } as QueueExecution;
        const [resA, resB, resC] = await Promise.allSettled([
          sut.encodeImage(selection(MlDestinationKind.Local, localUrl), extraImagePaths[0], clipConfig),
          queueExecution.run(ctxB, () =>
            sut.encodeImage(selection(MlDestinationKind.Local, localUrl), extraImagePaths[1], clipConfig),
          ),
          sut.encodeImage(selection(MlDestinationKind.Local, localUrl), extraImagePaths[2], clipConfig),
        ]);

        expect(resA).toEqual({ status: 'fulfilled', value: keyed('[size:10]') });
        expect(resB.status).toBe('rejected');
        expect(resC).toEqual({ status: 'fulfilled', value: keyed('[size:12]') });
        expect(fetch).toHaveBeenCalledTimes(1);
        const uploadedSizes = ((fetch.mock.calls[0][1].body as FormData).getAll('images') as Blob[]).map(
          (blob) => blob.size,
        );
        expect(uploadedSizes).toEqual([10, 12]);
      } finally {
        readSpy.mockRestore();
      }
    });
  });

  describe('encodeTextBatch', () => {
    it('batches text prompts into a single /predict-text-batch request and falls back to encodeText on 404', async () => {
      const fetch = vi.fn().mockResolvedValue(jsonResponse({ [ModelTask.SEARCH]: ['[0.1,0.2]', '[0.3,0.4]'] }));
      vi.stubGlobal('fetch', fetch);

      const embeddings = await sut.encodeTextBatch(
        selection(MlDestinationKind.Local, localUrl),
        ['a photo of a dog', 'a photo of a cat'],
        { modelName: 'ViT-B-32__openai' },
      );

      expect(embeddings).toEqual(['[0.1,0.2]', '[0.3,0.4]']);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(String(fetch.mock.calls[0][0])).toContain('predict-text-batch');

      const fallbackFetch = vi
        .fn()
        .mockResolvedValueOnce(new Response('not found', { status: 404, statusText: 'Not Found' }))
        .mockResolvedValueOnce(jsonResponse({ [ModelTask.SEARCH]: '[0.5,0.6]' }))
        .mockResolvedValueOnce(jsonResponse({ [ModelTask.SEARCH]: '[0.7,0.8]' }));
      vi.stubGlobal('fetch', fallbackFetch);

      const fallback = await sut.encodeTextBatch(
        selection(MlDestinationKind.Local, 'http://legacy-ml:3003'),
        ['dog', 'cat'],
        { modelName: 'ViT-B-32__openai' },
      );
      expect(fallback).toEqual(['[0.5,0.6]', '[0.7,0.8]']);
      expect(fallbackFetch).toHaveBeenCalledTimes(3);
    });
  });
});
