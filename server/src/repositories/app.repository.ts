import { Injectable } from '@nestjs/common';
import { Server as SocketIO } from 'socket.io';
import { ExitCode } from 'src/enum.js';
import { PostgresSocketTransport } from 'src/middleware/websocket.adapter.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { AppRestartEvent } from 'src/repositories/event.repository.js';
import { tryPromise } from 'src/utils/promise.js';
import { RESTART_BUDGET } from 'src/utils/shutdown.js';

type ShutdownBudget = {
  graceMs: number;
  workerDeadlineMs: number;
};

const RESTART_ACK_TIMEOUT_MS = 5000;

@Injectable()
export class AppRepository {
  private shutdownHook?: (graceMs: number) => Promise<void>;
  private shuttingDown = false;

  get isStopping(): boolean {
    return this.shuttingDown;
  }

  setCloseFn(fn: (graceMs: number) => Promise<void>): void {
    this.shutdownHook = fn;
  }

  exitApp(): void {
    this.stop(ExitCode.AppRestart, RESTART_BUDGET);
  }

  stop(exitCode = 0, budget?: ShutdownBudget): void {
    if (this.shuttingDown) {
      return;
    }
    this.shuttingDown = true;

    const timing = budget ?? new ConfigRepository().getEnv().shutdown;
    const errorExitCode = process.env.FRAMELEAF_NATIVE_OWNER === '1' ? 1 : exitCode;
    let finalCode = exitCode;

    /* eslint-disable unicorn/no-process-exit */
    setTimeout(() => process.exit(errorExitCode), timing.workerDeadlineMs);

    void tryPromise(() => this.shutdownHook?.(timing.graceMs))
      .catch((error) => {
        finalCode = errorExitCode;
        console.error(`Unable to stop gracefully: ${error}`);
      })
      .finally(() => process.exit(finalCode));
    /* eslint-enable unicorn/no-process-exit */
  }

  async sendOneShotAppRestart(state: AppRestartEvent): Promise<void> {
    const socketServer = new SocketIO();
    const transport = new PostgresSocketTransport(new ConfigRepository());

    try {
      await transport.attach(socketServer, false);
      const workerCount = await transport.discoverWorkers(socketServer);

      await socketServer.timeout(RESTART_ACK_TIMEOUT_MS).emitWithAck('AppRestartV1', state);
      const acknowledgements = await socketServer.serverSideEmitWithAck('AppRestart', state);
      const allConfirmed = acknowledgements.length >= workerCount && acknowledgements.every((reply) => reply === 'ok');

      if (!allConfirmed) {
        throw new Error("One or more node(s) returned a missing or non-'ok' response to our restart request!");
      }
    } finally {
      try {
        await socketServer.sockets.adapter.close();
      } finally {
        await transport.close();
      }
    }
  }
}
