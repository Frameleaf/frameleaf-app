import { CurrentPlugin } from '@extism/extism';
import { WorkflowTrigger } from '@frameleaf/plugin-sdk';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Mocked, vitest } from 'vitest';
import type { AssetDevelopService } from 'src/services/asset-develop.service.js';
import type { FrameleafEventOccurrence } from 'src/utils/workflow-event.js';
import { JobName, JobStatus, WorkflowResult, WorkflowRunErrorCode, WorkflowType } from 'src/enum.js';
import { AlbumService } from 'src/services/album.service.js';
import { AssetService } from 'src/services/asset.service.js';
import { NotificationService } from 'src/services/notification.service.js';
import {
  WorkflowExecutionService,
  addedByContentsChainId,
  getAutomaticRetryExecutionId,
  pathChoiceId,
} from 'src/services/workflow-execution.service.js';
import { WorkflowService } from 'src/services/workflow.service.js';
import { fetchAutomationHop, sendWebhook } from 'src/utils/public-fetch.js';
import { type WorkflowAnalysis, workflowDefinitionHash } from 'src/utils/workflow-source.js';
import { mockEnvData } from 'test/repositories/config.repository.mock.js';
import { newUuid } from 'test/small.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

vitest.mock('src/utils/public-fetch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('src/utils/public-fetch.js')>();
  return { ...actual, sendWebhook: vitest.fn(actual.sendWebhook), fetchAutomationHop: vitest.fn() };
});

// FL-2078: analysis only holds a photo back while machine learning as a whole is on
const analysisCases = [
  { enabled: false, nsfw: false, description: true, runs: true },
  { enabled: false, nsfw: true, description: false, runs: true },
  { enabled: true, nsfw: false, description: true, runs: false },
  { enabled: true, nsfw: true, description: false, runs: false },
  { enabled: true, nsfw: false, description: false, runs: true },
];

describe(WorkflowExecutionService.name, () => {
  let sut: WorkflowExecutionService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(WorkflowExecutionService));
  });

  afterEach(() => {
    vitest.restoreAllMocks();
  });

  const request = async (allowedHosts: string[], url: string, options = {}) => {
    mocks.crypto.verifyJwt.mockReturnValue({ userId: newUuid() });
    mocks.plugin.getForLoad.mockResolvedValue([
      {
        id: newUuid(),
        name: 'test-plugin',
        version: '1.0.0',
        wasmBytes: Buffer.from('test'),
        methods: [{ name: 'webhook', hostFunctions: true }],
      },
    ]);
    await sut.onPluginLoad();
    const functions = mocks.plugin.load.mock.calls[0]![1].functions!;
    const store = vitest.fn().mockReturnValue(1n);
    const plugin = {
      hostContext: () => ({ allowedHosts }),
      read: () => ({ json: () => ({ authToken: 'token', args: [url, options] }) }),
      store,
    } as unknown as CurrentPlugin;
    await functions.httpRequest!(plugin, 0n);
    return JSON.parse(store.mock.calls.at(-1)![0]);
  };

  it('reimports changed WASM with an unchanged manifest and skips identical content', async () => {
    const manifest = Buffer.from(
      JSON.stringify({
        name: 'test-plugin',
        version: '1.0.0',
        title: 'Test',
        description: 'Test',
        author: 'Test',
        wasmPath: 'plugin.wasm',
      }),
    );
    let wasm = Buffer.from('first wasm');
    let persistedHash: Buffer | undefined;
    mocks.config.getEnv.mockReturnValue(mockEnvData({}));
    mocks.database.withLock.mockImplementation(async (_lock, callback) => callback());
    mocks.storage.readFile.mockImplementation((path) =>
      Promise.resolve(path.endsWith('manifest.json') ? manifest : wasm),
    );
    mocks.crypto.hashSha256.mockImplementation((value) => createHash('sha256').update(value).digest());
    mocks.plugin.getByHash.mockImplementation((hash) =>
      Promise.resolve(
        hash.equals(persistedHash ?? Buffer.alloc(0))
          ? {
              id: newUuid(),
              name: 'test-plugin',
              version: '1.0.0',
              title: 'Test',
              description: 'Test',
              author: 'Test',
              createdAt: new Date(),
              updatedAt: new Date(),
              methods: [],
              templates: [],
            }
          : undefined,
      ),
    );
    mocks.plugin.getByName.mockResolvedValue(undefined);
    mocks.plugin.upsert.mockImplementation((dto) => {
      persistedHash = dto.sha256hash as Buffer;
      return Promise.resolve({ id: newUuid(), name: dto.name, methods: [] });
    });

    await sut.onPluginSync();
    await sut.onPluginSync();
    expect(mocks.plugin.upsert).toHaveBeenCalledOnce();
    wasm = Buffer.from('updated wasm');
    await sut.onPluginSync();
    expect(mocks.plugin.upsert).toHaveBeenCalledTimes(2);
    expect(mocks.plugin.upsert.mock.calls[1]![0].wasmBytes).toEqual(wasm);
  });

  describe('plugin HTTP permissions', () => {
    // FL-1420: every hop goes through the automation address guard; the guard itself is tested in
    // public-fetch-webhook.spec.ts, so here it is replaced by a fake that only records the hops.
    const hop = () => vitest.mocked(fetchAutomationHop);
    const answer = (body: BodyInit | null, init?: ResponseInit) => new Response(body, init) as never;
    const realHop = async () =>
      (await vitest.importActual<typeof import('src/utils/public-fetch.js')>('src/utils/public-fetch.js'))
        .fetchAutomationHop;

    it.each(['https://trusted.example.attacker.test', 'https://nottrusted.example'])(
      'rejects partial hostname matches: %s',
      async (url) => {
        hop().mockResolvedValue(answer('unexpected'));
        expect(await request(['trusted.example'], url)).toMatchObject({ success: false });
        expect(hop()).not.toHaveBeenCalled();
      },
    );

    it('permits wildcard subdomains and matches hostnames case-insensitively', async () => {
      hop().mockResolvedValue(answer('ok'));
      expect(await request(['*.TRUSTED.EXAMPLE'], 'https://hooks.trusted.example')).toMatchObject({
        success: true,
        response: { status: 200, body: 'ok' },
      });
      expect(hop()).toHaveBeenCalledOnce();
    });

    it('checks redirect destinations before making another request', async () => {
      hop().mockResolvedValue(answer(null, { status: 302, headers: { location: 'https://private.test/secret' } }));
      expect(await request(['trusted.example'], 'https://trusted.example')).toMatchObject({ success: false });
      expect(hop()).toHaveBeenCalledOnce();
    });

    it('sends every hop of an unsigned request through the automation address guard', async () => {
      hop()
        .mockResolvedValueOnce(answer(null, { status: 302, headers: { location: 'https://hooks.example/next' } }))
        .mockResolvedValueOnce(answer('done'));
      expect(await request(['*'], 'https://hooks.example/start', { method: 'POST', body: '{}' })).toMatchObject({
        success: true,
      });
      expect(hop().mock.calls.map(([address, , options]) => [address, options])).toEqual([
        ['https://hooks.example/start', { allowHomeNetwork: false }],
        ['https://hooks.example/next', { allowHomeNetwork: false }],
      ]);
    });

    it('refuses an unsigned request that redirects to the server itself', async () => {
      const real = await realHop();
      hop()
        .mockResolvedValueOnce(answer(null, { status: 307, headers: { location: 'https://127.0.0.1/' } }))
        .mockImplementation(real);
      expect(await request(['*'], 'https://hooks.example/start', { method: 'POST', body: '{}' })).toMatchObject({
        success: false,
      });
      expect(hop()).toHaveBeenCalledTimes(2);
    });

    it('refuses an unsigned request to a cloud metadata address before connecting', async () => {
      hop().mockImplementation(await realHop());
      expect(await request(['*'], 'https://169.254.169.254/latest/meta-data/')).toMatchObject({ success: false });
    });

    it('reads at most 64 KB of the answer', async () => {
      hop().mockResolvedValue(answer('x'.repeat(200_000)));
      const result = await request(['*'], 'https://hooks.example/start', { method: 'POST', body: '{}' });
      expect(result).toMatchObject({ success: true });
      expect(result.response.body).toBe('x'.repeat(64_000));
    });

    it('preserves the method, body, and credentials on a same-origin 307 redirect', async () => {
      hop()
        .mockResolvedValueOnce(answer(null, { status: 307, headers: { location: '/done' } }))
        .mockResolvedValueOnce(answer('done'));
      expect(
        await request(['trusted.example'], 'https://trusted.example/start', {
          method: 'POST',
          body: 'payload',
          headers: { Authorization: 'secret' },
        }),
      ).toMatchObject({ success: true });
      const [url, init] = hop().mock.calls[1]!;
      expect(url).toBe('https://trusted.example/done');
      expect(init).toMatchObject({ method: 'POST', body: 'payload' });
      expect(init.headers.get('Authorization')).toBe('secret');
    });

    it('stops redirect loops', async () => {
      hop().mockResolvedValue(answer(null, { status: 302, headers: { location: '/loop' } }));
      expect(await request(['trusted.example'], 'https://trusted.example/loop')).toMatchObject({ success: false });
      expect(hop()).toHaveBeenCalledTimes(21);
    });

    it('follows allowed redirects without forwarding credentials across origins', async () => {
      hop()
        .mockResolvedValueOnce(answer(null, { status: 302, headers: { location: 'https://other.example/done' } }))
        .mockResolvedValueOnce(answer('done'));
      expect(
        await request(['*.example'], 'https://hooks.example', {
          method: 'POST',
          body: 'payload',
          headers: { Authorization: 'secret', 'Content-Type': 'text/plain' },
        }),
      ).toMatchObject({ success: true, response: { status: 200, body: 'done' } });
      expect(hop()).toHaveBeenCalledTimes(2);
      const init = hop().mock.calls[1]![1];
      expect(init.method).toBe('GET');
      expect(init.body).toBeUndefined();
      expect(init.headers.has('Authorization')).toBe(false);
    });
  });

  it('loads preserved official v3 plugin bytes with the official host ABI in both execution modes', async () => {
    const pluginId = newUuid();
    const officialV3Wasm = Buffer.from('preserved-official-v3.0.3-wasm');
    mocks.plugin.getForLoad.mockResolvedValue([
      {
        id: pluginId,
        name: 'frameleaf-plugin-core',
        version: '2.0.1',
        wasmBytes: officialV3Wasm,
        methods: [
          { name: 'assetFavorite', hostFunctions: false },
          { name: 'webhook', hostFunctions: true },
        ],
      },
    ]);

    await sut.onPluginLoad();

    expect(mocks.plugin.load).toHaveBeenCalledTimes(2);
    for (const [load] of mocks.plugin.load.mock.calls) {
      expect(load.wasmBytes).toBe(officialV3Wasm);
    }

    const [, inProcessOptions] = mocks.plugin.load.mock.calls[0]!;
    const [, workerOptions] = mocks.plugin.load.mock.calls[1]!;
    const officialHostAbi = [
      'addAssetsToAlbum',
      'addAssetsToAlbums',
      'bulkTagAssets',
      'createAlbum',
      'httpRequest',
      'searchAlbums',
    ];
    // albumAddAssets is a fork-legacy alias the un-ported plugin-core wasm still imports.
    // Official plugins only import from the official set, so the superset preserves the ABI.
    // FL-1971 onward: Frameleaf's own host functions for the automation actions, also a superset
    const frameleafActions = [
      'applyPreset',
      'backUpToCloud',
      'emailOwner',
      'notifyOwner',
      'removeAssetsFromAlbum',
      'removeTagFromAssets',
      'setAssetLocation',
      'shiftAssetTime',
      'shareAssets',
      'stackSimilar',
      'trashAssets',
    ];
    const hostFunctions = [...officialHostAbi, 'albumAddAssets', ...frameleafActions].toSorted();

    expect(inProcessOptions.runInWorker).toBe(false);
    expect(Object.keys(inProcessOptions.functions ?? {}).toSorted()).toEqual(hostFunctions);
    expect(workerOptions.runInWorker).toBe(true);
    expect(Object.keys(workerOptions.functions ?? {}).toSorted()).toEqual(hostFunctions);
  });

  it("takes the last preset's curve off when the next one was saved without a curve", async () => {
    const curve = [
      { x: 0, y: 0.1 },
      { x: 1, y: 0.9 },
    ];
    const save = vitest.fn<AssetDevelopService['save']>().mockResolvedValue({} as never);
    const checksum = 'c'.repeat(64);
    const current = {
      id: newUuid(),
      recipe: { version: 1, exposure: 1, crop: { x: 0, y: 0, w: 0.5, h: 1 }, imported: { curve, checksum } },
    };
    const getPreset = vitest.fn();
    Object.assign(sut, { photoTools: { getPreset }, assetDevelop: { save } });
    mocks.crypto.verifyJwt.mockReturnValue({ userId: newUuid() });
    mocks.assetDevelop.getCurrent.mockResolvedValue(current as never);
    mocks.plugin.getForLoad.mockResolvedValue([
      {
        id: newUuid(),
        name: 'frameleaf-plugin-core',
        version: '2.0.1',
        wasmBytes: Buffer.from('wasm'),
        methods: [{ name: 'assetApplyPreset', hostFunctions: true }],
      },
    ]);
    await sut.onPluginLoad();
    const functions = mocks.plugin.load.mock.calls[0]![1].functions as Record<
      string,
      (plugin: CurrentPlugin, offset: bigint) => Promise<bigint>
    >;
    const applied = async (settings: object) => {
      getPreset.mockResolvedValue({ name: 'Mine', settings });
      const plugin = {
        hostContext: vitest.fn().mockReturnValue({ allowedHosts: [] }),
        read: vitest.fn().mockReturnValue({
          json: () => ({ authToken: 'token', args: [{ assetId: newUuid(), presetId: newUuid() }] }),
        }),
        store: vitest.fn().mockReturnValue(1n),
      } as unknown as Mocked<CurrentPlugin>;
      await functions.applyPreset!(plugin, 0n);
      expect(save.mock.lastCall![2]).toMatchObject({ sourceRevisionId: current.id, replaceRecipe: true });
      return save.mock.lastCall![2].recipe as Record<string, unknown>;
    };

    // saved with neither: off, while the crop and the photo's own sidecar settings stay
    expect(await applied({ exposure: 2, imported: {} })).toMatchObject({
      exposure: 2,
      crop: current.recipe.crop,
      imported: { checksum },
    });
    expect((save.mock.lastCall![2].recipe as Record<string, unknown>).imported).not.toHaveProperty('curve');
    // saved before presets held a curve: it says nothing about one
    expect((await applied({ exposure: 2 })).imported).toEqual({ curve, checksum });
  });

  it('preserves the fork privacy auth gate for official host functions', async () => {
    const userId = newUuid();
    const albumId = newUuid();
    const assetId = newUuid();
    const addAssets = vitest.spyOn(AlbumService.prototype, 'addAssets').mockResolvedValue([]);
    mocks.crypto.verifyJwt.mockReturnValue({ userId });
    mocks.plugin.getForLoad.mockResolvedValue([
      {
        id: newUuid(),
        name: 'frameleaf-plugin-core',
        version: '2.0.1',
        wasmBytes: Buffer.from('preserved-official-v3.0.3-wasm'),
        methods: [{ name: 'assetAddToAlbums', hostFunctions: true }],
      },
    ]);

    await sut.onPluginLoad();

    const [, workerOptions] = mocks.plugin.load.mock.calls[0]!;
    const functions = workerOptions.functions as Record<
      string,
      (plugin: CurrentPlugin, offset: bigint) => Promise<bigint>
    >;
    const plugin = {
      hostContext: vitest.fn().mockReturnValue({ allowedHosts: [] }),
      read: vitest.fn().mockReturnValue({
        json: () => ({ authToken: 'official-workflow-token', args: [albumId, { ids: [assetId] }] }),
      }),
      store: vitest.fn().mockReturnValue(1n),
    } as unknown as Mocked<CurrentPlugin>;

    await functions.addAssetsToAlbum!(plugin, 0n);

    expect(addAssets).toHaveBeenCalledWith(
      expect.objectContaining({ user: { id: userId }, hideNsfwAssets: true }),
      albumId,
      { ids: [assetId] },
    );
    expect(plugin.hostContext).toHaveBeenCalled();
  });

  it('starts a Cloud Backup for an owner who is an administrator, and refuses anyone else', async () => {
    const userId = newUuid();
    const startRun = vitest.fn().mockResolvedValue({});
    (sut as unknown as { cloudBackup: unknown }).cloudBackup = { startRun };
    mocks.crypto.verifyJwt.mockReturnValue({ userId });
    mocks.plugin.getForLoad.mockResolvedValue([
      {
        id: newUuid(),
        name: 'frameleaf-plugin-core',
        version: '2.0.1',
        wasmBytes: Buffer.from('wasm'),
        methods: [{ name: 'backUpToCloud', hostFunctions: true }],
      },
    ]);
    await sut.onPluginLoad();
    const [, workerOptions] = mocks.plugin.load.mock.calls[0]!;
    const functions = workerOptions.functions as Record<
      string,
      (plugin: CurrentPlugin, offset: bigint) => Promise<bigint>
    >;
    const plugin = {
      hostContext: vitest.fn().mockReturnValue({ allowedHosts: [] }),
      read: vitest.fn().mockReturnValue({ json: () => ({ authToken: 'token', args: [] }) }),
      store: vitest.fn().mockReturnValue(1n),
    } as unknown as Mocked<CurrentPlugin>;

    mocks.user.get.mockResolvedValue({ id: userId, isAdmin: true } as never);
    await functions.backUpToCloud!(plugin, 0n);
    expect(startRun).toHaveBeenCalledTimes(1);

    mocks.user.get.mockResolvedValue({ id: userId, isAdmin: false } as never);
    await functions.backUpToCloud!(plugin, 0n);
    expect(startRun).toHaveBeenCalledTimes(1);
  });

  describe('runs', () => {
    const workflowId = newUuid();
    const assetId = newUuid();
    const ownerId = newUuid();
    const filterId = newUuid();
    const webhookId = newUuid();

    const method = (name: string, schema: Record<string, unknown> | null = null) => ({
      id: newUuid(),
      name,
      pluginName: 'frameleaf-plugin-core',
      types: [WorkflowType.AssetV1],
      schema,
    });
    const webhookSchema = {
      type: 'object',
      properties: { url: { type: 'string' }, headerValue: { type: 'string' } },
      required: ['url'],
    };

    const runnableStep = (id: string, methodName: string, order: number, config: Record<string, unknown> = {}) => ({
      id,
      config,
      order,
      pluginId: newUuid(),
      pluginName: 'frameleaf-plugin-core',
      pluginEnabled: true,
      methodName,
      types: [WorkflowType.AssetV1],
      hostFunctions: methodName === 'webhook',
      allowedHosts: methodName === 'webhook' ? ['hooks.example.test'] : [],
    });

    const setup = ({
      steps = [
        runnableStep(filterId, 'assetTypeFilter', 0),
        runnableStep(webhookId, 'webhook', 1, { url: 'https://hooks.example.test' }),
      ],
      definitionSteps,
      methods = [method('assetTypeFilter'), method('webhook', webhookSchema)],
      logging = true,
    }: {
      steps?: ReturnType<typeof runnableStep>[];
      definitionSteps?: Array<{ id: string; method: string; config: Record<string, unknown> | null; enabled: boolean }>;
      methods?: ReturnType<typeof method>[];
      logging?: boolean;
    } = {}) => {
      (sut as unknown as { getConfig: () => Promise<unknown> }).getConfig = vitest.fn().mockResolvedValue({
        machineLearning: { nsfwDetection: { enabled: false }, imageDescription: { enabled: false } },
      });
      const workflow = {
        id: workflowId,
        name: 'workflow',
        logging,
        trigger: WorkflowTrigger.AssetCreate,
        steps,
        definition: {
          version: 1,
          trigger: WorkflowTrigger.AssetCreate,
          extra: {},
          steps: (
            definitionSteps ??
            steps.map((step) => ({
              id: step.id,
              method: `frameleaf-plugin-core#${step.methodName}`,
              config: step.config,
              enabled: true,
            }))
          ).map((step) => ({ ...step, extra: {} })),
        },
      };
      mocks.workflow.getForWorkflowRun.mockResolvedValue(workflow as never);
      mocks.plugin.getForValidation.mockResolvedValue(methods);
      mocks.workflow.isWorkflowEligible.mockResolvedValue(true);
      mocks.workflow.getForAssetV1.mockResolvedValue({ id: assetId, ownerId } as never);
      mocks.workflow.log.mockResolvedValue(newUuid());
      // FL-179: an automatic retry carries its own execution id, so it reads and records step progress
      mocks.workflow.getCompletedSteps.mockResolvedValue(new Map());
      mocks.workflow.completeStep.mockResolvedValue();
      mocks.workflow.claimCausation.mockResolvedValue(true);
      return workflow;
    };

    it('does not apply plugin-returned changes after cancellation during a plugin call', async () => {
      setup();
      const update = vi.spyOn(AssetService.prototype, 'update').mockResolvedValue({} as never);
      mocks.plugin.callMethod.mockImplementationOnce(() => {
        mocks.workflow.getForWorkflowRun.mockResolvedValue(undefined);
        return Promise.resolve({ changes: { asset: { isFavorite: true } } });
      });
      await sut.handleAssetTrigger({ workflowId, assetId });
      expect(update).not.toHaveBeenCalled();
    });

    it.each(analysisCases)(
      'with machine learning $enabled, sensitive check $nsfw and descriptions $description, a photo not analysed yet runs: $runs',
      async ({ enabled, nsfw, description, runs }) => {
        setup();
        (sut as unknown as { getConfig: () => Promise<unknown> }).getConfig = vitest.fn().mockResolvedValue({
          machineLearning: {
            enabled,
            nsfwDetection: { enabled: nsfw },
            imageDescription: { enabled: description },
          },
        });
        mocks.workflow.isWorkflowEligible.mockImplementation((_id, { requireEnrichment }) =>
          Promise.resolve(!requireEnrichment),
        );
        mocks.plugin.callMethod.mockResolvedValue({});

        await sut.handleAssetTrigger({ workflowId, assetId });

        expect(mocks.plugin.callMethod.mock.calls.length > 0).toBe(runs);
      },
    );

    it('freezes the prepared source in an automatic retry', async () => {
      setup();
      const source = { filter: { takenAt: { gte: new Date('2026-10-01Z') } } };
      mocks.workflow.matchesSource.mockResolvedValue(true);
      mocks.plugin.callMethod.mockRejectedValue(new Error('retry'));
      await sut.handleAssetTrigger({ workflowId, assetId, source });
      expect(mocks.job.queue.mock.calls[0]?.[0]).toMatchObject({ data: { source } });
    });

    it('passes each workflow method allowedHosts through the Extism call context', async () => {
      setup();
      mocks.plugin.callMethod.mockResolvedValue({});

      await sut.handleAssetTrigger({ workflowId, assetId });

      expect(mocks.plugin.callMethod).toHaveBeenCalledWith(
        expect.objectContaining({ methodName: 'webhook' }),
        expect.any(Object),
        expect.objectContaining({ allowedHosts: ['hooks.example.test'] }),
      );
    });

    it('runs each photo down the path it matches through nested splits, and logs the path (FL-1975)', async () => {
      const [outer, outerYes, outerNo, inner, innerYes, innerNo] = Array.from({ length: 6 }, () => newUuid());
      const favourites = { filter: { isFavorite: { eq: true } } };
      const videos = { filter: { type: { eq: 'VIDEO' } } };
      setup({
        definitionSteps: [
          {
            id: outer,
            kind: 'split',
            name: null,
            paths: [
              {
                id: outerYes,
                name: 'Favourites',
                source: favourites,
                steps: [
                  {
                    id: webhookId,
                    method: 'frameleaf-plugin-core#webhook',
                    config: { url: 'https://hooks.example.test' },
                    enabled: true,
                    extra: {},
                  },
                ],
                extra: {},
              },
              {
                id: outerNo,
                name: null,
                source: null,
                extra: {},
                steps: [
                  {
                    id: inner,
                    kind: 'split',
                    name: null,
                    extra: {},
                    paths: [
                      {
                        id: innerYes,
                        name: 'Videos',
                        source: videos,
                        extra: {},
                        steps: [
                          {
                            id: filterId,
                            method: 'frameleaf-plugin-core#assetTypeFilter',
                            config: {},
                            enabled: true,
                            extra: {},
                          },
                        ],
                      },
                      { id: innerNo, name: null, source: null, extra: {}, steps: [] },
                    ],
                  },
                ],
              },
            ],
          },
        ] as never,
        // the runnable rows are the actions in tree order
        steps: [
          runnableStep(webhookId, 'webhook', 0, { url: 'https://hooks.example.test' }),
          runnableStep(filterId, 'assetTypeFilter', 1),
        ],
      });
      vi.spyOn(WorkflowService.prototype, 'prepareSource').mockImplementation((source) =>
        Promise.resolve({ source } as never),
      );
      // not a favourite, but a video
      mocks.workflow.matchesSource.mockImplementation((_owner, _asset, source) =>
        Promise.resolve(JSON.stringify(source) === JSON.stringify(videos)),
      );
      mocks.plugin.callMethod.mockResolvedValue({});

      await sut.handleAssetTrigger({ workflowId, assetId });

      expect(mocks.plugin.callMethod).toHaveBeenCalledOnce();
      expect(mocks.plugin.callMethod).toHaveBeenCalledWith(
        expect.objectContaining({ methodName: 'assetTypeFilter' }),
        expect.any(Object),
        expect.any(Object),
      );
      expect(mocks.workflow.log).toHaveBeenCalledWith(
        expect.objectContaining({
          result: WorkflowResult.Completed,
          path: [
            { blockId: outer, pathId: outerNo },
            { blockId: inner, pathId: innerYes },
          ],
        }),
      );
    });

    describe('FL-1977 blocks', () => {
      const hook = { url: 'https://hooks.example.test' };
      const action = (id: string, methodName: string, config: Record<string, unknown> = hook) => ({
        id,
        method: `frameleaf-plugin-core#${methodName}`,
        config,
        enabled: true,
        extra: {},
      });
      const block = (kind: string, config: Record<string, unknown>, steps?: unknown[]) => ({
        id: newUuid(),
        kind,
        name: null,
        config,
        extra: {},
        paths: steps ? [{ id: newUuid(), name: null, source: null, extra: {}, steps }] : [],
      });

      it('fills a remembered value and the photo’s own values into a later step', async () => {
        setup({
          definitionSteps: [
            block('setVar', { name: 'trip', value: '{{city}} {{year}}' }),
            action(webhookId, 'webhook', { url: 'https://hooks.example.test/{{trip}}?with={{people}}' }),
          ] as never,
          steps: [
            runnableStep(webhookId, 'webhook', 0, { url: 'https://hooks.example.test/{{trip}}?with={{people}}' }),
          ],
        });
        mocks.workflow.getForAssetV1.mockResolvedValue({
          id: assetId,
          ownerId,
          localDateTime: '2026-06-09T10:00:00.000Z',
          exifInfo: { city: 'Lisbon' },
        } as never);
        mocks.workflow.getPersonNames.mockResolvedValue(['Emma', 'Noah']);
        mocks.plugin.callMethod.mockResolvedValue({});

        await sut.handleAssetTrigger({ workflowId, assetId });

        expect(mocks.plugin.callMethod).toHaveBeenCalledWith(
          expect.any(Object),
          expect.objectContaining({ config: { url: 'https://hooks.example.test/Lisbon 2026?with=Emma and Noah' } }),
          expect.any(Object),
        );
      });

      it('keeps the album learned for a plain name, not the one for a name with a value in it', async () => {
        const [plainId, namedId] = [newUuid(), newUuid()];
        const [plain, named] = ['Trips', '{{city}}'].map((albumName) => ({ albumName, albumIds: [] }));
        setup({
          definitionSteps: [
            block('setVar', { name: 'trip', value: 'x' }),
            action(plainId, 'assetAddToAlbums', plain),
            action(namedId, 'assetAddToAlbums', named),
          ] as never,
          steps: [
            runnableStep(plainId, 'assetAddToAlbums', 0, plain),
            runnableStep(namedId, 'assetAddToAlbums', 1, named),
          ],
          methods: [method('assetAddToAlbums')],
        });
        mocks.workflow.getForAssetV1.mockResolvedValue({ id: assetId, ownerId, exifInfo: { city: 'Lisbon' } } as never);
        mocks.plugin.callMethod.mockImplementation((_method, payload) => {
          const { config } = payload as { config: Record<string, unknown> };
          return Promise.resolve({ config: { ...config, albumIds: [newUuid()] } });
        });
        mocks.workflow.updateStepConfig.mockResolvedValue();

        await sut.handleAssetTrigger({ workflowId, assetId });

        expect(mocks.plugin.callMethod).toHaveBeenLastCalledWith(
          expect.any(Object),
          expect.objectContaining({ config: { albumName: 'Lisbon', albumIds: [] } }),
          expect.any(Object),
        );
        expect(mocks.workflow.updateStepConfig).toHaveBeenCalledExactlyOnceWith(
          workflowId,
          plainId,
          expect.any(Object),
        );
      });

      it('does not guess who was named when a retry of a person-named run has several people', async () => {
        const config = { url: 'https://hooks.example.test/{{person}}' };
        const workflow = setup({
          definitionSteps: [
            block('setVar', { name: 'who', value: 'x' }),
            action(webhookId, 'webhook', config),
          ] as never,
          steps: [runnableStep(webhookId, 'webhook', 0, config)],
        });
        workflow.trigger = WorkflowTrigger.PersonNamed;
        mocks.workflow.getPersonNames.mockResolvedValue(['Emma', 'Noah']);
        mocks.plugin.callMethod.mockResolvedValue({});

        await expect(sut.handleAssetTrigger({ workflowId, assetId })).resolves.toBe(JobStatus.Skipped);
        expect(mocks.plugin.callMethod).not.toHaveBeenCalled();

        await sut.handleAssetTrigger({ workflowId, assetId, values: { person: 'Emma' } });
        expect(mocks.plugin.callMethod).toHaveBeenCalledWith(
          expect.any(Object),
          expect.objectContaining({ config: { url: 'https://hooks.example.test/Emma' } }),
          expect.any(Object),
        );
      });

      it('tries a failed step again, then runs its failure path and carries on', async () => {
        const [notifyId, afterId] = [newUuid(), newUuid()];
        const guard = block('onError', { retries: 2 }, [action(notifyId, 'webhook')]);
        setup({
          definitionSteps: [action(webhookId, 'webhook'), guard, action(afterId, 'webhook')] as never,
          steps: [
            runnableStep(webhookId, 'webhook', 0, hook),
            runnableStep(notifyId, 'webhook', 1, hook),
            runnableStep(afterId, 'webhook', 2, hook),
          ],
        });
        mocks.plugin.callMethod
          .mockRejectedValueOnce(new Error('down'))
          .mockRejectedValueOnce(new Error('down'))
          .mockRejectedValueOnce(new Error('down'))
          .mockResolvedValue({});

        await sut.handleAssetTrigger({ workflowId, assetId });

        const ran = mocks.plugin.callMethod.mock.calls.map(([, payload]) => (payload as any).workflow.stepId);
        expect(ran).toEqual([webhookId, webhookId, webhookId, notifyId, afterId]);
        // no automatic retry: the block's own tries replace it
        expect(mocks.job.queue).not.toHaveBeenCalled();
        expect(mocks.workflow.log).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            result: WorkflowResult.Completed,
            path: [{ blockId: guard.id, pathId: guard.paths[0]!.id }],
          }),
        );
      });

      it('a guarded step that works on a later try never runs its failure path', async () => {
        const notifyId = newUuid();
        setup({
          definitionSteps: [
            action(webhookId, 'webhook'),
            block('onError', { retries: 1 }, [action(notifyId, 'webhook')]),
          ] as never,
          steps: [runnableStep(webhookId, 'webhook', 0, hook), runnableStep(notifyId, 'webhook', 1, hook)],
        });
        mocks.plugin.callMethod.mockRejectedValueOnce(new Error('down')).mockResolvedValue({});

        await sut.handleAssetTrigger({ workflowId, assetId });

        expect(mocks.plugin.callMethod).toHaveBeenCalledTimes(2);
        expect(mocks.workflow.log).toHaveBeenCalledWith(
          expect.objectContaining({ result: WorkflowResult.Completed, path: null }),
        );
      });

      it('hands the photo to another automation on the same chain', async () => {
        const targetId = newUuid();
        setup({ definitionSteps: [block('run', { workflowId: targetId })] as never, steps: [] });
        // the workflow this spec sets up has no owner, so neither has the one it runs
        mocks.workflow.get.mockResolvedValue({ id: targetId, enabled: true } as never);

        await sut.handleAssetTrigger({
          workflowId,
          assetId,
          executionId: newUuid(),
          causation: ['chain:c', `${workflowId}:${assetId}`],
        });

        expect(mocks.job.queue).toHaveBeenCalledExactlyOnceWith({
          name: JobName.WorkflowAssetTrigger,
          data: expect.objectContaining({
            workflowId: targetId,
            assetId,
            causation: ['chain:c', `${workflowId}:${assetId}`, `${targetId}:${assetId}`],
          }),
        });
        expect(mocks.workflow.log).toHaveBeenCalledWith(expect.objectContaining({ result: WorkflowResult.Completed }));
      });

      it.each([
        ['an automation that already ran for the photo', 1, true, 'without end'],
        ['a sixth automation in a row', 5, false, '5 automations in a row'],
        ['an automation that was deleted', 1, false, 'was deleted'],
      ])('refuses to run %s', async (_name, depth, loop, message) => {
        const targetId = newUuid();
        setup({ definitionSteps: [block('run', { workflowId: targetId })] as never, steps: [] });
        mocks.workflow.get.mockResolvedValue(undefined as never);
        const earlier = Array.from({ length: depth - 1 }, () => `${newUuid()}:${assetId}`);

        const result = await sut.handleAssetTrigger({
          workflowId,
          assetId,
          causation: ['chain:c', ...earlier, `${workflowId}:${assetId}`, ...(loop ? [`${targetId}:${assetId}`] : [])],
        });

        expect(result).toBe(JobStatus.Failed);
        expect(mocks.job.queue).not.toHaveBeenCalled();
        expect(mocks.workflow.log).toHaveBeenCalledWith(
          expect.objectContaining({ result: WorkflowResult.Error, error: expect.stringContaining(message) }),
        );
      });

      it('an automatic retry is queued with the path the photo was on', async () => {
        const [split, yes, no] = [newUuid(), newUuid(), newUuid()];
        setup({
          definitionSteps: [
            {
              id: split,
              kind: 'split',
              name: null,
              extra: {},
              paths: [
                { id: yes, name: null, source: { filter: {} }, extra: {}, steps: [action(webhookId, 'webhook')] },
                { id: no, name: null, source: null, extra: {}, steps: [] },
              ],
            },
          ] as never,
          steps: [runnableStep(webhookId, 'webhook', 0, hook)],
        });
        vi.spyOn(WorkflowService.prototype, 'prepareSource').mockImplementation((source) =>
          Promise.resolve({ source } as never),
        );
        mocks.workflow.matchesSource.mockResolvedValue(true);
        mocks.plugin.callMethod.mockRejectedValue(new Error('down'));

        await sut.handleAssetTrigger({ workflowId, assetId });

        expect(mocks.job.queue.mock.calls[0]?.[0]).toMatchObject({
          data: { fromStepId: webhookId, path: [{ blockId: split, pathId: yes }] },
        });
      });

      describe('FL-2008 paths chosen on the way', () => {
        const [first, split, yes, no] = [newUuid(), newUuid(), newUuid(), newUuid()];
        const [changeId, yesId, noId] = [newUuid(), newUuid(), newUuid()];
        const favourites = { filter: { isFavorite: { eq: true } } };
        const favouriteSplit = {
          id: split,
          kind: 'split',
          name: null,
          extra: {},
          paths: [
            { id: yes, name: null, source: favourites, extra: {}, steps: [action(yesId, 'webhook')] },
            { id: no, name: null, source: null, extra: {}, steps: [action(noId, 'webhook')] },
          ],
        };
        const ran = () => mocks.plugin.callMethod.mock.calls.map(([, payload]) => (payload as any).workflow.stepId);
        let prepareSource: ReturnType<typeof vitest.spyOn>;

        beforeEach(() => {
          setup({
            definitionSteps: [action(changeId, 'webhook'), favouriteSplit] as never,
            steps: [
              runnableStep(changeId, 'webhook', 0, hook),
              runnableStep(yesId, 'webhook', 1, hook),
              runnableStep(noId, 'webhook', 2, hook),
            ],
          });
          prepareSource = vi
            .spyOn(WorkflowService.prototype, 'prepareSource')
            .mockImplementation((source) => Promise.resolve({ source } as never)) as never;
          // the photo is a favourite once the first step ran
          mocks.workflow.matchesSource.mockImplementation(() => Promise.resolve(ran().includes(changeId)));
          mocks.plugin.callMethod.mockResolvedValue({});
        });

        it('a block after an action sees what the action changed, and the choice is kept', async () => {
          const executionId = newUuid();
          await sut.handleAssetTrigger({ workflowId, assetId, executionId });

          expect(ran()).toEqual([changeId, yesId]);
          expect(mocks.workflow.completeStep.mock.calls.map(([step]) => step.stepId)).toEqual([
            changeId,
            pathChoiceId(split, yes),
            yesId,
          ]);
          expect(mocks.workflow.log).toHaveBeenCalledWith(
            expect.objectContaining({ result: WorkflowResult.Completed, path: [{ blockId: split, pathId: yes }] }),
          );
        });

        it('a replay stays on the path the photo took', async () => {
          mocks.workflow.getCompletedSteps.mockResolvedValue(
            new Map([changeId, pathChoiceId(split, no)].map((id) => [id, { halted: false }])),
          );
          await sut.handleAssetTrigger({ workflowId, assetId, executionId: newUuid() });

          expect(ran()).toEqual([noId]);
          expect(mocks.workflow.matchesSource).not.toHaveBeenCalled();
        });

        it('a retry of a library run finds the path its first attempt took', async () => {
          const runId = newUuid();
          mocks.workflow.isBatchActive.mockResolvedValue(true);
          mocks.workflow.getCompletedSteps.mockImplementation((id) =>
            Promise.resolve(new Map(id === runId ? [[pathChoiceId(split, no), { halted: false }]] : [])),
          );
          mocks.plugin.callMethod.mockRejectedValueOnce(new Error('down'));
          await sut.handleAssetTrigger({ workflowId, assetId });
          const { definitionSha256 } = (mocks.job.queue.mock.calls[0]![0] as any).data;
          mocks.plugin.callMethod.mockClear();

          await sut.handleAssetTrigger({
            workflowId,
            assetId,
            batchId: newUuid(),
            runId,
            executionId: newUuid(),
            attempt: 1,
            fromStepId: noId,
            definitionSha256,
          });
          expect(ran()).toEqual([noId]);
        });

        it('prepares a condition once for the photo, however often it is asked', async () => {
          const again = {
            ...favouriteSplit,
            id: first,
            paths: favouriteSplit.paths.map((path) => ({ ...path, id: newUuid(), steps: [] })),
          };
          setup({
            definitionSteps: [again, favouriteSplit] as never,
            steps: [runnableStep(yesId, 'webhook', 0, hook), runnableStep(noId, 'webhook', 1, hook)],
          });
          await sut.handleAssetTrigger({ workflowId, assetId });
          expect(mocks.workflow.matchesSource).toHaveBeenCalledTimes(2);
          expect(prepareSource).toHaveBeenCalledOnce();
        });

        it('a condition that cannot be checked is tried once more from its block, not from the start', async () => {
          mocks.workflow.matchesSource.mockRejectedValueOnce(new Error('model away'));
          await expect(sut.handleAssetTrigger({ workflowId, assetId })).resolves.toBe(JobStatus.Failed);
          expect(ran()).toEqual([changeId]);
          const { data } = mocks.job.queue.mock.calls[0]![0] as any;
          expect(data.path).toBeUndefined();

          await sut.handleAssetTrigger(data);
          expect(ran()).toEqual([changeId, yesId]);
        });
      });

      describe('FL-1976 paused runs', () => {
        const afterId = newUuid();
        const withTimezone = () => {
          (sut as unknown as { getConfig: () => Promise<unknown> }).getConfig = vitest.fn().mockResolvedValue({
            machineLearning: { nsfwDetection: { enabled: false }, imageDescription: { enabled: false } },
            server: { timeZone: 'UTC' },
          });
        };
        const around = (pause: ReturnType<typeof block>, ...rest: unknown[]) => {
          setup({
            definitionSteps: [action(webhookId, 'webhook'), pause, action(afterId, 'webhook'), ...rest] as never,
            steps: [runnableStep(webhookId, 'webhook', 0, hook), runnableStep(afterId, 'webhook', 1, hook)],
          });
          withTimezone();
          mocks.plugin.callMethod.mockResolvedValue({});
          mocks.workflow.finishWait.mockResolvedValue();
        };
        const ran = () => mocks.plugin.callMethod.mock.calls.map(([, payload]) => (payload as any).workflow.stepId);

        it('stops at Wait and keeps what the run needs to carry on', async () => {
          const wait = block('wait', { minutes: 90 });
          around(wait);
          mocks.workflow.pauseRun.mockResolvedValue(true);
          const before = Date.now();

          await sut.handleAssetTrigger({ workflowId, assetId, runId: 'run-1', executionId: newUuid() });

          expect(ran()).toEqual([webhookId]);
          const [row] = mocks.workflow.pauseRun.mock.calls[0]!;
          expect(row).toMatchObject({ workflowId, assetId, runId: 'run-1', stepId: wait.id, reason: 'wait' });
          expect(row.resumeAt!.getTime() - before).toBeGreaterThanOrEqual(90 * 60_000);
          expect(row.resumeAt!.getTime() - before).toBeLessThan(91 * 60_000);
          expect(row.state.job).toMatchObject({ workflowId, assetId, runId: 'run-1', path: [] });
          // the run is not over: nothing is recorded as finished
          expect(mocks.workflow.log).not.toHaveBeenCalled();
        });

        it('waits until the next time of day', async () => {
          around(block('wait', { until: '18:00' }));
          mocks.workflow.pauseRun.mockResolvedValue(true);

          await sut.handleAssetTrigger({ workflowId, assetId });

          const { resumeAt } = mocks.workflow.pauseRun.mock.calls[0]![0];
          expect([resumeAt!.getUTCHours(), resumeAt!.getUTCMinutes()]).toEqual([18, 0]);
          expect(resumeAt!.getTime()).toBeGreaterThan(Date.now());
        });

        it('carries on after the block, and never runs the steps before it again', async () => {
          const wait = block('wait', { minutes: 5 });
          around(wait);
          const waitId = newUuid();

          await sut.handleAssetTrigger({
            workflowId,
            assetId,
            executionId: waitId,
            resume: { waitId, blockId: wait.id },
          });

          expect(ran()).toEqual([afterId]);
          expect(mocks.workflow.finishWait).toHaveBeenCalledExactlyOnceWith(waitId);
          expect(mocks.workflow.log).toHaveBeenCalledWith(
            expect.objectContaining({ result: WorkflowResult.Completed }),
          );
        });

        it('ends a waiting run whose block was edited away', async () => {
          around(block('wait', { minutes: 5 }));
          const waitId = newUuid();

          const result = await sut.handleAssetTrigger({
            workflowId,
            assetId,
            resume: { waitId, blockId: 'a block that is gone' },
          });

          expect(result).toBe(JobStatus.Skipped);
          expect(ran()).toEqual([]);
          expect(mocks.workflow.log).toHaveBeenCalledWith(
            expect.objectContaining({ error: expect.stringContaining('changed while this photo was waiting') }),
          );
          expect(mocks.workflow.finishWait).toHaveBeenCalledWith(waitId);
        });

        it('holds the photo when the automation was turned off as it resumed', async () => {
          around(block('wait', { minutes: 5 }));
          mocks.workflow.getForWorkflowRun.mockResolvedValue(undefined as never);
          mocks.workflow.holdWait.mockResolvedValue();
          const waitId = newUuid();

          await sut.handleAssetTrigger({ workflowId, assetId, resume: { waitId, blockId: 'any' } });

          expect(mocks.workflow.holdWait).toHaveBeenCalledWith(waitId);
          expect(mocks.workflow.finishWait).not.toHaveBeenCalled();
        });

        it('asks the owner once, and a replay of the job asks nobody', async () => {
          const ask = block('ask', { by: 'notification', days: 7 });
          around(ask);
          mocks.workflow.pauseRun.mockResolvedValueOnce(true).mockResolvedValue(false);
          const sendAutomationMessage = vitest
            .spyOn(NotificationService.prototype, 'sendAutomationMessage')
            .mockResolvedValue({ sent: true });
          const job = { workflowId, assetId, executionId: newUuid() };

          await sut.handleAssetTrigger(job);
          await sut.handleAssetTrigger(job);

          expect(mocks.workflow.pauseRun.mock.calls[0]![0]).toMatchObject({
            reason: 'ask',
            state: { timeoutAnswer: 'no' },
          });
          expect(mocks.workflow.pauseRun.mock.calls[0]![0].id).toBe(mocks.workflow.pauseRun.mock.calls[1]![0].id);
          expect(sendAutomationMessage).toHaveBeenCalledExactlyOnceWith(
            expect.anything(),
            expect.objectContaining({ channel: 'notify', workflowId }),
            { asksFirst: true },
          );
          sendAutomationMessage.mockRestore();
        });

        it('a no with nothing to hear it stops the photo; a yes carries on', async () => {
          const ask = block('ask', {});
          around(ask);
          const resume = { waitId: newUuid(), blockId: ask.id };

          await sut.handleAssetTrigger({ workflowId, assetId, resume, values: { answer: 'no' } });
          expect(ran()).toEqual([]);
          expect(mocks.workflow.log).toHaveBeenCalledWith(expect.objectContaining({ result: WorkflowResult.Halted }));

          await sut.handleAssetTrigger({ workflowId, assetId, resume, values: { answer: 'yes' } });
          expect(ran()).toEqual([afterId]);
        });

        it('a remembered value named "answer" does not stand in for the owner’s no', async () => {
          const ask = block('ask', {});
          around(ask);

          await sut.handleAssetTrigger({
            workflowId,
            assetId,
            resume: { waitId: newUuid(), blockId: ask.id },
            values: { answer: 'yes', 'ask:answer': 'no' },
          });

          expect(ran()).toEqual([]);
        });

        it('an If / otherwise on the answer takes the yes or the otherwise path', async () => {
          const [yesId, noId] = [newUuid(), newUuid()];
          const ask = block('ask', {});
          const split = {
            ...block('split', { on: 'answer' }),
            paths: [
              { id: 'yes', name: null, source: { filter: {} }, extra: {}, steps: [action(yesId, 'webhook')] },
              { id: 'no', name: null, source: null, extra: {}, steps: [action(noId, 'webhook')] },
            ],
          };
          setup({
            definitionSteps: [ask, split] as never,
            steps: [runnableStep(yesId, 'webhook', 0, hook), runnableStep(noId, 'webhook', 1, hook)],
          });
          mocks.plugin.callMethod.mockResolvedValue({});
          mocks.workflow.finishWait.mockResolvedValue();
          const resume = { waitId: newUuid(), blockId: ask.id };

          await sut.handleAssetTrigger({ workflowId, assetId, resume, values: { answer: 'no' } });
          await sut.handleAssetTrigger({ workflowId, assetId, resume, values: { answer: 'yes' } });

          expect(ran()).toEqual([noId, yesId]);
          // the photo itself is never asked
          expect(mocks.workflow.matchesSource).not.toHaveBeenCalled();
        });

        it('a no to a question after the If / otherwise on the answer stops the photo', async () => {
          const [yesId, afterAskId] = [newUuid(), newUuid()];
          const [first, second] = [block('ask', {}), block('ask', {})];
          const split = {
            ...block('split', { on: 'answer' }),
            paths: [
              { id: 'yes', name: null, source: { filter: {} }, extra: {}, steps: [action(yesId, 'webhook')] },
              { id: 'no', name: null, source: null, extra: {}, steps: [] },
            ],
          };
          setup({
            definitionSteps: [first, split, second, action(afterAskId, 'webhook')] as never,
            steps: [runnableStep(yesId, 'webhook', 0, hook), runnableStep(afterAskId, 'webhook', 1, hook)],
          });
          mocks.plugin.callMethod.mockResolvedValue({});
          mocks.workflow.finishWait.mockResolvedValue();

          await sut.handleAssetTrigger({
            workflowId,
            assetId,
            resume: { waitId: newUuid(), blockId: second.id },
            values: { answer: 'no' },
          });

          expect(ran()).toEqual([]);
          expect(mocks.workflow.log).toHaveBeenCalledWith(expect.objectContaining({ result: WorkflowResult.Halted }));
        });

        describe('FL-2192: nothing a question guards runs without a yes', () => {
          const [trashId, shareId, tagId] = [newUuid(), newUuid(), newUuid()];
          const screenshots = { filter: { isFavorite: { eq: true } } };
          const path = (source: unknown, ...steps: unknown[]) => ({
            id: newUuid(),
            name: null,
            source,
            extra: {},
            steps,
          });
          const splitOn = (source: unknown, yes: unknown[], no: unknown[]) => ({
            ...block('split', {}),
            paths: [path(source, ...yes), path(null, ...no)],
          });
          const onAnswer = (yes: unknown[], no: unknown[] = []) => ({
            ...splitOn({ filter: {} }, yes, no),
            config: { on: 'answer' },
          });
          const [trash, share, tag] = [trashId, shareId, tagId].map((id) => action(id, 'webhook'));

          beforeEach(() => {
            vi.spyOn(WorkflowService.prototype, 'prepareSource').mockImplementation((source) =>
              Promise.resolve({ source } as never),
            );
            mocks.workflow.finishWait.mockResolvedValue();
            mocks.plugin.callMethod.mockResolvedValue({});
          });

          /** What ran for a photo that stopped at `ask`, once for each answer. */
          const answered = async (
            definitionSteps: unknown[],
            ask: { id: string },
            { matches = true, path }: { matches?: boolean; path?: Array<{ blockId: string; pathId: string }> } = {},
          ) => {
            const text = JSON.stringify(definitionSteps);
            setup({
              definitionSteps: definitionSteps as never,
              steps: [trashId, shareId, tagId]
                .filter((id) => text.includes(id))
                .sort((a, b) => text.indexOf(a) - text.indexOf(b))
                .map((id, index) => runnableStep(id, 'webhook', index, hook)),
            });
            mocks.workflow.matchesSource.mockResolvedValue(matches);
            const result: Record<string, string[]> = {};
            for (const answer of ['no', 'yes']) {
              mocks.plugin.callMethod.mockClear();
              await sut.handleAssetTrigger({
                workflowId,
                assetId,
                resume: { waitId: newUuid(), blockId: ask.id },
                path,
                values: { answer, 'ask:answer': answer },
              });
              result[answer] = ran();
            }
            return result;
          };

          it('when the If on the answer is on a path the photo does not take', async () => {
            const [ask, other] = [block('ask', {}), block('ask', {})];
            const split = splitOn(screenshots, [ask, trash], [other, onAnswer([share])]);
            const taken = (index: number) => ({ path: [{ blockId: split.id, pathId: split.paths[index]!.id }] });

            expect(await answered([split], ask, taken(0))).toEqual({ no: [], yes: [trashId] });
            expect(mocks.workflow.log).toHaveBeenCalledWith(
              expect.objectContaining({ result: WorkflowResult.Halted, path: taken(0).path }),
            );
            expect(await answered([split], other, taken(1))).toEqual({ no: [], yes: [shareId] });
          });

          it('when the If on the answer comes after other actions', async () => {
            const ask = block('ask', {});
            expect(await answered([ask, trash, onAnswer([share], [tag])], ask)).toEqual({
              no: [],
              yes: [trashId, shareId],
            });
          });

          it.each([
            ['reaches the If on the answer inside another If', true, { no: [tagId], yes: [shareId] }],
            ['is on the path without one', false, { no: [], yes: [trashId] }],
          ])('when the photo %s', async (_name, matches, expected) => {
            const ask = block('ask', {});
            const remember = block('setVar', { name: 'trip', value: 'Lisbon' });
            const split = splitOn(screenshots, [onAnswer([share], [tag])], [trash]);
            expect(await answered([ask, remember, split], ask, { matches })).toEqual(expected);
          });

          it('when the question is the last step of a path and the next step follows the block', async () => {
            const ask = block('ask', {});
            const split = splitOn(screenshots, [ask], []);
            const path = [{ blockId: split.id, pathId: split.paths[0]!.id }];
            expect(await answered([split, trash], ask, { path })).toEqual({ no: [], yes: [trashId] });
            expect(await answered([split, onAnswer([trash])], ask, { path })).toEqual({ no: [], yes: [trashId] });
          });

          it('when the If on the answer has no condition on its yes path', async () => {
            const ask = block('ask', {});
            const split = onAnswer([trash], [tag]);
            split.paths[0]!.source = null;
            expect(await answered([ask, split], ask)).toEqual({ no: [tagId], yes: [trashId] });
          });

          it('when a condition after the question could not be checked and is tried again', async () => {
            const ask = block('ask', {});
            setup({
              definitionSteps: [ask, splitOn(screenshots, [trash], [])] as never,
              steps: [runnableStep(trashId, 'webhook', 0, hook)],
            });
            mocks.workflow.matchesSource.mockRejectedValueOnce(new Error('model away')).mockResolvedValue(true);

            await sut.handleAssetTrigger({
              workflowId,
              assetId,
              resume: { waitId: newUuid(), blockId: ask.id },
              values: { answer: 'no', 'ask:answer': 'no' },
            });
            await sut.handleAssetTrigger((mocks.job.queue.mock.calls[0]![0] as any).data);

            expect(ran()).toEqual([]);
            expect(mocks.workflow.log).toHaveBeenLastCalledWith(
              expect.objectContaining({ result: WorkflowResult.Halted }),
            );
          });

          it.each([
            ['skip', []],
            ['continue', [trashId]],
          ])('when nobody answers in time (%s)', async (onTimeout, expected) => {
            const [ask, other] = [block('ask', { onTimeout }), block('ask', {})];
            const split = splitOn(screenshots, [ask, trash], [other, onAnswer([share])]);
            setup({
              definitionSteps: [split] as never,
              steps: [runnableStep(trashId, 'webhook', 0, hook), runnableStep(shareId, 'webhook', 1, hook)],
            });
            withTimezone();
            mocks.workflow.matchesSource.mockResolvedValue(true);
            mocks.workflow.pauseRun.mockResolvedValue(true);
            vi.spyOn(NotificationService.prototype, 'sendAutomationMessage').mockResolvedValue({ sent: true });
            await sut.handleAssetTrigger({ workflowId, assetId });
            const row = mocks.workflow.pauseRun.mock.calls[0]![0];

            mocks.workflow.getWaitingLimits.mockResolvedValue([]);
            mocks.workflow.claimDueWaits.mockResolvedValue([{ ...row, answer: null }] as never);
            await (sut as any).resumeWaitingRuns();
            const [{ data }] = mocks.job.queueAll.mock.lastCall![0] as any;
            await sut.handleAssetTrigger(data);

            expect(ran()).toEqual(expected);
          });

          const manifest = JSON.parse(
            readFileSync(new URL('../../../packages/plugin-core/manifest.json', import.meta.url), 'utf8'),
          );
          const templates = manifest.templates.filter((template: unknown) =>
            JSON.stringify(template).includes('"kind":"ask"'),
          );
          it.each<{ name: string; tree: any[] }>(templates)(
            'in the shipped template $name, which acts on a yes only',
            async (template) => {
              let rows: ReturnType<typeof runnableStep>[] = [];
              const build = (nodes: any[]): any[] =>
                nodes.map((node) => {
                  if (node.kind)
                    return {
                      id: newUuid(),
                      name: null,
                      extra: {},
                      ...node,
                      paths: (node.paths ?? []).map((each: any) =>
                        path(each.source ?? null, ...build(each.steps ?? [])),
                      ),
                    };
                  const row = runnableStep(newUuid(), 'webhook', rows.length, hook);
                  rows = [...rows, row];
                  return action(row.id, 'webhook');
                });
              const definitionSteps = build(template.tree);
              const ask = definitionSteps.find((node) => node.kind === 'ask');
              setup({ definitionSteps: definitionSteps as never, steps: rows });
              withTimezone();
              mocks.workflow.pauseRun.mockResolvedValue(true);
              const resume = { waitId: newUuid(), blockId: ask.id };
              const job = { workflowId, assetId, resume };

              await sut.handleAssetTrigger({ ...job, values: { answer: 'no', 'ask:answer': 'no' } });
              expect(ran()).toEqual([]);
              expect(mocks.workflow.log).toHaveBeenCalledWith(
                expect.objectContaining({ result: WorkflowResult.Completed }),
              );

              await sut.handleAssetTrigger({ ...job, values: { answer: 'yes', 'ask:answer': 'yes' } });
              // the yes path acts, or first waits and then acts
              const [wait] = mocks.workflow.pauseRun.mock.calls;
              if (wait) {
                await sut.handleAssetTrigger({
                  ...(wait[0].state.job as any),
                  resume: { waitId: wait[0].id, blockId: wait[0].stepId },
                });
              }
              expect(ran()).toEqual(rows.map(({ id }) => id));
            },
          );
        });

        describe('FL-2192: a run that started is finished', () => {
          const source = { filter: { isFavorite: { eq: true } } };
          const started = () => {
            const wait = block('wait', { minutes: 5 });
            around(wait);
            const workflow = setup({
              definitionSteps: [action(webhookId, 'webhook'), wait, action(afterId, 'webhook')] as never,
              steps: [runnableStep(webhookId, 'webhook', 0, hook), runnableStep(afterId, 'webhook', 1, hook)],
            });
            withTimezone();
            const definition = workflow.definition as { source?: unknown };
            definition.source = source;
            vi.spyOn(WorkflowService.prototype, 'prepareSource').mockImplementation((source) =>
              Promise.resolve({ source } as never),
            );
            mocks.workflow.pauseRun.mockResolvedValue(true);
            // the first step (or the passing of time) takes the photo out of "Which photos"
            mocks.workflow.matchesSource.mockImplementation(() => Promise.resolve(ran().length === 0));
            return { workflow, definition };
          };
          const paused = async () => {
            await sut.handleAssetTrigger({ workflowId, assetId, executionId: newUuid() });
            const [row] = mocks.workflow.pauseRun.mock.calls[0]!;
            return { ...(row.state.job as any), resume: { waitId: row.id, blockId: row.stepId } };
          };

          it('although its own steps changed what "Which photos" sees', async () => {
            started();
            await sut.handleAssetTrigger(await paused());
            expect(ran()).toEqual([webhookId, afterId]);
          });

          it('also when a step failed and is tried again, by itself or by the owner', async () => {
            started();
            const job = await paused();
            mocks.plugin.callMethod.mockRejectedValueOnce(new Error('down'));
            await sut.handleAssetTrigger(job);
            const retry = (mocks.job.queue.mock.calls[0]![0] as any).data;
            await sut.handleAssetTrigger(retry);
            expect(ran()).toEqual([webhookId, afterId, afterId]);

            await sut.handleAssetTrigger({ workflowId, assetId, manual: true, attempt: 2 });
            expect(ran()).toHaveLength(4);
          });

          it('also when its worker stopped after a step', async () => {
            started();
            mocks.workflow.matchesSource.mockResolvedValue(false);
            mocks.workflow.getCompletedSteps.mockResolvedValue(new Map([[webhookId, { halted: false }]]));
            await sut.handleAssetTrigger({ workflowId, assetId, executionId: newUuid() });
            expect(mocks.workflow.pauseRun).toHaveBeenCalledOnce();
          });

          it('unless the owner changed "Which photos" meanwhile, which run history says', async () => {
            const { definition } = started();
            const job = await paused();
            definition.source = { filter: { isFavorite: { eq: false } } };
            await expect(sut.handleAssetTrigger(job)).resolves.toBe(JobStatus.Skipped);
            expect(ran()).toEqual([webhookId]);
            expect(mocks.workflow.log).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({
                runId: job.runId,
                result: WorkflowResult.Error,
                errorCode: WorkflowRunErrorCode.Unsupported,
                error: expect.stringContaining('no longer runs for this photo'),
              }),
            );
          });

          it.each([
            [
              'the photo is in the Trash, deleted, Locked or hidden',
              () => mocks.workflow.isWorkflowEligible.mockResolvedValue(false),
            ],
            [
              'the photo has another owner',
              () => mocks.workflow.getForAssetV1.mockResolvedValue({ id: assetId, ownerId: newUuid() } as never),
            ],
          ])('unless %s, which run history says', async (_name, change) => {
            const { workflow } = started();
            (workflow as { ownerId?: string }).ownerId = ownerId;
            const job = await paused();
            change();
            await expect(sut.handleAssetTrigger(job)).resolves.toBe(JobStatus.Skipped);
            expect(ran()).toEqual([webhookId]);
            expect(mocks.workflow.log).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({ error: expect.stringContaining('can no longer use this photo') }),
            );
          });

          it('unless the owner lost access to an album "Which photos" names, which run history says', async () => {
            const { definition } = started();
            const albumId = newUuid();
            definition.source = { filter: { albumIds: { any: [albumId] } } };
            mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set([albumId]));
            const job = await paused();
            mocks.access.album.checkOwnerAccess.mockResolvedValue(new Set());
            await expect(sut.handleAssetTrigger(job)).resolves.toBe(JobStatus.Skipped);
            expect(ran()).toEqual([webhookId]);
            expect(mocks.workflow.log).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({ error: expect.stringContaining('no longer runs for this photo') }),
            );
          });

          it('unless the automation was turned off before its retry, which run history says', async () => {
            const { workflow } = started();
            mocks.workflow.getForWorkflowRun.mockImplementation((_id, options) =>
              Promise.resolve((options?.includeOff ? workflow : undefined) as never),
            );
            await sut.handleAssetTrigger({ workflowId, assetId, fromStepId: afterId, attempt: 1 });
            expect(ran()).toEqual([]);
            expect(mocks.workflow.log).toHaveBeenCalledExactlyOnceWith(
              expect.objectContaining({ error: expect.stringContaining('turned off or changed') }),
            );
          });

          it('and a photo that never matched is not logged', async () => {
            started();
            mocks.workflow.matchesSource.mockResolvedValue(false);
            await expect(sut.handleAssetTrigger({ workflowId, assetId })).resolves.toBe(JobStatus.Skipped);
            expect(mocks.workflow.log).not.toHaveBeenCalled();
          });
        });

        it.each([
          ['goes straight on while At most has room', 'passed', [webhookId, afterId]],
          ['waits its turn when At most is full', 'waiting', [webhookId]],
        ] as const)('%s', async (_name, turn, steps) => {
          const limit = block('limit', { count: 200, per: 'hour' });
          around(limit);
          mocks.workflow.takeLimitTurn.mockResolvedValue(turn);

          await sut.handleAssetTrigger({ workflowId, assetId });

          expect(ran()).toEqual(steps);
          expect(mocks.workflow.takeLimitTurn).toHaveBeenCalledWith(
            expect.objectContaining({ stepId: limit.id, reason: 'limit' }),
            200,
            60 * 60 * 1000,
            { wait: true },
          );
        });

        it('the pass hands back runs whose turn or time has come, each as one job', async () => {
          const limit = block('limit', { count: 3, per: 'day' });
          around(limit);
          mocks.workflow.withRuntimeLock.mockImplementation(async (run) => run(async () => {}));
          mocks.workflow.search.mockResolvedValue([]);
          mocks.workflow.pendingBatches.mockResolvedValue([]);
          const row = (reason: string, stepId: string, more: object = {}) => ({
            id: newUuid(),
            reason,
            stepId,
            answer: null,
            state: { job: { workflowId, assetId, runId: 'run-1', values: { trip: 'Lisbon' } } },
            ...more,
          });
          const turn = row('limit', limit.id);
          const unanswered = row('ask', 'ask-1', { state: { job: { workflowId, assetId }, timeoutAnswer: 'yes' } });
          const declined = row('ask', 'ask-2', { answer: 'no' });
          mocks.workflow.getWaitingLimits.mockResolvedValue([{ workflowId, stepId: limit.id }]);
          mocks.workflow.releaseLimitTurns.mockResolvedValue([turn] as never);
          mocks.workflow.claimDueWaits.mockResolvedValue([unanswered, declined] as never);

          await sut.runWorkflowPass();

          expect(mocks.workflow.releaseLimitTurns).toHaveBeenCalledWith(workflowId, limit.id, 3, 24 * 60 * 60 * 1000);
          expect(mocks.job.queueAll).toHaveBeenCalledWith([
            {
              name: JobName.WorkflowAssetTrigger,
              data: {
                workflowId,
                assetId,
                runId: 'run-1',
                values: { trip: 'Lisbon' },
                executionId: turn.id,
                resume: { waitId: turn.id, blockId: limit.id },
              },
            },
            expect.objectContaining({
              data: expect.objectContaining({
                executionId: unanswered.id,
                values: { answer: 'yes', 'ask:answer': 'yes' },
              }),
            }),
            expect.objectContaining({
              data: expect.objectContaining({ values: { trip: 'Lisbon', answer: 'no', 'ask:answer': 'no' } }),
            }),
          ]);
        });
      });
    });

    it('logs a completed first attempt', async () => {
      setup();
      mocks.plugin.callMethod.mockResolvedValue({});

      await sut.handleAssetTrigger({ workflowId, assetId });

      expect(mocks.plugin.callMethod).toHaveBeenCalledTimes(2);
      expect(mocks.workflow.log).toHaveBeenCalledWith(
        expect.objectContaining({ workflowId, result: WorkflowResult.Completed, attempt: 0, triggerDataId: assetId }),
      );
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('refuses a definition whose method is not installed, without running any step', async () => {
      const unknownId = newUuid();
      setup({
        steps: [runnableStep(webhookId, 'webhook', 1, { url: 'https://hooks.example.test' })],
        definitionSteps: [
          { id: unknownId, method: 'third-party#onlyPortraits', config: { minimum: 3 }, enabled: true },
          {
            id: webhookId,
            method: 'frameleaf-plugin-core#webhook',
            config: { url: 'https://hooks.example.test' },
            enabled: true,
          },
        ],
      });

      await expect(sut.handleAssetTrigger({ workflowId, assetId })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
      expect(mocks.workflow.log).toHaveBeenCalledWith(
        expect.objectContaining({
          result: WorkflowResult.Error,
          errorCode: WorkflowRunErrorCode.Unsupported,
          error: expect.stringContaining('Step 1: this plugin method is unavailable'),
        }),
      );
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('refuses to run the remaining steps when a plugin upgrade removed a runnable step', async () => {
      // the filter's runnable step was deleted with its method; the method now resolves again (reinstalled)
      setup({
        steps: [runnableStep(webhookId, 'webhook', 1, { url: 'https://hooks.example.test' })],
        definitionSteps: [
          { id: filterId, method: 'frameleaf-plugin-core#assetTypeFilter', config: {}, enabled: true },
          {
            id: webhookId,
            method: 'frameleaf-plugin-core#webhook',
            config: { url: 'https://hooks.example.test' },
            enabled: true,
          },
        ],
      });

      await expect(sut.handleAssetTrigger({ workflowId, assetId })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
      expect(mocks.workflow.log).toHaveBeenCalledWith(
        expect.objectContaining({ errorCode: WorkflowRunErrorCode.Unsupported }),
      );
    });

    it('refuses a step whose parameters no longer match the installed schema', async () => {
      setup({ steps: [runnableStep(webhookId, 'webhook', 0, {})] });

      await expect(sut.handleAssetTrigger({ workflowId, assetId })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
      expect(mocks.workflow.log.mock.calls[0]![0].error).toContain('is required');
    });

    it('records a plugin failure without the stored credential and retries once from the failed step', async () => {
      setup({
        steps: [
          runnableStep(filterId, 'assetTypeFilter', 0),
          runnableStep(webhookId, 'webhook', 1, {
            url: 'https://hooks.example.test',
            headerValue: 'Bearer s3cret-token',
          }),
        ],
      });
      mocks.plugin.callMethod
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(new Error('401 from hooks.example.test for Bearer s3cret-token'));

      await expect(sut.handleAssetTrigger({ workflowId, assetId })).resolves.toBe(JobStatus.Failed);

      const [entry] = mocks.workflow.log.mock.calls[0]!;
      expect(entry).toMatchObject({
        result: WorkflowResult.Error,
        errorCode: WorkflowRunErrorCode.StepFailed,
        workflowStepId: webhookId,
        attempt: 0,
      });
      expect(entry.error).not.toContain('s3cret-token');
      expect(entry.error).toContain('[credential]');
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.WorkflowAssetTrigger,
        data: {
          workflowId,
          assetId,
          runId: entry.runId,
          causation: expect.arrayContaining([expect.stringMatching(/^chain:/)]),
          attempt: 1,
          fromStepId: webhookId,
          definitionSha256: expect.stringMatching(/^[\da-f]{64}$/),
          executionId: expect.any(String),
        },
      });
    });

    it('keeps credentials held in a definition’s extra fields out of run history (FL-82)', async () => {
      const workflow = setup();
      (workflow.definition.steps[1] as { extra: Record<string, unknown> }).extra = {
        legacyAuth: { token: 'step-extra-token' },
      };
      (workflow.definition as { extra: Record<string, unknown> }).extra = { apiKey: 'workflow-extra-key' };
      mocks.plugin.callMethod
        .mockResolvedValueOnce({})
        .mockRejectedValueOnce(new Error('refused step-extra-token and workflow-extra-key'));

      await expect(sut.handleAssetTrigger({ workflowId, assetId })).resolves.toBe(JobStatus.Failed);

      const [entry] = mocks.workflow.log.mock.calls[0]!;
      expect(entry.error).toBe('refused [credential] and [credential]');
    });

    it('runs the automatic retry from the failed step and does not retry it again', async () => {
      setup();
      mocks.plugin.callMethod.mockResolvedValueOnce({}).mockRejectedValue(new Error('still failing'));
      await sut.handleAssetTrigger({ workflowId, assetId });
      const retryJob = mocks.job.queue.mock.calls[0]![0].data as Parameters<
        WorkflowExecutionService['handleAssetTrigger']
      >[0];
      mocks.plugin.callMethod.mockClear();
      mocks.job.queue.mockClear();

      await expect(sut.handleAssetTrigger(retryJob)).resolves.toBe(JobStatus.Failed);

      expect(mocks.plugin.callMethod).toHaveBeenCalledOnce();
      expect(mocks.plugin.callMethod).toHaveBeenCalledWith(
        expect.objectContaining({ methodName: 'webhook' }),
        expect.any(Object),
        expect.any(Object),
      );
      expect(mocks.workflow.log).toHaveBeenCalledWith(expect.objectContaining({ runId: retryJob.runId, attempt: 1 }));
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('continues after an earlier step saved its own config before the next step failed', async () => {
      const workflow = setup();
      const resolvedConfig = { albumId: newUuid(), allowedTypes: ['IMAGE'] };
      mocks.workflow.updateStepConfig.mockImplementation((_workflowId, stepId, config) => {
        expect(stepId).toBe(filterId);
        // A jsonb read can return object keys in a different order than the plugin response.
        const persisted = { allowedTypes: config.allowedTypes, albumId: config.albumId };
        workflow.definition.steps[0]!.config = persisted;
        workflow.steps[0]!.config = persisted;
        return Promise.resolve();
      });
      mocks.plugin.callMethod
        .mockResolvedValueOnce({ config: resolvedConfig })
        .mockRejectedValueOnce(new Error('webhook failed'));

      await expect(sut.handleAssetTrigger({ workflowId, assetId })).resolves.toBe(JobStatus.Failed);
      const retryJob = mocks.job.queue.mock.calls[0]![0].data as Parameters<
        WorkflowExecutionService['handleAssetTrigger']
      >[0];
      expect(retryJob.definitionSha256).toMatch(/^[\da-f]{64}$/);

      mocks.plugin.callMethod.mockClear().mockResolvedValue({});
      await expect(sut.handleAssetTrigger(retryJob)).resolves.toBeUndefined();
      expect(mocks.plugin.callMethod).toHaveBeenCalledOnce();
      expect(mocks.plugin.callMethod).toHaveBeenCalledWith(
        expect.objectContaining({ methodName: 'webhook' }),
        expect.any(Object),
        expect.any(Object),
      );
    });

    it('still refuses an owner edit after a step saved its own config', async () => {
      const workflow = setup();
      mocks.workflow.updateStepConfig.mockImplementation((_workflowId, _stepId, config) => {
        workflow.definition.steps[0]!.config = config;
        workflow.steps[0]!.config = config;
        return Promise.resolve();
      });
      mocks.plugin.callMethod
        .mockResolvedValueOnce({ config: { allowedTypes: ['IMAGE'] } })
        .mockRejectedValueOnce(new Error('webhook failed'));

      await sut.handleAssetTrigger({ workflowId, assetId });
      const retryJob = mocks.job.queue.mock.calls[0]![0].data as Parameters<
        WorkflowExecutionService['handleAssetTrigger']
      >[0];
      const insertedId = newUuid();
      workflow.steps.unshift(runnableStep(insertedId, 'assetTypeFilter', 0, { allowedTypes: ['VIDEO'] }));
      workflow.definition.steps.unshift({
        id: insertedId,
        method: 'frameleaf-plugin-core#assetTypeFilter',
        config: { allowedTypes: ['VIDEO'] },
        enabled: true,
        extra: {},
      });
      mocks.plugin.callMethod.mockClear();

      await expect(sut.handleAssetTrigger(retryJob)).resolves.toBe(JobStatus.Skipped);
      expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
      expect(mocks.workflow.log).toHaveBeenCalledWith(
        expect.objectContaining({ attempt: 1, errorCode: WorkflowRunErrorCode.Unsupported }),
      );
    });

    it('refuses to continue after a new restrictive filter is inserted ahead of the failed step', async () => {
      const workflow = setup();
      mocks.plugin.callMethod.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('webhook failed'));
      await sut.handleAssetTrigger({ workflowId, assetId });
      const retryJob = mocks.job.queue.mock.calls[0]![0].data as Parameters<
        WorkflowExecutionService['handleAssetTrigger']
      >[0];
      mocks.plugin.callMethod.mockClear();

      const insertedId = newUuid();
      workflow.steps.unshift(runnableStep(insertedId, 'assetTypeFilter', 0, { allowedTypes: ['IMAGE'] }));
      workflow.definition.steps.unshift({
        id: insertedId,
        method: 'frameleaf-plugin-core#assetTypeFilter',
        config: { allowedTypes: ['IMAGE'] },
        enabled: true,
        extra: {},
      });
      await expect(sut.handleAssetTrigger(retryJob)).resolves.toBe(JobStatus.Skipped);

      expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
      expect(mocks.workflow.log).toHaveBeenCalledWith(
        expect.objectContaining({
          attempt: 1,
          errorCode: WorkflowRunErrorCode.Unsupported,
          error: expect.stringContaining('changed'),
        }),
      );
    });

    it('refuses to continue when a retained step id has edited filter parameters', async () => {
      const workflow = setup();
      mocks.plugin.callMethod.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('webhook failed'));
      await sut.handleAssetTrigger({ workflowId, assetId });
      const retryJob = mocks.job.queue.mock.calls[0]![0].data as Parameters<
        WorkflowExecutionService['handleAssetTrigger']
      >[0];
      mocks.plugin.callMethod.mockClear();

      workflow.definition.steps[0]!.config = { allowedTypes: ['VIDEO'] };
      await expect(sut.handleAssetTrigger(retryJob)).resolves.toBe(JobStatus.Skipped);
      expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
    });

    it('never retries a manual retry automatically', async () => {
      setup();
      mocks.plugin.callMethod.mockRejectedValue(new Error('failing'));

      await sut.handleAssetTrigger({ workflowId, assetId, runId: newUuid(), attempt: 2, manual: true });

      expect(mocks.job.queue).not.toHaveBeenCalled();
    });

    it('does not run a retry whose failed step was edited away', async () => {
      setup();
      mocks.plugin.callMethod.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('webhook failed'));
      await sut.handleAssetTrigger({ workflowId, assetId });
      const retryJob = mocks.job.queue.mock.calls[0]![0].data as Parameters<
        WorkflowExecutionService['handleAssetTrigger']
      >[0];
      mocks.plugin.callMethod.mockClear();

      await expect(sut.handleAssetTrigger({ ...retryJob, fromStepId: newUuid() })).resolves.toBe(JobStatus.Skipped);

      expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
    });

    it('refuses an older continuation job without a definition fingerprint', async () => {
      setup();

      await expect(
        sut.handleAssetTrigger({ workflowId, assetId, runId: newUuid(), attempt: 1, fromStepId: webhookId }),
      ).resolves.toBe(JobStatus.Skipped);

      expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
      expect(mocks.workflow.log).toHaveBeenCalledWith(
        expect.objectContaining({ errorCode: WorkflowRunErrorCode.Unsupported }),
      );
    });

    it('treats a paused or deleted workflow as a cancelled run', async () => {
      setup();
      mocks.workflow.getForWorkflowRun.mockResolvedValue(undefined);

      await expect(
        sut.handleAssetTrigger({ workflowId, assetId, runId: newUuid(), attempt: 1 }),
      ).resolves.toBeUndefined();

      expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
      expect(mocks.workflow.log).not.toHaveBeenCalled();
    });

    describe('an automation that is off, run once on the library (FL-1970)', () => {
      /** The stored automation is found only by a lookup that asks for one that is off too. */
      const switchedOff = () => {
        const workflow = setup();
        mocks.workflow.getForWorkflowRun.mockImplementation((_id, options) =>
          Promise.resolve(options?.includeOff ? (workflow as never) : undefined),
        );
        return workflow;
      };

      it('runs each photo of a one-time run on the library while the automation is off', async () => {
        const workflow = switchedOff();
        const batchId = newUuid();
        const itemId = newUuid();
        const batch = {
          id: batchId,
          workflowId,
          ownerId,
          reason: 'manual',
          status: 'running',
          source: { filter: {} },
          snapshotAt: new Date(),
          embedding: null,
          embeddingKey: null,
          definitionSha256: workflowDefinitionHash(workflow.definition as never),
        };
        mocks.workflow.withRuntimeLock.mockImplementation(async (run) => run(async () => {}));
        mocks.workflow.getWaitingLimits.mockResolvedValue([]);
        mocks.workflow.claimDueWaits.mockResolvedValue([]);
        mocks.workflow.search.mockResolvedValue([]);
        mocks.workflow.pendingBatches.mockResolvedValue([batch] as never);
        mocks.workflow.nextBatchItem
          .mockResolvedValueOnce({ id: itemId, assetId, attempt: 0, fromStepId: null })
          .mockResolvedValue(undefined as never);
        mocks.workflow.getBatches.mockResolvedValue([batch] as never);
        mocks.workflow.matchesSource.mockResolvedValue(true);
        mocks.workflow.isBatchActive.mockResolvedValue(true);
        mocks.workflow.finishBatchItem.mockResolvedValue();
        mocks.workflow.finishBatch.mockResolvedValue();
        mocks.workflow.cancelBatches.mockResolvedValue();
        mocks.plugin.callMethod.mockResolvedValue({});

        await sut.runWorkflowPass();

        expect(mocks.workflow.cancelBatches).not.toHaveBeenCalled();
        expect(mocks.plugin.callMethod).toHaveBeenCalledTimes(2);
        expect(mocks.workflow.finishBatchItem).toHaveBeenCalledWith(batchId, itemId, 'completed');
        expect(mocks.workflow.log).toHaveBeenCalledWith(
          expect.objectContaining({ workflowId, runId: itemId, result: WorkflowResult.Completed }),
        );
      });

      it('carries on waiting runs during a long run, not only after it', async () => {
        const batch = { id: newUuid(), workflowId, reason: 'manual', status: 'running', source: { filter: {} } };
        const item = { id: newUuid(), assetId, attempt: 0, fromStepId: null };
        mocks.workflow.withRuntimeLock.mockImplementation(async (run) => run(async () => {}));
        mocks.workflow.getWaitingLimits.mockResolvedValue([]);
        mocks.workflow.claimDueWaits.mockResolvedValue([]);
        mocks.workflow.search.mockResolvedValue([]);
        mocks.workflow.pendingBatches.mockResolvedValue([batch] as never);
        mocks.workflow.getBatches.mockResolvedValue([batch] as never);
        mocks.workflow.getForWorkflowRun.mockResolvedValue(undefined as never);
        mocks.workflow.finishBatch.mockResolvedValue();
        mocks.workflow.cancelBatches.mockResolvedValue();
        let clock = 0;
        const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
        mocks.workflow.nextBatchItem.mockImplementation((() => {
          clock += 61_000;
          return Promise.resolve(item);
        }) as never);
        try {
          await sut.runWorkflowPass();
        } finally {
          now.mockRestore();
        }
        // once inside the run, once after it
        expect(mocks.workflow.claimDueWaits).toHaveBeenCalledTimes(2);
      });

      it('starts a schedule that comes due during a long run once, then goes on with the long run', async () => {
        const long = { id: newUuid(), workflowId, reason: 'manual', status: 'running', source: { filter: {} } };
        const due = { ...long, id: newUuid(), workflowId: newUuid(), reason: 'schedule' };
        const start = Date.parse('2026-12-01T08:58:30.000Z');
        const nextAt = new Date('2026-12-01T09:00:00.000Z');
        const later = new Date('2026-12-02T09:00:00.000Z');
        let clock = start;
        let occurrence = nextAt;
        const pending = [long];
        const order: string[] = [];
        mocks.workflow.withRuntimeLock.mockImplementation(async (run) => run(async () => {}));
        mocks.workflow.getWaitingLimits.mockResolvedValue([]);
        mocks.workflow.claimDueWaits.mockResolvedValue([]);
        mocks.workflow.syncSchedule.mockResolvedValue();
        mocks.workflow.getSchedule.mockImplementation((() => Promise.resolve({ nextAt: occurrence })) as never);
        mocks.workflow.advanceSchedule.mockImplementation((() => {
          occurrence = later;
          return Promise.resolve();
        }) as never);
        mocks.workflow.search.mockResolvedValue([
          {
            id: due.workflowId,
            ownerId: newUuid(),
            updatedAt: new Date(start),
            definition: { schedule: { cron: '0 9 * * *' } },
          },
        ] as never);
        const runBatch = vi.spyOn(WorkflowService.prototype, 'runBatch').mockImplementation((() => {
          pending.push(due);
          return Promise.resolve();
        }) as never);
        mocks.workflow.pendingBatches.mockImplementation((() => Promise.resolve([...pending])) as never);
        mocks.workflow.getBatches.mockImplementation(((_: string, id: string) =>
          Promise.resolve([id === due.id ? due : long])) as never);
        const left = new Map([
          [long.id, 5],
          [due.id, 1],
        ]);
        mocks.workflow.nextBatchItem.mockImplementation(((id: string) =>
          Promise.resolve(
            left.get(id) ? { id: newUuid(), assetId, attempt: 0, fromStepId: null } : undefined,
          )) as never);
        mocks.workflow.getForWorkflowRun.mockRejectedValue(new Error('not under test'));
        mocks.workflow.finishBatchItem.mockImplementation(((id: string) => {
          order.push(id === due.id ? 'due' : 'long');
          left.set(id, left.get(id)! - 1);
          clock += 40_000;
          return Promise.resolve();
        }) as never);
        mocks.workflow.finishBatch.mockResolvedValue();
        vi.useFakeTimers({ toFake: ['Date'], now: start });
        const now = vi.spyOn(Date, 'now').mockImplementation(() => {
          vi.setSystemTime(clock);
          return clock;
        });
        try {
          await sut.runWorkflowPass();
        } finally {
          now.mockRestore();
          vi.useRealTimers();
        }
        // looked for at 80 s (not due yet), and again at 160 s
        expect(order).toEqual(['long', 'long', 'long', 'long', 'due', 'long']);
        expect(runBatch).toHaveBeenCalledOnce();
        expect(mocks.workflow.advanceSchedule).toHaveBeenCalledExactlyOnceWith(due.workflowId, nextAt, later);
        expect(mocks.workflow.finishBatch.mock.calls).toEqual([[due.id], [long.id]]);
        runBatch.mockRestore();
      });

      it('still skips a run that does not belong to a one-time run on the library', async () => {
        switchedOff();

        await sut.handleAssetTrigger({ workflowId, assetId, runId: newUuid() });

        expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
      });

      it('does not run a photo of a scheduled run while the automation is off', async () => {
        switchedOff();
        mocks.workflow.isBatchActive.mockResolvedValue(true);
        mocks.plugin.callMethod.mockResolvedValue({});

        await sut.handleAssetTrigger({ workflowId, assetId, runId: newUuid(), batchId: newUuid() });

        expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
        expect(mocks.workflow.getForWorkflowRun).toHaveBeenCalledWith(workflowId, { includeOff: false });
      });

      it('stops a photo of the run once the run is cancelled', async () => {
        switchedOff();
        mocks.workflow.isBatchActive.mockResolvedValue(false);

        await expect(
          sut.handleAssetTrigger({ workflowId, assetId, runId: newUuid(), batchId: newUuid(), runsWhileOff: true }),
        ).resolves.toBe(JobStatus.Skipped);

        expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
      });

      it('runs a manual retry of a photo from that run', async () => {
        switchedOff();
        mocks.plugin.callMethod.mockResolvedValue({});

        await sut.handleAssetTrigger({
          workflowId,
          assetId,
          runId: newUuid(),
          attempt: 1,
          manual: true,
          runsWhileOff: true,
          executionId: newUuid(),
        });

        expect(mocks.plugin.callMethod).toHaveBeenCalledTimes(2);
        expect(mocks.workflow.getForWorkflowRun).toHaveBeenCalledWith(workflowId, { includeOff: true });
      });
    });

    it('keeps what a plugin stores in its step in the definition too', async () => {
      setup();
      mocks.plugin.callMethod
        .mockResolvedValueOnce({ config: { allowedTypes: ['IMAGE'], seen: 1 } })
        .mockResolvedValue({});

      await sut.handleAssetTrigger({ workflowId, assetId });

      expect(mocks.workflow.updateStepConfig).toHaveBeenCalledWith(workflowId, filterId, {
        allowedTypes: ['IMAGE'],
        seen: 1,
      });
    });

    describe('a step whose changes were written (FL-169)', () => {
      it('resumes after the step, not at it, when reading the changes back fails', async () => {
        setup();
        mocks.plugin.callMethod.mockResolvedValueOnce({ changes: { asset: { isFavorite: true } } });
        // the first read loads the trigger data; the read after the write fails
        mocks.workflow.getForAssetV1
          .mockResolvedValueOnce({ id: assetId, ownerId } as never)
          .mockRejectedValueOnce(new Error('database unavailable'));
        const update = vitest.spyOn(AssetService.prototype, 'update').mockResolvedValue({} as never);

        await expect(sut.handleAssetTrigger({ workflowId, assetId })).resolves.toBe(JobStatus.Failed);

        expect(update).toHaveBeenCalledOnce();
        expect(mocks.plugin.callMethod).toHaveBeenCalledOnce();
        expect(mocks.workflow.log).toHaveBeenCalledWith(
          expect.objectContaining({ errorCode: WorkflowRunErrorCode.StepFailed, workflowStepId: filterId }),
        );
        expect(mocks.job.queue).toHaveBeenCalledWith({
          name: JobName.WorkflowAssetTrigger,
          data: expect.objectContaining({ attempt: 1, fromStepId: webhookId }),
        });
      });

      it('resumes after the step when saving its own config fails', async () => {
        setup();
        mocks.plugin.callMethod.mockResolvedValueOnce({ config: { allowedTypes: ['IMAGE'] } });
        mocks.workflow.updateStepConfig.mockRejectedValue(new Error('database unavailable'));

        await expect(sut.handleAssetTrigger({ workflowId, assetId })).resolves.toBe(JobStatus.Failed);

        expect(mocks.plugin.callMethod).toHaveBeenCalledOnce();
        expect(mocks.job.queue).toHaveBeenCalledWith({
          name: JobName.WorkflowAssetTrigger,
          data: expect.objectContaining({ attempt: 1, fromStepId: webhookId }),
        });
      });

      it('queues no retry when the last step fails after its changes were written', async () => {
        setup();
        mocks.plugin.callMethod.mockResolvedValueOnce({}).mockResolvedValueOnce({ config: { url: 'https://x.test' } });
        mocks.workflow.updateStepConfig.mockRejectedValue(new Error('database unavailable'));

        await expect(sut.handleAssetTrigger({ workflowId, assetId })).resolves.toBe(JobStatus.Failed);

        expect(mocks.plugin.callMethod).toHaveBeenCalledTimes(2);
        expect(mocks.workflow.log).toHaveBeenCalledWith(
          expect.objectContaining({ errorCode: WorkflowRunErrorCode.StepFailed, workflowStepId: webhookId }),
        );
        expect(mocks.job.queue).not.toHaveBeenCalled();
      });

      it('queues no retry when a halting step fails after its changes were written', async () => {
        setup();
        mocks.plugin.callMethod.mockResolvedValueOnce({ config: { seen: 1 }, workflow: { continue: false } });
        mocks.workflow.updateStepConfig.mockRejectedValue(new Error('database unavailable'));

        await expect(sut.handleAssetTrigger({ workflowId, assetId })).resolves.toBe(JobStatus.Failed);

        expect(mocks.plugin.callMethod).toHaveBeenCalledOnce();
        expect(mocks.job.queue).not.toHaveBeenCalled();
      });

      it('still runs a step again when writing its changes failed', async () => {
        setup();
        mocks.plugin.callMethod.mockResolvedValueOnce({ changes: { asset: { isFavorite: true } } });
        vitest.spyOn(AssetService.prototype, 'update').mockRejectedValue(new Error('update refused'));

        await expect(sut.handleAssetTrigger({ workflowId, assetId })).resolves.toBe(JobStatus.Failed);

        expect(mocks.job.queue).toHaveBeenCalledWith({
          name: JobName.WorkflowAssetTrigger,
          data: expect.objectContaining({ attempt: 1, fromStepId: filterId }),
        });
      });
    });

    describe('after its steps ran (FL-169)', () => {
      it('does not fail the job when the completed result cannot be saved', async () => {
        setup();
        mocks.plugin.callMethod.mockResolvedValue({});
        mocks.workflow.log.mockRejectedValue(new Error('database unavailable'));

        await expect(sut.handleAssetTrigger({ workflowId, assetId })).resolves.toBeUndefined();

        expect(mocks.plugin.callMethod).toHaveBeenCalledTimes(2);
        expect(mocks.workflow.log).toHaveBeenCalledWith(expect.objectContaining({ result: WorkflowResult.Completed }));
        expect(mocks.job.queue).not.toHaveBeenCalled();
      });

      it('does not fail the job or retry a halting step when the halt cannot be saved', async () => {
        setup();
        mocks.plugin.callMethod.mockResolvedValueOnce({ workflow: { continue: false } });
        mocks.workflow.log.mockRejectedValue(new Error('database unavailable'));

        await expect(sut.handleAssetTrigger({ workflowId, assetId })).resolves.toBeUndefined();

        expect(mocks.plugin.callMethod).toHaveBeenCalledOnce();
        expect(mocks.workflow.log).toHaveBeenCalledOnce();
        expect(mocks.workflow.log).toHaveBeenCalledWith(
          expect.objectContaining({ result: WorkflowResult.Halted, workflowStepId: filterId }),
        );
        expect(mocks.job.queue).not.toHaveBeenCalled();
      });

      it('still queues the retry from the failed step when the step error cannot be saved', async () => {
        setup();
        mocks.plugin.callMethod.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('webhook failed'));
        mocks.workflow.log.mockRejectedValue(new Error('database unavailable'));

        await expect(sut.handleAssetTrigger({ workflowId, assetId })).resolves.toBe(JobStatus.Failed);

        expect(mocks.job.queue).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ attempt: 1, fromStepId: webhookId }) }),
        );
      });

      it('reports a failed step without throwing when its automatic retry cannot be queued', async () => {
        setup();
        mocks.plugin.callMethod.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('webhook failed'));
        mocks.job.queue.mockRejectedValue(new Error('queue database unavailable'));

        await expect(sut.handleAssetTrigger({ workflowId, assetId })).resolves.toBe(JobStatus.Failed);

        expect(mocks.plugin.callMethod).toHaveBeenCalledTimes(2);
        expect(mocks.workflow.log).toHaveBeenCalledWith(
          expect.objectContaining({ errorCode: WorkflowRunErrorCode.StepFailed, workflowStepId: webhookId }),
        );
      });

      it('still fails the job when run history cannot be saved before any step ran', async () => {
        setup({ steps: [runnableStep(webhookId, 'webhook', 0, {})] });
        mocks.workflow.log.mockRejectedValue(new Error('database unavailable'));

        await expect(sut.handleAssetTrigger({ workflowId, assetId })).rejects.toThrow('database unavailable');

        expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
      });
    });

    describe('a run that fails before its first step (FL-179)', () => {
      it('is recorded in run history, where Retry can run it again', async () => {
        setup();
        mocks.workflow.getForAssetV1.mockRejectedValue(new Error('database unavailable'));

        await expect(sut.handleAssetTrigger({ workflowId, assetId })).rejects.toThrow('database unavailable');

        expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
        expect(mocks.workflow.log).toHaveBeenCalledExactlyOnceWith({
          workflowId,
          runId: expect.any(String),
          attempt: 0,
          triggerDataId: assetId,
          result: WorkflowResult.Error,
          errorCode: null,
          error: 'database unavailable',
        });
      });

      it('keeps the run id it was queued with and hides credentials from the definition', async () => {
        const workflow = setup();
        (workflow.definition as { extra: Record<string, unknown> }).extra = { apiKey: 'workflow-extra-key' };
        const runId = newUuid();
        mocks.workflow.getForAssetV1.mockRejectedValue(new Error('refused workflow-extra-key'));

        await expect(sut.handleAssetTrigger({ workflowId, assetId, runId, attempt: 2 })).rejects.toThrow();

        const [entry] = mocks.workflow.log.mock.calls[0]!;
        expect(entry).toMatchObject({ runId, attempt: 2, result: WorkflowResult.Error });
        expect(entry.error).not.toContain('workflow-extra-key');
      });

      it('records nothing when run history is off', async () => {
        setup({ logging: false });
        mocks.workflow.getForAssetV1.mockRejectedValue(new Error('database unavailable'));

        await expect(sut.handleAssetTrigger({ workflowId, assetId })).rejects.toThrow('database unavailable');

        expect(mocks.workflow.log).not.toHaveBeenCalled();
      });
    });

    it('does not execute external plugin work if durable step accounting is unavailable', async () => {
      setup();
      mocks.workflow.getCompletedSteps.mockRejectedValue(new Error('workflow_run_step unavailable'));
      await expect(
        sut.handleAssetTrigger({ workflowId, assetId, runId: newUuid(), executionId: newUuid() }),
      ).rejects.toThrow('workflow_run_step unavailable');
      expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
      expect(mocks.workflow.log).toHaveBeenCalledWith(expect.objectContaining({ result: WorkflowResult.Error }));
    });

    describe('a stalled job replayed with the same data (FL-179)', () => {
      const runId = newUuid();
      const executionId = newUuid();

      beforeEach(() => {});

      it('records each step it completes under the job’s execution id', async () => {
        setup();
        mocks.workflow.getCompletedSteps.mockResolvedValue(new Map());
        mocks.workflow.completeStep.mockResolvedValue();
        mocks.workflow.claimCausation.mockResolvedValue(true);
        mocks.plugin.callMethod.mockResolvedValue({});

        await expect(sut.handleAssetTrigger({ workflowId, assetId, runId, executionId })).resolves.toBeUndefined();

        expect(mocks.workflow.getCompletedSteps).toHaveBeenCalledWith(executionId);
        expect(mocks.workflow.completeStep.mock.calls).toEqual([
          [{ executionId, workflowId, stepId: filterId, halted: false }],
          [{ executionId, workflowId, stepId: webhookId, halted: false }],
        ]);
        // recorded before the next step starts
        expect(mocks.workflow.completeStep.mock.invocationCallOrder[0]).toBeLessThan(
          mocks.plugin.callMethod.mock.invocationCallOrder[1],
        );
      });

      it('skips the steps an earlier run of the job completed', async () => {
        setup();
        mocks.workflow.getCompletedSteps.mockResolvedValue(new Map([[filterId, { halted: false }]]));
        mocks.workflow.getLatestRunAttempt.mockResolvedValue(undefined);
        mocks.workflow.completeStep.mockResolvedValue();
        mocks.workflow.claimCausation.mockResolvedValue(true);
        mocks.plugin.callMethod.mockResolvedValue({});

        await expect(sut.handleAssetTrigger({ workflowId, assetId, runId, executionId })).resolves.toBeUndefined();

        expect(mocks.plugin.callMethod).toHaveBeenCalledOnce();
        expect(mocks.plugin.callMethod).toHaveBeenCalledWith(
          expect.objectContaining({ methodName: 'webhook' }),
          expect.any(Object),
          expect.any(Object),
        );
        expect(mocks.workflow.log).toHaveBeenCalledWith(
          expect.objectContaining({ result: WorkflowResult.Completed, runId, attempt: 0 }),
        );
      });

      it('stops where a completed step stopped the run', async () => {
        setup();
        mocks.workflow.getCompletedSteps.mockResolvedValue(new Map([[filterId, { halted: true }]]));
        mocks.workflow.getLatestRunAttempt.mockResolvedValue(undefined);

        await expect(sut.handleAssetTrigger({ workflowId, assetId, runId, executionId })).resolves.toBeUndefined();

        expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
        expect(mocks.workflow.log).toHaveBeenCalledWith(
          expect.objectContaining({ result: WorkflowResult.Halted, workflowStepId: filterId }),
        );
      });

      it('records a halting step as halted', async () => {
        setup();
        mocks.workflow.getCompletedSteps.mockResolvedValue(new Map());
        mocks.workflow.completeStep.mockResolvedValue();
        mocks.workflow.claimCausation.mockResolvedValue(true);
        mocks.plugin.callMethod.mockResolvedValueOnce({ workflow: { continue: false } });

        await sut.handleAssetTrigger({ workflowId, assetId, runId, executionId });

        expect(mocks.workflow.completeStep).toHaveBeenCalledExactlyOnceWith({
          executionId,
          workflowId,
          stepId: filterId,
          halted: true,
        });
      });

      it('resumes after a step whose completion could not be recorded, in a job of its own', async () => {
        setup();
        mocks.workflow.getCompletedSteps.mockResolvedValue(new Map());
        mocks.workflow.completeStep.mockRejectedValue(new Error('database unavailable'));
        mocks.plugin.callMethod.mockResolvedValue({});

        await expect(sut.handleAssetTrigger({ workflowId, assetId, runId, executionId })).resolves.toBe(
          JobStatus.Failed,
        );

        expect(mocks.plugin.callMethod).toHaveBeenCalledOnce();
        const [retry] = mocks.job.queue.mock.calls[0]!;
        expect(retry).toMatchObject({
          name: JobName.WorkflowAssetTrigger,
          data: { runId, attempt: 1, fromStepId: webhookId, executionId: expect.any(String) },
        });
        expect((retry as unknown as { data: { executionId: string } }).data.executionId).not.toBe(executionId);
      });

      it('does not log a run again when a replay finds it already finished and logged', async () => {
        setup();
        mocks.workflow.getCompletedSteps.mockResolvedValue(
          new Map([
            [filterId, { halted: false }],
            [webhookId, { halted: false }],
          ]),
        );
        mocks.workflow.getLatestRunAttempt.mockResolvedValue({
          runId,
          triggerDataId: assetId,
          result: WorkflowResult.Completed,
          attempt: 0,
        } as never);

        await expect(sut.handleAssetTrigger({ workflowId, assetId, runId, executionId })).resolves.toBeUndefined();

        expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
        expect(mocks.workflow.getLatestRunAttempt).toHaveBeenCalledWith(workflowId, runId);
        expect(mocks.workflow.log).not.toHaveBeenCalled();
      });

      it('queues the same automatic retry when a replay fails the step again', async () => {
        setup();
        mocks.workflow.getCompletedSteps.mockResolvedValue(new Map([[filterId, { halted: false }]]));
        mocks.workflow.getLatestRunAttempt.mockResolvedValue(undefined);
        mocks.plugin.callMethod.mockRejectedValue(new Error('webhook failed'));

        await sut.handleAssetTrigger({ workflowId, assetId, runId, executionId });
        await sut.handleAssetTrigger({ workflowId, assetId, runId, executionId });

        const retries = mocks.job.queue.mock.calls.map(
          ([job]) => (job as unknown as { data: { executionId: string } }).data.executionId,
        );
        expect(retries).toEqual([getAutomaticRetryExecutionId(executionId), getAutomaticRetryExecutionId(executionId)]);
        expect(retries[0]).not.toBe(executionId);
        expect(retries[0]).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-8[\da-f]{3}-[\da-f]{12}$/);
      });

      it('queues every new run with its own run and execution ids', async () => {
        const userId = newUuid();
        mocks.workflow.search.mockResolvedValue([
          { id: workflowId, ownerId: userId },
          { id: newUuid(), ownerId: userId },
        ] as never);

        await sut.onAssetTagged({ userId, assetId });

        const [jobs] = mocks.job.queueAll.mock.calls[0]!;
        const data = jobs.map((job) => (job as unknown as { data: { runId: string; executionId: string } }).data);
        expect(data).toEqual([
          expect.objectContaining({ workflowId, assetId, runId: expect.any(String), executionId: expect.any(String) }),
          expect.objectContaining({ assetId, runId: expect.any(String), executionId: expect.any(String) }),
        ]);
        expect(new Set(data.map(({ executionId }) => executionId)).size).toBe(2);
      });

      it('forgets completed steps a week old in the nightly cleanup, deferring a failure', async () => {
        mocks.workflow.deleteCompletedStepsBefore.mockResolvedValueOnce(3);

        await sut.onNightlyDatabaseCleanup();

        const [before] = mocks.workflow.deleteCompletedStepsBefore.mock.calls[0]!;
        expect(Date.now() - before.getTime()).toBeGreaterThanOrEqual(7 * 24 * 60 * 60 * 1000);
        expect(Date.now() - before.getTime()).toBeLessThan(8 * 24 * 60 * 60 * 1000);

        mocks.workflow.deleteCompletedStepsBefore.mockRejectedValueOnce(new Error('database unavailable'));
        await expect(sut.onNightlyDatabaseCleanup()).resolves.toBeUndefined();
      });
    });

    it('does not log when run history is off, but still retries', async () => {
      setup({ logging: false });
      mocks.plugin.callMethod.mockRejectedValue(new Error('failing'));

      await sut.handleAssetTrigger({ workflowId, assetId });

      expect(mocks.workflow.log).not.toHaveBeenCalled();
      expect(mocks.job.queue).toHaveBeenCalledOnce();
    });
  });

  it('only queues runs for enabled workflows', async () => {
    const userId = newUuid();
    const assetId = newUuid();
    mocks.workflow.search.mockResolvedValue([]);

    await sut.onAssetTagged({ userId, assetId } as never);

    expect(mocks.workflow.search).toHaveBeenCalledWith({ trigger: WorkflowTrigger.AssetTagged, enabled: true });
  });
});

describe('workflow change causation', () => {
  it('enumerates all owned photos after a person identity change', async () => {
    const { sut, mocks } = newTestService(WorkflowExecutionService);
    const ownerId = newUuid(),
      personGroupId = newUuid();
    const ids = Array.from({ length: 501 }, () => newUuid());
    const workflowId = newUuid();
    mocks.workflow.search.mockResolvedValue([
      {
        id: workflowId,
        ownerId,
        definition: { version: 1, trigger: 'AssetChanged', source: { filter: {} }, extra: {}, steps: [] },
      },
    ] as never);
    mocks.person.getAssetIdsForPeople.mockResolvedValueOnce(ids.slice(0, 500)).mockResolvedValueOnce(ids.slice(500));
    await sut.onPersonChanged({ ownerId, personGroupId });
    // The owner's workflows are read once and each page is queued together, not one query per photo.
    expect(mocks.workflow.search).toHaveBeenCalledOnce();
    expect(mocks.workflow.search).toHaveBeenCalledWith({ trigger: WorkflowTrigger.AssetChanged, enabled: true });
    expect(mocks.workflow.getAssetOwner).not.toHaveBeenCalled();
    expect(mocks.job.queueAll).toHaveBeenCalledTimes(2);
    const queued = mocks.job.queueAll.mock.calls.flatMap(([jobs]) => jobs as { data: { assetId: string } }[]);
    expect(queued.map((job) => job.data.assetId)).toEqual(ids);
    expect(queued[500]).toMatchObject({
      name: JobName.WorkflowAssetTrigger,
      data: {
        workflowId,
        assetId: ids[500],
        causation: [expect.stringMatching(/^chain:/), `${workflowId}:${ids[500]}`],
      },
    });
    expect(mocks.person.getAssetIdsForPeople).toHaveBeenLastCalledWith(ownerId, [personGroupId], {
      after: ids[499],
      limit: 500,
    });
  });
  it('does not page through a person whose owner has no change workflows', async () => {
    const { sut, mocks } = newTestService(WorkflowExecutionService);
    mocks.workflow.search.mockResolvedValue([]);
    await sut.onPersonChanged({ ownerId: newUuid(), personGroupId: newUuid() });
    expect(mocks.person.getAssetIdsForPeople).not.toHaveBeenCalled();
    expect(mocks.job.queueAll).not.toHaveBeenCalled();
  });
  it('queues each independent matching change and never the same workflow in its own chain', async () => {
    const { sut, mocks } = newTestService(WorkflowExecutionService);
    const workflowId = newUuid(),
      assetId = newUuid(),
      userId = newUuid();
    mocks.workflow.getAssetOwner.mockResolvedValue(userId);
    mocks.workflow.search.mockResolvedValue([
      {
        id: workflowId,
        ownerId: userId,
        definition: { version: 1, trigger: 'AssetChanged', source: { filter: {} }, extra: {}, steps: [] },
      },
    ] as never);
    await sut.onAssetChanged({ assetId });
    await sut.onAssetChanged({ assetId });
    expect(mocks.job.queueAll).toHaveBeenCalledTimes(2);
    await sut.onAssetChanged({ assetId, causation: [`${workflowId}:${assetId}`] });
    expect(mocks.job.queueAll.mock.calls.at(-1)?.[0]).toEqual([]);
  });
  it('reads each owner and their workflows once for a batch of changed photos', async () => {
    const { sut, mocks } = newTestService(WorkflowExecutionService);
    const [first, second, other] = [newUuid(), newUuid(), newUuid()];
    const [owner, otherOwner] = [newUuid(), newUuid()];
    mocks.workflow.getAssetOwners.mockResolvedValue([
      { id: first, ownerId: owner },
      { id: second, ownerId: owner },
      { id: other, ownerId: otherOwner },
    ]);
    mocks.workflow.search.mockResolvedValue([
      {
        id: newUuid(),
        ownerId: owner,
        definition: { version: 1, trigger: 'AssetChanged', source: { filter: {} }, extra: {}, steps: [] },
      },
    ] as never);
    await sut.onAssetsChanged({ assetIds: [first, second, other] });
    expect(mocks.workflow.getAssetOwners).toHaveBeenCalledOnce();
    // one read of everyone's change workflows, not one per owner
    expect(mocks.workflow.search).toHaveBeenCalledOnce();
    expect(mocks.job.queueAll).toHaveBeenCalledOnce();
    expect(mocks.job.queueAll.mock.calls[0][0].map((job) => (job.data as { assetId: string }).assetId)).toEqual([
      first,
      second,
    ]);
  });
  it.each([
    ['onAssetsFavorited', WorkflowTrigger.AssetFavorited],
    ['onAlbumAssetsAdded', WorkflowTrigger.AssetAddedToAlbum],
  ] as const)("%s runs the photo owners' automations on %s (FL-1974)", async (handler, trigger) => {
    const { sut, mocks } = newTestService(WorkflowExecutionService);
    const [mine, theirs] = [newUuid(), newUuid()];
    const owner = newUuid();
    mocks.workflow.getAssetOwners.mockResolvedValue([
      { id: mine, ownerId: owner },
      { id: theirs, ownerId: newUuid() },
    ]);
    mocks.workflow.search.mockResolvedValue([
      {
        id: newUuid(),
        ownerId: owner,
        definition: { version: 1, trigger, source: { filter: {} }, extra: {}, steps: [] },
      },
    ] as never);
    await sut[handler]({ assetIds: [mine, theirs], albumId: newUuid(), userId: newUuid() });
    expect(mocks.workflow.search).toHaveBeenCalledWith({ trigger, enabled: true });
    expect(mocks.job.queueAll.mock.calls[0][0].map((job) => (job.data as { assetId: string }).assetId)).toEqual([mine]);
  });
  it('runs a person-named automation once for each photo of the person (FL-1974)', async () => {
    const { sut, mocks } = newTestService(WorkflowExecutionService);
    const ownerId = newUuid();
    const ids = [newUuid(), newUuid()];
    mocks.workflow.search.mockResolvedValue([
      {
        id: newUuid(),
        ownerId,
        definition: { version: 1, trigger: 'PersonNamed', source: { filter: {} }, extra: {}, steps: [] },
      },
    ] as never);
    mocks.person.getAssetIdsForPeople.mockResolvedValueOnce(ids);
    mocks.person.getByGroupId.mockResolvedValueOnce({ name: 'Emma' } as never);
    await sut.onPersonNamed({ ownerId, personGroupId: newUuid() });
    expect(mocks.workflow.search).toHaveBeenCalledWith({ trigger: WorkflowTrigger.PersonNamed, enabled: true });
    expect(mocks.job.queueAll.mock.calls[0][0]).toHaveLength(2);
    // {{person}} is who was named, whoever else is in the photo
    expect(mocks.job.queueAll.mock.calls[0][0][0]).toMatchObject({ data: { values: { person: 'Emma' } } });
    // a hidden person's name is not written anywhere
    mocks.person.getAssetIdsForPeople.mockResolvedValueOnce(ids);
    mocks.person.getByGroupId.mockResolvedValueOnce({ name: 'Emma', isHidden: true } as never);
    await sut.onPersonNamed({ ownerId, personGroupId: newUuid() });
    expect(mocks.job.queueAll.mock.calls[1][0][0]).toMatchObject({ data: { values: { person: '' } } });
  });
  it('does not execute plugins from a changed frozen definition', async () => {
    const { sut, mocks } = newTestService(WorkflowExecutionService);
    mocks.workflow.getForWorkflowRun.mockResolvedValue({
      id: newUuid(),
      ownerId: newUuid(),
      trigger: 'AssetChanged',
      logging: false,
      steps: [],
      definition: { version: 1, trigger: 'AssetChanged', source: { filter: {} }, extra: {}, steps: [] },
    } as never);
    await sut.handleAssetTrigger({
      workflowId: newUuid(),
      assetId: newUuid(),
      definitionSha256: 'previous-definition',
    });
    expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
  });
  it('keeps the once-per-photo claim free when the job is skipped for an edit or a stopped run', async () => {
    const { sut, mocks } = newTestService(WorkflowExecutionService);
    mocks.workflow.getForWorkflowRun.mockResolvedValue({
      id: newUuid(),
      ownerId: newUuid(),
      trigger: 'AssetCreate',
      logging: false,
      steps: [],
      definition: { version: 1, trigger: 'AssetCreate', source: { filter: {} }, extra: {}, steps: [] },
    } as never);
    mocks.workflow.claimCausation.mockResolvedValue(true);
    mocks.workflow.isBatchActive.mockResolvedValue(false);
    const causation = ['chain:added-by-contents'];

    await expect(
      sut.handleAssetTrigger({
        workflowId: newUuid(),
        assetId: newUuid(),
        causation,
        definitionSha256: 'previous-definition',
      }),
    ).resolves.toBe(JobStatus.Skipped);
    await expect(
      sut.handleAssetTrigger({ workflowId: newUuid(), assetId: newUuid(), causation, batchId: newUuid() }),
    ).resolves.toBe(JobStatus.Skipped);

    expect(mocks.workflow.claimCausation).not.toHaveBeenCalled();
  });
});

it('preserves the schedule cursor when a plugin saves its own state', async () => {
  const { sut, mocks } = newTestService(WorkflowExecutionService);
  mocks.workflow.withRuntimeLock.mockImplementation(async (run) => run(async () => {}));
  mocks.workflow.getWaitingLimits.mockResolvedValue([]);
  mocks.workflow.claimDueWaits.mockResolvedValue([]);
  mocks.workflow.pendingBatches.mockResolvedValue([]);
  mocks.workflow.syncSchedule.mockResolvedValue();
  mocks.workflow.getSchedule.mockResolvedValue({ nextAt: new Date(Date.now() + 86_400_000) } as never);
  const definition = {
    version: 1,
    trigger: 'Schedule',
    source: { filter: {} },
    schedule: { cron: '0 9 * * *' },
    steps: [{ id: newUuid(), method: 'p#stateful', enabled: true, config: { counter: 1 }, extra: {} }],
    extra: {},
  };
  const workflow = { id: newUuid(), ownerId: newUuid(), updatedAt: new Date(), definition };
  mocks.workflow.search.mockResolvedValue([workflow] as never);
  await sut.runWorkflowPass();
  definition.steps[0]!.config.counter = 2;
  await sut.runWorkflowPass();
  expect(mocks.workflow.syncSchedule.mock.calls[0]?.[1]).toEqual(mocks.workflow.syncSchedule.mock.calls[1]?.[1]);
});

it('takes a run asked for while another is worked through in the same pass, each once (FL-2119)', async () => {
  const { sut, mocks } = newTestService(WorkflowExecutionService);
  const [first, second] = [{ id: newUuid() }, { id: newUuid() }];
  mocks.workflow.withRuntimeLock.mockImplementation(async (run) => run(async () => {}));
  mocks.workflow.getWaitingLimits.mockResolvedValue([]);
  mocks.workflow.claimDueWaits.mockResolvedValue([]);
  mocks.workflow.search.mockResolvedValue([]);
  // neither ever leaves the list, as a run that At most paces does not
  mocks.workflow.pendingBatches.mockResolvedValueOnce([first] as never).mockResolvedValue([first, second] as never);
  mocks.workflow.nextBatchItem.mockResolvedValue(undefined as never);
  mocks.workflow.finishBatch.mockResolvedValue();
  await sut.runWorkflowPass();
  expect(mocks.workflow.finishBatch.mock.calls).toEqual([[first.id], [second.id]]);
});

it('starts a run asked for on the library at once, and only logs when that fails (FL-2119)', async () => {
  const { sut, mocks } = newTestService(WorkflowExecutionService);
  mocks.workflow.withRuntimeLock.mockRejectedValueOnce(new Error('database is busy')).mockResolvedValue();
  sut.onWorkflowRunRequested();
  await vi.waitFor(() => expect(mocks.logger.error).toHaveBeenCalled());
  sut.onWorkflowRunRequested();
  expect(mocks.workflow.withRuntimeLock).toHaveBeenCalledTimes(2);
});

it('isolates an impossible imported schedule and still visits pending batches', async () => {
  const { sut, mocks } = newTestService(WorkflowExecutionService);
  mocks.workflow.withRuntimeLock.mockImplementation(async (run) => run(async () => {}));
  mocks.workflow.getWaitingLimits.mockResolvedValue([]);
  mocks.workflow.claimDueWaits.mockResolvedValue([]);
  mocks.workflow.search.mockResolvedValue([
    { id: newUuid(), updatedAt: new Date(), definition: { schedule: { cron: '0 0 31 2 *' } } },
  ] as never);
  mocks.workflow.pendingBatches.mockResolvedValue([]);
  mocks.workflow.syncSchedule.mockResolvedValue();
  await expect(sut.runWorkflowPass()).resolves.toBeUndefined();
  expect(mocks.workflow.pendingBatches).toHaveBeenCalled();
});

describe('Frameleaf events (FL-819)', () => {
  let sut: WorkflowExecutionService;
  let mocks: ServiceMocks;
  const ownerId = newUuid();
  const workflowId = newUuid();
  const stepId = newUuid();
  const lockedPhoto = newUuid();
  const event: FrameleafEventOccurrence = {
    trigger: WorkflowTrigger.CloudBackupFailed,
    ownerId,
    deliveryId: 'cloud-backup:run-1:failed',
    occurredAt: '2026-11-10T03:12:00.000Z',
    subject: { kind: 'cloud-backup', id: 'run-1', name: 'Cloud Backup' },
    detail: { uploaded: 3, alreadyBackedUp: 10, missing: 0, bytesUploaded: 1024, error: '/photos/secret.jpg' },
  };
  const webhookStep = {
    id: stepId,
    config: { url: 'https://hooks.example.test/backup', secret: 'shh-secret' },
    order: 0,
    pluginId: newUuid(),
    pluginName: 'frameleaf-plugin-core',
    pluginEnabled: true,
    methodName: 'webhook',
    types: [WorkflowType.AssetV1, WorkflowType.EventV1],
    hostFunctions: true,
    allowedHosts: ['*'],
  };
  const workflow = {
    id: workflowId,
    ownerId,
    name: 'Tell Home Assistant',
    logging: true,
    trigger: WorkflowTrigger.CloudBackupFailed,
    steps: [webhookStep],
    definition: {
      version: 1,
      trigger: WorkflowTrigger.CloudBackupFailed,
      extra: {},
      steps: [
        { id: stepId, method: 'frameleaf-plugin-core#webhook', config: webhookStep.config, enabled: true, extra: {} },
      ],
    },
  };

  beforeEach(() => {
    ({ sut, mocks } = newTestService(WorkflowExecutionService));
    (sut as unknown as { getConfig: () => Promise<unknown> }).getConfig = vitest
      .fn()
      .mockResolvedValue({ server: { automationsLocalNetwork: false } });
    mocks.user.get.mockResolvedValue({ id: ownerId, isAdmin: true } as never);
    mocks.workflow.isWorkflowEligible.mockImplementation((id) => Promise.resolve(id !== lockedPhoto));
    mocks.workflow.search.mockResolvedValue([workflow] as never);
    mocks.workflow.getForWorkflowRun.mockResolvedValue(workflow as never);
    mocks.workflow.getCompletedSteps.mockResolvedValue(new Map());
    mocks.workflow.completeStep.mockResolvedValue();
    mocks.workflow.log.mockResolvedValue(newUuid());
    mocks.plugin.getForValidation.mockResolvedValue([
      {
        id: newUuid(),
        name: 'webhook',
        pluginName: 'frameleaf-plugin-core',
        types: [WorkflowType.AssetV1, WorkflowType.EventV1],
        schema: null,
      },
    ]);
    mocks.crypto.signJwt.mockReturnValue('token');
  });

  describe('dispatch', () => {
    it("queues one run per workflow of the event's owner, with ids fixed by the occurrence", async () => {
      await expect(sut.handleEventDispatch({ event })).resolves.toBe(JobStatus.Success);
      await sut.handleEventDispatch({ event });
      expect(mocks.workflow.search).toHaveBeenCalledWith({
        userId: ownerId,
        trigger: WorkflowTrigger.CloudBackupFailed,
        enabled: true,
      });
      const [first] = mocks.job.queueAll.mock.calls[0]![0];
      const [second] = mocks.job.queueAll.mock.calls[1]![0];
      expect(first).toMatchObject({ name: JobName.WorkflowEventTrigger, data: { workflowId, event } });
      expect(second.data).toEqual(first.data);
    });

    it('runs nothing for an account that is no longer an administrator', async () => {
      mocks.user.get.mockResolvedValue({ id: ownerId, isAdmin: false } as never);
      await expect(sut.handleEventDispatch({ event })).resolves.toBe(JobStatus.Skipped);
      expect(mocks.workflow.search).not.toHaveBeenCalled();
    });

    it('sends nothing about a Locked, hidden or sensitive photo', async () => {
      await expect(sut.handleEventDispatch({ event: { ...event, privacyAssetIds: [lockedPhoto] } })).resolves.toBe(
        JobStatus.Skipped,
      );
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    });
  });

  describe('runs', () => {
    const job = { workflowId, event, runId: newUuid(), executionId: newUuid() };

    it('sends only the listed fields of the event, through the guarded sender, and records the run', async () => {
      mocks.plugin.callMethod.mockResolvedValue({});
      await sut.handleEventTrigger(job);
      const [, payload, context] = mocks.plugin.callMethod.mock.calls[0]!;
      expect(payload).toMatchObject({
        type: WorkflowType.EventV1,
        trigger: WorkflowTrigger.CloudBackupFailed,
        config: webhookStep.config,
        data: {
          event: 'cloud.backup.failed',
          deliveryId: event.deliveryId,
          subject: event.subject,
          detail: { uploaded: 3, alreadyBackedUp: 10, missing: 0, bytesUploaded: 1024 },
        },
      });
      expect(JSON.stringify((payload as { data: unknown }).data)).not.toContain('secret.jpg');
      expect(context).toMatchObject({ event: { deliveryId: event.deliveryId, allowHomeNetwork: false } });
      expect(mocks.workflow.completeStep).toHaveBeenCalledWith(
        expect.objectContaining({ executionId: job.executionId, stepId }),
      );
      expect(mocks.workflow.log).toHaveBeenCalledWith(
        expect.objectContaining({ workflowId, runId: job.runId, result: WorkflowResult.Completed }),
      );
    });

    it('never runs a photo run for a workflow that now starts on an event', async () => {
      mocks.workflow.getForWorkflowRun.mockResolvedValue(workflow as never);
      await expect(
        sut.handleAssetTrigger({ workflowId, assetId: newUuid(), runId: newUuid(), executionId: newUuid() }),
      ).resolves.toBe(JobStatus.Skipped);
      expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
    });

    it("never runs another account's workflow", async () => {
      mocks.workflow.getForWorkflowRun.mockResolvedValue({ ...workflow, ownerId: newUuid() } as never);
      await expect(sut.handleEventTrigger(job)).resolves.toBe(JobStatus.Skipped);
      expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
    });

    it('skips a step an interrupted run already sent', async () => {
      mocks.workflow.getCompletedSteps.mockResolvedValue(new Map([[stepId, { halted: false }]]));
      await sut.handleEventTrigger(job);
      expect(mocks.plugin.callMethod).not.toHaveBeenCalled();
    });

    it('retries a failed delivery once from that step, without the secret in run history', async () => {
      mocks.plugin.callMethod.mockRejectedValue(new Error('refused shh-secret'));
      await expect(sut.handleEventTrigger(job)).resolves.toBe(JobStatus.Failed);
      expect(mocks.workflow.log).toHaveBeenCalledWith(
        expect.objectContaining({ result: WorkflowResult.Error, errorCode: WorkflowRunErrorCode.StepFailed }),
      );
      expect(JSON.stringify(mocks.workflow.log.mock.calls)).not.toContain('shh-secret');
      expect(mocks.job.queue).toHaveBeenCalledWith({
        name: JobName.WorkflowEventTrigger,
        data: expect.objectContaining({
          attempt: 1,
          fromStepId: stepId,
          executionId: getAutomaticRetryExecutionId(job.executionId),
        }),
      });

      mocks.job.queue.mockClear();
      await sut.handleEventTrigger({ ...job, attempt: 1, fromStepId: stepId });
      expect(mocks.job.queue).not.toHaveBeenCalled();
    });
  });

  describe('signed messages', () => {
    const send = async (
      context: Record<string, unknown>,
      options: Record<string, unknown>,
      url = 'https://hooks.example.test/x',
    ) => {
      mocks.crypto.verifyJwt.mockReturnValue({ userId: ownerId });
      mocks.plugin.getForLoad.mockResolvedValue([
        {
          id: newUuid(),
          name: 'test-plugin',
          version: '1.0.0',
          wasmBytes: Buffer.from('test'),
          methods: [{ name: 'webhook', hostFunctions: true }],
        },
      ]);
      await sut.onPluginLoad();
      const functions = mocks.plugin.load.mock.calls[0]![1].functions!;
      const store = vitest.fn().mockReturnValue(1n);
      const plugin = {
        hostContext: () => context,
        read: () => ({ json: () => ({ authToken: 'token', args: [url, options] }) }),
        store,
      } as unknown as CurrentPlugin;
      await functions.httpRequest!(plugin, 0n);
      return JSON.parse(store.mock.calls.at(-1)![0]);
    };

    it('signs the timestamp, delivery id and exact body, and sends it under the event rules', async () => {
      const sendMock = vitest.mocked(sendWebhook).mockResolvedValueOnce({ ok: true, status: 200, body: 'ok' });
      (sut as unknown as { getConfig: () => Promise<unknown> }).getConfig = vitest
        .fn()
        .mockResolvedValue({ server: { automationsLocalNetwork: false } });
      const body = '{"type":"AssetV1"}';
      expect(
        await send(
          { allowedHosts: ['*'], deliveryId: 'run-1:0:step-1' },
          { method: 'POST', body, signingSecret: 'shh-secret', headers: { a: 'b', 'X-Frameleaf-Signature': 'forged' } },
        ),
      ).toMatchObject({ success: true });
      const [address, message, rules] = sendMock.mock.calls[0]!;
      expect(address).toBe('https://hooks.example.test/x');
      // a signed asset message is never sent over plain http to a private address or redirected
      expect(rules).toEqual({ allowHomeNetwork: false });
      const timestamp = message.headers.get('x-frameleaf-timestamp')!;
      expect(message.headers.get('x-frameleaf-delivery')).toBe('run-1:0:step-1');
      const expected = createHmac('sha256', 'shh-secret').update(`${timestamp}.run-1:0:step-1.${body}`).digest('hex');
      expect(message.headers.get('x-frameleaf-signature')).toBe(`sha256=${expected}`);
      expect(message.headers.get('a')).toBe('b');
      expect(JSON.stringify(message.headers.entries().toArray())).not.toContain('shh-secret');
    });

    it('refuses a private address for an event unless the administrator allows the home network', async () => {
      const fetchMock = vitest.spyOn(globalThis, 'fetch');
      const result = await send(
        { allowedHosts: ['*'], event: { deliveryId: 'd', allowHomeNetwork: false } },
        { method: 'POST', body: '{}', signingSecret: 'shh-secret' },
        'https://192.168.1.20/api/webhook/x',
      );
      expect(result).toMatchObject({ success: false });
      expect(result.message).toContain('not an address automations can reach');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('signs every message about a Frameleaf event, and sends none without a secret (FL-1631 TM-7)', async () => {
      const sendMock = vitest.mocked(sendWebhook).mockResolvedValue({ ok: true, status: 200, body: 'ok' });
      sendMock.mockClear();
      const event = { deliveryId: 'delivery-1', allowHomeNetwork: false };

      const unsigned = await send({ allowedHosts: ['*'], event }, { method: 'POST', body: '{}' });
      expect(unsigned).toMatchObject({ success: false });
      expect(unsigned.message).toContain('must be signed');
      expect(sendMock).not.toHaveBeenCalled();

      expect(
        await send({ allowedHosts: ['*'], event }, { method: 'POST', body: '{}', signingSecret: 'shh-secret' }),
      ).toMatchObject({ success: true });
      const [, message] = sendMock.mock.calls[0]!;
      const timestamp = message.headers.get('x-frameleaf-timestamp')!;
      expect(message.headers.get('x-frameleaf-signature')).toBe(
        `sha256=${createHmac('sha256', 'shh-secret').update(`${timestamp}.delivery-1.{}`).digest('hex')}`,
      );
    });
  });
});

describe('photo-contents conditions on photos that were just added (FL-1970)', () => {
  const setup = ({ embedding = false, smartSearch = true } = {}) => {
    const { sut, mocks } = newTestService(WorkflowExecutionService);
    const userId = newUuid();
    const assetId = newUuid();
    const workflow = (trigger: string, source: Record<string, unknown> | null) => ({
      id: newUuid(),
      ownerId: userId,
      trigger,
      definition: { version: 1, trigger, ...(source && { source }), extra: {}, steps: [] },
    });
    const looksLike = workflow('AssetCreate', { filter: {}, semantic: { query: 'a dog', maxDistance: 0.9 } });
    const extracted = workflow('AssetMetadataExtraction', {
      filter: {},
      semantic: { query: 'a cat', maxDistance: 0.9 },
    });
    const plain = workflow('AssetCreate', { filter: {} });
    const changed = workflow('AssetChanged', { filter: {}, semantic: { query: 'a dog', maxDistance: 0.9 } });
    const byTrigger: Record<string, unknown[]> = {
      AssetCreate: [looksLike, plain],
      AssetMetadataExtraction: [extracted],
      AssetChanged: [changed],
    };
    (sut as unknown as { getConfig: () => Promise<unknown> }).getConfig = vitest.fn().mockResolvedValue({
      machineLearning: {
        enabled: smartSearch,
        clip: { enabled: smartSearch },
        facialRecognition: { enabled: false },
        ocr: { enabled: false },
        nsfwDetection: { enabled: false },
        imageDescription: { enabled: false },
      },
      reverseGeocoding: { enabled: false },
    });
    mocks.workflow.search.mockImplementation(({ trigger }) => Promise.resolve((byTrigger[trigger!] ?? []) as never));
    mocks.workflow.getAssetOwner.mockResolvedValue(userId);
    mocks.workflow.isWorkflowEligible.mockResolvedValue(true);
    const finished = new Set<WorkflowAnalysis>(embedding ? ['search'] : []);
    mocks.workflow.getFinishedAnalyses.mockImplementation(() => Promise.resolve([...finished]));
    // the held photos, as the table keeps them
    const held = new Map<string, Set<string>>();
    mocks.workflow.holdForContents.mockImplementation((chainId, id, workflowIds) => {
      const key = `${chainId}:${id}`;
      held.set(key, new Set([...(held.get(key) ?? []), ...workflowIds]));
      return Promise.resolve();
    });
    mocks.workflow.getHeldForContents.mockImplementation((chainId, id) =>
      Promise.resolve([...(held.get(`${chainId}:${id}`) ?? [])]),
    );
    mocks.workflow.releaseHeldForContents.mockImplementation((chainId, id, workflowIds) => {
      for (const workflowId of workflowIds) held.get(`${chainId}:${id}`)?.delete(workflowId);
      return Promise.resolve();
    });
    const queued = () =>
      mocks.job.queueAll.mock.calls.flatMap(
        ([jobs]) => jobs as { name: JobName; data: { workflowId: string; assetId: string; causation: string[] } }[],
      );
    const runsOf = (workflowId: string) => queued().filter((job) => job.data.workflowId === workflowId);
    const lookedAt = (name: JobName = JobName.SmartSearch) => {
      finished.add('search');
      return sut.onWorkflowEnrichment({ job: { name, data: { id: assetId } }, response: JobStatus.Success } as never);
    };
    const added = () => sut.onAssetMetadataExtracted({ userId, assetId, source: 'upload' } as never);
    return {
      sut,
      mocks,
      assetId,
      looksLike,
      extracted,
      plain,
      changed,
      runsOf,
      lookedAt,
      added,
      held,
      finished,
      byTrigger,
      workflow,
    };
  };

  it.each(analysisCases)(
    'with machine learning $enabled, sensitive check $nsfw and descriptions $description, an added photo not analysed yet is queued: $runs',
    async ({ enabled, nsfw, description, runs }) => {
      const { sut, mocks, plain, runsOf, added } = setup();
      (sut as unknown as { getConfig: () => Promise<unknown> }).getConfig = vitest.fn().mockResolvedValue({
        machineLearning: {
          enabled,
          clip: { enabled: false },
          facialRecognition: { enabled: false },
          ocr: { enabled: false },
          nsfwDetection: { enabled: nsfw },
          imageDescription: { enabled: description },
        },
        reverseGeocoding: { enabled: false },
      });
      mocks.workflow.isWorkflowEligible.mockImplementation((_id, { requireEnrichment }) =>
        Promise.resolve(!requireEnrichment),
      );

      await added();

      expect(runsOf(plain.id)).toHaveLength(runs ? 1 : 0);
    },
  );

  it('runs it when the photo is looked at while it is being held, and leaves no hold behind', async () => {
    const { mocks, looksLike, extracted, runsOf, added, held, finished } = setup();
    // the embedding lands while the hold is being written
    mocks.workflow.holdForContents.mockImplementation((chainId, id, workflowIds) => {
      const key = `${chainId}:${id}`;
      held.set(key, new Set([...(held.get(key) ?? []), ...workflowIds]));
      finished.add('search');
      return Promise.resolve();
    });

    await added();

    expect(runsOf(looksLike.id)).toHaveLength(1);
    expect(runsOf(extracted.id)).toHaveLength(1);
    expect(
      held
        .values()
        .flatMap((ids) => ids)
        .toArray(),
    ).toEqual([]);
  });

  // FL-2025
  it.each<[string, Record<string, unknown>, WorkflowAnalysis, JobName]>([
    ['people', { hasPeople: { eq: true } }, 'faces', JobName.FacialRecognition],
    ['text', { ocr: { contains: 'total' } }, 'text', JobName.Ocr],
    ['quality', { technicalScore: { lt: 0.2 } }, 'quality', JobName.BestPhotosScore],
    ['pets', { petIds: { any: ['pet'] } }, 'pets', JobName.PetRecognition],
    ['landmarks', { landmarkIds: { any: ['landmark'] } }, 'landmarks', JobName.LandmarkInfer],
    ['colors', { color: { eq: 'red' } }, 'colors', JobName.AssetPaletteExtract],
    ['people in an "any of" branch', { or: [{ hasPeople: { eq: true } }] }, 'faces', JobName.AssetDetectFaces],
    [
      'text in "any of" branches',
      { or: [{ ocr: { contains: 'receipt' } }, { ocr: { contains: 'invoice' } }] },
      'text',
      JobName.Ocr,
    ],
  ])('holds a photo for a condition on %s until that is known', async (_, filter, analysis, name) => {
    const { sut, mocks, assetId, byTrigger, workflow, runsOf, added, finished } = setup();
    const byFilter = workflow('AssetCreate', { filter });
    byTrigger.AssetCreate = [byFilter];
    (sut as unknown as { getConfig: () => Promise<unknown> }).getConfig = vitest.fn().mockResolvedValue({
      machineLearning: {
        enabled: true,
        clip: { enabled: true },
        facialRecognition: { enabled: true },
        ocr: { enabled: true },
        nsfwDetection: { enabled: false },
        imageDescription: { enabled: false },
      },
      reverseGeocoding: { enabled: true },
    });
    mocks.workflow.getAssetIdForFace.mockResolvedValue(assetId);
    const job = { name, data: { id: name === JobName.FacialRecognition ? 'face' : assetId } };

    await added();
    await sut.onWorkflowEnrichment({ job, response: JobStatus.Success } as never);
    expect(runsOf(byFilter.id)).toEqual([]);

    finished.add(analysis);
    await sut.onWorkflowEnrichment({ job, response: JobStatus.Failed } as never);
    expect(runsOf(byFilter.id)).toEqual([]);
    // a face that matched no one ends as skipped, and the photo can be judged all the same
    await sut.onWorkflowEnrichment({ job, response: JobStatus.Skipped } as never);
    await sut.onWorkflowEnrichment({ job, response: JobStatus.Success } as never);
    expect(runsOf(byFilter.id)).toHaveLength(1);
  });

  describe('while photos are checked for sensitive content', () => {
    const checked = () => {
      const context = setup();
      const { sut, mocks, assetId, finished } = context;
      (sut as unknown as { getConfig: () => Promise<unknown> }).getConfig = vitest.fn().mockResolvedValue({
        machineLearning: {
          enabled: true,
          clip: { enabled: true },
          facialRecognition: { enabled: false },
          ocr: { enabled: false },
          nsfwDetection: { enabled: false },
          imageDescription: { enabled: true },
        },
        reverseGeocoding: { enabled: false },
      });
      mocks.workflow.isWorkflowEligible.mockImplementation((_id, { requireEnrichment }) =>
        Promise.resolve(!requireEnrichment || finished.has('description')),
      );
      const end = (name: JobName) =>
        sut.onWorkflowEnrichment({ job: { name, data: { id: assetId } }, response: JobStatus.Success } as never);
      return { ...context, end };
    };

    it('holds every automation until the check is over, then runs each once', async () => {
      const { plain, looksLike, changed, runsOf, added, lookedAt, finished, end } = checked();
      await added();
      await lookedAt();
      expect([plain, looksLike].flatMap(({ id }) => runsOf(id))).toEqual([]);

      finished.add('description');
      await end(JobName.ImageDescription);
      await end(JobName.ImageEnrichmentPostprocess);
      expect(runsOf(plain.id)).toHaveLength(1);
      expect(runsOf(looksLike.id)).toHaveLength(1);
      expect(runsOf(changed.id).length).toBeGreaterThan(0);
    });

    it('still waits for what a condition needs once the check is over', async () => {
      const { plain, looksLike, runsOf, added, lookedAt, finished, end } = checked();
      await added();
      finished.add('description');
      await end(JobName.NsfwDetection);
      expect(runsOf(plain.id)).toHaveLength(1);
      expect(runsOf(looksLike.id)).toEqual([]);
      await lookedAt();
      expect(runsOf(looksLike.id)).toHaveLength(1);
      expect(runsOf(plain.id)).toHaveLength(1);
    });

    it('runs at once for a photo already checked, or a video, which is not', async () => {
      const { plain, runsOf, added, finished, mocks } = checked();
      finished.add('description');
      await added();
      expect(runsOf(plain.id)).toHaveLength(1);
      expect(mocks.workflow.holdForContents.mock.calls.flatMap((call) => call[2])).not.toContain(plain.id);
    });

    it('holds nothing for a locked or hidden photo', async () => {
      const { mocks, added } = checked();
      mocks.workflow.isWorkflowEligible.mockResolvedValue(false);
      await added();
      expect(mocks.workflow.holdForContents).not.toHaveBeenCalled();
      expect(mocks.job.queueAll).not.toHaveBeenCalled();
    });

    it('waits for the description while descriptions are on, whatever a detection found', async () => {
      const { plain, runsOf, added, finished, end } = checked();
      await added();
      finished.add('sensitive');
      await end(JobName.NsfwDetection);
      expect(runsOf(plain.id)).toEqual([]);
      finished.add('description');
      await end(JobName.ImageDescription);
      expect(runsOf(plain.id)).toHaveLength(1);
    });
  });

  // FL-2192
  it('does not add a photo again when its details are read again, which still counts as a change', async () => {
    const { sut, mocks, assetId, plain, looksLike, changed, runsOf } = setup({ embedding: true });
    const read = (firstExtraction: boolean, source?: string) =>
      sut.onAssetMetadataExtracted({ userId: plain.ownerId, assetId, source, firstExtraction } as never);

    await read(false);
    expect([plain, looksLike].flatMap(({ id }) => runsOf(id))).toEqual([]);
    expect(mocks.workflow.holdForContents).not.toHaveBeenCalled();
    expect(runsOf(changed.id)).toHaveLength(1);

    await read(true, 'upload');
    expect(runsOf(plain.id)).toHaveLength(1);
    expect(runsOf(looksLike.id)).toHaveLength(1);
  });

  it('adds a photo whose sidecar was written before its own details were first read', async () => {
    const { sut, assetId, plain, changed, runsOf } = setup();
    const read = (firstExtraction: boolean) =>
      sut.onAssetMetadataExtracted({
        userId: plain.ownerId,
        assetId,
        source: 'sidecar-write',
        firstExtraction,
      });
    await read(true);
    await read(false);
    expect(runsOf(plain.id)).toHaveLength(1);
    expect(runsOf(changed.id)).toEqual([]);
  });

  it('looks at the held photos again when an analysis is switched off, not on any other change', async () => {
    const { sut, mocks, assetId, byTrigger, workflow, runsOf, added } = setup();
    const byQuality = workflow('AssetCreate', { filter: { color: { eq: 'red' } } });
    const byLooks = workflow('AssetCreate', { filter: { petIds: { any: ['pet'] } } });
    byTrigger.AssetCreate = [byLooks, byQuality];
    const withSearch = (enabled: boolean) => ({
      machineLearning: {
        enabled: true,
        clip: { enabled },
        facialRecognition: { enabled: false },
        ocr: { enabled: false },
        nsfwDetection: { enabled: false },
        imageDescription: { enabled: false },
      },
      reverseGeocoding: { enabled: false },
    });
    mocks.workflow.getHeldPhotos.mockResolvedValue([assetId]);
    await added();

    sut.onHeldConfigUpdate({ oldConfig: withSearch(false), newConfig: withSearch(true) } as never);
    expect(mocks.workflow.getHeldPhotos).not.toHaveBeenCalled();

    (sut as unknown as { getConfig: () => Promise<unknown> }).getConfig = vitest
      .fn()
      .mockResolvedValue(withSearch(false));
    sut.onHeldConfigUpdate({ oldConfig: withSearch(true), newConfig: withSearch(false) } as never);
    await vitest.waitFor(() => expect(runsOf(byLooks.id)).toHaveLength(1));
    expect(runsOf(byQuality.id)).toEqual([]);
  });

  it('goes on with the next held photo when one can not be checked', async () => {
    const { sut, mocks } = setup();
    mocks.workflow.getHeldPhotos.mockResolvedValue([newUuid(), newUuid()]);
    mocks.workflow.getHeldForContents.mockRejectedValueOnce(new Error('database unavailable'));
    await sut.releaseHeldPhotos();
    expect(mocks.workflow.getHeldForContents).toHaveBeenCalledTimes(2);
  });

  it('queues a held automation as it is now, though it was edited a moment ago', async () => {
    const { byTrigger, looksLike, runsOf, added, lookedAt } = setup();
    byTrigger.AssetCreate = [looksLike];
    await added();
    const edited = { ...looksLike, definition: { ...looksLike.definition, extra: { edited: true } } };
    byTrigger.AssetCreate = [edited];
    await lookedAt();
    expect(runsOf(looksLike.id)[0].data).toMatchObject({ definitionSha256: workflowDefinitionHash(edited.definition) });
  });

  it('waits for every analysis its conditions need', async () => {
    const { byTrigger, workflow, runsOf, added, lookedAt, finished } = setup();
    const both = workflow('AssetCreate', {
      filter: { technicalScore: { lt: 0.2 } },
      semantic: { query: 'a dog', maxDistance: 0.9 },
    });
    byTrigger.AssetCreate = [both];

    await added();
    await lookedAt();
    expect(runsOf(both.id)).toEqual([]);

    finished.add('quality');
    await lookedAt(JobName.BestPhotosScore);
    expect(runsOf(both.id)).toHaveLength(1);
  });

  it('does not wait for an analysis that is switched off', async () => {
    const { byTrigger, workflow, runsOf, added } = setup({ smartSearch: false });
    const people = workflow('AssetCreate', { filter: { hasPeople: { eq: true } } });
    byTrigger.AssetCreate = [people];

    await added();
    expect(runsOf(people.id)).toHaveLength(1);
  });

  it('runs a held automation when faces come from Frameleaf Cloud or from the original of a partner copy', async () => {
    for (const source of ['cloud', 'partner']) {
      const { sut, assetId, byTrigger, workflow, runsOf, added, finished } = setup();
      const people = workflow('AssetCreate', { filter: { petIds: { any: ['pet'] }, hasPeople: { eq: false } } });
      byTrigger.AssetCreate = [people];
      await added();
      expect(runsOf(people.id)).toEqual([]);
      finished.add('faces').add('pets');
      await (source === 'cloud'
        ? sut.onAssetAnalysed({ assetId })
        : sut.onWorkflowEnrichment({
            job: { name: JobName.PartnerPropagate, data: { kind: 'asset', sourceId: assetId, fields: ['faces'] } },
            response: JobStatus.Skipped,
          } as never));
      expect(runsOf(people.id)).toHaveLength(1);
    }
  });

  it('runs a held automation once the owner answers a pet suggestion', async () => {
    const { sut, assetId, byTrigger, workflow, runsOf, added, finished } = setup();
    const pets = workflow('AssetCreate', { filter: { petIds: { any: ['pet'] } } });
    byTrigger.AssetCreate = [pets];

    await added();
    expect(runsOf(pets.id)).toEqual([]);
    finished.add('pets');
    await sut.onAssetAnalysed({ assetId });
    expect(runsOf(pets.id)).toHaveLength(1);
  });

  it('skips getAssetIdForFace on FacialRecognition JobSuccess when no AssetChanged workflows are enabled', async () => {
    const { sut, mocks } = setup();
    mocks.workflow.search.mockResolvedValue([]);
    await sut.onWorkflowEnrichment({
      job: { name: JobName.FacialRecognition, data: { id: 'face-1' } },
      response: JobStatus.Success,
    } as never);
    expect(mocks.workflow.getAssetIdForFace).not.toHaveBeenCalled();
  });

  it('does not run a "looks like" automation when the photo is added before it has been looked at', async () => {
    const { looksLike, extracted, plain, runsOf, added } = setup();

    await added();

    expect(runsOf(looksLike.id)).toEqual([]);
    expect(runsOf(extracted.id)).toEqual([]);
    expect(runsOf(plain.id)).toHaveLength(1);
  });

  it('runs it once, after the photo has been looked at', async () => {
    const { assetId, looksLike, extracted, runsOf, added, lookedAt } = setup();

    await added();
    await lookedAt();

    expect(runsOf(looksLike.id)).toEqual([
      expect.objectContaining({
        name: JobName.WorkflowAssetTrigger,
        data: expect.objectContaining({ workflowId: looksLike.id, assetId }),
      }),
    ]);
    expect(runsOf(extracted.id)).toHaveLength(1);
  });

  it('does not run it again when the photo is looked at again', async () => {
    const { looksLike, runsOf, added, lookedAt } = setup();

    await added();
    await lookedAt();
    await lookedAt(JobName.SmartSearchPostprocess);
    await lookedAt();

    expect(runsOf(looksLike.id)).toHaveLength(1);
  });

  it('gives the early and the late run of one photo the same chain, so only one of them can claim it', async () => {
    const first = setup({ embedding: true });
    await first.added();
    const early = first.runsOf(first.looksLike.id);
    expect(early).toHaveLength(1);

    // the same photo, held and released after a restart lost the release: queued again, same chain
    const second = setup();
    second.mocks.workflow.releaseHeldForContents.mockRejectedValueOnce(new Error('restarted'));
    await second.added();
    await expect(second.lookedAt()).rejects.toThrow('restarted');
    await second.lookedAt();
    const late = second.runsOf(second.looksLike.id);
    expect(late).toHaveLength(2);
    const chainOf = (job: { data: { causation: string[] } }) =>
      job.data.causation.find((entry) => entry.startsWith('chain:'));
    expect(chainOf(late[0]!)).toBe(chainOf(late[1]!));
    expect(chainOf(late[0]!)).toBe(`chain:${addedByContentsChainId(second.assetId)}`);
    expect(chainOf(early[0]!)).toBe(`chain:${addedByContentsChainId(first.assetId)}`);
  });

  it('runs it at once when the photo was already looked at', async () => {
    const { looksLike, runsOf, added, lookedAt } = setup({ embedding: true });

    await added();
    await lookedAt();

    expect(runsOf(looksLike.id)).toHaveLength(1);
  });

  it('never runs or holds it while smart search is off', async () => {
    const { mocks, looksLike, plain, runsOf, added, lookedAt } = setup({ smartSearch: false });

    await added();
    await lookedAt();

    expect(runsOf(looksLike.id)).toEqual([]);
    expect(runsOf(plain.id)).toHaveLength(1);
    expect(mocks.workflow.holdForContents).not.toHaveBeenCalled();
  });

  it('does not run an automation without a photo-contents condition again once the photo is looked at', async () => {
    const { plain, runsOf, added, lookedAt } = setup();

    await added();
    await lookedAt();
    await lookedAt(JobName.SmartSearchPostprocess);

    expect(runsOf(plain.id)).toHaveLength(1);
  });

  it('does not run a held automation that was turned off before the photo was looked at', async () => {
    const { sut, mocks, looksLike, plain, runsOf, added, lookedAt } = setup();

    await added();
    mocks.workflow.search.mockImplementation(({ trigger }) =>
      Promise.resolve((trigger === 'AssetCreate' ? [plain] : []) as never),
    );
    // the turn-off is seen once the cached read of enabled workflows expires
    (sut as unknown as { enabledByTrigger: Map<string, unknown> }).enabledByTrigger.clear();
    await lookedAt();

    expect(runsOf(looksLike.id)).toEqual([]);
  });

  it('never touches a photo nobody held, such as an old photo looked at again after a model change', async () => {
    const { looksLike, runsOf, lookedAt } = setup();

    await lookedAt();

    expect(runsOf(looksLike.id)).toEqual([]);
  });

  it('still checks an automation that runs when a photo changes each time the photo is looked at', async () => {
    const { changed, runsOf, lookedAt } = setup({ embedding: true });

    await lookedAt();
    await lookedAt(JobName.SmartSearchPostprocess);

    expect(runsOf(changed.id)).toHaveLength(2);
  });
});
