import { cloneDeep } from 'lodash-es';
import type { SystemConfig } from 'src/dtos/config.dto.js';
import { FrameleafEnvironment, SystemMetadataKey } from 'src/enum.js';
import { buildSmartSearchDistanceExpr } from 'src/repositories/internal/search-queries.js';
import {
  DEFAULT_MULTILINGUAL_TEXT_MODEL,
  MultilingualSearchService,
  composeMultilingualSearchText,
  multilingualTextSetting,
} from 'src/services/multilingual-search.service.js';
import { authStub } from 'test/fixtures/auth.stub.js';
import { mlDestinationStub } from 'test/fixtures/ml-destination.stub.js';
import { systemConfigStub } from 'test/fixtures/system-config.stub.js';
import { type ServiceMocks, newTestService } from 'test/utils.js';

describe('MultilingualSearchService (FL-1052)', () => {
  let sut: MultilingualSearchService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(MultilingualSearchService));
    vi.spyOn(sut as any, 'selectClipTextDestination').mockResolvedValue({
      destinationId: mlDestinationStub.local.id,
      kind: mlDestinationStub.local.kind,
      endpoint: { url: 'http://ml:3003', assertAuthority: vi.fn() },
    });
  });

  afterEach(() => {
    sut.onShutdown();
  });

  it('defaults to off with embeddinggemma-300m', () => {
    expect(multilingualTextSetting(undefined)).toEqual({
      enabled: false,
      modelName: DEFAULT_MULTILINGUAL_TEXT_MODEL,
    });
  });

  it('composes description, OCR text, and video transcript summary cleanly', () => {
    expect(composeMultilingualSearchText({ description: '  ', ocrText: null, transcript: undefined })).toBeNull();
    expect(
      composeMultilingualSearchText({
        description: 'Sunset over a quiet lake',
        ocrText: 'BOATHOUSE 1974',
        transcript: 'Look at the colours on the water tonight',
      }),
    ).toBe('Sunset over a quiet lake\nBOATHOUSE 1974\nLook at the colours on the water tonight');
  });

  it('backfills descriptions, OCR, and transcripts into smart_search_text when turned on', async () => {
    const config = cloneDeep(systemConfigStub.machineLearningEnabled) as SystemConfig;
    config.machineLearning.clip.multilingualText = { enabled: true, modelName: DEFAULT_MULTILINGUAL_TEXT_MODEL };
    config.nightlyTasks = { ...config.nightlyTasks, quietHours: false } as SystemConfig['nightlyTasks'];

    let storedProgress: Record<string, unknown> | null = null;
    mocks.systemMetadata.get.mockImplementation((key: unknown) => {
      if (key === SystemMetadataKey.SystemConfig) return Promise.resolve(config as never);
      if (key === 'multilingual-text-search') return Promise.resolve(storedProgress as never);
      return Promise.resolve(null as never);
    });
    mocks.systemMetadata.set.mockImplementation((key: unknown, value: unknown) => {
      if (key === 'multilingual-text-search') storedProgress = value as Record<string, unknown>;
      return Promise.resolve();
    });

    mocks.search.countMultilingualTextCandidates.mockResolvedValue(1);
    mocks.search.getMultilingualTextBatch
      .mockResolvedValueOnce([
        {
          assetId: 'asset-1',
          ownerId: authStub.admin.user.id,
          description: 'Bakery receipt from Paris',
          ocrText: 'Boulangerie 14 EUR',
          transcript: 'We stopped for croissants',
        },
      ])
      .mockResolvedValueOnce([]);
    mocks.machineLearning.encodeMultilingualText.mockResolvedValue('[0.1,0.2]');
    mocks.search.upsertSmartSearchTextEmbedding.mockResolvedValue();

    await sut.startPass(DEFAULT_MULTILINGUAL_TEXT_MODEL);

    expect(mocks.machineLearning.encodeMultilingualText).toHaveBeenCalledWith(
      expect.anything(),
      'Bakery receipt from Paris\nBoulangerie 14 EUR\nWe stopped for croissants',
      { modelName: DEFAULT_MULTILINGUAL_TEXT_MODEL, mode: 'document' },
    );
    expect(mocks.search.upsertSmartSearchTextEmbedding).toHaveBeenCalledWith(
      'asset-1',
      '[0.1,0.2]',
      DEFAULT_MULTILINGUAL_TEXT_MODEL,
    );

    const status = await sut.getStatus(authStub.admin);
    expect(status).toEqual({
      enabled: true,
      modelName: DEFAULT_MULTILINGUAL_TEXT_MODEL,
      running: false,
      waitingForQuietHours: false,
      indexed: 1,
      total: 1,
    });
  });

  it('defers backfill during quiet hours outside the overnight window', async () => {
    vi.useFakeTimers();
    try {
      // Midday UTC, outside 02:00-05:00 UTC overnight window
      vi.setSystemTime(new Date('2027-03-12T12:00:00Z'));

      const config = cloneDeep(systemConfigStub.machineLearningEnabled) as SystemConfig;
      config.machineLearning.clip.multilingualText = { enabled: true, modelName: DEFAULT_MULTILINGUAL_TEXT_MODEL };
      config.nightlyTasks = {
        ...config.nightlyTasks,
        quietHours: true,
        startTime: '02:00',
        stopTime: '05:00',
        days: [0, 1, 2, 3, 4, 5, 6],
      };
      config.server = { ...config.server, timeZone: 'UTC' } as SystemConfig['server'];

      mocks.config.getEnv.mockReturnValue({ environment: FrameleafEnvironment.Production } as never);

      let storedProgress: Record<string, unknown> | null = null;
      mocks.systemMetadata.get.mockImplementation((key: unknown) => {
        if (key === SystemMetadataKey.SystemConfig) return Promise.resolve(config as never);
        if (key === 'multilingual-text-search') return Promise.resolve(storedProgress as never);
        return Promise.resolve(null as never);
      });
      mocks.systemMetadata.set.mockImplementation((key: unknown, value: unknown) => {
        if (key === 'multilingual-text-search') storedProgress = value as Record<string, unknown>;
        return Promise.resolve();
      });

      mocks.search.countMultilingualTextCandidates.mockResolvedValue(42);
      await sut.startPass(DEFAULT_MULTILINGUAL_TEXT_MODEL);

      expect(mocks.search.getMultilingualTextBatch).not.toHaveBeenCalled();
      const status = await sut.getStatus(authStub.admin);
      expect(status).toMatchObject({
        enabled: true,
        running: false,
        waitingForQuietHours: true,
        indexed: 0,
        total: 42,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('adds smart_search_text channel to buildSmartSearchDistanceExpr only when textEmbedding is present', () => {
    const withoutText = buildSmartSearchDistanceExpr({ embedding: '[0.1,0.2]', query: 'sunset' });
    const withText = buildSmartSearchDistanceExpr({
      embedding: '[0.1,0.2]',
      textEmbedding: '[0.3,0.4]',
      query: 'coucher de soleil',
    });

    const serialize = (expr: { toOperationNode: () => unknown }) => JSON.stringify(expr.toOperationNode());
    expect(serialize(withoutText)).not.toContain('smart_search_text');
    expect(serialize(withText)).toContain('smart_search_text');
    expect(serialize(withText)).toContain('least(');
  });
});
