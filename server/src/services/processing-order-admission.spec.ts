import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MlEndpoint, MlSelection } from 'src/repositories/machine-learning.repository.js';
import type { MlSelectionRequest } from 'src/utils/ml-destination.js';
import type { MlRouteCandidate } from 'src/utils/ml-processing-order.js';
import { MlAdmissionRefusal, MlProcessingSource, MlWorkload, SystemMetadataKey } from 'src/enum.js';
import { queueExecution } from 'src/queue/context.js';
import { QueueExecution } from 'src/queue/types.js';
import { BaseService } from 'src/services/base.service.js';
import { DEFAULT_DESKTOP_AFFINITY_CONFIG, DESKTOP_AFFINITY_METADATA_KEY } from 'src/utils/desktop-gpu-policy.js';
import { MlDestinationRefusedError } from 'src/utils/ml-destination.js';
import { mlDestinationStub, mlProbeStub } from 'test/fixtures/ml-destination.stub.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

/** Any service admits library work the same way (`BaseService.selectRoutedMlDestination`). */
class AdmittingService extends BaseService {
  select(request: Omit<MlSelectionRequest, 'destinationId'>) {
    return this.selectRoutedMlDestination(request);
  }
}

const local = mlDestinationStub.local;
const study = { ...mlDestinationStub.libraryLan, workloads: [MlWorkload.Enrichment, MlWorkload.Ocr] };
const cloud = mlDestinationStub.frameleafCloudConsented;
const rows = new Map([local, study, cloud].map((row) => [row.id, row]));

const candidate = (
  destinationId: string,
  source: MlProcessingSource,
  extra: Partial<MlRouteCandidate> = {},
): MlRouteCandidate => ({ destinationId, source, desktopPool: false, available: true, ...extra });

describe('admission follows the processing order (FL-456)', () => {
  let sut: AdmittingService;
  let mocks: ServiceMocks;
  let context: QueueExecution;
  const down = new Set<string>();

  const run = <T>(work: () => Promise<T>) => queueExecution.run(context, work);

  beforeEach(() => {
    ({ sut, mocks } = newTestService(AdmittingService));
    down.clear();
    mocks.mlDestination.getById.mockImplementation((id) => Promise.resolve(rows.get(id)));
    mocks.machineLearning.probe.mockImplementation((endpoint: MlEndpoint) =>
      Promise.resolve(
        [...down].some((id) => rows.get(id)?.url === endpoint.url) ? mlProbeStub.unreachable : mlProbeStub.healthy,
      ),
    );
    mocks.mlDestination.resolveRoute.mockResolvedValue([
      candidate(local.id, MlProcessingSource.Local),
      candidate(study.id, MlProcessingSource.Desktops),
    ]);
    context = {
      claim: {
        id: 'job',
        token: 'claim',
        name: 'test',
        queue: 'test',
        data: {},
        workerId: 'worker',
        attempt: 1,
        runId: null,
        itemKey: null,
        deadlineMs: 60_000,
        startedAt: new Date(),
        safeToRetry: true,
      },
      signal: new AbortController().signal,
      adoptions: [],
      followups: [],
      buffering: false,
      progress: vi.fn(),
      progressUnits: 0,
    } as QueueExecution;
  });

  it('runs on the first place in the order and keeps the job there', async () => {
    const selection = await run(() => sut.select({ workload: MlWorkload.Enrichment }));
    expect(selection.destinationId).toBe(local.id);
    expect(mocks.job.pinDestination).toHaveBeenCalledWith(MlWorkload.Enrichment, local.id);
    expect(context.dependencyReason).toBeUndefined();
  });

  it('moves on to the next place when the first does not answer, without leaving the job waiting', async () => {
    down.add(local.id);
    const selection = await run(() => sut.select({ workload: MlWorkload.Enrichment }));
    expect(selection.destinationId).toBe(study.id);
    expect(mocks.job.pinDestination).toHaveBeenCalledWith(MlWorkload.Enrichment, study.id);
    expect(context.dependencyReason).toBeUndefined();
  });

  it('waits on the first place when no place can take the job', async () => {
    down.add(local.id);
    down.add(study.id);
    const error = await run(() => sut.select({ workload: MlWorkload.Enrichment })).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(MlDestinationRefusedError);
    expect((error as MlDestinationRefusedError).refusal).toBe(MlAdmissionRefusal.DestinationUnhealthy);
    expect((error as MlDestinationRefusedError).destinationId).toBe(local.id);
    expect(context.dependencyReason).toBe('destination-unavailable');
    expect(mocks.job.pinDestination).not.toHaveBeenCalled();
  });

  describe("when a computer at home isn't answering (approved design, 2026-11-04)", () => {
    const awayFirst = () => {
      mocks.mlDestination.resolveRoute.mockResolvedValue([candidate(study.id, MlProcessingSource.Desktops)]);
      down.add(study.id);
      mocks.user.getList.mockResolvedValue([{ id: 'admin', isAdmin: true, deletedAt: null }] as never);
    };

    it('waits by default, and tells administrators once', async () => {
      awayFirst();
      mocks.systemMetadata.get.mockResolvedValue(null);
      const error = await run(() => sut.select({ workload: MlWorkload.Enrichment })).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(MlDestinationRefusedError);
      expect(context.dependencyReason).toBe('destination-unavailable');
      expect(mocks.notification.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'admin', title: `${study.name} isn’t answering` }),
      );

      // already told in the last hours: no second notice
      mocks.notification.create.mockClear();
      mocks.systemMetadata.get.mockResolvedValue({
        whenUnavailable: 'wait',
        notified: { [study.id]: new Date().toISOString() },
      });
      await run(() => sut.select({ workload: MlWorkload.Enrichment })).catch(() => {});
      expect(mocks.notification.create).not.toHaveBeenCalled();
    });

    it('with Stop, fails the job instead of leaving it waiting', async () => {
      awayFirst();
      mocks.systemMetadata.get.mockResolvedValue({ whenUnavailable: 'stop' });
      const error = await run(() => sut.select({ workload: MlWorkload.Enrichment })).catch((error: unknown) => error);
      expect(error).not.toBeInstanceOf(MlDestinationRefusedError);
      expect((error as Error).message).toContain('isn’t answering');
      expect(context.dependencyReason).toBeUndefined();
    });

    it('leaves this server and Frameleaf Cloud waiting as before', async () => {
      down.add(local.id);
      down.add(study.id);
      mocks.systemMetadata.get.mockResolvedValue({ whenUnavailable: 'stop' });
      const error = await run(() => sut.select({ workload: MlWorkload.Enrichment })).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(MlDestinationRefusedError);
      expect(mocks.notification.create).not.toHaveBeenCalled();
    });
  });

  it('keeps a job on the place it already ran on', async () => {
    mocks.job.pinnedDestination.mockResolvedValue(study.id);
    const selection = await run(() => sut.select({ workload: MlWorkload.Enrichment }));
    expect(selection.destinationId).toBe(study.id);
    expect(mocks.job.pinDestination).toHaveBeenCalledWith(MlWorkload.Enrichment, study.id);
  });

  it('waits on the first place in the order when the stored state says none is available', async () => {
    mocks.mlDestination.resolveRoute.mockResolvedValue([
      candidate(local.id, MlProcessingSource.Local, { available: false }),
      candidate(study.id, MlProcessingSource.Desktops, { available: false }),
    ]);
    down.add(local.id);
    await expect(run(() => sut.select({ workload: MlWorkload.Enrichment }))).rejects.toBeInstanceOf(
      MlDestinationRefusedError,
    );
    expect(mocks.mlDestination.getById).toHaveBeenCalledWith(local.id);
    expect(mocks.mlDestination.getById).not.toHaveBeenCalledWith(study.id);
  });

  it('refuses a workload whose order names nowhere', async () => {
    mocks.mlDestination.resolveRoute.mockResolvedValue([]);
    mocks.mlDestination.getRoute.mockResolvedValue(undefined);
    const error = await run(() => sut.select({ workload: MlWorkload.Enrichment })).catch((error: unknown) => error);
    expect((error as MlDestinationRefusedError).refusal).toBe(MlAdmissionRefusal.WorkloadNotRouted);
  });

  describe('Frameleaf Desktop helpers', () => {
    const order = (first: MlRouteCandidate, second: MlRouteCandidate) =>
      mocks.mlDestination.resolveRoute.mockResolvedValue([first, second]);
    const helpers = candidate(local.id, MlProcessingSource.Desktops, { desktopPool: true });
    const desktopSelection = (selection: MlSelection): MlSelection => ({ ...selection, desktopOcr: vi.fn() });

    it('keep this server for itself when it comes first', async () => {
      order(candidate(local.id, MlProcessingSource.Local), helpers);
      const selection = await run(() => sut.select({ workload: MlWorkload.Ocr }));
      expect(selection.desktopOcr).toBeUndefined();
      expect(mocks.machineLearning.selectBackgroundPool).not.toHaveBeenCalled();
    });

    it('take the job when they come first and one is ready', async () => {
      mocks.machineLearning.selectBackgroundPool.mockImplementation((selection) =>
        Promise.resolve(desktopSelection(selection)),
      );
      order(helpers, candidate(local.id, MlProcessingSource.Local));
      const selection = await run(() => sut.select({ workload: MlWorkload.Ocr, jobId: 'asset' }));
      expect(selection.desktopOcr).toBeDefined();
      expect(mocks.machineLearning.selectBackgroundPool).toHaveBeenCalledWith(expect.anything(), 'asset', true, {});
    });

    describe('on a retry, the job stays inside the order as it is now', () => {
      const none = () =>
        mocks.machineLearning.selectBackgroundPool.mockImplementation((selection) => Promise.resolve(selection));
      beforeEach(() => mocks.job.pinnedDestination.mockResolvedValue(local.id));
      /** The destinations whose own AI was asked whether it can take the job. */
      const probed = () => mocks.machineLearning.probe.mock.calls.map(([endpoint]) => endpoint.url);

      it('waits when desktops are the only place in the order and none is ready', async () => {
        none();
        mocks.mlDestination.resolveRoute.mockResolvedValue([helpers]);
        const error = await run(() => sut.select({ workload: MlWorkload.Ocr, jobId: 'asset' })).catch(
          (error: unknown) => error,
        );
        expect(error).toBeInstanceOf(MlDestinationRefusedError);
        expect((error as MlDestinationRefusedError).refusal).toBe(MlAdmissionRefusal.DestinationUnhealthy);
        expect(context.dependencyReason).toBe('destination-unavailable');
        // the destination the desktops stand in for is not asked to do the work itself
        expect(mocks.machineLearning.probe).not.toHaveBeenCalled();
        expect(mocks.machineLearning.selectBackgroundPool).toHaveBeenCalledWith(expect.anything(), 'asset', true, {});
      });

      it('takes the desktop again when one is ready', async () => {
        mocks.machineLearning.selectBackgroundPool.mockImplementation((selection) =>
          Promise.resolve(desktopSelection(selection)),
        );
        mocks.mlDestination.resolveRoute.mockResolvedValue([helpers]);
        expect((await run(() => sut.select({ workload: MlWorkload.Ocr }))).desktopOcr).toBeDefined();
      });

      it('runs on the destination itself when the order names it too', async () => {
        none();
        order(helpers, candidate(local.id, MlProcessingSource.Local));
        const selection = await run(() => sut.select({ workload: MlWorkload.Ocr }));
        expect(selection.destinationId).toBe(local.id);
        expect(selection.desktopOcr).toBeUndefined();
        expect(mocks.machineLearning.probe).toHaveBeenCalled();
      });

      it('moves on to the next place in the order when no desktop is ready, instead of waiting for one', async () => {
        none();
        order(helpers, candidate(study.id, MlProcessingSource.Desktops));
        const selection = await run(() => sut.select({ workload: MlWorkload.Ocr, jobId: 'asset' }));
        expect(selection.destinationId).toBe(study.id);
        expect(selection.desktopOcr).toBeUndefined();
        expect(context.dependencyReason).toBeUndefined();
        // the desktops were asked first, and the destination they stand in for was never asked itself
        expect(mocks.machineLearning.selectBackgroundPool).toHaveBeenCalledWith(expect.anything(), 'asset', true, {});
        expect(probed()).not.toContain(local.url);
      });

      it('follows the order when the place it ran on has left it', async () => {
        none();
        // this server is no longer in the order at all: neither its AI nor its desktops are asked
        mocks.mlDestination.resolveRoute.mockResolvedValue([candidate(study.id, MlProcessingSource.Desktops)]);
        const selection = await run(() => sut.select({ workload: MlWorkload.Ocr }));
        expect(selection.destinationId).toBe(study.id);
        expect(mocks.machineLearning.selectBackgroundPool).not.toHaveBeenCalled();
        expect(probed()).not.toContain(local.url);
        // and with nothing in the order, it is refused like a first run, not sent back where it was
        mocks.mlDestination.resolveRoute.mockResolvedValue([]);
        mocks.mlDestination.getRoute.mockResolvedValue(undefined);
        const error = await run(() => sut.select({ workload: MlWorkload.Ocr })).catch((error: unknown) => error);
        expect((error as MlDestinationRefusedError).refusal).toBe(MlAdmissionRefusal.WorkloadNotRouted);
      });

      it('leaves the desktops alone when the order no longer sends work to them', async () => {
        mocks.mlDestination.resolveRoute.mockResolvedValue([candidate(local.id, MlProcessingSource.Local)]);
        const selection = await run(() => sut.select({ workload: MlWorkload.Ocr }));
        expect(selection.destinationId).toBe(local.id);
        expect(mocks.machineLearning.selectBackgroundPool).not.toHaveBeenCalled();
      });
    });

    it('waits on the desktops, not on the destination behind them, when they come first and none is ready', async () => {
      mocks.machineLearning.selectBackgroundPool.mockImplementation((selection) => Promise.resolve(selection));
      mocks.mlDestination.resolveRoute.mockResolvedValue([{ ...helpers, available: false }]);
      await expect(run(() => sut.select({ workload: MlWorkload.Ocr }))).rejects.toBeInstanceOf(
        MlDestinationRefusedError,
      );
      expect(mocks.machineLearning.probe).not.toHaveBeenCalled();
      expect(mocks.job.pinDestination).toHaveBeenCalledWith(MlWorkload.Ocr, local.id);
    });

    describe('work held for a Frameleaf Desktop (FL-2379, first-run setup)', () => {
      const none = () =>
        mocks.machineLearning.selectBackgroundPool.mockImplementation((selection) => Promise.resolve(selection));
      const desktopOnly = () =>
        mocks.systemMetadata.get.mockImplementation((key) =>
          Promise.resolve(
            key === (DESKTOP_AFFINITY_METADATA_KEY as SystemMetadataKey)
              ? { ...DEFAULT_DESKTOP_AFFINITY_CONFIG, workloads: { ocr: 'desktop-gpu-only-wait' } }
              : null,
          ),
        );
      const unavailable = (stored: object) => {
        const affinity = mocks.systemMetadata.get.getMockImplementation()!;
        mocks.systemMetadata.get.mockImplementation((key) =>
          key === SystemMetadataKey.MlUnavailableBehaviour ? Promise.resolve(stored as never) : affinity(key),
        );
      };
      beforeEach(() => {
        mocks.user.getList.mockResolvedValue([{ id: 'admin', isAdmin: true, deletedAt: null }] as never);
        mocks.mlDestination.getDesktopCounts.mockResolvedValue({ approved: 0, ready: 0 });
      });

      it('waits when no Desktop has ever signed in, without running on this server or warning anyone', async () => {
        none();
        desktopOnly();
        order(candidate(local.id, MlProcessingSource.Local), { ...helpers, available: false });
        const error = await run(() => sut.select({ workload: MlWorkload.Ocr })).catch((error: unknown) => error);
        expect(error).toBeInstanceOf(MlDestinationRefusedError);
        expect(context.dependencyReason).toBe('destination-unavailable');
        expect(mocks.machineLearning.probe).not.toHaveBeenCalled();
        expect(mocks.notification.create).not.toHaveBeenCalled();
      });

      it('still waits when this server recorded no route for the work', async () => {
        none();
        desktopOnly();
        mocks.mlDestination.resolveRoute.mockResolvedValue([candidate(local.id, MlProcessingSource.Local)]);
        await expect(run(() => sut.select({ workload: MlWorkload.Ocr }))).rejects.toBeInstanceOf(
          MlDestinationRefusedError,
        );
        expect(mocks.machineLearning.probe).not.toHaveBeenCalled();
        expect(context.dependencyReason).toBe('destination-unavailable');
      });

      it('goes to the Desktop once one is ready', async () => {
        mocks.machineLearning.selectBackgroundPool.mockImplementation((selection) =>
          Promise.resolve(desktopSelection(selection)),
        );
        desktopOnly();
        order(candidate(local.id, MlProcessingSource.Local), helpers);
        const selection = await run(() => sut.select({ workload: MlWorkload.Ocr }));
        expect(selection.desktopOcr).toBeDefined();
        expect(mocks.machineLearning.probe).not.toHaveBeenCalled();
      });

      it('still says so when a Desktop that did sign in is away', async () => {
        none();
        desktopOnly();
        mocks.mlDestination.getDesktopCounts.mockResolvedValue({ approved: 1, ready: 0 });
        order(candidate(local.id, MlProcessingSource.Local), { ...helpers, available: false });
        await run(() => sut.select({ workload: MlWorkload.Ocr })).catch(() => {});
        expect(mocks.notification.create).toHaveBeenCalled();
      });

      it('tells nobody while a changed permission has the Desktop signing in again (FL-2543)', async () => {
        none();
        desktopOnly();
        mocks.mlDestination.getDesktopCounts.mockResolvedValue({ approved: 1, ready: 0 });
        unavailable({ whenUnavailable: 'stop' });
        mocks.mlDestination.getDesktopHelpers.mockResolvedValue([
          { id: 'den', name: 'Den', ready: false, sleeping: true, signingIn: true },
        ] as never);
        order(candidate(local.id, MlProcessingSource.Local), { ...helpers, available: false });
        for (const choice of [{}, { ocr: { deviceId: 'den' } }]) {
          mocks.mlDestination.getDesktopChoices.mockResolvedValue(choice as never);
          const error = await run(() => sut.select({ workload: MlWorkload.Ocr })).catch((error: unknown) => error);
          expect(error).toBeInstanceOf(MlDestinationRefusedError);
        }
        expect(mocks.notification.create).not.toHaveBeenCalled();
      });

      it('tells about missing models although it told the computer was away before (FL-2543)', async () => {
        none();
        desktopOnly();
        mocks.mlDestination.getDesktopCounts.mockResolvedValue({ approved: 1, ready: 0 });
        mocks.mlDestination.getDesktopChoices.mockResolvedValue({ ocr: { deviceId: 'den' } } as never);
        unavailable({ whenUnavailable: 'wait', notified: { den: new Date().toISOString() } });
        mocks.mlDestination.getDesktopHelpers.mockResolvedValue([
          { id: 'den', name: 'Den', ready: false, sleeping: false },
        ] as never);
        order(candidate(local.id, MlProcessingSource.Local), { ...helpers, available: false });
        await run(() => sut.select({ workload: MlWorkload.Ocr })).catch(() => {});
        expect(mocks.notification.create).toHaveBeenCalledWith(
          expect.objectContaining({ title: 'Den needs its AI models' }),
        );
      });

      it('says to download the AI models when the chosen Desktop is connected without them (FL-2543)', async () => {
        none();
        desktopOnly();
        mocks.mlDestination.getDesktopCounts.mockResolvedValue({ approved: 1, ready: 0 });
        mocks.mlDestination.getDesktopChoices.mockResolvedValue({ ocr: { deviceId: 'den' } } as never);
        const den = { id: 'den', name: 'Den', ready: false };
        order(candidate(local.id, MlProcessingSource.Local), { ...helpers, available: false });
        for (const [sleeping, title] of [
          [false, 'Den needs its AI models'],
          [true, 'Den isn’t answering'],
        ] as const) {
          mocks.mlDestination.getDesktopHelpers.mockResolvedValue([{ ...den, sleeping }] as never);
          await run(() => sut.select({ workload: MlWorkload.Ocr })).catch(() => {});
          expect(mocks.notification.create).toHaveBeenLastCalledWith(expect.objectContaining({ title }));
        }
      });
    });

    it('hand the job to the next place when none is ready', async () => {
      mocks.machineLearning.selectBackgroundPool.mockImplementation((selection) => Promise.resolve(selection));
      order(helpers, candidate(study.id, MlProcessingSource.Desktops));
      const selection = await run(() => sut.select({ workload: MlWorkload.Ocr }));
      expect(selection.destinationId).toBe(study.id);
      expect(selection.desktopOcr).toBeUndefined();
      expect(context.dependencyReason).toBeUndefined();
    });
  });
});

describe('someone who keeps their photos at home (FL-1484)', () => {
  let sut: AdmittingService;
  let mocks: ServiceMocks;

  beforeEach(() => {
    ({ sut, mocks } = newTestService(AdmittingService));
    mocks.mlDestination.getById.mockImplementation((id) => Promise.resolve(rows.get(id)));
    mocks.mlDestination.getAll.mockResolvedValue([local, study, cloud]);
    mocks.machineLearning.probe.mockResolvedValue(mlProbeStub.healthy);
    mocks.user.getCloudProcessingOptOuts.mockImplementation((ids) =>
      Promise.resolve(new Set((ids ?? []).filter((id) => id === 'emma'))),
    );
  });

  it('skips Frameleaf Cloud in the order and runs at home', async () => {
    mocks.mlDestination.resolveRoute.mockResolvedValue([
      candidate(cloud.id, MlProcessingSource.Cloud),
      candidate(study.id, MlProcessingSource.Desktops),
    ]);
    const selection = await sut.select({ workload: MlWorkload.Enrichment, ownerId: 'emma' });
    expect(selection.destinationId).toBe(study.id);
  });

  it('runs on this server when the order names only Frameleaf Cloud', async () => {
    mocks.mlDestination.resolveRoute.mockResolvedValue([candidate(cloud.id, MlProcessingSource.Cloud)]);
    mocks.mlDestination.getRoute.mockResolvedValue({
      workload: MlWorkload.Enrichment,
      destinationId: cloud.id,
      modelId: null,
      updatedAt: new Date(),
    });
    const selection = await sut.select({ workload: MlWorkload.Enrichment, ownerId: 'emma' });
    expect(selection.destinationId).toBe(local.id);
  });

  it('leaves everyone else on Frameleaf Cloud', async () => {
    mocks.mlDestination.resolveRoute.mockResolvedValue([candidate(cloud.id, MlProcessingSource.Cloud)]);
    mocks.mlDestination.getCloudModelChoice.mockResolvedValue(null);
    // Taylor's photo is tried on Frameleaf Cloud (here it isn't answering), never moved home
    await expect(sut.select({ workload: MlWorkload.Enrichment, ownerId: 'taylor' })).rejects.toMatchObject({
      destinationId: cloud.id,
    });
  });
});
