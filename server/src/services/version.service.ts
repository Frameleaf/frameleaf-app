import { Injectable } from '@nestjs/common';
import { DateTime } from 'luxon';
import { randomBytes } from 'node:crypto';
import { SemVer, diff, intersects } from 'semver';
import type { ArgOf } from 'src/repositories/event.repository.js';
import type { IBaseJob, VersionCheckMetadata } from 'src/types.js';
import { serverVersion } from 'src/constants.js';
import { OnEvent, OnJob } from 'src/decorators.js';
import { ReleaseEventV1, ReleaseType, ServerVersionResponseDto } from 'src/dtos/server.dto.js';
import {
  CronJob,
  DatabaseLock,
  FrameleafWorker,
  JobName,
  JobStatus,
  QueueName,
  ReleaseChannel,
  SystemMetadataKey,
  VersionCheckFrequency,
} from 'src/enum.js';
import { BaseService } from 'src/services/base.service.js';
import { handlePromiseError } from 'src/utils/misc.js';
import { ScheduleLock } from 'src/utils/schedule-lock.js';

const MANUAL_THROTTLE_SECONDS = 60;
const FORCED_THROTTLE_SECONDS = 50;
const SCHEDULE_JITTER_SLACK_SECONDS = 5 * 60;
const MAX_ERROR_CAUSE_DEPTH = 4;

const INTERVAL_BY_FREQUENCY: Record<VersionCheckFrequency, number> = {
  [VersionCheckFrequency.Daily]: 24 * 60 * 60,
  [VersionCheckFrequency.Weekly]: 7 * 24 * 60 * 60,
};

/**
 * Compares a release tag against the running server version using `intersects`,
 * which handles release-candidate pre-releases reliably.
 */
export const isNewerRelease = (channel: ReleaseChannel, releaseVersion: string): boolean =>
  intersects(`>${serverVersion}`, releaseVersion, {
    includePrerelease: channel === ReleaseChannel.ReleaseCandidate,
  });

const buildReleasePayload = (channel: ReleaseChannel, metadata: VersionCheckMetadata): ReleaseEventV1 => ({
  isAvailable: isNewerRelease(channel, metadata.releaseVersion),
  checkedAt: metadata.checkedAt,
  serverVersion: ServerVersionResponseDto.fromSemVer(serverVersion),
  releaseVersion: ServerVersionResponseDto.fromSemVer(new SemVer(metadata.releaseVersion)),
  type: diff(serverVersion, metadata.releaseVersion) as ReleaseType,
});

const effectiveScheduleInterval = (frequency: VersionCheckFrequency | undefined): number => {
  const baseSeconds =
    INTERVAL_BY_FREQUENCY[frequency ?? VersionCheckFrequency.Daily] ??
    INTERVAL_BY_FREQUENCY[VersionCheckFrequency.Daily];
  return baseSeconds - SCHEDULE_JITTER_SLACK_SECONDS;
};

const isCheckedRecently = (state: VersionCheckMetadata | null | undefined, windowSeconds: number): boolean => {
  if (!state?.checkedAt) {
    return false;
  }
  const elapsedSeconds = DateTime.now().diff(DateTime.fromISO(state.checkedAt)).as('seconds');
  return elapsedSeconds < windowSeconds;
};

const formatErrorChain = (error: unknown): string => {
  const messages: string[] = [];
  let node: unknown = error;
  while (node && messages.length < MAX_ERROR_CAUSE_DEPTH) {
    messages.push(node instanceof Error ? node.message : String(node));
    node = node instanceof Error ? node.cause : undefined;
  }
  return messages.join(' <- ');
};

@Injectable()
export class VersionService extends BaseService {
  private schedule?: ScheduleLock;
  private activeManualCheck?: Promise<VersionCheckMetadata>;

  @OnEvent({ name: 'AppBootstrap', workers: [FrameleafWorker.Microservices] })
  async onBootstrap(): Promise<void> {
    await this.initializeCheckSchedule();
    await this.recordUpgradeHistory();
  }

  @OnEvent({ name: 'AppShutdown' })
  async onShutdown(): Promise<void> {
    await this.schedule?.stop();
  }

  getVersion(): ServerVersionResponseDto {
    return ServerVersionResponseDto.fromSemVer(serverVersion);
  }

  getVersionHistory() {
    return this.versionRepository.getAll();
  }

  @OnEvent({ name: 'ConfigUpdate' })
  async onConfigUpdate({ oldConfig, newConfig }: ArgOf<'ConfigUpdate'>): Promise<void> {
    if (!oldConfig.newVersionCheck.enabled && newConfig.newVersionCheck.enabled) {
      await this.jobRepository.queue({ name: JobName.VersionCheck, data: { force: true } });
    }
  }

  async handleQueueVersionCheck(): Promise<void> {
    await this.jobRepository.queue({ name: JobName.VersionCheck, data: {} });
  }

  @OnJob({ name: JobName.VersionCheck, queue: QueueName.BackgroundTask })
  async handleVersionCheck(job: IBaseJob = {}): Promise<JobStatus> {
    try {
      if (!this.configRepository.isProduction()) {
        return JobStatus.Skipped;
      }

      this.logger.debug('Running version check');

      const { newVersionCheck } = await this.getConfig({ withCache: true });
      if (!newVersionCheck.enabled) {
        await this.jobRepository.clearRepeatedFailures(JobName.VersionCheck);
        return JobStatus.Skipped;
      }

      const cachedState = await this.systemMetadataRepository.get(SystemMetadataKey.VersionCheckState);
      const minInterval = job.force ? FORCED_THROTTLE_SECONDS : effectiveScheduleInterval(newVersionCheck.frequency);
      if (isCheckedRecently(cachedState, minInterval)) {
        return JobStatus.Skipped;
      }

      await this.fetchAndPersistRelease(newVersionCheck.channel);
      return JobStatus.Success;
    } catch (error: unknown) {
      const stack = error instanceof Error ? error.stack : undefined;
      this.logger.warn(`Unable to run version check: ${formatErrorChain(error)}\n${stack}`);
      return JobStatus.Failed;
    }
  }

  async checkNow(): Promise<ReleaseEventV1> {
    const { newVersionCheck } = await this.getConfig({ withCache: true });
    const cachedState = await this.systemMetadataRepository.get(SystemMetadataKey.VersionCheckState);

    if (cachedState && isCheckedRecently(cachedState, MANUAL_THROTTLE_SECONDS)) {
      return buildReleasePayload(newVersionCheck.channel, cachedState);
    }

    this.activeManualCheck ??= this.fetchAndPersistRelease(newVersionCheck.channel).finally(() => {
      this.activeManualCheck = undefined;
    });

    try {
      const metadata = await this.activeManualCheck;
      return buildReleasePayload(newVersionCheck.channel, metadata);
    } catch (error) {
      this.logger.warn(`Unable to check for updates: ${formatErrorChain(error)}`);
      throw error;
    }
  }

  @OnEvent({ name: 'WebsocketConnect' })
  async onWebsocketConnection({ userId }: ArgOf<'WebsocketConnect'>): Promise<void> {
    this.websocketRepository.clientSend(
      'on_server_version',
      userId,
      ServerVersionResponseDto.fromSemVer(serverVersion),
    );

    const { newVersionCheck } = await this.getConfig({ withCache: true });
    if (!newVersionCheck.enabled) {
      return;
    }

    const metadata = await this.systemMetadataRepository.get(SystemMetadataKey.VersionCheckState);
    if (metadata) {
      this.websocketRepository.clientSend(
        'on_new_release',
        userId,
        buildReleasePayload(newVersionCheck.channel, metadata),
      );
    }
  }

  private async initializeCheckSchedule(): Promise<void> {
    const lock = new ScheduleLock({
      database: this.databaseRepository,
      logger: this.logger,
      lock: DatabaseLock.VersionCheck,
      setUp: () => {
        handlePromiseError(this.handleVersionCheck(), this.logger);

        const minute = Math.floor(Math.random() * 60);
        const cronExpression = `${minute} * * * *`;
        this.logger.debug(`Scheduling version check for cron ${cronExpression}`);
        this.cronRepository.create({
          name: CronJob.VersionCheck,
          expression: cronExpression,
          onTick: () => lock.tick(() => this.handleQueueVersionCheck()),
        });
      },
    });

    this.schedule = lock;
    await lock.start(undefined);
  }

  private async recordUpgradeHistory(): Promise<void> {
    await this.databaseRepository.withLock(DatabaseLock.VersionHistory, async () => {
      const latestRecorded = await this.versionRepository.getLatest();
      const runningVersion = serverVersion.toString();

      if (!latestRecorded) {
        await this.versionRepository.create({ version: runningVersion });
        return;
      }

      if (latestRecorded.version !== runningVersion) {
        this.logger.log(`Adding ${runningVersion} to upgrade history`);
        await this.versionRepository.create({ version: runningVersion });
      }
    });
  }

  private async fetchAndPersistRelease(channel: ReleaseChannel): Promise<VersionCheckMetadata> {
    const prior = await this.systemMetadataRepository.get(SystemMetadataKey.VersionCheckState);
    const rolloutSeed = prior?.rolloutSeed ?? randomBytes(16).toString('hex');
    const latest = await this.serverInfoRepository.getLatestRelease(channel, rolloutSeed);

    const releaseVersion = latest?.version ?? `v${serverVersion.toString()}`;
    const publishedAt = latest?.published_at ?? '';
    const metadata: VersionCheckMetadata = {
      checkedAt: DateTime.utc().toISO(),
      releaseVersion,
      rolloutSeed,
    };

    await this.systemMetadataRepository.set(SystemMetadataKey.VersionCheckState, metadata);

    if (isNewerRelease(channel, releaseVersion)) {
      this.logger.log(`Found ${releaseVersion}, released at ${new Date(publishedAt).toLocaleString()}`);
      this.websocketRepository.clientBroadcast('on_new_release', buildReleasePayload(channel, metadata));
    }

    return metadata;
  }
}
