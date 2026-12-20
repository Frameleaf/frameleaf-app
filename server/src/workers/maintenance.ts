import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { configureExpress } from 'src/app.common.js';
import { MaintenanceModule } from 'src/app.module.js';
import { MaintenanceWorkerService } from 'src/maintenance/maintenance-worker.service.js';
import { AppRepository } from 'src/repositories/app.repository.js';
import { isStartUpError } from 'src/utils/misc.js';
import { stopPrivateLogs } from 'src/utils/private-log-runtime.js';
import { HttpRequestTracker, closeGracefully, onStopRequest } from 'src/utils/shutdown.js';

async function bootstrap(): Promise<void> {
  process.title = 'frameleaf-maintenance';

  // eslint-disable-next-line unicorn/no-process-exit
  let triggerStop = (): void => process.exit(0);
  onStopRequest(() => triggerStop());

  const app = await NestFactory.create<NestExpressApplication>(MaintenanceModule, {
    bufferLogs: true,
    routeConflictPolicy: { duplicate: 'error' },
    routeResolutionStrategy: 'specificity',
  });

  const requestTracker = new HttpRequestTracker(app.getHttpServer());
  const appRepository = app.get(AppRepository);

  appRepository.setCloseFn((graceMs) =>
    closeGracefully({
      http: requestTracker,
      close: async () => {
        await app.close();
        await stopPrivateLogs();
      },
      graceMs,
    }),
  );
  triggerStop = () => appRepository.stop(0);

  await configureExpress(app, { ssr: MaintenanceWorkerService });
}

bootstrap().catch((error) => {
  if (!isStartUpError(error)) {
    console.error(error);
  }
  // eslint-disable-next-line unicorn/no-process-exit
  process.exit(1);
});
