import { NestFactory } from '@nestjs/core';
import { isMainThread } from 'node:worker_threads';
import { MicroservicesModule } from 'src/app.module.js';
import { serverVersion } from 'src/constants.js';
import { WebSocketAdapter } from 'src/middleware/websocket.adapter.js';
import { AppRepository } from 'src/repositories/app.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DatabaseService } from 'src/services/database.service.js';
import { lockedKeys } from 'src/utils/locked-key-holder.js';
import { attachLockedKeyIpc } from 'src/utils/locked-key-ipc.js';
import { isStartUpError } from 'src/utils/misc.js';
import { startPrivateLogs, stopPrivateLogs } from 'src/utils/private-log-runtime.js';
import { closeGracefully, onStopRequest } from 'src/utils/shutdown.js';
import { prepareWorkerMetrics } from 'src/utils/worker-metrics.js';

export async function bootstrap(): Promise<void> {
  let triggerStop = (): void => process.exit(0);
  onStopRequest(() => triggerStop());

  const app = await NestFactory.create(MicroservicesModule, { bufferLogs: true });
  const logger = await app.resolve(LoggingRepository);
  const configRepository = app.get(ConfigRepository);
  const jobRepository = app.get(JobRepository);
  const workerMetrics = prepareWorkerMetrics(app, 'microservices');
  const appRepository = app.get(AppRepository);

  appRepository.setCloseFn((graceMs) =>
    closeGracefully({
      stopJobs: (grace) => jobRepository.stopWorkers(grace),
      close: async () => {
        await workerMetrics?.close();
        await app.close();
        await stopPrivateLogs();
      },
      graceMs,
      debug: (message) => logger.debug(message),
    }),
  );
  triggerStop = () => appRepository.stop(0);

  const { environment, host, logRetentionDays, storage } = configRepository.getEnv();

  logger.setContext('Bootstrap');
  app.useLogger(logger);

  try {
    await app.get(DatabaseService).initialize();
    startPrivateLogs('microservices', logRetentionDays, storage.mediaLocation);
    app.useWebSocketAdapter(new WebSocketAdapter(app));
    await (host ? app.listen(0, host) : app.listen(0));
  } catch (error) {
    if (appRepository.isStopping) {
      logger.log(`Stopped during startup: ${error}`);
      return;
    }
    throw error;
  }

  await workerMetrics?.listen().catch((error: NodeJS.ErrnoException) => {
    logger.error(`Unable to start the local job metrics listener: ${error.code ?? error.name}`);
  });

  logger.log(`Frameleaf Microservices is running [v${serverVersion}] [${environment}] - ready`);
}

if (!isMainThread) {
  attachLockedKeyIpc(lockedKeys);
  bootstrap().catch((error) => {
    if (!isStartUpError(error)) {
      console.error(error);
    }
    throw error;
  });
}
