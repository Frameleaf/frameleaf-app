import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { configureExpress } from 'src/app.common.js';
import { ApiModule } from 'src/app.module.js';
import { AppRepository } from 'src/repositories/app.repository.js';
import { ApiService } from 'src/services/api.service.js';
import { isRetryableStartupError, isStartUpError } from 'src/utils/misc.js';
import { stopPrivateLogs } from 'src/utils/private-log-runtime.js';
import { API_STARTUP_RETRY_EXIT_CODE, HttpRequestTracker, closeGracefully, onStopRequest } from 'src/utils/shutdown.js';
import { prepareWorkerMetrics } from 'src/utils/worker-metrics.js';

async function bootstrap(): Promise<void> {
  process.title = 'frameleaf-api';

  // eslint-disable-next-line unicorn/no-process-exit
  let triggerStop = (): void => process.exit(0);
  onStopRequest(() => triggerStop(), { ipc: process.env.FRAMELEAF_NATIVE_OWNER === '1' });

  const app = await NestFactory.create<NestExpressApplication>(ApiModule, {
    bufferLogs: true,
    routeConflictPolicy: { duplicate: 'error' },
    routeResolutionStrategy: 'specificity',
  });

  const workerMetrics = prepareWorkerMetrics(app, 'api');
  if (workerMetrics) {
    app.use(workerMetrics.middleware);
  }

  const requestTracker = new HttpRequestTracker(app.getHttpServer());
  const appRepository = app.get(AppRepository);

  appRepository.setCloseFn((graceMs) =>
    closeGracefully({
      http: requestTracker,
      close: async () => {
        await workerMetrics?.close();
        await app.close();
        await stopPrivateLogs();
      },
      graceMs,
    }),
  );
  triggerStop = () => appRepository.stop(0);

  await configureExpress(app, { ssr: ApiService });

  await workerMetrics?.listen().catch((error: NodeJS.ErrnoException) => {
    console.error(`Unable to start the local API metrics listener: ${error.code ?? error.name}`);
  });
}

bootstrap().catch((error) => {
  if (!isStartUpError(error)) {
    console.error(error);
  }
  const exitCode = isRetryableStartupError(error) ? API_STARTUP_RETRY_EXIT_CODE : 1;
  // eslint-disable-next-line unicorn/no-process-exit
  process.exit(exitCode);
});
