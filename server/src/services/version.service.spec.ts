import { DateTime } from 'luxon';
import { serverVersion } from 'src/constants.js';
import { defaults } from 'src/dtos/config.dto.js';
import { CronJob, JobName, JobStatus, ReleaseChannel, SystemMetadataKey, VersionCheckFrequency } from 'src/enum.js';
import { VersionService as Subject } from 'src/services/version.service.js';
import { SCHEDULE_LOCK_INTERVAL_MS } from 'src/utils/schedule-lock.js';
import { factory as smallFactory } from 'test/small.factory.js';
import { ServiceMocks, newTestService } from 'test/utils.js';

const buildReleasePayload = (version: string) => ({
  version,
  published_at: DateTime.utc().toISO(),
});

const defaultCheckConfig = {
  newVersionCheck: { enabled: true, channel: ReleaseChannel.Stable },
};

vi.mock('node:fs', () => ({ readFileSync: () => JSON.stringify({ version: 'v3.0.0' }) }));
describe('VersionService', suiteBlock_1);
function suiteBlock_1() {
  let service: Subject;
  let deps: ServiceMocks;
  const stubVersionMetadata = (state: unknown, config: unknown = defaultCheckConfig) =>
    deps.systemMetadata.get.mockImplementation((key: SystemMetadataKey) =>
      Promise.resolve((key === SystemMetadataKey.SystemConfig ? config : state) as never),
    );

  const initHarness = () => {
    const harness = newTestService(Subject);
    service = harness.sut;
    deps = harness.mocks;
    deps.cron.create.mockResolvedValue();
    deps.cron.update.mockResolvedValue();
  };
  beforeEach(initHarness);
  it('constructs the service instance', specCase_2);
  function specCase_2() {
    expect(service).toBeDefined();
  }
  describe('bootstrap version history', suiteBlock_3);
  function suiteBlock_3() {
    it('inserts a version history record when none exists yet', specCase_4);
    async function specCase_4() {
      deps.versionHistory.getAll.mockResolvedValue([]);
      deps.versionHistory.getLatest.mockResolvedValue(undefined);
      deps.versionHistory.create.mockResolvedValue(smallFactory.versionHistory());
      await expect(service.onBootstrap()).resolves.toBeUndefined();
      expect(deps.versionHistory.create).toHaveBeenCalledWith({ version: expect.any(String) });
    }

    it('does not trigger a legacy memory migration when upgrading from Frameleaf 1.x', specCase_1);
    async function specCase_1() {
      deps.versionHistory.getLatest.mockResolvedValue({ id: 'version-1', createdAt: new Date(), version: '1.0.0' });
      deps.versionHistory.create.mockResolvedValue(smallFactory.versionHistory());

      await service.onBootstrap();

      expect(deps.versionHistory.create).toHaveBeenCalled();
      expect(deps.job.queue).not.toHaveBeenCalledWith({ name: JobName.MemoryGenerate });
    }

    it('skips writing a duplicate version row when already on current version', specCase_5);
    async function specCase_5() {
      deps.versionHistory.getLatest.mockResolvedValue({ id: 'version-1', createdAt: new Date(), version: '3.0.0' });
      await expect(service.onBootstrap()).resolves.toBeUndefined();

      expect(deps.versionHistory.create).not.toHaveBeenCalled();
    }

    it('registers the version check cron without blocking on the initial lookup', specCase_11);
    async function specCase_11() {
      deps.database.tryLock.mockResolvedValue(true);
      stubVersionMetadata(null);
      deps.serverInfo.getLatestRelease.mockReturnValue(new Promise(() => {}));
      deps.versionHistory.getLatest.mockResolvedValue({ id: 'version-1', createdAt: new Date(), version: '3.0.0' });

      await service.onBootstrap();

      expect(deps.cron.create).toHaveBeenCalledWith(expect.objectContaining({ name: CronJob.VersionCheck }));
    }

    it('acquires the schedule lock on retry, runs only while locked, and clears timers on shutdown', async () => {
      vi.useFakeTimers();
      stubVersionMetadata(null);
      deps.versionHistory.getLatest.mockResolvedValue({ id: 'version-1', createdAt: new Date(), version: '3.0.0' });
      try {
        deps.database.tryLock.mockResolvedValue(false);
        await service.onBootstrap();
        expect(deps.cron.create).not.toHaveBeenCalled();

        deps.database.tryLock.mockResolvedValue(true);
        await vi.advanceTimersByTimeAsync(SCHEDULE_LOCK_INTERVAL_MS);
        expect(deps.cron.create).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ name: CronJob.VersionCheck }),
        );

        const { onTick } = deps.cron.create.mock.calls[0][0];
        deps.database.holdsLock.mockResolvedValue(true);
        deps.job.queue.mockClear();
        onTick();
        await vi.advanceTimersByTimeAsync(0);
        expect(deps.job.queue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: JobName.VersionCheck }));

        deps.database.holdsLock.mockResolvedValue(false);
        deps.database.tryLock.mockResolvedValue(false);
        onTick();
        await vi.advanceTimersByTimeAsync(0);
        expect(deps.job.queue).toHaveBeenCalledTimes(1);

        await service.onShutdown();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('schedules the version check cron job immediately when the lock is acquired', specCase_6);
    async function specCase_6() {
      deps.database.tryLock.mockResolvedValue(true);
      deps.versionHistory.getLatest.mockResolvedValue({ id: 'version-1', createdAt: new Date(), version: '3.0.0' });
      await service.onBootstrap();
      expect(deps.cron.create).toHaveBeenCalledWith(expect.objectContaining({ name: CronJob.VersionCheck }));
    }
  }
  describe('version queries', suiteBlock_7);
  function suiteBlock_7() {
    it('returns the parsed server version components', specCase_8);
    function specCase_8() {
      expect(service.getVersion()).toEqual({ major: 3, minor: 0, patch: 0, prerelease: null });
    }

    it('returns stored version history entries', specCase_9);
    async function specCase_9() {
      const entry = { id: 'upgrade-1', createdAt: new Date(), version: '1.0.0' };
      deps.versionHistory.getAll.mockResolvedValue([entry]);

      await expect(service.getVersionHistory()).resolves.toEqual([entry]);
    }

    it('queues an asynchronous version check job', specCase_3);
    async function specCase_3() {
      await expect(service.handleQueueVersionCheck()).resolves.toBeUndefined();

      expect(deps.job.queue).toHaveBeenCalledWith({ name: JobName.VersionCheck, data: {} });
    }
  }

  describe('handleVersionCheck', suiteBlock_2);
  function suiteBlock_2() {
    it('skips and clears repeated failures when version checks are disabled (FL-2109)', specCase_7);
    async function specCase_7() {
      deps.systemMetadata.get.mockResolvedValue({ newVersionCheck: { enabled: false } });

      await expect(service.handleVersionCheck()).resolves.toEqual(JobStatus.Skipped);
      expect(deps.job.clearRepeatedFailures).toHaveBeenCalledWith(JobName.VersionCheck);
    }

    it('throttles checks run within the last 50 seconds', specCase_10);
    async function specCase_10() {
      stubVersionMetadata({ checkedAt: DateTime.utc().minus({ seconds: 30 }).toISO(), releaseVersion: '1.0.0' });

      await expect(service.handleVersionCheck()).resolves.toEqual(JobStatus.Skipped);
      expect(deps.serverInfo.getLatestRelease).not.toHaveBeenCalled();
    }

    it('allows a forced check once more than 50 seconds have elapsed', specCase_16);
    async function specCase_16() {
      stubVersionMetadata({ checkedAt: DateTime.utc().minus({ seconds: 60 }).toISO(), releaseVersion: '1.0.0' });
      deps.serverInfo.getLatestRelease.mockResolvedValue(buildReleasePayload('v3.0.0'));

      await expect(service.handleVersionCheck({ force: true })).resolves.toEqual(JobStatus.Success);
      expect(deps.serverInfo.getLatestRelease).toHaveBeenCalled();
    }

    describe('check frequency scheduling (FL-71)', () => {
      const makeFreqConfig = (frequency?: VersionCheckFrequency) => ({
        newVersionCheck: { enabled: true, channel: ReleaseChannel.Stable, ...(frequency && { frequency }) },
      });
      const stateCheckedHoursAgo = (hours: number) => ({
        checkedAt: DateTime.utc().minus({ hours }).toISO(),
        releaseVersion: 'v3.0.0',
      });

      beforeEach(() => {
        deps.serverInfo.getLatestRelease.mockResolvedValue(buildReleasePayload('v3.0.0'));
      });

      it('defaults to daily and skips checks within the same day', async () => {
        stubVersionMetadata(stateCheckedHoursAgo(2), makeFreqConfig());

        await expect(service.handleVersionCheck()).resolves.toEqual(JobStatus.Skipped);
        expect(deps.serverInfo.getLatestRelease).not.toHaveBeenCalled();
      });

      it('runs after 24 hours on the daily schedule', async () => {
        stubVersionMetadata(stateCheckedHoursAgo(24), makeFreqConfig(VersionCheckFrequency.Daily));

        await expect(service.handleVersionCheck()).resolves.toEqual(JobStatus.Success);
        expect(deps.serverInfo.getLatestRelease).toHaveBeenCalledWith(ReleaseChannel.Stable, expect.any(String));
      });

      it('tolerates minor clock jitter just under 24 hours without drifting a day', async () => {
        stubVersionMetadata(
          { checkedAt: DateTime.utc().minus({ hours: 24 }).plus({ seconds: 20 }).toISO(), releaseVersion: 'v3.0.0' },
          makeFreqConfig(VersionCheckFrequency.Daily),
        );

        await expect(service.handleVersionCheck()).resolves.toEqual(JobStatus.Success);
      });

      it('skips before 7 days on the weekly schedule', async () => {
        stubVersionMetadata(stateCheckedHoursAgo(6 * 24), makeFreqConfig(VersionCheckFrequency.Weekly));

        await expect(service.handleVersionCheck()).resolves.toEqual(JobStatus.Skipped);
        expect(deps.serverInfo.getLatestRelease).not.toHaveBeenCalled();
      });

      it('runs once 7 days have passed on the weekly schedule', async () => {
        stubVersionMetadata(stateCheckedHoursAgo(7 * 24), makeFreqConfig(VersionCheckFrequency.Weekly));

        await expect(service.handleVersionCheck()).resolves.toEqual(JobStatus.Success);
        expect(deps.serverInfo.getLatestRelease).toHaveBeenCalled();
      });

      it('checks immediately when no prior state is stored', async () => {
        stubVersionMetadata(null, makeFreqConfig(VersionCheckFrequency.Weekly));

        await expect(service.handleVersionCheck()).resolves.toEqual(JobStatus.Success);
      });

      it('bypasses the schedule window when forced', async () => {
        stubVersionMetadata(stateCheckedHoursAgo(2), makeFreqConfig(VersionCheckFrequency.Weekly));

        await expect(service.handleVersionCheck({ force: true })).resolves.toEqual(JobStatus.Success);
      });

      it('skips even forced checks while version checking is disabled', async () => {
        stubVersionMetadata(null, { newVersionCheck: { enabled: false, frequency: VersionCheckFrequency.Daily } });

        await expect(service.handleVersionCheck({ force: true })).resolves.toEqual(JobStatus.Skipped);
        expect(deps.serverInfo.getLatestRelease).not.toHaveBeenCalled();
      });
    });

    it('broadcasts and logs when a newer release is discovered', async () => {
      stubVersionMetadata(null);
      deps.serverInfo.getLatestRelease.mockResolvedValue(buildReleasePayload('v100.0.0'));

      await expect(service.handleVersionCheck()).resolves.toEqual(JobStatus.Success);
      expect(deps.systemMetadata.set).toHaveBeenCalled();
      expect(deps.logger.log).toHaveBeenCalled();
      expect(deps.websocket.clientBroadcast).toHaveBeenCalled();
    });

    it('records check state with a rollout seed without broadcasting when already current', async () => {
      stubVersionMetadata(null);
      deps.serverInfo.getLatestRelease.mockResolvedValue(buildReleasePayload('v3.0.0'));

      await expect(service.handleVersionCheck()).resolves.toEqual(JobStatus.Success);
      expect(deps.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.VersionCheckState, {
        checkedAt: expect.any(String),
        releaseVersion: 'v3.0.0',
        rolloutSeed: expect.stringMatching(/^[a-f0-9]{32}$/),
      });
      expect(deps.websocket.clientBroadcast).not.toHaveBeenCalled();
    });

    it('reuses the existing staged-rollout seed across subsequent checks (FL-142)', async () => {
      stubVersionMetadata({
        checkedAt: DateTime.utc().minus({ days: 2 }).toISO(),
        releaseVersion: 'v3.0.0',
        rolloutSeed: 'seed-1',
      });
      deps.serverInfo.getLatestRelease.mockResolvedValue(buildReleasePayload('v3.0.0'));

      await expect(service.handleVersionCheck()).resolves.toEqual(JobStatus.Success);
      expect(deps.serverInfo.getLatestRelease).toHaveBeenCalledWith(ReleaseChannel.Stable, 'seed-1');
      expect(deps.systemMetadata.set).toHaveBeenCalledWith(
        SystemMetadataKey.VersionCheckState,
        expect.objectContaining({ rolloutSeed: 'seed-1' }),
      );
    });

    it('stores the running version without announcing when no release is offered (FL-142)', async () => {
      stubVersionMetadata(null);
      deps.serverInfo.getLatestRelease.mockResolvedValue(null);

      await expect(service.handleVersionCheck()).resolves.toEqual(JobStatus.Success);
      expect(deps.systemMetadata.set).toHaveBeenCalledWith(
        SystemMetadataKey.VersionCheckState,
        expect.objectContaining({ releaseVersion: `v${serverVersion.toString()}` }),
      );
      expect(deps.websocket.clientBroadcast).not.toHaveBeenCalled();
    });

    it('returns Failed and logs a warning if fetching the release feed throws', async () => {
      stubVersionMetadata(null);
      deps.serverInfo.getLatestRelease.mockRejectedValue(new Error('Version service is down'));

      await expect(service.handleVersionCheck()).resolves.toEqual(JobStatus.Failed);
      expect(deps.systemMetadata.set).not.toHaveBeenCalled();
      expect(deps.websocket.clientBroadcast).not.toHaveBeenCalled();
      expect(deps.logger.warn).toHaveBeenCalled();
    });
  }

  describe('onConfigUpdate', suiteBlock_10);
  function suiteBlock_10() {
    it.each([
      { label: 'queues a forced check when toggled from off to on', before: false, after: true, shouldQueue: true },
      { label: 'does not queue when toggled from on to off', before: true, after: false, shouldQueue: false },
      { label: 'does not queue when already enabled', before: true, after: true, shouldQueue: false },
    ])('$label', async ({ before, after, shouldQueue }) => {
      await service.onConfigUpdate({
        oldConfig: { ...defaults, newVersionCheck: { ...defaults.newVersionCheck, enabled: before } },
        newConfig: { ...defaults, newVersionCheck: { ...defaults.newVersionCheck, enabled: after } },
      });

      if (shouldQueue) {
        expect(deps.job.queue).toHaveBeenCalledWith({ name: JobName.VersionCheck, data: { force: true } });
      } else {
        expect(deps.job.queue).not.toHaveBeenCalled();
      }
    });
  }

  describe('websocket release notifications', suiteBlock_11);
  function suiteBlock_11() {
    const runningVersionDto = { major: 3, minor: 0, patch: 0, prerelease: null };
    it('emits only on_server_version when no cached check state exists', specCase_12);
    async function specCase_12() {
      await service.onWebsocketConnection({ userId: '42' });
      expect(deps.websocket.clientSend).toHaveBeenCalledWith('on_server_version', '42', runningVersionDto);
      expect(deps.websocket.clientSend).toHaveBeenCalledTimes(1);
    }
    it('emits both on_server_version and on_new_release when enabled with stored state', specCase_13);
    async function specCase_13() {
      stubVersionMetadata({ checkedAt: '2024-01-01', releaseVersion: 'v1.42.0' });

      await service.onWebsocketConnection({ userId: '42' });

      expect(deps.websocket.clientSend).toHaveBeenCalledWith('on_server_version', '42', runningVersionDto);
      expect(deps.websocket.clientSend).toHaveBeenCalledWith('on_new_release', '42', expect.any(Object));
    }

    it('omits on_new_release when automatic version checks are disabled', specCase_14);
    async function specCase_14() {
      stubVersionMetadata(
        { checkedAt: '2024-01-01', releaseVersion: 'v1.42.0' },
        { newVersionCheck: { enabled: false } },
      );
      await service.onWebsocketConnection({ userId: '42' });
      expect(deps.websocket.clientSend).toHaveBeenCalledWith('on_server_version', '42', runningVersionDto);
      expect(deps.websocket.clientSend).not.toHaveBeenCalledWith('on_new_release', '42', expect.any(Object));
    }
  }

  describe('checkNow', suiteBlock_12);
  function suiteBlock_12() {
    it('returns cached availability when the last check is less than a minute old', specCase_15);
    async function specCase_15() {
      stubVersionMetadata({ checkedAt: DateTime.utc().minus({ seconds: 20 }).toISO(), releaseVersion: 'v100.0.0' });

      await expect(service.checkNow()).resolves.toEqual(expect.objectContaining({ isAvailable: true }));
      expect(deps.serverInfo.getLatestRelease).not.toHaveBeenCalled();
      expect(deps.systemMetadata.set).not.toHaveBeenCalled();
    }

    it('coalesces concurrent live checks once the cached state is older than a minute', async () => {
      stubVersionMetadata({ checkedAt: DateTime.utc().minus({ seconds: 90 }).toISO(), releaseVersion: 'v3.0.0' });
      deps.serverInfo.getLatestRelease.mockResolvedValue(buildReleasePayload('v3.0.0'));

      await Promise.all([service.checkNow(), service.checkNow()]);

      expect(deps.serverInfo.getLatestRelease).toHaveBeenCalledTimes(1);
    });

    it('logs underlying error causes when live lookup fails', async () => {
      stubVersionMetadata(null);
      deps.serverInfo.getLatestRelease.mockRejectedValue(
        new Error('Failed to fetch latest release', { cause: new Error('Release lookup failed with status 403') }),
      );

      await expect(service.checkNow()).rejects.toThrow();
      expect(deps.logger.warn).toHaveBeenCalledWith(expect.stringContaining('status 403'));
    });

    it('queries the release feed even when automatic checks are off and persists the new version', async () => {
      stubVersionMetadata(null, { newVersionCheck: { enabled: false, channel: ReleaseChannel.Stable } });
      deps.serverInfo.getLatestRelease.mockResolvedValue(buildReleasePayload('v100.0.0'));

      await expect(service.checkNow()).resolves.toEqual(
        expect.objectContaining({
          isAvailable: true,
          releaseVersion: { major: 100, minor: 0, patch: 0, prerelease: null },
          type: 'major',
        }),
      );
      expect(deps.serverInfo.getLatestRelease).toHaveBeenCalledWith(ReleaseChannel.Stable, expect.any(String));
      expect(deps.systemMetadata.set).toHaveBeenCalledWith(SystemMetadataKey.VersionCheckState, {
        checkedAt: expect.any(String),
        releaseVersion: 'v100.0.0',
        rolloutSeed: expect.stringMatching(/^[a-f0-9]{32}$/),
      });
    });

    it('reports isAvailable false when running version matches latest release', async () => {
      stubVersionMetadata(null);
      deps.serverInfo.getLatestRelease.mockResolvedValue(buildReleasePayload('v3.0.0'));

      await expect(service.checkNow()).resolves.toEqual(expect.objectContaining({ isAvailable: false }));
      expect(deps.websocket.clientBroadcast).not.toHaveBeenCalled();
    });

    it('rethrows release feed errors without overwriting stored state', async () => {
      stubVersionMetadata(null);
      deps.serverInfo.getLatestRelease.mockRejectedValue(new Error('Failed to fetch latest release'));

      await expect(service.checkNow()).rejects.toThrow('Failed to fetch latest release');
      expect(deps.systemMetadata.set).not.toHaveBeenCalled();
    });
  }
}
