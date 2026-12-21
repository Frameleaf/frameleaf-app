import { Injectable } from '@nestjs/common';
import { fork } from 'node:child_process';
import { dirname, join } from 'node:path';
import { FRAMELEAF_SERVER_START } from 'src/constants.js';

const HEALTH_CHECK_TIMEOUT_MS = 180_000;
const HEALTH_CHECK_HOST = '127.0.0.1';
const HEALTH_CHECK_PORT = '33001';

export const healthCheckEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ...env,
  FRAMELEAF_HOST: HEALTH_CHECK_HOST,
  FRAMELEAF_PORT: HEALTH_CHECK_PORT,
  FRAMELEAF_LOG_LEVEL: 'log',
});

@Injectable()
export class MaintenanceHealthRepository {
  checkApiHealth(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const currentDir = dirname(import.meta.filename);
      const apiWorkerPath = join(currentDir, '..', 'workers', 'api.js');

      const child = fork(apiWorkerPath, [], {
        execArgv: process.execArgv.filter((flag) => !flag.startsWith('--inspect')),
        env: healthCheckEnv(process.env),
        stdio: ['ignore', 'pipe', 'ignore', 'ipc'],
      });

      let trailingBuffer = '';
      let completed = false;

      const settle = (error?: Error) => {
        if (completed) {
          return;
        }
        completed = true;
        clearTimeout(timeoutId);
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };

      const timeoutId = setTimeout(() => {
        settle(new Error('Server health check failed, took too long to start.'));
        child.kill('SIGTERM');
      }, HEALTH_CHECK_TIMEOUT_MS);

      child.stdout?.on('data', (chunk) => {
        if (completed || child.exitCode !== null) {
          return;
        }

        trailingBuffer += String(chunk);
        if (trailingBuffer.includes(FRAMELEAF_SERVER_START)) {
          settle();
          child.kill('SIGTERM');
          return;
        }

        trailingBuffer = trailingBuffer.slice(-(FRAMELEAF_SERVER_START.length - 1));
      });

      child.on('exit', (code, signal) => {
        settle(new Error(`Server health check failed, server exited with ${signal ?? code}`));
      });

      child.on('error', (error) => {
        settle(new Error(`Server health check failed, process threw: ${error}`));
      });
    });
  }
}
