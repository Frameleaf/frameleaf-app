import { Injectable } from '@nestjs/common';
import { SpawnOptionsWithoutStdio, fork, spawn } from 'node:child_process';
import { Duplex } from 'node:stream';
import { parentPort } from 'node:worker_threads';
import { advanceJobProgress, jobSignal } from 'src/queue/context.js';

const STDERR_TAIL_LIMIT = 65_536;
const FORCE_KILL_DELAY_MS = 10_000;

@Injectable()
export class ProcessRepository {
  spawn = spawn;

  /**
   * Wraps a child process as a Duplex stream (writes feed stdin, reads come from stdout).
   * The stream completes cleanly only when the child exits with status 0 after consuming
   * all provided input; non-zero exits, signals, or truncated input fail the stream with stderr.
   */
  spawnDuplexStream(command: string, args?: readonly string[], options?: SpawnOptionsWithoutStdio): Duplex {
    let closed = false;
    let stdinBroken = false;
    let stdinFinished = false;
    let receivedInput = false;
    let pendingDrain: ((error?: Error | null) => void) | undefined;
    let stderrTail = '';

    const signal = options?.signal ?? jobSignal();
    const child = this.spawn(command, args, { ...options, signal });
    if (child.pid) {
      parentPort?.postMessage({ type: 'queue-child', pid: child.pid, active: true });
    }

    const createIncompleteInputError = () =>
      new Error(`${command} exited before reading all of its input\n${stderrTail}`);

    const flushPendingDrain = (err?: Error | null) => {
      const cb = pendingDrain;
      pendingDrain = undefined;
      child.stdin.off('drain', onStdinDrain);
      cb?.(err);
    };

    const onStdinDrain = () => flushPendingDrain();

    const duplex = new Duplex({
      write(chunk, encoding, callback) {
        receivedInput = true;

        if (closed) {
          callback(createIncompleteInputError());
          return;
        }

        if (stdinBroken) {
          callback();
          return;
        }

        if (child.stdin.write(chunk, encoding)) {
          callback();
        } else {
          pendingDrain = callback;
          child.stdin.once('drain', onStdinDrain);
        }
      },

      read() {
        // Backpressure is managed via stdout pause/resume.
      },

      final(callback) {
        stdinFinished = true;
        if (closed || stdinBroken) {
          callback();
        } else {
          child.stdin.end(callback);
        }
      },

      destroy(error, callback) {
        if (closed) {
          callback(error);
          return;
        }

        // Wait for the child to exit before releasing the stream so no background output leaks.
        const killTimer = setTimeout(() => child.kill('SIGKILL'), FORCE_KILL_DELAY_MS);
        killTimer.unref();
        child.once('close', () => {
          clearTimeout(killTimer);
          callback(error);
        });

        // Keep draining stdout so the 'close' event can fire cleanly.
        child.stdout.resume();
        child.kill('SIGTERM');
      },
    });

    const failStream = (error: Error) => {
      if (!duplex.destroyed) {
        duplex.destroy(error);
      }
    };

    child.stdout.on('data', (chunk) => {
      if (duplex.destroyed) {
        return;
      }
      advanceJobProgress(chunk.byteLength);
      if (!duplex.push(chunk)) {
        child.stdout.pause();
      }
    });

    duplex.on('resume', () => child.stdout.resume());
    duplex.on('pipe', () => {
      receivedInput = true;
    });

    child.on('error', failStream);
    child.stdout.on('error', failStream);
    child.stdin.on('error', (error) => {
      if ((error as { code?: string })?.code === 'EPIPE') {
        stdinBroken = true;
        flushPendingDrain();
      } else {
        failStream(error);
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-STDERR_TAIL_LIMIT);
    });

    child.on('close', (code, exitSignal) => {
      closed = true;
      if (child.pid) {
        parentPort?.postMessage({ type: 'queue-child', pid: child.pid, active: false });
      }
      console.info(`${command} exited (${code ?? exitSignal})`);

      const waitingWrite = pendingDrain;
      pendingDrain = undefined;
      child.stdin.off('drain', onStdinDrain);

      const unreadInput = stdinBroken || waitingWrite !== undefined || (receivedInput && !stdinFinished);

      let exitError: Error | undefined;
      if (exitSignal) {
        exitError = new Error(`${command} was stopped by signal ${exitSignal}\n${stderrTail}`);
      } else if (code !== 0) {
        exitError = new Error(`${command} non-zero exit code (${code})\n${stderrTail}`);
      } else if (unreadInput) {
        exitError = createIncompleteInputError();
      }

      if (exitError) {
        waitingWrite?.(exitError);
        failStream(exitError);
      } else {
        waitingWrite?.();
        duplex.push(null);
      }
    });

    return Object.assign(duplex, { _process: child });
  }

  fork(...args: Parameters<typeof fork>): ReturnType<typeof fork> {
    return fork(...args);
  }
}
