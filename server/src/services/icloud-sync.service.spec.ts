import { Reflector } from '@nestjs/core';
import { ICloudConfigSchema, ICloudConnectionUpdateDto, ICloudReviewAcceptDto } from 'src/dtos/icloud-sync.dto.js';
import {
  AssetType,
  FrameleafWorker,
  JobName,
  MediaOperationKind,
  MediaOperationStatus,
  MetadataKey,
  NotificationLevel,
} from 'src/enum.js';
import { ICloudTransportError } from 'src/repositories/icloud-transport.repository.js';
import {
  ICLOUD_IDLE_WAIT_MS,
  ICLOUD_MAX_IDLE_WAITS,
  ICLOUD_RECORD_INTERVAL_MS,
  ICLOUD_SIGN_IN_STALE_MS,
  ICLOUD_SIGN_IN_WAIT_MS,
  ICLOUD_STRAIN_PAUSE_MS,
  ICloudSyncService,
  connectionStateCode,
  mapICloudRun,
} from 'src/services/icloud-sync.service.js';
import { LocalEffectsPendingError } from 'src/services/media-recovery.service.js';
import { parseICloudAlbum } from 'src/utils/icloud-records.js';
import { noteServerStrain } from 'src/utils/server-strain.js';

describe(ICloudSyncService.name, () => {
  const connection = {
    id: 'connection',
    ownerId: 'owner',
    label: 'Photos',
    state: 'connected',
    config: ICloudConfigSchema.parse({ concurrency: 1 }),
    encryptedSession: 'ciphertext',
    lastError: null as string | null,
    nextRunAt: null as Date | null,
  };
  const resource = {
    id: 'resource',
    ownerId: 'owner',
    connectionId: 'connection',
    sourceAssetId: '32A01DD9-75DF-41B2-8773-80C153D73A5A',
    leaseToken: 'lease',
    status: 'pending',
    expectedSize: 4,
    source: { originalFileName: 'renamed.jpg', type: AssetType.Image, isHidden: true },
    pendingJobs: [],
  };
  const operation = (overrides: Record<string, unknown> = {}) =>
    ({
      id: 'run',
      ownerId: 'owner',
      kind: MediaOperationKind.ICloudSync,
      status: MediaOperationStatus.Preparing,
      label: 'Photos',
      snapshot: { connectionId: 'connection', trigger: 'schedule' },
      result: null,
      progress: 0,
      processedUnits: '0',
      totalUnits: null,
      autoRetries: 0,
      retryAt: null,
      pauseRequestedAt: null,
      errorCode: null,
      startedAt: null,
      finishedAt: null,
      createdAt: new Date('2026-09-23T10:00:00.000Z'),
      ...overrides,
    }) as never;
  const repository = {
    ownerUploadsPaused: vi.fn().mockResolvedValue(false),
    expireStaleSignIn: vi.fn().mockResolvedValue(false),
    refreshResource: vi.fn(),
    invalidateCursor: vi.fn(),
    block: vi.fn(),
    finalize: vi.fn(),
    waitForClaim: vi.fn(),
    defer: vi.fn(),
    transportRecovered: vi.fn(),
    counts: vi.fn(),
    renew: vi.fn().mockResolvedValue(undefined),
    get: vi.fn(),
    list: vi.fn(),
    create: vi.fn(),
    startRun: vi.fn(),
    withSession: vi.fn(),
    useSession: vi.fn(),
    checkpoint: vi.fn(),
    inventory: vi.fn(),
    savePage: vi.fn(),
    claim: vi.fn(),
    resource: vi.fn(),
    finish: vi.fn(),
    clearOutbox: vi.fn(),
    hasPending: vi.fn(),
    completeRun: vi.fn(),
    update: vi.fn(),
    admitAuth: vi.fn(),
    latestOperation: vi.fn(),
    queueOperation: vi.fn(),
    endRun: vi.fn(),
    notify: vi.fn(),
    disconnect: vi.fn(),
    reviewItems: vi.fn(),
    reviewPage: vi.fn(),
    acceptReview: vi.fn(),
    receipts: vi.fn(),
    initializeCheckpoint: vi.fn(),
    saveMembershipPage: vi.fn(),
    saveAlbums: vi.fn(),
    saveAlbumChanges: vi.fn(),
    materialize: vi.fn(),
    materializeEarly: vi.fn(),
    forgetListing: vi.fn(),
    missingRecords: vi.fn().mockResolvedValue([]),
    settleMissing: vi.fn(),
    sweepCollections: vi.fn(),
    saveCollectionAlbum: vi.fn(),
  };
  const transport = {
    setSwitchedOn: vi.fn(),
    decodeSession: vi.fn(),
    encodeSession: vi.fn(),
    authenticate: vi.fn(),
    enabled: vi.fn(),
    inventory: vi.fn(),
    capabilities: vi.fn().mockResolvedValue({}),
  };
  const staging = { download: vi.fn(), cleanup: vi.fn(), root: vi.fn() };
  const identities = { claimForSync: vi.fn() };
  const recovery = { verifyMapped: vi.fn(), reconcile: vi.fn() };
  const adoption = { adopt: vi.fn() };
  const weeklySchedule = { schedule: vi.fn() };
  const jobs = { queue: vi.fn() };
  const albums = { reconcile: vi.fn() };
  const metadata = { reconcile: vi.fn() };
  const relations = { reconcile: vi.fn(), enqueue: vi.fn() };
  const operations = {
    claimNext: vi.fn(),
    reportProgress: vi.fn(),
    setBulkResult: vi.fn(),
    heartbeat: vi.fn(),
    beginValidation: vi.fn(),
    complete: vi.fn(),
    fail: vi.fn(),
    requeue: vi.fn(),
    settlePause: vi.fn(),
    acknowledgeCancel: vi.fn(),
    requestPause: vi.fn(),
    requestCancel: vi.fn(),
    resume: vi.fn(),
  };
  const logger = { setContext: vi.fn(), log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const people = { seedBlankPersonNames: vi.fn() };
  const persons = { onPeopleNamed: vi.fn() };
  const working = { status: MediaOperationStatus.Rendering, cancelRequestedAt: null, pauseRequestedAt: null };
  let sut: ICloudSyncService;

  beforeEach(() => {
    vi.clearAllMocks();
    // strain is remembered for the whole process: forget what the test before caused
    vi.setSystemTime(0);
    noteServerStrain();
    vi.useRealTimers();
    repository.missingRecords.mockResolvedValue([]);
    repository.finish.mockImplementation(async (item, status, _error, cleanup) => {
      if (['needs-review', 'preserve-trashed', 'unsupported', 'failed'].includes(status)) await cleanup(item);
    });
    repository.get.mockResolvedValue(connection);
    repository.withSession.mockImplementation(async (_id, _owner, callback) => {
      const result = await callback(connection);
      return result.value;
    });
    repository.useSession.mockImplementation(async (_id, _owner, callback) => {
      const result = await callback(connection);
      return result.value;
    });
    people.seedBlankPersonNames.mockResolvedValue({ matchedCrops: 1, namedPersonGroupIds: ['group-1'] });
    // every listing page is done; the inventory counts as listed once the run's listing saves it (run start clears it)
    let listed = false;
    repository.savePage.mockImplementation((_id: string, scope: string) => {
      listed ||= scope === 'inventory-complete';
      return Promise.resolve();
    });
    repository.checkpoint.mockImplementation((_id: string, scope: string) =>
      Promise.resolve(scope === 'inventory-complete' && !listed ? undefined : { complete: true }),
    );
    // a run that ends closes its run record
    repository.endRun.mockResolvedValue(undefined);
    repository.inventory.mockResolvedValue({ libraries: [], albums: [] });
    repository.claim.mockReset();
    repository.claim.mockResolvedValueOnce(resource).mockResolvedValue(undefined);
    repository.resource.mockResolvedValue({
      ...resource,
      status: 'committed',
      pendingJobs: [{ name: JobName.AssetGenerateThumbnails, data: { id: 'same-asset' } }],
    });
    repository.hasPending.mockResolvedValue(false);
    repository.counts.mockResolvedValue({ resources: 2, finalized: 1, pending: 1 });
    repository.latestOperation.mockResolvedValue(undefined);
    weeklySchedule.schedule.mockResolvedValue(undefined);
    repository.list.mockResolvedValue([]);
    repository.notify.mockResolvedValue(undefined);
    staging.download.mockResolvedValue('/private/complete');
    identities.claimForSync.mockResolvedValue(null);
    recovery.verifyMapped.mockResolvedValue(undefined);
    adoption.adopt.mockResolvedValue('miss');
    recovery.reconcile.mockResolvedValue({ outcome: 'repaired-missing', assetId: 'same-asset' });
    jobs.queue.mockResolvedValue(undefined);
    albums.reconcile.mockResolvedValue(true);
    metadata.reconcile.mockResolvedValue(true);
    relations.reconcile.mockResolvedValue(true);
    relations.enqueue.mockResolvedValue(0);
    repository.finalize.mockImplementation(async (_resource, cleanup) => {
      await cleanup();
      return true;
    });
    transport.enabled.mockReturnValue(true);
    operations.reportProgress.mockResolvedValue(true);
    operations.setBulkResult.mockResolvedValue(working);
    operations.heartbeat.mockResolvedValue(true);
    operations.beginValidation.mockResolvedValue(true);
    operations.complete.mockResolvedValue(true);
    operations.fail.mockResolvedValue('failed');
    operations.requeue.mockResolvedValue(true);
    operations.acknowledgeCancel.mockResolvedValue(true);
    sut = new ICloudSyncService(
      repository as never,
      transport as never,
      staging as never,
      recovery as never,
      jobs as never,
      {} as never,
      albums as never,
      relations as never,
      {} as never,
      metadata as never,
      operations as never,
      logger as never,
      identities as never,
      { housekeeping: vi.fn(), run: vi.fn(), isAuditOperation: vi.fn() } as never,
      adoption as never,
      {
        status: vi.fn().mockResolvedValue({
          enabled: false,
          includeProtected: false,
          available: false,
          regrantRequired: false,
          executionAvailable: false,
        }),
        setAuthority: vi.fn(),
      } as never,
      weeklySchedule as never,
      people as never,
      persons as never,
    );
  });

  it.each(['onConfigInit', 'onConfigUpdate'] as const)('%s applies the saved switch in API and worker', (name) => {
    const config = { icloud: { enabled: false } } as never;
    sut[name]({ newConfig: config, oldConfig: config } as never);
    expect(transport.setSwitchedOn).toHaveBeenCalledWith(false);
    expect(new Reflector().get(MetadataKey.EventConfig, ICloudSyncService.prototype[name]).workers).toEqual([
      FrameleafWorker.Api,
      FrameleafWorker.Microservices,
    ]);
  });
  it('hears a switch change made in another process', () => {
    expect(new Reflector().get(MetadataKey.EventConfig, ICloudSyncService.prototype.onConfigUpdate).server).toBe(true);
  });

  it('reads Media Types from photo fields and never lists a smart album (FL-1955)', async () => {
    const library = { area: 'private', zoneID: { zoneName: 'PrimarySync' } };
    repository.inventory.mockResolvedValue({ libraries: [{ id: 'lib', fields: library }], albums: [] });
    repository.checkpoint.mockResolvedValue({ complete: true });
    repository.materialize.mockResolvedValue(true);
    const enumerate = (sut as unknown as { enumerate(c: typeof connection): Promise<boolean> }).enumerate.bind(sut);

    await expect(enumerate(connection)).resolves.toBe(true);
    expect(repository.materialize).toHaveBeenCalled();
    const scopes = repository.checkpoint.mock.calls.map((call) => call[1]);
    expect(scopes).toEqual(['libraries', 'counts:lib', 'albums:lib', 'assets:lib', 'changes:lib']);
    expect(transport.inventory).not.toHaveBeenCalled();
  });

  it("keeps each library's totals as its counts step, and skips them when they can't be read (FL-1955)", async () => {
    const library = { area: 'private', zoneID: { zoneName: 'PrimarySync' } };
    repository.inventory.mockResolvedValue({ libraries: [{ id: 'lib', fields: library }], albums: [] });
    repository.checkpoint.mockImplementation((_id: string, scope: string) =>
      Promise.resolve(scope === 'counts:lib' ? undefined : { complete: true }),
    );
    const enumerate = (sut as unknown as { enumerate(c: typeof connection): Promise<boolean> }).enumerate.bind(sut);
    const saved = (cursor: unknown) =>
      expect(repository.savePage).toHaveBeenCalledWith('connection', 'counts:lib', 'lib', [], cursor, true, undefined);

    transport.capabilities.mockResolvedValue({ counts: true });
    transport.inventory.mockResolvedValueOnce({
      session: {},
      records: [],
      complete: true,
      capabilities: { counts: true },
      counts: { photos: 100, videos: 20, hidden: 3 },
    });
    await expect(enumerate(connection)).resolves.toBe(false);
    expect(transport.inventory).toHaveBeenCalledWith(expect.objectContaining({ kind: 'counts', library }));
    saved({ photos: 100, videos: 20, hidden: 3 });

    // a malformed answer keeps no totals
    repository.savePage.mockClear();
    transport.inventory.mockResolvedValueOnce({
      session: {},
      records: [],
      complete: true,
      capabilities: { counts: true },
      counts: { photos: 100, videos: -1, hidden: 3 },
    });
    await expect(enumerate(connection)).resolves.toBe(false);
    saved(null);

    // Apple failing to count skips the totals; a session problem still fails the run
    repository.savePage.mockClear();
    transport.inventory.mockRejectedValueOnce(new ICloudTransportError('icloud_transport_failed'));
    await expect(enumerate(connection)).resolves.toBe(false);
    saved(null);
    transport.inventory.mockRejectedValueOnce(new ICloudTransportError('reauthentication_required'));
    await expect(enumerate(connection)).rejects.toThrow('reauthentication_required');

    // a bridge from before totals is never asked
    repository.savePage.mockClear();
    transport.inventory.mockClear();
    transport.capabilities.mockResolvedValue({});
    await expect(enumerate(connection)).resolves.toBe(false);
    expect(transport.inventory).not.toHaveBeenCalled();
    saved(null);
  });

  it('records a library or Shared Album Apple lists as deleted as deleted (FL-2446)', async () => {
    repository.checkpoint.mockResolvedValue(undefined);
    transport.inventory.mockResolvedValue({
      session: {},
      records: [
        { area: 'private', zoneID: { zoneName: 'PrimarySync' } },
        { area: 'private', zoneID: { zoneName: 'SharedSync-A' }, deleted: true },
        { area: 'shared', zoneID: { zoneName: 'SharedCollection-B' }, collection: true, deleted: true },
      ],
      complete: true,
    });
    const enumerate = (sut as unknown as { enumerate(c: typeof connection): Promise<boolean> }).enumerate.bind(sut);

    await expect(enumerate(connection)).resolves.toBe(false);
    expect(repository.savePage).toHaveBeenCalledWith(
      'connection',
      'libraries',
      '',
      [
        expect.objectContaining({ recordType: 'Library', deleted: false }),
        expect.objectContaining({ recordType: 'Library', deleted: true }),
        expect.objectContaining({ recordType: 'SharedCollection', deleted: true }),
      ],
      undefined,
      true,
      undefined,
    );
  });

  it('records Shared Albums apart from libraries, and asks only a bridge that lists them (FL-1956)', async () => {
    repository.checkpoint.mockImplementation((_id: string, scope: string) =>
      Promise.resolve(scope === 'libraries' ? undefined : { complete: true }),
    );
    transport.inventory.mockResolvedValue({
      session: {},
      records: [
        { area: 'private', zoneID: { zoneName: 'PrimarySync' } },
        {
          area: 'shared',
          zoneID: { zoneName: 'SharedCollection-B', ownerRecordName: '_other' },
          collection: true,
          title: 'Joined',
        },
      ],
      complete: true,
      capabilities: { sharedCollections: true },
    });
    const enumerate = (sut as unknown as { enumerate(c: typeof connection): Promise<boolean> }).enumerate.bind(sut);

    transport.capabilities.mockResolvedValueOnce({ sharedCollections: true });
    await expect(enumerate(connection)).resolves.toBe(false);
    expect(transport.inventory).toHaveBeenCalledWith(expect.objectContaining({ kind: 'libraries', collections: true }));
    expect(repository.savePage).toHaveBeenCalledWith(
      'connection',
      'libraries',
      '',
      [
        expect.objectContaining({ recordType: 'Library' }),
        expect.objectContaining({
          recordType: 'SharedCollection',
          fields: expect.objectContaining({ title: 'Joined' }),
        }),
      ],
      undefined,
      true,
      undefined,
    );

    // a complete listing that asked for them counts the albums it missed (two misses end one)
    expect(repository.sweepCollections).toHaveBeenCalledWith('connection', undefined);

    // a bridge from before Shared Albums would refuse the field, so it is never sent one
    transport.inventory.mockClear();
    transport.capabilities.mockResolvedValueOnce({});
    await enumerate(connection);
    expect(transport.inventory.mock.calls[0][0]).not.toHaveProperty('collections');
  });

  it('reads each Shared Album through its change feed into one album, unless the chosen albums leave it out (FL-1956)', async () => {
    const collection = {
      area: 'shared',
      zoneID: { zoneName: 'SharedCollection-B', ownerRecordName: '_other' },
      collection: true,
    };
    repository.inventory.mockResolvedValue({
      libraries: [],
      albums: [],
      collections: [{ id: 'SharedCollection-B', fields: collection }],
    });
    const unread = (_id: string, scope: string) =>
      Promise.resolve(
        scope === 'changes:SharedCollection-B' || scope.startsWith('skipped:') ? undefined : { complete: true },
      );
    repository.checkpoint.mockImplementation(unread);
    repository.materialize.mockResolvedValue(true);
    transport.inventory.mockResolvedValue({ session: {}, records: [], complete: true, capabilities: {} });
    const enumerate = (sut as unknown as { enumerate(c: typeof connection): Promise<boolean> }).enumerate.bind(sut);

    await expect(enumerate(connection)).resolves.toBe(false);
    expect(transport.inventory).toHaveBeenCalledWith(expect.objectContaining({ kind: 'changes', library: collection }));
    expect(repository.saveCollectionAlbum).not.toHaveBeenCalled();

    // the pass after its change feed is read in full makes the album
    repository.checkpoint.mockImplementation((_id: string, scope: string) =>
      Promise.resolve(scope.startsWith('skipped:') ? undefined : { complete: true }),
    );
    await enumerate(connection);
    expect(repository.saveCollectionAlbum).toHaveBeenCalledWith(
      'connection',
      'SharedCollection-B',
      collection,
      undefined,
    );
    expect(repository.materialize).toHaveBeenCalledWith(connection, 'SharedCollection-B', collection, undefined);

    // one Apple or the bridge will not read is skipped for the run, never failing the library's sync; its feed is
    // not marked read, so its album and membership keep their last complete state until a later run reads it
    repository.checkpoint.mockImplementation(unread);
    transport.inventory.mockRejectedValueOnce(new ICloudTransportError('resource_unavailable'));
    repository.savePage.mockClear();
    repository.saveCollectionAlbum.mockClear();
    repository.materialize.mockClear();
    await expect(enumerate(connection)).resolves.toBe(false);
    expect(repository.savePage).toHaveBeenCalledWith(
      'connection',
      'skipped:SharedCollection-B',
      'SharedCollection-B',
      [],
      null,
      true,
      undefined,
    );
    expect(repository.savePage).not.toHaveBeenCalledWith(
      'connection',
      'changes:SharedCollection-B',
      expect.anything(),
      expect.anything(),
      expect.anything(),
      true,
      undefined,
    );
    // the next pass of the run passes it by without asking again
    repository.checkpoint.mockImplementation((_id: string, scope: string) =>
      Promise.resolve(scope === 'changes:SharedCollection-B' ? undefined : { complete: true }),
    );
    transport.inventory.mockClear();
    await enumerate(connection);
    expect(transport.inventory).not.toHaveBeenCalled();
    expect(repository.saveCollectionAlbum).not.toHaveBeenCalled();
    expect(repository.materialize).not.toHaveBeenCalledWith(connection, 'SharedCollection-B', collection, undefined);

    // a choice of albums without it leaves it alone
    const chosen = { ...connection, config: { ...connection.config, albums: ['lib:album'] } };
    repository.withSession.mockImplementation(async (_id, _owner, callback) => (await callback(chosen)).value);
    transport.inventory.mockClear();
    repository.saveCollectionAlbum.mockClear();
    await enumerate(chosen);
    expect(transport.inventory).not.toHaveBeenCalled();
    expect(repository.saveCollectionAlbum).not.toHaveBeenCalled();
  });

  it('asks Apple about records a listing did not see before calling any deleted in iCloud (FL-1893)', async () => {
    const library = { area: 'private', zoneID: { zoneName: 'PrimarySync' } };
    repository.inventory.mockResolvedValue({ libraries: [{ id: 'lib', fields: library }], albums: [] });
    repository.checkpoint.mockResolvedValue({ complete: true });
    // both passes of a step read the same suspects; the second applies the answer only if they still match
    repository.missingRecords.mockResolvedValue(['gone', 'here', 'trashed']);
    transport.capabilities.mockResolvedValueOnce({ lookup: true });
    transport.inventory.mockResolvedValue({
      session: {},
      records: [
        { recordName: 'gone', serverErrorCode: 'NOT_FOUND' },
        { recordName: 'here', recordType: 'CPLAsset', fields: { isDeleted: { value: 0 } } },
        { recordName: 'trashed', recordType: 'CPLAsset', fields: { isDeleted: { value: 1 } } },
      ],
      complete: true,
    });
    const enumerate = (sut as unknown as { enumerate(c: typeof connection): Promise<boolean> }).enumerate.bind(sut);

    await expect(enumerate(connection)).resolves.toBe(false);
    expect(transport.inventory).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'lookup', library, recordIds: ['gone', 'here', 'trashed'] }),
    );
    expect(transport.inventory.mock.calls[0][0]).not.toHaveProperty('cursor');
    expect(repository.settleMissing).toHaveBeenCalledWith(
      'connection',
      'lib',
      ['gone', 'here', 'trashed'],
      ['gone', 'trashed'],
      undefined,
    );
    expect(repository.materialize).not.toHaveBeenCalled();

    // a bridge that cannot ask Apple marks nothing gone
    repository.missingRecords.mockResolvedValue(['gone']);
    transport.inventory.mockClear();
    await expect(enumerate(connection)).resolves.toBe(false);
    expect(transport.inventory).not.toHaveBeenCalled();
    expect(repository.settleMissing).toHaveBeenLastCalledWith('connection', 'lib', ['gone'], [], undefined);
  });

  it('queues the photos of a library page for download as the page lands (FL-1685)', async () => {
    const library = { area: 'private', zoneID: { zoneName: 'PrimarySync' } };
    const records = [
      { recordName: 'asset', recordType: 'CPLAsset', fields: {} },
      { recordName: 'gone', recordType: 'CPLAsset', deleted: true, fields: {} },
      { recordName: 'master', recordType: 'CPLMaster', fields: {} },
    ];
    repository.inventory.mockResolvedValue({ libraries: [{ id: 'lib', fields: library }], albums: [] });
    repository.checkpoint.mockImplementation((_id: string, scope: string) =>
      Promise.resolve(scope === 'assets:lib' ? undefined : { complete: true }),
    );
    transport.inventory.mockResolvedValue({ session: {}, records, nextCursor: 'next', complete: false });
    const enumerate = (sut as unknown as { enumerate(c: typeof connection): Promise<boolean> }).enumerate.bind(sut);

    await expect(enumerate(connection)).resolves.toBe(false);
    expect(repository.materializeEarly).toHaveBeenCalledWith(connection, 'lib', library, ['asset'], undefined);
    // the keyset pass after the listing still decides
    expect(repository.materialize).not.toHaveBeenCalled();
  });

  it('asks the bridge for a listing page without holding the session lock, and drops an answer that went stale', async () => {
    const library = { area: 'private', zoneID: { zoneName: 'PrimarySync' } };
    repository.inventory.mockResolvedValue({ libraries: [{ id: 'lib', fields: library }], albums: [] });
    let cursor = 'first';
    repository.checkpoint.mockImplementation((_id: string, scope: string) =>
      Promise.resolve(scope === 'assets:lib' ? { complete: false, cursor } : { complete: true }),
    );
    let locked = false;
    repository.withSession.mockImplementation(async (_id, _owner, callback) => {
      locked = true;
      try {
        return (await callback(connection)).value;
      } finally {
        locked = false;
      }
    });
    transport.inventory.mockImplementation(() => {
      expect(locked).toBe(false);
      return Promise.resolve({ session: {}, records: [], nextCursor: 'next', complete: false });
    });
    const enumerate = (sut as unknown as { enumerate(c: typeof connection): Promise<boolean> }).enumerate.bind(sut);

    await expect(enumerate(connection)).resolves.toBe(false);
    expect(transport.inventory).toHaveBeenCalledTimes(1);
    expect(repository.savePage).toHaveBeenCalledWith(connection.id, 'assets:lib', 'lib', [], 'next', false, undefined);

    // another step moved the cursor while this one waited on the bridge: its answer is asked for again, never saved
    vi.clearAllMocks();
    transport.inventory.mockImplementationOnce(() => {
      cursor = 'moved';
      return Promise.resolve({ session: {}, records: [], nextCursor: 'stale', complete: false });
    });
    await expect(enumerate(connection)).resolves.toBe(false);
    expect(transport.inventory).toHaveBeenCalledTimes(1);
    expect(repository.savePage).not.toHaveBeenCalled();
    await expect(enumerate(connection)).resolves.toBe(false);
    expect(transport.inventory).toHaveBeenCalledTimes(2);
    expect(repository.savePage).not.toHaveBeenCalledWith(
      connection.id,
      'assets:lib',
      'lib',
      [],
      'stale',
      false,
      undefined,
    );
    expect(repository.savePage).toHaveBeenCalledWith(connection.id, 'assets:lib', 'lib', [], 'next', false, undefined);
  });

  it('keeps a listing page when a download only re-encrypted the session, and drops it after a sign-in', async () => {
    const library = { area: 'private', zoneID: { zoneName: 'PrimarySync' } };
    repository.inventory.mockResolvedValue({ libraries: [{ id: 'lib', fields: library }], albums: [] });
    repository.checkpoint.mockImplementation((_id: string, scope: string) =>
      Promise.resolve(scope === 'assets:lib' ? { complete: false, cursor: 'first' } : { complete: true }),
    );
    let stored = 'cipher-1';
    repository.withSession.mockImplementation(
      async (_id, _owner, callback) => (await callback({ ...connection, encryptedSession: stored })).value,
    );
    transport.decodeSession.mockImplementation((_id: string, encrypted: string) =>
      Promise.resolve({ account: encrypted === 'cipher-other' ? 'other' : 'same' }),
    );
    transport.encodeSession.mockResolvedValue('cipher-new');
    const page = (nextCursor: string) => ({ session: {}, records: [], nextCursor, complete: false });
    const enumerate = (sut as unknown as { enumerate(c: typeof connection): Promise<boolean> }).enumerate.bind(sut);

    transport.inventory.mockImplementationOnce(() => {
      stored = 'cipher-2'; // the same session, written back by a download
      return Promise.resolve(page('next'));
    });
    await expect(enumerate(connection)).resolves.toBe(false);
    expect(repository.savePage).toHaveBeenCalledWith(connection.id, 'assets:lib', 'lib', [], 'next', false, undefined);

    repository.savePage.mockClear();
    transport.inventory.mockImplementationOnce(() => {
      stored = 'cipher-other'; // another Apple Account signed in meanwhile
      return Promise.resolve(page('theirs'));
    });
    await expect(enumerate(connection)).resolves.toBe(false);
    expect(repository.savePage).not.toHaveBeenCalled();
  });

  it('lists the albums inside each folder after the root, and skips folders on a bridge without nested albums (FL-1951)', async () => {
    const library = { area: 'private', zoneID: { zoneName: 'PrimarySync' } };
    const child = { recordName: 'b', recordType: 'CPLAlbum', fields: { parentId: { value: 'a' } } };
    repository.inventory.mockResolvedValue({
      libraries: [{ id: 'lib', fields: library }],
      albums: [
        { id: 'lib:a', libraryId: 'lib', name: 'A', parentId: null, folder: true },
        { id: 'lib:c', libraryId: 'lib', name: 'C', parentId: null, folder: false },
      ],
    });
    repository.checkpoint.mockImplementation((_id: string, scope: string) =>
      Promise.resolve(scope === 'albums:lib:a' ? undefined : { complete: true }),
    );
    transport.capabilities.mockResolvedValue({ nestedAlbums: true });
    transport.inventory.mockResolvedValueOnce({
      session: {},
      records: [child],
      complete: true,
      capabilities: { nestedAlbums: true },
    });
    const enumerate = (sut as unknown as { enumerate(c: typeof connection): Promise<boolean> }).enumerate.bind(sut);

    await expect(enumerate(connection)).resolves.toBe(false);
    expect(transport.inventory).toHaveBeenCalledTimes(1);
    expect(transport.inventory).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'albums', library, albumId: 'a', cursor: undefined }),
    );
    expect(repository.saveAlbums).toHaveBeenCalledWith('connection', 'lib', [child], undefined);
    expect(repository.savePage).toHaveBeenCalledWith(
      'connection',
      'albums:lib:a',
      'lib',
      [child],
      undefined,
      true,
      undefined,
    );

    // a folder whose listing fails fails the run; it is never taken as empty
    repository.savePage.mockClear();
    transport.inventory.mockRejectedValueOnce(new ICloudTransportError('icloud_transport_failed'));
    await expect(enumerate(connection)).rejects.toThrow('icloud_transport_failed');
    expect(repository.savePage).not.toHaveBeenCalled();

    // a page from a bridge that does not say it filters by folder is the root again: dropped
    transport.inventory.mockResolvedValueOnce({ session: {}, records: [child], complete: true, capabilities: {} });
    repository.saveAlbums.mockClear();
    await expect(enumerate(connection)).resolves.toBe(false);
    expect(repository.saveAlbums).not.toHaveBeenCalled();
    expect(repository.savePage).toHaveBeenCalledWith(
      'connection',
      'albums:lib:a',
      'lib',
      [],
      { unsupported: true },
      true,
      undefined,
    );

    // an older bridge is never asked for a folder
    transport.inventory.mockClear();
    transport.capabilities.mockResolvedValue({});
    await expect(enumerate(connection)).resolves.toBe(false);
    expect(transport.inventory).not.toHaveBeenCalled();
    transport.capabilities.mockResolvedValue({});
  });

  it('finds a folder inside a folder on the next pass and lists it before the inventory completes (FL-1951)', async () => {
    const library = { area: 'private', zoneID: { zoneName: 'PrimarySync' } };
    const name = (value: string) => ({ albumNameEnc: { type: 'STRING', value } });
    const folder = { albumType: { value: 3 } };
    // root > folder A > folder B > album C; C comes back without its parentId
    const pages: Record<string, Array<{ recordName: string; recordType: string; fields: Record<string, unknown> }>> = {
      '': [{ recordName: 'A', recordType: 'CPLAlbum', fields: { ...name('A'), ...folder } }],
      A: [{ recordName: 'B', recordType: 'CPLAlbum', fields: { ...name('B'), ...folder, parentId: { value: 'A' } } }],
      B: [{ recordName: 'C', recordType: 'CPLAlbum', fields: name('C') }],
    };
    const stored = new Map<string, NonNullable<ReturnType<typeof parseICloudAlbum>>>();
    const done = new Set<string>();
    const listed: string[] = [];
    repository.inventory.mockImplementation(() =>
      Promise.resolve({
        libraries: [{ id: 'lib', fields: library }],
        albums: stored
          .values()
          .map((album) => ({
            id: `lib:${album.sourceId}`,
            libraryId: 'lib',
            name: album.name,
            parentId: album.parentSourceId && `lib:${album.parentSourceId}`,
            folder: album.source.isFolder === true,
          }))
          .toArray(),
      }),
    );
    repository.checkpoint.mockImplementation((_id: string, scope: string) =>
      Promise.resolve(scope.startsWith('albums:') && !done.has(scope) ? undefined : { complete: true }),
    );
    repository.savePage.mockImplementation(
      (_id: string, scope: string, _lib: string, _r: unknown, _c: unknown, complete: boolean) => {
        listed.push(scope);
        if (complete) {
          done.add(scope);
        }
        return Promise.resolve();
      },
    );
    repository.saveAlbums.mockImplementation(
      (_id: string, _lib: string, records: Parameters<typeof parseICloudAlbum>[0][]) => {
        for (const record of records) {
          const album = parseICloudAlbum(record);
          if (album) {
            stored.set(album.sourceId, album);
          }
        }
        return Promise.resolve();
      },
    );
    repository.materialize.mockResolvedValue(true);
    transport.capabilities.mockResolvedValue({ nestedAlbums: true });
    transport.inventory.mockImplementation(({ albumId }: { albumId?: string }) =>
      Promise.resolve({
        session: {},
        records: pages[albumId ?? ''],
        complete: true,
        capabilities: { nestedAlbums: true },
      }),
    );
    const enumerate = (sut as unknown as { enumerate(c: typeof connection): Promise<boolean> }).enumerate.bind(sut);

    let passes = 0;
    while (!(await enumerate(connection))) {
      expect(++passes).toBeLessThan(10);
    }

    expect(listed).toEqual(['albums:lib', 'albums:lib:A', 'albums:lib:B', 'inventory-complete']);
    expect(stored.get('C')?.parentSourceId).toBe('B');
    expect(stored.get('B')?.parentSourceId).toBe('A');
    transport.capabilities.mockResolvedValue({});
    transport.inventory.mockReset();
    repository.savePage.mockReset();
    repository.saveAlbums.mockReset();
    repository.inventory.mockReset();
  });

  it('on a sync after a full listing asks only the change feed, which carries album changes (FL-1954)', async () => {
    const library = { area: 'private', zoneID: { zoneName: 'PrimarySync' } };
    // the album list and every album's photos were listed in full last time: startRun kept their checkpoints
    const done = new Set<string>();
    repository.inventory.mockResolvedValue({
      libraries: [{ id: 'lib', fields: library }],
      albums: [
        { id: 'lib:F', libraryId: 'lib', name: 'F', parentId: null, folder: true },
        { id: 'lib:X', libraryId: 'lib', name: 'X', parentId: 'lib:F', folder: false },
      ],
    });
    repository.checkpoint.mockImplementation((_id: string, scope: string) =>
      Promise.resolve(scope === 'changes:lib' && !done.has(scope) ? undefined : { complete: true }),
    );
    repository.savePage.mockImplementation(
      (_id: string, scope: string, _lib: string, _r: unknown, _c: unknown, complete: boolean) => {
        if (complete) {
          done.add(scope);
        }
        return Promise.resolve();
      },
    );
    repository.materialize.mockResolvedValue(true);
    const changes = [
      { recordName: 'X', recordType: 'CPLAlbum', fields: { albumNameEnc: { type: 'STRING', value: 'Renamed' } } },
      { recordName: 'photo-IN-X', recordType: 'CPLContainerRelation', fields: {} },
      { recordName: 'gone-IN-X', deleted: true, fields: {} },
    ];
    transport.inventory.mockResolvedValue({ session: {}, records: changes, complete: true, nextCursor: 'token' });
    const enumerate = (sut as unknown as { enumerate(c: typeof connection): Promise<boolean> }).enumerate.bind(sut);

    let passes = 0;
    while (!(await enumerate(connection))) {
      expect(++passes).toBeLessThan(10);
    }

    expect(transport.inventory.mock.calls.map(([request]) => (request as { kind: string }).kind)).toEqual(['changes']);
    expect(repository.saveAlbumChanges).toHaveBeenCalledWith('connection', 'lib', changes, undefined);
    transport.inventory.mockReset();
    repository.savePage.mockReset();
    repository.saveAlbumChanges.mockReset();
    repository.inventory.mockReset();
  });

  it('drives weekly production from the existing schedule before nudging the worker', async () => {
    const tick = vi.spyOn(sut, 'tick').mockImplementation(() => {});
    await (sut as unknown as { schedule(): Promise<void> }).schedule();
    // FL-518: ordinary checks run only in the overnight step; the five-minute schedule queues none.
    expect(repository.queueOperation).not.toHaveBeenCalled();
    expect(weeklySchedule.schedule).toHaveBeenCalledTimes(1);
    expect(tick).toHaveBeenCalledTimes(1);
    expect(weeklySchedule.schedule.mock.invocationCallOrder[0]).toBeLessThan(tick.mock.invocationCallOrder[0]);
  });

  it.each([
    { task: 'identity-audit-weekly' },
    { task: 'unknown' },
    { task: null },
    { purpose: null },
    { purpose: 'scheduled-weekly' },
    { grantId: null },
    { task: 'identity-audit', grantGeneration: 1, auditIds: [] },
    { task: 'identity-audit', purpose: 'scheduled-weekly', auditIds: [] },
  ])('refuses reserved or malformed scheduled work before ordinary allocation: %j', async (snapshot) => {
    await sut.run(operation({ snapshot: { connectionId: 'connection', ...snapshot } }), 'token');
    expect(operations.fail).toHaveBeenCalledWith(
      'run',
      'token',
      { error: 'Invalid iCloud task', errorCode: 'icloud_snapshot_invalid' },
      { retry: false },
    );
    expect(repository.get).not.toHaveBeenCalled();
    expect(repository.claim).not.toHaveBeenCalled();
    expect(staging.download).not.toHaveBeenCalled();
    expect(recovery.reconcile).not.toHaveBeenCalled();
    expect(adoption.adopt).not.toHaveBeenCalled();
  });

  it('does not expose private weekly findings through the connection run summary', () => {
    const result = mapICloudRun(
      operation({
        snapshot: { task: 'identity-audit-weekly' },
        errorCode: 'PRIVATE-SENTINEL',
        totalUnits: 123,
        processedUnits: 77,
        progress: 88,
      }),
    );
    expect(result).toMatchObject({ progress: 0, processedUnits: 0, totalUnits: null, errorCode: null });
    expect(JSON.stringify(result)).not.toContain('PRIVATE-SENTINEL');
  });

  it('preserves inventory when a preference save sends the unchanged config', async () => {
    await sut.update({ user: { id: connection.ownerId }, session: {} } as never, connection.id, {
      label: 'Renamed',
      config: { ...connection.config },
    });
    expect(repository.update).toHaveBeenCalledWith(connection.id, connection.ownerId, {
      label: 'Renamed',
      config: undefined,
    });
  });

  it('accepts review items with the session privacy and starts a run only for items that go back in line', async () => {
    const auth = { user: { id: 'owner' }, session: { hasElevatedPermission: false } } as never;
    repository.get.mockResolvedValue(connection);
    repository.ownerUploadsPaused.mockResolvedValue(false);
    repository.queueOperation.mockResolvedValue({ outcome: 'created', operation: {} });
    const dto = ICloudReviewAcceptDto.schema.parse({ all: true, group: 'match' });

    repository.acceptReview.mockResolvedValue({ accepted: 2, requeued: 0 });
    await expect(sut.acceptReview(auth, connection.id, dto)).resolves.toEqual({ accepted: 2, requeued: 0 });
    expect(repository.acceptReview).toHaveBeenCalledWith(connection.id, 'owner', false, dto);
    expect(repository.queueOperation).not.toHaveBeenCalled();

    repository.acceptReview.mockResolvedValue({ accepted: 2, requeued: 1 });
    await sut.acceptReview(auth, connection.id, dto);
    expect(repository.queueOperation).toHaveBeenCalledOnce();

    // A run that cannot start now does not undo the answers already saved.
    repository.queueOperation.mockResolvedValue({ outcome: 'not-ready' });
    await expect(sut.acceptReview(auth, connection.id, dto)).resolves.toEqual({ accepted: 2, requeued: 1 });
  });

  it('takes either a list of review items or all of them, never both', () => {
    const id = '00000000-0000-4000-8000-000000000001';
    expect(ICloudReviewAcceptDto.schema.safeParse({ resourceIds: [id] }).success).toBe(true);
    expect(ICloudReviewAcceptDto.schema.safeParse({ all: true, exceptResourceIds: [id] }).success).toBe(true);
    expect(ICloudReviewAcceptDto.schema.safeParse({}).success).toBe(false);
    expect(ICloudReviewAcceptDto.schema.safeParse({ all: true, resourceIds: [id] }).success).toBe(false);
    expect(ICloudReviewAcceptDto.schema.safeParse({ resourceIds: [id], group: 'match' }).success).toBe(false);
  });

  it('patches only supplied config fields and validates the merged settings', async () => {
    const auth = { user: { id: 'owner' }, session: { hasElevatedPermission: true } } as never;
    const config = ICloudConfigSchema.parse({
      libraries: ['selected-library'],
      albums: ['selected-album'],
      includeHidden: true,
      includeEdits: false,
      recoverExternalAsManaged: true,
      concurrency: 3,
      stagingBytes: 40 * 1024 ** 3,
    });
    repository.get.mockResolvedValue({ ...connection, config });
    const dto = ICloudConnectionUpdateDto.schema.parse({ config: { intervalHours: 12 } });
    expect(dto.config).toEqual({ intervalHours: 12 });
    await sut.update(auth, connection.id, dto);
    expect(repository.update).toHaveBeenLastCalledWith(connection.id, connection.ownerId, {
      config: { ...config, intervalHours: 12 },
    });

    await sut.update(
      auth,
      connection.id,
      ICloudConnectionUpdateDto.schema.parse({ config: { albums: [], includeHidden: false } }),
    );
    expect(repository.update).toHaveBeenLastCalledWith(connection.id, connection.ownerId, {
      config: { ...config, albums: [], includeHidden: false },
    });
    expect(ICloudConnectionUpdateDto.schema.safeParse({ config: { typo: true } }).success).toBe(false);

    // Hidden photos always import as Locked, so saving no longer needs an unlocked session.
    await sut.update({ user: { id: 'owner' }, session: {} } as never, connection.id, dto);
    repository.update.mockClear();
    vi.stubEnv('FRAMELEAF_ICLOUD_MAX_CONCURRENCY', '2');
    try {
      await expect(sut.update(auth, connection.id, dto)).rejects.toThrow('icloud_admin_limit_exceeded');
      expect(repository.update).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('never returns the stored Apple session, only whether one exists', async () => {
    repository.list.mockResolvedValue([connection]);
    const response = await sut.list({ user: { id: 'owner' }, session: {} } as never);
    expect(response.connections[0].authenticated).toBe(true);
    expect(JSON.stringify(response)).not.toContain('ciphertext');
  });

  it("reuses a slow count for the page's polling, for twenty times as long as it took", async () => {
    vi.useFakeTimers();
    try {
      repository.list.mockResolvedValue([connection]);
      repository.counts.mockClear();
      repository.counts.mockImplementation(() => {
        vi.advanceTimersByTime(1000);
        return Promise.resolve({ resources: 1 });
      });
      const auth = { user: { id: 'owner' }, session: {} } as never;
      await sut.list(auth);
      await sut.list(auth);
      expect(repository.counts).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(20_000);
      await sut.list(auth);
      expect(repository.counts).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an account to twenty connections, counted under the insert lock', async () => {
    repository.create.mockResolvedValue(undefined);
    const config = ICloudConfigSchema.parse({});
    await expect(
      sut.create({ user: { id: 'owner' }, session: {} } as never, { label: 'Another', config }),
    ).rejects.toThrow('icloud_connection_limit');
    expect(repository.create).toHaveBeenCalledWith('owner', 'Another', config, 20);
  });

  describe('a durable run', () => {
    it('adopts only after the item claim and forwards the actual operation/resource authority without downloading', async () => {
      adoption.adopt.mockResolvedValue('adopted');
      await sut.run(operation(), 'token');
      expect(adoption.adopt).toHaveBeenCalledWith(
        expect.objectContaining({
          operationId: 'run',
          operationClaimToken: 'token',
          resourceId: 'resource',
          resourceLeaseToken: 'lease',
          ownerId: 'owner',
          connectionId: 'connection',
        }),
      );
      expect(adoption.adopt.mock.invocationCallOrder[0]).toBeGreaterThan(
        identities.claimForSync.mock.invocationCallOrder[0],
      );
      expect(staging.download).not.toHaveBeenCalled();
      expect(recovery.reconcile).not.toHaveBeenCalled();
      expect(repository.finalize).toHaveBeenCalled();
    });

    it('retires an unavailable adoption without admitting a fallback download', async () => {
      adoption.adopt.mockResolvedValue('retry');
      await sut.run(operation(), 'token');
      expect(staging.download).not.toHaveBeenCalled();
      expect(repository.finish).toHaveBeenCalledWith(
        resource,
        'retry',
        'identity_adoption_unavailable',
        expect.any(Function),
      );
      expect(repository.finalize).not.toHaveBeenCalled();
    });

    it('retains backpressure on an already mapped exact-receipt resource without staging or relabelling it', async () => {
      recovery.verifyMapped.mockResolvedValue({ outcome: 'retry', reason: 'identity_adoption_unavailable' });
      await sut.run(operation(), 'token');
      expect(repository.finish).toHaveBeenCalledWith(
        resource,
        'retry',
        'identity_adoption_unavailable',
        expect.any(Function),
      );
      expect(adoption.adopt).not.toHaveBeenCalled();
      expect(staging.download).not.toHaveBeenCalled();
      expect(recovery.reconcile).not.toHaveBeenCalled();
      expect(repository.finalize).not.toHaveBeenCalled();
    });

    it('recovers a damaged unchanged mapping, forwards hidden visibility and only cleans after durable outbox dispatch', async () => {
      await sut.run(operation(), 'token');
      expect(recovery.verifyMapped).toHaveBeenCalledOnce();
      expect(staging.download).toHaveBeenCalledOnce();
      expect(recovery.reconcile).toHaveBeenCalledWith(
        expect.objectContaining({
          resourceId: 'resource',
          stagedPath: '/private/complete',
          sourceHidden: true,
          originalFileName: 'renamed.jpg',
        }),
      );
      expect(jobs.queue).toHaveBeenCalledWith({ name: JobName.AssetGenerateThumbnails, data: { id: 'same-asset' } });
      expect(staging.cleanup.mock.invocationCallOrder[0]).toBeGreaterThan(
        repository.clearOutbox.mock.invocationCallOrder[0],
      );
      expect(repository.finalize).toHaveBeenCalledWith(resource, expect.any(Function));
      expect(repository.completeRun).toHaveBeenCalledOnce();
      expect(operations.complete).toHaveBeenCalledWith('run', 'token', { resultAssetId: null });
    });

    it('waits for a device that holds the item, without downloading or counting an attempt (FL-296)', async () => {
      const until = new Date(Date.now() + 600_000);
      identities.claimForSync.mockResolvedValue(until);
      await sut.run(operation(), 'token');
      expect(identities.claimForSync).toHaveBeenCalledWith(connection.ownerId, resource.sourceAssetId, connection.id);
      expect(staging.download).not.toHaveBeenCalled();
      expect(repository.waitForClaim).toHaveBeenCalledWith(resource, until);
      expect(adoption.adopt).not.toHaveBeenCalled();
      expect(repository.finish).not.toHaveBeenCalledWith(resource, 'retry', expect.anything(), expect.any(Function));
    });

    it('records real progress from resources settled out of those known, never an invented figure', async () => {
      await sut.run(operation(), 'token');
      expect(operations.setBulkResult).toHaveBeenCalledWith(
        'run',
        'token',
        expect.objectContaining({ processedUnits: 1, totalUnits: 2, progress: 50 }),
      );
    });

    it('gives the automatic retry back on a step that did work, not on a wait (FL-1662)', async () => {
      await sut.run(operation({ autoRetries: 1 }), 'token');
      expect(operations.setBulkResult).toHaveBeenCalledWith(
        'run',
        'token',
        expect.objectContaining({ resetAutoRetries: true }),
      );

      operations.setBulkResult.mockClear();
      repository.get.mockResolvedValue({ ...connection, state: 'authenticating' });
      await sut.run(operation({ autoRetries: 1 }), 'token');
      expect(operations.setBulkResult).toHaveBeenCalledTimes(1);
      expect(operations.setBulkResult).toHaveBeenCalledWith(
        'run',
        'token',
        expect.objectContaining({ resetAutoRetries: false }),
      );
    });

    it.each([
      ['finds the claim gone', () => operations.heartbeat.mockResolvedValue(false), 'no live claim'],
      ['fails', () => operations.heartbeat.mockRejectedValue(new Error('database went away')), 'database went away'],
    ])('warns with the run id when a heartbeat %s (FL-1662)', async (_name, arrange, expected) => {
      vi.useFakeTimers();
      try {
        arrange();
        // Hold the step open so the heartbeat timer fires while the run is in hand.
        let release!: () => void;
        repository.claim.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve(undefined))));
        const run = sut.run(operation(), 'token');
        await vi.advanceTimersByTimeAsync(60_000);

        expect(operations.heartbeat).toHaveBeenCalledWith('run', 'token', expect.any(Number));
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('iCloud sync run run: heartbeat'));
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(expected));

        release();
        await run;
      } finally {
        vi.useRealTimers();
      }
    });

    it('renews the claim after each page of abandoned downloads', async () => {
      const pages = [[{ id: 'a' }], [{ id: 'b' }], []];
      const listAbandonedPartials = vi.fn(() => Promise.resolve(pages.shift() ?? []));
      Object.assign(repository, { listAbandonedPartials, releaseAbandonedPartial: vi.fn() });
      Object.assign(staging, { cleanupPartial: vi.fn() });
      await sut.run(operation(), 'token');
      expect(listAbandonedPartials.mock.calls).toEqual([
        [connection.id, undefined],
        [connection.id, 'a'],
        [connection.id, 'b'],
      ]);
      expect(operations.heartbeat).toHaveBeenCalledTimes(2);
      expect(operations.heartbeat).toHaveBeenCalledWith('run', 'token', expect.any(Number));
    });

    it('avoids transfer only after verified reuse and preserves intentionally trashed mappings', async () => {
      recovery.verifyMapped.mockResolvedValue({ outcome: 'reused', assetId: 'same-asset' });
      await sut.run(operation(), 'token');
      expect(staging.download).not.toHaveBeenCalled();
      expect(recovery.reconcile).not.toHaveBeenCalled();
      expect(staging.cleanup).toHaveBeenCalledTimes(1);
      expect(repository.finalize).toHaveBeenCalledWith(resource, expect.any(Function));
      staging.cleanup.mockClear();
      repository.claim.mockResolvedValueOnce(resource);
      recovery.verifyMapped.mockResolvedValue({ outcome: 'preserve-trashed', reason: 'destination_not_active' });
      await sut.run(operation(), 'token');
      expect(repository.finish).toHaveBeenLastCalledWith(
        resource,
        'preserve-trashed',
        'destination_not_active',
        expect.any(Function),
      );
      expect(staging.cleanup).toHaveBeenCalledOnce();
    });

    it('retains committed state and good staging when follow-up dispatch fails', async () => {
      jobs.queue.mockRejectedValueOnce(new Error('queue unavailable'));
      await sut.run(operation(), 'token');
      expect(staging.cleanup).not.toHaveBeenCalled();
      expect(repository.clearOutbox).not.toHaveBeenCalled();
      expect(repository.finish).toHaveBeenCalledWith(
        resource,
        'committed',
        'icloud_transfer_failed',
        expect.any(Function),
      );
    });

    it.each(['55P03', '40P01'])(
      'does not count a lost database lock (%s) as a failed try of the photo',
      async (code) => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        try {
          repository.resource.mockResolvedValue({ ...resource, status: 'staging' });
          recovery.reconcile.mockRejectedValueOnce(Object.assign(new Error('lock timeout'), { code }));
          const started = Date.now();
          const run = sut.run(operation(), 'token');
          await vi.runAllTimersAsync();
          await run;
          expect(repository.waitForClaim).toHaveBeenCalledWith(resource, expect.any(Date), 'icloud_transfer_failed');
          expect((repository.waitForClaim.mock.calls[0][1] as Date).getTime()).toBeGreaterThan(started);
          expect(repository.finish).not.toHaveBeenCalled();
          expect(staging.cleanup).not.toHaveBeenCalled();
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it.each([
      ['hands the photo back once the lock is free', 1, 2],
      ['goes on with the run when the photo stays locked', 10, 4],
    ])('%s', async (_, lost, calls) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        const contention = Object.assign(new Error('lock timeout'), { code: '55P03' });
        repository.resource.mockResolvedValue({ ...resource, status: 'staging' });
        recovery.verifyMapped.mockRejectedValueOnce(contention);
        for (let i = 0; i < lost; i++) repository.waitForClaim.mockRejectedValueOnce(contention);
        const run = sut.run(operation(), 'token');
        // the wait between tries is real time (node:timers/promises), so let them end before running the clock out
        await vi.waitFor(() => expect(repository.waitForClaim).toHaveBeenCalledTimes(calls), { timeout: 10_000 });
        await vi.runAllTimersAsync();
        await run;
        expect(repository.waitForClaim).toHaveBeenCalledTimes(calls);
        expect(repository.finish).not.toHaveBeenCalled();
        expect(operations.fail).not.toHaveBeenCalled();
      } finally {
        repository.waitForClaim.mockReset();
        vi.useRealTimers();
      }
    });

    it('preserves a committed edited receipt and retries its local wake before finalization', async () => {
      const committed = {
        ...resource,
        status: 'committed',
        role: 'edited-image',
        auditRequestId: null,
        pendingJobs: [],
      };
      repository.resource.mockResolvedValue(committed);
      recovery.reconcile.mockRejectedValueOnce(new LocalEffectsPendingError());
      await sut.run(operation(), 'token');
      expect(repository.finish).toHaveBeenLastCalledWith(
        resource,
        'committed',
        'local_effects_pending',
        expect.any(Function),
      );
      expect(staging.cleanup).not.toHaveBeenCalled();
      repository.claim.mockResolvedValueOnce(committed);
      relations.enqueue.mockRejectedValueOnce(new Error('wake still unavailable'));
      await sut.run(operation(), 'token');
      expect(repository.finish).toHaveBeenLastCalledWith(
        committed,
        'committed',
        'local_effects_pending',
        expect.any(Function),
      );
      expect(staging.cleanup).not.toHaveBeenCalled();
      repository.claim.mockResolvedValueOnce(committed);
      relations.enqueue.mockResolvedValueOnce(1);
      await sut.run(operation(), 'token');
      expect(repository.finalize).toHaveBeenLastCalledWith(committed, expect.any(Function));
      expect(recovery.reconcile).toHaveBeenCalledTimes(1);
    });

    it('preserves upload source and notification flags when dispatching the durable outbox', async () => {
      const pendingJobs = [
        { name: JobName.AssetGenerateThumbnails, data: { id: 'same-asset', source: 'upload', notify: true } },
      ];
      repository.resource.mockResolvedValue({ ...resource, status: 'committed', pendingJobs });
      await sut.run(operation(), 'token');
      expect(jobs.queue).toHaveBeenCalledWith(pendingJobs[0]);
    });

    it('queues only metadata from an outbox that also holds thumbnails, so nothing reads the staging path (FL-1983)', async () => {
      // written by 1.3.6: the early thumbnail job queued the video encode before the storage template moved the file
      const pendingJobs = [
        { name: JobName.AssetExtractMetadata, data: { id: 'same-asset', source: 'upload' } },
        { name: JobName.AssetGenerateThumbnails, data: { id: 'same-asset', source: 'upload' } },
      ];
      repository.resource.mockResolvedValue({ ...resource, status: 'committed', pendingJobs });
      await sut.run(operation(), 'token');
      expect(jobs.queue).toHaveBeenCalledWith(pendingJobs[0]);
      expect(jobs.queue).not.toHaveBeenCalledWith(expect.objectContaining({ name: JobName.AssetGenerateThumbnails }));
    });

    it('refreshes changed resources without consuming the invalid cursor reset budget', async () => {
      staging.download.mockRejectedValueOnce(new ICloudTransportError('resource_changed'));
      repository.resource.mockResolvedValueOnce(resource);
      await sut.run(operation(), 'token');
      expect(repository.finish).toHaveBeenCalledWith(resource, 'retry', 'resource_changed', expect.any(Function));
      expect(repository.refreshResource).toHaveBeenCalledWith(resource);
      expect(repository.invalidateCursor).not.toHaveBeenCalled();
      expect(repository.block).not.toHaveBeenCalled();
    });

    it('waits out a reset change token without spending an attempt or failing the run', async () => {
      repository.withSession.mockRejectedValueOnce(new ICloudTransportError('invalid_change_token'));
      await sut.run(operation(), 'token');
      expect(repository.invalidateCursor).toHaveBeenCalledWith('connection', 'owner');
      expect(repository.refreshResource).not.toHaveBeenCalled();
      expect(operations.requeue).toHaveBeenCalledWith('run', 'token', {
        delayMs: ICLOUD_IDLE_WAIT_MS,
        returnAttempt: true,
      });
      expect(operations.fail).not.toHaveBeenCalled();
    });

    it('waits for the provider back-off after a rate limit', async () => {
      repository.withSession.mockRejectedValueOnce(new ICloudTransportError('rate_limited'));
      const later = new Date(Date.now() + 60_000);
      repository.get
        .mockResolvedValueOnce(connection)
        .mockResolvedValueOnce(connection)
        .mockResolvedValueOnce({ ...connection, nextRunAt: later });
      await sut.run(operation(), 'token');
      expect(repository.defer).toHaveBeenCalledWith('connection', 'owner', 'rate_limited');
      const options = operations.requeue.mock.calls[0][2];
      expect(options.returnAttempt).toBe(true);
      expect(options.delayMs).toBeGreaterThan(0);
      expect(options.delayMs).toBeLessThanOrEqual(60_000);
    });

    it('hands the run back while only backed-off items remain', async () => {
      repository.claim.mockReset();
      repository.claim.mockResolvedValue(undefined);
      repository.hasPending.mockResolvedValue(true);
      await sut.run(operation(), 'token');
      expect(operations.requeue).toHaveBeenCalledWith('run', 'token', {
        delayMs: ICLOUD_IDLE_WAIT_MS,
        returnAttempt: true,
      });
      expect(operations.complete).not.toHaveBeenCalled();
      expect(repository.completeRun).not.toHaveBeenCalled();
    });

    it('imports nothing while an administrator has paused new uploads, without warning the owner (FL-538)', async () => {
      repository.ownerUploadsPaused.mockResolvedValueOnce(true);
      await sut.run(operation(), 'token');
      expect(repository.ownerUploadsPaused).toHaveBeenCalledWith('owner');
      expect(operations.fail).toHaveBeenCalledWith('run', 'token', {
        error: 'icloud_uploads_paused',
        errorCode: 'icloud_uploads_paused',
      });
      expect(repository.notify).not.toHaveBeenCalled();
      expect(adoption.adopt).not.toHaveBeenCalled();
      expect(staging.download).not.toHaveBeenCalled();
    });

    it('fails with the account reason and leaves the notification to the connection on manual runs', async () => {
      repository.get.mockResolvedValue({ ...connection, state: 'reauthentication-required' });
      await sut.run(operation({ snapshot: { connectionId: 'connection', trigger: 'manual' } }), 'token');
      expect(operations.fail).toHaveBeenCalledWith('run', 'token', {
        error: 'reauthentication_required',
        errorCode: 'reauthentication_required',
      });
      expect(repository.notify).not.toHaveBeenCalled();
      expect(staging.download).not.toHaveBeenCalled();
    });

    it('tries the step again after a database lock timeout, without stopping the connection or its downloads', async () => {
      vi.useFakeTimers();
      try {
        const calls = repository.withSession.mock.calls.length;
        repository.withSession.mockRejectedValueOnce(Object.assign(new Error('lock timeout'), { code: '55P03' }));
        const run = sut.run(operation(), 'token');
        // the wait before the retry is a real one: `timers/promises` is not faked
        await vi.waitUntil(() => repository.withSession.mock.calls.length > calls + 1, { timeout: 10_000 });
        // a lost lock wait is also a sign of a busy server: new downloads pause before the run goes on
        await vi.advanceTimersByTimeAsync(2 * ICLOUD_STRAIN_PAUSE_MS);
        await run;
        expect(repository.block).not.toHaveBeenCalled();
        expect(repository.defer).not.toHaveBeenCalled();
        expect(operations.fail).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('while finding the next listing page'));
      } finally {
        vi.useRealTimers();
      }
    });

    it('says what a run is doing once it has made no progress for five minutes', async () => {
      vi.useFakeTimers();
      try {
        let release!: () => void;
        repository.claim.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve(undefined))));
        const run = sut.run(operation(), 'token');
        await vi.advanceTimersByTimeAsync(4 * 60_000);
        expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('no progress'));
        await vi.advanceTimersByTimeAsync(60_000);
        expect(logger.warn).toHaveBeenCalledWith(
          'iCloud sync run run: no progress for 5 min while claiming a download (0 downloads in flight)',
        );
        release();
        await run;
      } finally {
        vi.useRealTimers();
      }
    });

    it('reports an operational failure once its automatic retry is spent, with the code only', async () => {
      repository.withSession.mockRejectedValueOnce(new Error('bridge said: secret-token-123'));
      repository.get
        .mockResolvedValueOnce(connection)
        .mockResolvedValueOnce(connection)
        .mockResolvedValue({ ...connection, state: 'error', lastError: 'icloud_operation_failed' });
      await sut.run(operation(), 'token');
      expect(repository.block).toHaveBeenCalledWith('connection', 'owner', 'error', 'icloud_operation_failed');
      expect(operations.fail).toHaveBeenCalledWith('run', 'token', {
        error: 'icloud_operation_failed',
        errorCode: 'icloud_operation_failed',
      });
      expect(repository.notify).toHaveBeenCalledWith(
        'owner',
        NotificationLevel.Error,
        expect.any(String),
        expect.not.stringContaining('secret-token-123'),
      );
    });

    it('gives an operational error one real second attempt on the automatic retry', async () => {
      repository.get
        .mockResolvedValueOnce({ ...connection, state: 'error', lastError: 'icloud_operation_failed' })
        .mockResolvedValue(connection);
      await sut.run(operation({ autoRetries: 1 }), 'token');
      expect(repository.update).toHaveBeenCalledWith('connection', 'owner', { state: 'connected', lastError: null });
      expect(operations.complete).toHaveBeenCalled();
    });

    it('stops at the next boundary when its owner cancels, and closes the run record', async () => {
      operations.setBulkResult.mockResolvedValue({ ...working, status: MediaOperationStatus.Cancelling });
      await sut.run(operation(), 'token');
      expect(operations.acknowledgeCancel).toHaveBeenCalledWith('run', 'token', { released: false });
      expect(repository.endRun).toHaveBeenCalledWith('connection', 'cancelled');
      expect(operations.complete).not.toHaveBeenCalled();
    });

    it('starts the next download when any one finishes, not when the whole batch does (FL-1724)', async () => {
      repository.get.mockResolvedValue({ ...connection, config: { ...connection.config, concurrency: 2 } });
      const item = (id: string) => ({ ...resource, id, sourceAssetId: id });
      repository.claim.mockReset();
      repository.claim
        .mockResolvedValueOnce(item('slow'))
        .mockResolvedValueOnce(item('fast'))
        .mockResolvedValueOnce(item('next'))
        .mockResolvedValue(undefined);
      let releaseSlow!: () => void;
      let slowDone = false;
      const slow = new Promise<void>((resolve) => (releaseSlow = resolve));
      let nextStartedBeforeSlowFinished: boolean | undefined;
      staging.download.mockImplementation(async (_connection: unknown, current: { id: string }) => {
        if (current.id === 'slow') {
          await slow;
          slowDone = true;
        } else if (current.id === 'next') {
          nextStartedBeforeSlowFinished = !slowDone;
          releaseSlow();
        }
        return '/private/complete';
      });

      await sut.run(operation(), 'token');

      expect(nextStartedBeforeSlowFinished).toBe(true);
      expect(staging.download).toHaveBeenCalledTimes(3);
      expect(operations.complete).toHaveBeenCalled();
    });

    it('fills every free slot after a listing page slower than the record interval', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        repository.get.mockResolvedValue({ ...connection, config: { ...connection.config, concurrency: 3 } });
        const item = (id: string) => ({ ...resource, id, sourceAssetId: id });
        repository.claim.mockReset();
        repository.claim
          .mockResolvedValueOnce(item('a'))
          .mockResolvedValueOnce(item('b'))
          .mockResolvedValueOnce(item('c'))
          .mockResolvedValue(undefined);
        const events: string[] = [];
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        staging.download.mockImplementation(async (_connection: unknown, current: { id: string }) => {
          events.push(current.id);
          await held;
          return '/private/complete';
        });
        // the library is still being listed, and Apple takes longer than a record interval to answer each page
        const saved = new Set<string>();
        repository.savePage.mockImplementation(
          (_id: string, scope: string, _key: string, _records: unknown, _cursor: unknown, complete: boolean) => {
            if (complete) {
              saved.add(scope);
            }
            return Promise.resolve();
          },
        );
        repository.checkpoint.mockImplementation((_id: string, scope: string) =>
          Promise.resolve(saved.has(scope) ? { complete: true } : undefined),
        );
        let pages = 0;
        transport.inventory.mockImplementation(() => {
          events.push('page');
          vi.setSystemTime(Date.now() + ICLOUD_RECORD_INTERVAL_MS * 2);
          pages++;
          return Promise.resolve({ session: {}, records: [], nextCursor: `page-${pages}`, complete: pages >= 4 });
        });

        const done = sut.run(operation(), 'token');
        await vi.advanceTimersByTimeAsync(0);
        // the step after the first slow page admitted the whole pool, not one download per page
        expect(events.slice(0, 4)).toEqual(['page', 'a', 'b', 'c']);
        release();
        await vi.runAllTimersAsync();
        await done;
      } finally {
        vi.useRealTimers();
      }
    });

    it('carries on with the next item when a step only waited for a busy slot to free (FL-1870)', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        // One download at a time (the connection's setting here): while the first is in flight the only slot is
        // busy, so a step claims nothing and waits. The slot is free when that wait ends, with more to fetch.
        const item = (id: string) => ({ ...resource, id, sourceAssetId: id });
        let releaseFirst!: () => void;
        const first = new Promise<void>((resolve) => (releaseFirst = resolve));
        let firstDone = false;
        const handed: string[] = [];
        repository.claim.mockReset();
        repository.claim.mockImplementation(() => {
          const next = handed.length === 0 ? 'first' : firstDone && handed.length === 1 ? 'second' : undefined;
          if (next) {
            handed.push(next);
          }
          return Promise.resolve(next ? item(next) : undefined);
        });
        staging.download.mockImplementation(async (_connection: unknown, current: { id: string }) => {
          if (current.id === 'first') {
            await first;
            firstDone = true;
          }
          return '/private/complete';
        });
        repository.hasPending.mockImplementation(() => Promise.resolve(handed.length < 2));

        const done = sut.run(operation(), 'token');
        await vi.advanceTimersByTimeAsync(ICLOUD_RECORD_INTERVAL_MS * 3);
        // steps have come and gone with the slot busy; one is waiting on the download now
        expect(handed).toEqual(['first']);
        releaseFirst();
        await vi.runAllTimersAsync();
        await done;

        // not parked as idle with an item still waiting
        expect(handed).toEqual(['first', 'second']);
        expect(operations.complete).toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('waits for downloads still in flight before handing a failed step back (FL-1724)', async () => {
      repository.get.mockResolvedValue({ ...connection, config: { ...connection.config, concurrency: 2 } });
      const item = (id: string) => ({ ...resource, id, sourceAssetId: id });
      repository.claim.mockReset();
      repository.claim
        .mockResolvedValueOnce(item('slow'))
        .mockResolvedValueOnce(item('throttled'))
        .mockResolvedValue(undefined);
      let slowDone = false;
      staging.download.mockImplementation(async (_connection: unknown, current: { id: string }) => {
        if (current.id === 'throttled') {
          throw new ICloudTransportError('rate_limited');
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
        slowDone = true;
        return '/private/complete';
      });
      let slowDoneAtRequeue: boolean | undefined;
      operations.requeue.mockImplementation(() => {
        slowDoneAtRequeue = slowDone;
        return Promise.resolve(true);
      });

      await sut.run(operation(), 'token');

      expect(repository.defer).toHaveBeenCalledWith('connection', 'owner', 'rate_limited');
      expect(slowDoneAtRequeue).toBe(true);
    });

    it('forwards Retry-After duration to defer and uses it to pace adaptive concurrency step-down', async () => {
      repository.claim.mockResolvedValueOnce(resource).mockResolvedValue(undefined);
      staging.download.mockRejectedValueOnce(new ICloudTransportError('rate_limited', 45));

      await sut.run(operation(), 'token');

      expect(repository.defer).toHaveBeenCalledWith('connection', 'owner', 'rate_limited', 45);
    });

    it('skips edited-motion downloads cleanly when the bridge lacks editedLivePhotoPairing capability', async () => {
      transport.capabilities.mockResolvedValueOnce({ editedLivePhotoPairing: false });
      const editedMotion = {
        ...resource,
        id: 'edited-motion-id',
        role: 'edited-motion',
        resourceKey: 'resVidComplRes',
      };
      repository.claim.mockReset().mockResolvedValueOnce(editedMotion).mockResolvedValue(undefined);

      await sut.run(operation(), 'token');

      expect(staging.download).not.toHaveBeenCalled();
      expect(repository.finish).toHaveBeenCalledWith(
        editedMotion,
        'unsupported',
        'edited_live_photo_unsupported',
        expect.any(Function),
      );
      expect(operations.complete).toHaveBeenCalled();
    });

    it('pauses scheduled runs during quiet hours in pause mode while throttling bandwidth in throttle mode', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-06-01T14:00:00Z'));
      try {
        repository.get.mockResolvedValue({
          ...connection,
          config: {
            ...connection.config,
            quietHours: {
              enabled: true,
              startHour: 8,
              endHour: 22,
              timezone: 'UTC',
              mode: 'pause',
            },
          },
        });
        await sut.run(operation({ snapshot: { connectionId: 'connection', trigger: 'schedule' } }), 'token');
        expect(staging.download).not.toHaveBeenCalled();
        expect(operations.requeue).toHaveBeenCalled();

        vi.clearAllMocks();
        repository.get.mockResolvedValue({
          ...connection,
          config: {
            ...connection.config,
            maxBandwidthMbps: null,
            quietHours: {
              enabled: true,
              startHour: 8,
              endHour: 22,
              timezone: 'UTC',
              mode: 'throttle',
              throttleMbps: 16,
            },
          },
        });
        repository.claim.mockReset().mockResolvedValueOnce(resource).mockResolvedValue(undefined);
        await sut.run(operation({ snapshot: { connectionId: 'connection', trigger: 'schedule' } }), 'token');
        expect(staging.download).toHaveBeenCalledWith(expect.anything(), resource, undefined, expect.any(Function));
        const rateFn = staging.download.mock.calls[0][3] as () => number | undefined;
        expect(rateFn()).toBe(2_000_000);
        // After quiet hours end (23:00 UTC), active downloads transition to unlimited.
        vi.setSystemTime(new Date('2026-06-01T23:00:00Z'));
        expect(rateFn()).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it('passes per-connection maxBandwidthMbps to staging download and surfaces activeTransfers on active runs', async () => {
      repository.get.mockResolvedValue({ ...connection, config: { ...connection.config, maxBandwidthMbps: 80 } });
      repository.claim.mockResolvedValueOnce(resource).mockResolvedValue(undefined);
      const activeTransfers = [
        {
          fileName: 'CLIP_50GB.MOV',
          bytesReceived: 5_000_000,
          expectedSize: 50_000_000_000,
          bytesPerSec: 10_000_000,
          etaSeconds: 5000,
        },
      ];
      (staging as Record<string, unknown>).activeTransfersFor = vi.fn().mockReturnValue(activeTransfers);
      try {
        await sut.run(operation(), 'token');
        expect(staging.download).toHaveBeenCalledWith(
          expect.objectContaining({ config: expect.objectContaining({ maxBandwidthMbps: 80 }) }),
          resource,
          undefined,
          10_000_000,
        );
        // Verify record() persists activeTransfers into media_operation.result during 'syncing' phase.
        expect(operations.setBulkResult).toHaveBeenCalledWith(
          'run',
          'token',
          expect.objectContaining({
            result: expect.objectContaining({
              phase: 'syncing',
              activeTransfers,
            }),
          }),
        );
        repository.list.mockResolvedValueOnce([connection]);
        repository.latestOperation.mockResolvedValueOnce(operation());
        const listed = await sut.list({ user: { id: 'owner' }, session: {} } as never);
        expect(listed.connections[0].run?.activeTransfers).toEqual(activeTransfers);
        expect(listed.connections[0].run?.totalBytesPerSec).toBe(10_000_000);
        expect(listed.connections[0].run?.etaSeconds).toBe(5000);
      } finally {
        delete (staging as Record<string, unknown>).activeTransfersFor;
      }
    });

    it('preserves activeTransfers sampled before a slow counts() query when downloads finish mid-count', async () => {
      const liveTransfer = {
        fileName: 'IMG_1001.HEIC',
        bytesReceived: 1_500_000,
        expectedSize: 3_000_000,
        bytesPerSec: 1_500_000,
        etaSeconds: 1,
      };
      let countsStarted = false;
      (staging as Record<string, unknown>).activeTransfersFor = vi.fn(() => (countsStarted ? [] : [liveTransfer]));
      repository.claim.mockResolvedValueOnce(resource).mockResolvedValue(undefined);
      repository.counts.mockImplementation(() => {
        countsStarted = true;
        return Promise.resolve({ resources: 2, pending: 1, finalized: 1 });
      });
      try {
        await sut.run(operation(), 'token');
        expect(operations.setBulkResult).toHaveBeenCalledWith(
          'run',
          'token',
          expect.objectContaining({
            result: expect.objectContaining({
              phase: 'syncing',
              activeTransfers: [liveTransfer],
            }),
          }),
        );
      } finally {
        delete (staging as Record<string, unknown>).activeTransfersFor;
      }
    });

    it('emits localized session-expiring warning on scheduled runs when Apple session is 50+ days old', async () => {
      const oldDate = new Date(Date.now() - 55 * 86_400_000);
      repository.get.mockResolvedValue({ ...connection, createdAt: oldDate, authRetryAt: null });
      repository.claim.mockReset().mockResolvedValue(undefined);

      await sut.run(operation({ snapshot: { connectionId: 'connection', trigger: 'schedule' } }), 'token');

      expect(repository.notify).toHaveBeenCalledWith(
        'owner',
        NotificationLevel.Warning,
        'iCloud Photos session expiring soon',
        expect.stringContaining('55 days old'),
        expect.objectContaining({
          template: { version: 1, key: 'icloud-session-expiring', args: { label: 'Photos', days: 55 } },
          dedupeHours: 24 * 7,
          dedupeKey: 'icloud-session-expiring:connection',
        }),
      );
    });

    it('emits localized reauth-required warning when a scheduled run stops on reauthentication_required', async () => {
      repository.get.mockResolvedValue({ ...connection, state: 'reauthentication-required' });

      await sut.run(operation({ snapshot: { connectionId: 'connection', trigger: 'schedule' } }), 'token');

      expect(repository.notify).toHaveBeenCalledWith(
        'owner',
        NotificationLevel.Warning,
        'iCloud Photos sign-in required',
        expect.stringContaining('Photos'),
        expect.objectContaining({
          template: { version: 1, key: 'icloud-reauth-required', args: { label: 'Photos' } },
          dedupeHours: 24,
        }),
      );
    });

    it('seeds blank People names only when opt-in importPeopleNames is enabled and bridge reports people capability', async () => {
      const library = { area: 'private', zoneID: { zoneName: 'PrimarySync' } };
      repository.inventory.mockResolvedValue({ libraries: [{ id: 'personal', fields: library }], albums: [] });
      repository.claim.mockReset().mockResolvedValue(undefined);
      transport.capabilities.mockResolvedValue({ people: true });
      transport.inventory.mockResolvedValue({
        version: 1,
        session: { version: 1 },
        records: [
          { recordName: 'p1', recordType: 'CPLPerson', fields: { fullName: { type: 'STRING', value: 'Ada' } } },
          {
            recordName: 'fc1',
            recordType: 'CPLFaceCrop',
            fields: {
              personIdentifier: { type: 'STRING', value: 'p1' },
              assetIdentifier: { type: 'STRING', value: 'asset-1' },
              positionX: { type: 'DOUBLE', value: 0.5 },
              positionY: { type: 'DOUBLE', value: 0.7 },
              size: { type: 'DOUBLE', value: 0.2 },
            },
          },
        ],
        complete: true,
        capabilities: { people: true },
      });

      // Default (false/omitted): never queries people or seeds names.
      repository.get.mockResolvedValue({ ...connection, config: { ...connection.config, importPeopleNames: false } });
      await sut.run(operation(), 'token');
      expect(people.seedBlankPersonNames).not.toHaveBeenCalled();

      // Opt-in enabled: queries kind='people' and calls seedBlankPersonNames scoped to the library.
      const optedInConnection = { ...connection, config: { ...connection.config, importPeopleNames: true } };
      repository.get.mockResolvedValue(optedInConnection);
      repository.useSession.mockImplementationOnce(async (_id, _owner, callback) => {
        const result = await callback(optedInConnection);
        return result.value;
      });
      await sut.run(operation(), 'token');
      expect(transport.inventory).toHaveBeenCalledWith(expect.objectContaining({ kind: 'people', library }));
      expect(people.seedBlankPersonNames).toHaveBeenCalledWith(
        'connection',
        'owner',
        'personal',
        [expect.objectContaining({ personId: 'p1', fullName: 'Ada' })],
        [expect.objectContaining({ faceCropId: 'fc1', personId: 'p1', sourceAssetId: 'asset-1' })],
      );
      expect(persons.onPeopleNamed).toHaveBeenCalledWith('owner', ['group-1']);

      // Incomplete People inventory (complete: false): never seeds partial results.
      people.seedBlankPersonNames.mockClear();
      transport.inventory.mockResolvedValueOnce({
        version: 1,
        session: { version: 1 },
        records: [
          { recordName: 'p1', recordType: 'CPLPerson', fields: { fullName: { type: 'STRING', value: 'Ada' } } },
        ],
        complete: false,
        capabilities: { people: true },
      });
      repository.useSession.mockImplementationOnce(async (_id, _owner, callback) => {
        const result = await callback(optedInConnection);
        return result.value;
      });
      await sut.run(operation(), 'token');
      expect(people.seedBlankPersonNames).not.toHaveBeenCalled();
    });

    it('updates local trigger once promoted to manual during quiet hours so subsequent steps do not re-check or drain', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-06-01T12:00:00Z'));
      try {
        repository.get.mockResolvedValue({
          ...connection,
          config: {
            ...connection.config,
            quietHours: {
              enabled: true,
              startHour: 8,
              endHour: 22,
              timezone: 'UTC',
              mode: 'pause',
              throttleMbps: null,
            },
          },
        });
        repository.latestOperation.mockResolvedValue(
          operation({ snapshot: { connectionId: 'connection', trigger: 'manual' } }),
        );
        const item1 = { ...resource, id: 'r1', sourceAssetId: 'a1' };
        const item2 = { ...resource, id: 'r2', sourceAssetId: 'a2' };
        repository.claim
          .mockReset()
          .mockResolvedValueOnce(item1)
          .mockResolvedValueOnce(item2)
          .mockResolvedValue(undefined);
        await sut.run(operation({ snapshot: { connectionId: 'connection', trigger: 'schedule' } }), 'token');
        expect(operations.complete).toHaveBeenCalled();
        // Once promoted to 'manual' on the first quiet-hours check, subsequent loop iterations must not re-query latestOperation.
        expect(repository.latestOperation).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('caps effective concurrency when maxBandwidthMbps is very low to avoid tripping bridge idle timeouts', async () => {
      repository.get.mockResolvedValue({
        ...connection,
        config: { ...connection.config, concurrency: 50, maxBandwidthMbps: 1 },
      });
      const claimBatch = vi.fn().mockResolvedValue([]);
      (repository as Record<string, unknown>).claimBatch = claimBatch;
      try {
        await sut.run(operation(), 'token');
        expect(claimBatch).toHaveBeenCalledWith('connection', connection.config.stagingBytes, 1);
      } finally {
        delete (repository as Record<string, unknown>).claimBatch;
      }
    });

    it('steps down high concurrency on rate_limited instead of parking the whole run', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        repository.get.mockResolvedValue({ ...connection, config: { ...connection.config, concurrency: 16 } });
        const item = (id: string) => ({ ...resource, id, sourceAssetId: id });
        const claimBatch = vi
          .fn()
          .mockResolvedValueOnce([item('t1'), item('t2'), item('ok1')])
          .mockResolvedValueOnce([item('ok2')])
          .mockResolvedValue([]);
        (repository as Record<string, unknown>).claimBatch = claimBatch;
        staging.download.mockImplementation((_connection: unknown, current: { id: string }) =>
          current.id.startsWith('t')
            ? Promise.reject(new ICloudTransportError('rate_limited'))
            : Promise.resolve('/private/complete'),
        );

        const done = sut.run(operation(), 'token');
        await vi.runAllTimersAsync();
        await done;

        expect(repository.defer).not.toHaveBeenCalled();
        expect(operations.complete).toHaveBeenCalled();
        // First batch asks for full concurrency (16); after the throttle burst it steps down to 8.
        expect(claimBatch.mock.calls[0][2]).toBe(16);
        expect(claimBatch.mock.calls[1][2]).toBe(8);
      } finally {
        delete (repository as Record<string, unknown>).claimBatch;
        vi.useRealTimers();
      }
    });

    it('starts slowed down when the server was already behind', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        repository.get.mockResolvedValue({ ...connection, config: { ...connection.config, concurrency: 16 } });
        const asked: { at: number; needed: number }[] = [];
        (repository as Record<string, unknown>).claimBatch = vi.fn((_id: string, _bytes: number, needed: number) => {
          asked.push({ at: Date.now(), needed });
          return Promise.resolve([]);
        });
        noteServerStrain();
        const strained = Date.now();
        vi.advanceTimersByTime(1000);

        const done = sut.run(operation(), 'token');
        await vi.runAllTimersAsync();
        await done;

        expect(asked[0].needed).toBe(8);
        expect(asked[0].at - strained).toBeGreaterThanOrEqual(ICLOUD_STRAIN_PAUSE_MS);
      } finally {
        delete (repository as Record<string, unknown>).claimBatch;
        vi.useRealTimers();
      }
    });

    it.each([
      { name: 'halves the downloads and pauses new ones', concurrency: 16, next: 8 },
      { name: 'goes as low as one at a time', concurrency: 1, next: 1 },
    ])('when checks of downloaded media time out, it $name', async ({ concurrency, next }) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        repository.get.mockResolvedValue({ ...connection, config: { ...connection.config, concurrency } });
        const asked: { at: number; needed: number }[] = [];
        const item = (id: string) => ({ ...resource, id, sourceAssetId: id });
        let strained: number | undefined;
        let fine = false;
        (repository as Record<string, unknown>).claimBatch = vi.fn((_id: string, _bytes: number, needed: number) => {
          asked.push({ at: Date.now(), needed });
          const id = asked.length === 1 ? 'slow' : strained !== undefined && !fine ? 'fine' : undefined;
          fine ||= id === 'fine';
          return Promise.resolve(id ? [item(id)] : []);
        });
        staging.download.mockImplementation(
          () => new Promise((resolve) => setTimeout(() => resolve('/private/complete'), 10)),
        );
        recovery.reconcile.mockImplementationOnce(() => {
          strained = Date.now();
          return Promise.resolve({ outcome: 'retry', reason: 'validation_timeout' });
        });

        const done = sut.run(operation(), 'token');
        await vi.runAllTimersAsync();
        await done;

        expect(operations.complete).toHaveBeenCalled();
        expect(staging.download).toHaveBeenCalledTimes(2);
        expect(asked[0].needed).toBe(concurrency);
        const after = asked.find(({ at }) => at >= strained!)!;
        expect(after.needed).toBe(next);
        expect(after.at - strained!).toBeGreaterThanOrEqual(ICLOUD_STRAIN_PAUSE_MS);
      } finally {
        delete (repository as Record<string, unknown>).claimBatch;
        vi.useRealTimers();
      }
    });

    it('seeds changes:<library> from the first assets page changeCursor to avoid a full-zone replay', async () => {
      const library = { area: 'private', zoneID: { zoneName: 'PrimarySync' } };
      repository.inventory.mockResolvedValue({ libraries: [{ id: 'lib', fields: library }], albums: [] });
      repository.checkpoint.mockImplementation((_id: string, scope: string) =>
        Promise.resolve(scope === 'assets:lib' || scope === 'changes:lib' ? undefined : { complete: true }),
      );
      transport.inventory.mockResolvedValueOnce({
        session: {},
        records: [{ recordName: 'a1', recordType: 'CPLAsset', fields: {} }],
        nextCursor: 'page-2',
        changeCursor: 'seeded-change-cursor',
        complete: false,
        capabilities: {},
      });
      const enumerate = (sut as unknown as { enumerate(c: typeof connection): Promise<boolean> }).enumerate.bind(sut);
      await expect(enumerate(connection)).resolves.toBe(false);
      expect(repository.savePage).toHaveBeenCalledWith(
        'connection',
        'changes:lib',
        'lib',
        [],
        'seeded-change-cursor',
        false,
        undefined,
      );
    });

    it('carries on past one photo whose download fails, and forgets earlier failures once a download works', async () => {
      const item = (id: string) => ({ ...resource, id, sourceAssetId: id });
      repository.claim.mockReset();
      repository.claim
        .mockResolvedValueOnce(item('broken'))
        .mockResolvedValueOnce(item('fine'))
        .mockResolvedValue(undefined);
      staging.download.mockImplementation((_connection: unknown, current: { id: string }) =>
        current.id === 'broken'
          ? Promise.reject(new ICloudTransportError('icloud_transport_failed'))
          : Promise.resolve('/private/complete'),
      );

      await sut.run(operation(), 'token');

      // the photo waits out its own back-off; the connection is not backed off or stopped for it
      expect(repository.finish).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'broken' }),
        expect.anything(),
        'icloud_transport_failed',
        expect.anything(),
      );
      expect(repository.defer).not.toHaveBeenCalled();
      expect(repository.block).not.toHaveBeenCalled();
      expect(staging.download).toHaveBeenCalledTimes(2);
      expect(repository.transportRecovered).toHaveBeenCalledWith('connection');
    });

    it('backs the connection off once eight downloads in a row have failed', async () => {
      const item = (id: string) => ({ ...resource, id, sourceAssetId: id });
      repository.claim.mockReset();
      for (let index = 0; index < 8; index++) {
        repository.claim.mockResolvedValueOnce(item(`broken-${index}`));
      }
      repository.claim.mockResolvedValue(undefined);
      staging.download.mockRejectedValue(new ICloudTransportError('icloud_transport_failed'));

      await sut.run(operation(), 'token');

      expect(staging.download).toHaveBeenCalledTimes(8);
      expect(repository.defer).toHaveBeenCalledTimes(1);
      expect(repository.defer).toHaveBeenCalledWith('connection', 'owner', 'icloud_transport_failed');
      expect(repository.transportRecovered).not.toHaveBeenCalled();
    });

    it('does not take Apple to be down while it is still answering about photos', async () => {
      const item = (id: string) => ({ ...resource, id, sourceAssetId: id });
      repository.claim.mockReset();
      for (let index = 0; index < 15; index++) {
        repository.claim.mockResolvedValueOnce(item(index === 7 ? 'gone' : `unanswered-${index}`));
      }
      repository.claim.mockResolvedValue(undefined);
      staging.download.mockImplementation((_connection: unknown, current: { id: string }) =>
        Promise.reject(
          new ICloudTransportError(current.id === 'gone' ? 'resource_unavailable' : 'icloud_transport_failed'),
        ),
      );

      await sut.run(operation(), 'token');

      // seven unanswered, one answer (that photo is gone from iCloud), seven unanswered: never eight in a row
      expect(staging.download).toHaveBeenCalledTimes(15);
      expect(repository.defer).not.toHaveBeenCalled();
      expect(repository.block).not.toHaveBeenCalled();
    });

    it('stops the connection with the reason when the staging folder is unusable', async () => {
      repository.claim.mockReset();
      repository.claim.mockResolvedValueOnce({ ...resource, id: 'any' }).mockResolvedValue(undefined);
      staging.download.mockRejectedValue(new Error('staging_permissions_invalid'));

      await sut.run(operation(), 'token');

      expect(repository.finish).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'any' }),
        expect.anything(),
        'staging_permissions_invalid',
        expect.anything(),
      );
      expect(repository.block).toHaveBeenCalledWith('connection', 'owner', 'error', 'staging_permissions_invalid');
    });

    it('keeps a photo too large for the free space to itself, and never stores a stray message', async () => {
      const item = (id: string) => ({ ...resource, id, sourceAssetId: id });
      repository.claim.mockReset();
      repository.claim
        .mockResolvedValueOnce(item('huge'))
        .mockResolvedValueOnce(item('cut-off'))
        .mockResolvedValue(undefined);
      staging.download.mockImplementation((_connection: unknown, current: { id: string }) =>
        Promise.reject(new Error(current.id === 'huge' ? 'staging_disk_full' : 'aborted')),
      );

      await sut.run(operation(), 'token');

      const reasons = Object.fromEntries(
        repository.finish.mock.calls.map((call: unknown[]) => [(call[0] as { id: string }).id, call[2]]),
      );
      expect(reasons).toEqual({ huge: 'staging_disk_full', 'cut-off': 'icloud_transfer_failed' });
      expect(repository.block).not.toHaveBeenCalled();
      expect(repository.defer).not.toHaveBeenCalled();
    });

    it('stops at once for a failure every photo would share, such as a broken session', async () => {
      repository.claim.mockReset();
      repository.claim.mockResolvedValueOnce({ ...resource, id: 'any' }).mockResolvedValue(undefined);
      staging.download.mockRejectedValue(new ICloudTransportError('icloud_session_invalid'));

      await sut.run(operation(), 'token');

      expect(repository.block).toHaveBeenCalledWith('connection', 'owner', 'error', 'icloud_session_invalid');
    });

    it('finishes the downloads it already claimed when a later claim fails (FL-1724)', async () => {
      repository.get.mockResolvedValue({ ...connection, config: { ...connection.config, concurrency: 2 } });
      repository.claim.mockReset();
      repository.claim
        .mockResolvedValueOnce({ ...resource, id: 'first', sourceAssetId: 'first' })
        .mockRejectedValueOnce(new ICloudTransportError('rate_limited'))
        .mockResolvedValue(undefined);
      let firstDone = false;
      staging.download.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        firstDone = true;
        return '/private/complete';
      });
      let firstDoneAtRequeue: boolean | undefined;
      operations.requeue.mockImplementation(() => {
        firstDoneAtRequeue = firstDone;
        return Promise.resolve(true);
      });

      await sut.run(operation(), 'token');

      // the first claim's transfer started before the second claim and ran to the end, so its lease is not left held
      expect(staging.download).toHaveBeenCalledTimes(1);
      expect(firstDoneAtRequeue).toBe(true);
    });

    it('records progress while a long download holds every slot, within the record interval (FL-1724)', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        repository.get.mockResolvedValue({ ...connection, config: { ...connection.config, concurrency: 2 } });
        const item = (id: string) => ({ ...resource, id, sourceAssetId: id });
        repository.claim.mockReset();
        repository.claim
          .mockResolvedValueOnce(item('long'))
          .mockResolvedValueOnce(item('short'))
          .mockResolvedValue(undefined);
        let releaseLong!: () => void;
        const long = new Promise<void>((resolve) => (releaseLong = resolve));
        let longDone = false;
        staging.download.mockImplementation(async (_connection: unknown, current: { id: string }) => {
          if (current.id === 'long') {
            await long;
            longDone = true;
          }
          return '/private/complete';
        });
        let recordsWhileLong = 0;
        operations.setBulkResult.mockImplementation(() => {
          if (!longDone) {
            recordsWhileLong++;
          }
          return Promise.resolve(working);
        });

        const done = sut.run(operation(), 'token');
        await vi.advanceTimersByTimeAsync(ICLOUD_RECORD_INTERVAL_MS * 3);
        // the run still records while the long download is in flight, not only once it finishes
        expect(recordsWhileLong).toBeGreaterThanOrEqual(2);
        releaseLong();
        await vi.runAllTimersAsync();
        await done;
        expect(operations.complete).toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('records before it reconciles while a download runs, and still reconciles within two intervals', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        staging.download.mockImplementation(async () => {
          await held;
          return '/private/complete';
        });
        const events: { name: string; at: number }[] = [];
        operations.setBulkResult.mockImplementation(() => {
          events.push({ name: 'record', at: Date.now() });
          return Promise.resolve(working);
        });
        albums.reconcile.mockImplementation(() => {
          events.push({ name: 'reconcile', at: Date.now() });
          return Promise.resolve(true);
        });

        const done = sut.run(operation(), 'token');
        await vi.advanceTimersByTimeAsync(ICLOUD_RECORD_INTERVAL_MS * 8);
        const whileDownloading = [...events];
        release();
        await vi.runAllTimersAsync();
        await done;

        expect(whileDownloading[0].name).toBe('record');
        const reconciled = whileDownloading.filter(({ name }) => name === 'reconcile').map(({ at }) => at);
        expect(reconciled.length).toBeGreaterThanOrEqual(3);
        for (const [index, at] of reconciled.slice(1).entries()) {
          expect(at - reconciled[index]).toBeLessThanOrEqual(ICLOUD_RECORD_INTERVAL_MS * 2);
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('checks the albums of a large library less often while a download runs, and again before the run ends', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        staging.download.mockImplementation(async () => {
          await held;
          return '/private/complete';
        });
        albums.reconcile.mockImplementation(async () => {
          await new Promise((resolve) => setTimeout(resolve, 2000));
          return true;
        });

        const done = sut.run(operation(), 'token');
        await vi.advanceTimersByTimeAsync(35_000);
        // one check took 2 s, so the next waits 40 s; the steps after it still run
        expect(albums.reconcile).toHaveBeenCalledTimes(1);
        expect(relations.reconcile.mock.calls.length).toBeGreaterThanOrEqual(2);
        await vi.advanceTimersByTimeAsync(25_000);
        expect(albums.reconcile).toHaveBeenCalledTimes(2);

        release();
        await vi.runAllTimersAsync();
        await done;
        expect(albums.reconcile.mock.calls.length).toBeGreaterThanOrEqual(3);
        expect(operations.complete).toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('goes straight on with albums that have more to change while a download runs', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        staging.download.mockImplementation(async () => {
          await held;
          return '/private/complete';
        });
        let more = true;
        albums.reconcile.mockImplementation(async () => {
          await new Promise((resolve) => setTimeout(resolve, 2000));
          return !more;
        });

        const done = sut.run(operation(), 'token');
        await vi.advanceTimersByTimeAsync(35_000);
        expect(albums.reconcile.mock.calls.length).toBeGreaterThanOrEqual(3);
        more = false;
        release();
        await vi.runAllTimersAsync();
        await done;
      } finally {
        vi.useRealTimers();
      }
    });

    describe('settling relations and details once the downloads are done (FL-2472)', () => {
      const after = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
      /** A reconcile that settles one photo in 100 ms, and has `photos` of them to settle. */
      const onePhotoACall = (photos: number) => {
        let left = photos;
        return async () => {
          await after(100);
          return left-- <= 0;
        };
      };
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        // nothing to download
        repository.claim.mockReset();
        repository.claim.mockResolvedValue(undefined);
      });
      afterEach(() => vi.useRealTimers());

      it('settles relations for a record interval a step, and not one photo behind a check of every album', async () => {
        albums.reconcile.mockImplementation(async () => {
          await after(2000);
          return true;
        });
        relations.reconcile.mockImplementation(onePhotoACall(300));

        const done = sut.run(operation(), 'token');
        await vi.runAllTimersAsync();
        await done;

        expect(relations.reconcile.mock.calls.length).toBeGreaterThan(300);
        // 30 s of settling: the albums matched at the start, and are looked at once more before the run ends
        expect(albums.reconcile).toHaveBeenCalledTimes(2);
        // the run keeps its place, so each look for the next photo starts behind the last one settled
        const places = new Set(relations.reconcile.mock.calls.map((call) => call[2]));
        expect([...places]).toEqual([expect.any(Object)]);
        expect(operations.complete).toHaveBeenCalled();
      });

      it('settles details the same way, without looking through every relation again at each step', async () => {
        relations.reconcile.mockImplementation(async () => {
          await after(2000);
          return true;
        });
        const settle = onePhotoACall(300);
        let looksWhenSettled: number | undefined;
        metadata.reconcile.mockImplementation(async () => {
          const settled = await settle();
          if (settled) looksWhenSettled ??= relations.reconcile.mock.calls.length;
          return settled;
        });

        const done = sut.run(operation(), 'token');
        await vi.runAllTimersAsync();
        await done;

        expect(metadata.reconcile.mock.calls.length).toBeGreaterThan(300);
        const places = new Set(metadata.reconcile.mock.calls.map((call) => call[2]));
        expect([...places]).toEqual([expect.any(Object)]);
        // the relations matched in 2 s, which holds for the 30 s the details took...
        expect(looksWhenSettled).toBe(1);
        // ...and the run still ends only on a look made after the last photo settled
        expect(relations.reconcile).toHaveBeenCalledTimes(2);
        expect(operations.complete).toHaveBeenCalled();
      });

      it('settles one photo a step while a download runs, so the next download is not kept waiting', async () => {
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        repository.claim.mockResolvedValueOnce(resource);
        staging.download.mockImplementation(async () => {
          await held;
          return '/private/complete';
        });
        let more = true;
        relations.reconcile.mockImplementation(async () => {
          await after(100);
          return !more;
        });

        const done = sut.run(operation(), 'token');
        await vi.advanceTimersByTimeAsync(ICLOUD_RECORD_INTERVAL_MS * 8);
        // a step every interval or two, one photo each
        expect(relations.reconcile.mock.calls.length).toBeGreaterThanOrEqual(3);
        expect(relations.reconcile.mock.calls.length).toBeLessThanOrEqual(10);

        more = false;
        release();
        await vi.runAllTimersAsync();
        await done;
        expect(operations.complete).toHaveBeenCalled();
      });
    });

    it('lists again when a sign-in during the run cleared the listing (FL-1724)', async () => {
      // listed when the step starts, then a sign-in (or a settings change) clears the checkpoint mid-run
      let reads = 0;
      repository.checkpoint.mockImplementation((_id: string, scope: string) =>
        Promise.resolve(scope === 'inventory-complete' && reads++ > 0 ? undefined : { complete: true }),
      );
      repository.claim.mockReset();
      repository.claim.mockResolvedValueOnce(resource).mockResolvedValue(undefined);
      await sut.run(operation(), 'token');
      expect(staging.download).toHaveBeenCalled();
      expect(repository.withSession).toHaveBeenCalled();
      expect(repository.withSession.mock.invocationCallOrder[0]).toBeGreaterThan(
        staging.download.mock.invocationCallOrder[0],
      );
    });

    it('queues a new run when a sign-in cleared the listing as this run finished (FL-1724)', async () => {
      // listed when the last step reads it; gone by the time the run has completed
      let reads = 0;
      repository.checkpoint.mockImplementation((_id: string, scope: string) =>
        Promise.resolve(scope === 'inventory-complete' && reads++ > 0 ? undefined : { complete: true }),
      );
      repository.claim.mockReset();
      repository.claim.mockResolvedValue(undefined);
      await sut.run(operation(), 'token');
      expect(operations.complete).toHaveBeenCalled();
      expect(repository.queueOperation).toHaveBeenCalledWith('connection', 'owner', {
        trigger: 'authenticated',
        retryOfId: null,
      });
    });

    it('stops admitting once the next record is due, however slow claims are (FL-1724)', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        repository.get.mockResolvedValue({ ...connection, config: { ...connection.config, concurrency: 100 } });
        let claims = 0;
        repository.claim.mockReset();
        // each claim takes two seconds; transfers finish at once
        repository.claim.mockImplementation(() => {
          vi.advanceTimersByTime(2000);
          claims++;
          return Promise.resolve(
            claims <= 20 ? { ...resource, id: `r${claims}`, sourceAssetId: `r${claims}` } : undefined,
          );
        });
        const claimsAtRecord: number[] = [];
        operations.setBulkResult.mockImplementation(() => {
          claimsAtRecord.push(claims);
          return Promise.resolve(working);
        });
        const done = sut.run(operation(), 'token');
        await vi.runAllTimersAsync();
        await done;
        // claims made before each record, counted from the run's start
        const marks = [0, ...claimsAtRecord];
        const between = marks.slice(1).map((count, index) => count - marks[index]);
        expect(claims).toBeGreaterThan(20);
        expect(Math.max(...between)).toBeLessThanOrEqual(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not list the library again behind a download that holds the session (FL-1724)', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        repository.get.mockResolvedValue({ ...connection, config: { ...connection.config, concurrency: 2 } });
        const item = (id: string) => ({ ...resource, id, sourceAssetId: id });
        repository.claim.mockReset();
        repository.claim
          .mockResolvedValueOnce(item('held'))
          .mockResolvedValueOnce(item('quick'))
          .mockResolvedValue(undefined);
        // a download keeps the connection's session (its row lock) until the answer starts; listing needs it too
        let releaseHeld!: () => void;
        const held = new Promise<void>((resolve) => (releaseHeld = resolve));
        let sessionTaken: Promise<void> | undefined;
        const inner = repository.withSession.getMockImplementation()!;
        repository.withSession.mockImplementation(async (...args) => {
          await sessionTaken;
          return inner(...args);
        });
        staging.download.mockImplementation((_connection: unknown, current: { id: string }) => {
          if (current.id === 'held') {
            sessionTaken = held;
            return held.then(() => '/private/complete');
          }
          return Promise.resolve('/private/complete');
        });
        let recordsWhileHeld = 0;
        let heldDone = false;
        void held.then(() => (heldDone = true));
        operations.setBulkResult.mockImplementation(() => {
          if (!heldDone) {
            recordsWhileHeld++;
          }
          return Promise.resolve(working);
        });

        const done = sut.run(operation(), 'token');
        await vi.advanceTimersByTimeAsync(ICLOUD_RECORD_INTERVAL_MS * 3);
        // the run keeps recording while the held download keeps the session
        expect(recordsWhileHeld).toBeGreaterThanOrEqual(2);
        releaseHeld();
        await vi.runAllTimersAsync();
        await done;
        expect(operations.complete).toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('allows up to 100 downloads at a time and defaults to 10 (FL-1724)', () => {
      expect(ICloudConfigSchema.parse({}).concurrency).toBe(10);
      expect(ICloudConfigSchema.safeParse({ concurrency: 100 }).success).toBe(true);
      expect(ICloudConfigSchema.safeParse({ concurrency: 101 }).success).toBe(false);
    });

    it('hands the claim back at the next boundary when its owner pauses', async () => {
      operations.setBulkResult.mockResolvedValue({ ...working, pauseRequestedAt: new Date() });
      operations.settlePause.mockResolvedValue(true);
      await sut.run(operation(), 'token');
      expect(operations.settlePause).toHaveBeenCalledWith('run', 'token');
      expect(repository.claim).toHaveBeenCalledTimes(1);
      expect(operations.complete).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      'stops after a failed pause when active claim renewal is refused (cancelled: %s)',
      async (cancelled) => {
        operations.setBulkResult.mockResolvedValue({ ...working, pauseRequestedAt: new Date() });
        operations.settlePause.mockResolvedValue(false);
        operations.heartbeat.mockResolvedValue(false);
        operations.acknowledgeCancel.mockResolvedValue(cancelled);

        await sut.run(operation(), 'token');

        expect(repository.claim).toHaveBeenCalledTimes(1);
        expect(operations.acknowledgeCancel).toHaveBeenCalledWith('run', 'token', { released: false });
        if (cancelled) {
          expect(repository.endRun).toHaveBeenCalledWith('connection', 'cancelled');
        } else {
          expect(repository.endRun).not.toHaveBeenCalled();
        }
        expect(operations.complete).not.toHaveBeenCalled();
      },
    );

    it('continues after a withdrawn pause only while its claim is active', async () => {
      operations.setBulkResult
        .mockResolvedValueOnce({ ...working, pauseRequestedAt: new Date() })
        .mockResolvedValue(working);
      operations.settlePause.mockResolvedValue(false);

      await sut.run(operation(), 'token');

      expect(operations.heartbeat).toHaveBeenCalledWith('run', 'token', expect.any(Number), {
        requireActiveClaim: true,
      });
      expect(operations.complete).toHaveBeenCalled();
    });

    it('waits, without spending an attempt, while its owner is signing in again', async () => {
      repository.get.mockResolvedValue({ ...connection, state: 'authenticating' });
      await sut.run(operation(), 'token');
      expect(operations.requeue).toHaveBeenCalledWith('run', 'token', {
        delayMs: ICLOUD_SIGN_IN_WAIT_MS,
        returnAttempt: true,
      });
      expect(operations.fail).not.toHaveBeenCalled();
    });

    it('asks for a new sign-in when a sign-in step was cut off by a server stop', async () => {
      repository.get
        .mockResolvedValueOnce({ ...connection, state: 'authenticating' })
        .mockResolvedValue({ ...connection, state: 'reauthentication-required' });
      repository.expireStaleSignIn.mockResolvedValueOnce(true);
      await sut.run(operation(), 'token');
      expect(repository.expireStaleSignIn).toHaveBeenCalledWith(
        'connection',
        expect.any(String),
        ICLOUD_SIGN_IN_STALE_MS,
      );
      expect(operations.requeue).not.toHaveBeenCalledWith(
        'run',
        'token',
        expect.objectContaining({ delayMs: ICLOUD_SIGN_IN_WAIT_MS }),
      );
    });

    it('reports a run that cannot move for a day instead of waiting forever', async () => {
      repository.claim.mockReset();
      repository.claim.mockResolvedValue(undefined);
      repository.hasPending.mockResolvedValue(true);
      await sut.run(operation({ result: { phase: 'waiting', idleWaits: ICLOUD_MAX_IDLE_WAITS } }), 'token');
      expect(operations.requeue).not.toHaveBeenCalled();
      expect(operations.fail).toHaveBeenCalledWith('run', 'token', {
        error: 'icloud_sync_stalled',
        errorCode: 'icloud_sync_stalled',
      });
      expect(repository.endRun).toHaveBeenCalledWith('connection', 'failed');
    });

    it('fails a run whose connection is gone without touching the provider', async () => {
      repository.get.mockResolvedValue(undefined);
      await sut.run(operation(), 'token');
      expect(operations.fail).toHaveBeenCalledWith('run', 'token', {
        error: 'icloud_connection_unavailable',
        errorCode: 'icloud_connection_unavailable',
      });
      expect(repository.withSession).not.toHaveBeenCalled();
    });
  });

  describe('controls', () => {
    const auth = { user: { id: 'owner' }, session: {} } as never;

    it('queues a run through the locked path and wakes a worker', async () => {
      repository.queueOperation.mockResolvedValue({ outcome: 'created', operation: operation() });
      await sut.control(auth, 'connection', { action: 'run' });
      expect(repository.queueOperation).toHaveBeenCalledWith('connection', 'owner', {
        trigger: 'manual',
        retryOfId: null,
      });
      expect(jobs.queue).toHaveBeenCalledWith({ name: JobName.ICloudSync, data: { id: 'connection' } });
    });

    it('refuses a retry or rescan beside an unfinished run and asks for the account when signed out', async () => {
      repository.queueOperation.mockResolvedValue({ outcome: 'busy', operation: operation() });
      await expect(sut.control(auth, 'connection', { action: 'rescan' })).rejects.toThrow('icloud_run_active');
      repository.queueOperation.mockResolvedValue({ outcome: 'not-ready' });
      await expect(sut.control(auth, 'connection', { action: 'retry' })).rejects.toThrow('icloud_sign_in_required');
    });

    it('retries as a new run that records the one it follows', async () => {
      const failed = operation({ status: MediaOperationStatus.Failed });
      repository.latestOperation.mockImplementation((_id, _owner, options) =>
        Promise.resolve(options?.activeOnly ? undefined : failed),
      );
      repository.queueOperation.mockResolvedValue({ outcome: 'created', operation: operation() });
      await sut.control(auth, 'connection', { action: 'retry' });
      expect(repository.queueOperation).toHaveBeenCalledWith('connection', 'owner', {
        trigger: 'retry',
        retryOfId: 'run',
      });
    });

    it('pauses and cancels the unfinished run, and refuses when there is none', async () => {
      await expect(sut.control(auth, 'connection', { action: 'pause' })).rejects.toThrow('icloud_no_active_run');
      await expect(sut.control(auth, 'connection', { action: 'cancel' })).rejects.toThrow('icloud_no_active_run');

      const active = operation({ status: MediaOperationStatus.Queued });
      repository.latestOperation.mockResolvedValue(active);
      operations.requestPause.mockResolvedValue(operation({ status: MediaOperationStatus.Paused }));
      await sut.control(auth, 'connection', { action: 'pause' });
      expect(operations.requestPause).toHaveBeenCalledWith('run', 'owner', [MediaOperationKind.ICloudSync]);

      operations.requestCancel.mockResolvedValue(operation({ status: MediaOperationStatus.Cancelled }));
      await sut.control(auth, 'connection', { action: 'cancel' });
      expect(operations.requestCancel).toHaveBeenCalledWith('run', 'owner');
      expect(repository.endRun).toHaveBeenCalledWith('connection', 'cancelled');
    });

    it('disconnects under the lock first, then cancels the last run there can be', async () => {
      repository.latestOperation.mockResolvedValue(operation({ status: MediaOperationStatus.Rendering }));
      operations.requestCancel.mockResolvedValue(operation({ status: MediaOperationStatus.Cancelling }));
      await sut.disconnect(auth, 'connection');
      expect(repository.disconnect.mock.invocationCallOrder[0]).toBeLessThan(
        operations.requestCancel.mock.invocationCallOrder[0],
      );
      expect(operations.requestCancel).toHaveBeenCalledWith('run', 'owner');
    });

    it('explains why a connection cannot be removed yet and releases only staging copies', async () => {
      const remove = vi.fn();
      (repository as Record<string, unknown>).remove = remove;
      remove.mockResolvedValue('still-connected');
      await expect(sut.remove(auth, 'connection')).rejects.toThrow('icloud_disconnect_first');
      remove.mockResolvedValue('in-flight');
      await expect(sut.remove(auth, 'connection')).rejects.toThrow('icloud_remove_in_flight');
      remove.mockImplementation(async (_id, _owner, cleanup) => {
        await cleanup([resource]);
        return 'removed';
      });
      await sut.remove(auth, 'connection');
      expect(staging.cleanup).toHaveBeenCalledWith(resource);
    });
  });

  describe('sign-in', () => {
    const attempt = { authAttempts: 1, authRetryAt: new Date() };
    beforeEach(() => {
      repository.withSession.mockImplementation(
        async (_id, _owner, callback) => (await callback({ ...connection, ...attempt })).value,
      );
    });

    it('rejects cross-owner and insecure credential submission before calling Apple, and redacts provider errors', async () => {
      const auth = { user: { id: 'owner' }, session: {} } as never;
      const dto = { action: 'login', appleId: 'user@example.test', password: 'private-password' } as const;
      await expect(sut.authenticate(auth, 'connection', dto, false)).rejects.toThrow('icloud_requires_https');
      expect(transport.authenticate).not.toHaveBeenCalled();
      repository.get.mockResolvedValueOnce(undefined);
      await expect(sut.authenticate(auth, 'other-connection', dto, true)).rejects.toThrow();
      expect(transport.authenticate).not.toHaveBeenCalled();
      repository.admitAuth.mockResolvedValue(attempt);
      transport.authenticate.mockRejectedValue(new ICloudTransportError('reauthentication_required'));
      const response = await sut.authenticate(auth, 'connection', dto, true);
      expect(repository.block).toHaveBeenCalledWith(
        'connection',
        'owner',
        'reauthentication-required',
        'reauthentication_required',
        attempt,
      );
      expect(JSON.stringify(response)).not.toContain('private-password');
      expect(repository.queueOperation).not.toHaveBeenCalled();
    });

    it('sends no more sign-ins for an account Apple locked until its owner says it is unlocked', async () => {
      const auth = { user: { id: 'owner' }, session: {} } as never;
      const dto = { action: 'login', appleId: 'user@example.test', password: 'x' } as const;
      repository.admitAuth.mockResolvedValue(attempt);
      transport.authenticate.mockRejectedValue(new ICloudTransportError('account_locked'));
      await sut.authenticate(auth, 'connection', dto, true);
      expect(repository.block).toHaveBeenCalledWith(
        'connection',
        'owner',
        'reauthentication-required',
        'account_locked',
        attempt,
      );

      transport.authenticate.mockClear();
      repository.admitAuth.mockClear();
      const locked = { ...connection, state: 'reauthentication-required', lastError: 'account_locked' };
      expect(connectionStateCode(locked)).toBe('account_locked');
      repository.get.mockResolvedValue(locked);
      await expect(sut.authenticate(auth, 'connection', dto, true)).rejects.toThrow('account_locked');
      await expect(sut.authenticate(auth, 'connection', { action: 'validate' }, true)).rejects.toThrow(
        'account_locked',
      );
      expect(transport.authenticate).not.toHaveBeenCalled();
      expect(repository.admitAuth).not.toHaveBeenCalled();

      await sut.authenticate(auth, 'connection', { ...dto, accountUnlocked: true }, true);
      // the confirmation is ours; the bridge refuses fields it does not know
      expect(transport.authenticate).toHaveBeenCalledExactlyOnceWith(dto, undefined);
    });

    it('queues a run once the account is connected, and not while a code is awaited', async () => {
      const auth = { user: { id: 'owner' }, session: {} } as never;
      repository.admitAuth.mockResolvedValue(attempt);
      transport.authenticate.mockResolvedValue({ state: 'awaiting-2fa', session: {} });
      repository.get.mockResolvedValue({ ...connection, state: 'awaiting-2fa' });
      await sut.authenticate(auth, 'connection', { action: 'login', appleId: 'a@example.test', password: 'x' }, true);
      expect(repository.queueOperation).not.toHaveBeenCalled();

      transport.authenticate.mockResolvedValue({ state: 'connected', session: {} });
      repository.finish.mockImplementation(async (item, status, _error, cleanup) => {
        if (['needs-review', 'preserve-trashed', 'unsupported', 'failed'].includes(status)) await cleanup(item);
      });
      repository.get.mockResolvedValue(connection);
      repository.queueOperation.mockResolvedValue({ outcome: 'created', operation: operation() });
      await sut.authenticate(auth, 'connection', { action: 'two-factor', code: '123456' }, true);
      expect(repository.queueOperation).toHaveBeenCalledWith('connection', 'owner', {
        trigger: 'authenticated',
        retryOfId: null,
      });
    });

    it('starts the listing again after a new sign-in, which may be another Apple Account (FL-1685)', async () => {
      const auth = { user: { id: 'owner' }, session: {} } as never;
      repository.admitAuth.mockResolvedValue(attempt);
      transport.authenticate.mockResolvedValue({ state: 'awaiting-2fa', session: {} });
      repository.get.mockResolvedValue({ ...connection, state: 'awaiting-2fa' });
      await sut.authenticate(auth, 'connection', { action: 'login', appleId: 'b@example.test', password: 'x' }, true);
      expect(repository.forgetListing).toHaveBeenCalledExactlyOnceWith('connection', undefined);

      // the code finishes the same sign-in: nothing more is dropped
      repository.forgetListing.mockClear();
      await sut.authenticate(auth, 'connection', { action: 'two-factor', code: '123456' }, true);
      expect(repository.forgetListing).not.toHaveBeenCalled();
    });

    it('passes the auth action to admitAuth and keeps awaiting-2fa with two_factor_required when a code is rejected', async () => {
      const auth = { user: { id: 'owner' }, session: {} } as never;
      repository.admitAuth.mockResolvedValue(attempt);
      transport.authenticate.mockResolvedValue({ state: 'awaiting-2fa', session: { version: 1 } });
      let savedResult: Record<string, unknown> | undefined;
      repository.withSession.mockImplementationOnce(async (_id, _ownerId, cb) => {
        const result = await cb({ ...connection, state: 'authenticating', ...attempt });
        savedResult = result;
        return result.value;
      });
      repository.get.mockResolvedValue({ ...connection, state: 'awaiting-2fa', lastError: 'two_factor_required' });

      const response = await sut.authenticate(
        auth,
        'connection',
        { action: 'sms-verify', code: '000000', phoneId: 1, mode: 'sms' },
        true,
      );
      expect(repository.admitAuth).toHaveBeenCalledWith('connection', 'owner', 'sms-verify');
      expect(savedResult).toMatchObject({
        state: 'awaiting-2fa',
        fields: expect.objectContaining({ lastError: 'two_factor_required' }),
      });
      expect(response.state).toBe('awaiting-2fa');
      expect(response.lastError).toBe('two_factor_required');
    });
  });

  it('shows a waiting run apart from one retrying after a failure, by the same rule as Activity', () => {
    const retryAt = new Date();
    expect(mapICloudRun(operation({ status: MediaOperationStatus.Queued, retryAt, autoRetries: 0 }))).toMatchObject({
      waiting: true,
      retrying: false,
    });
    expect(mapICloudRun(operation({ status: MediaOperationStatus.Queued, retryAt, autoRetries: 1 }))).toMatchObject({
      waiting: false,
      retrying: true,
    });
  });
});
