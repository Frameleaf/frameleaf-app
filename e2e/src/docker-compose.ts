import { exec, spawn, type ChildProcess } from 'node:child_process';
import { setTimeout } from 'node:timers';

const SERVER_READY_MARKER = 'Frameleaf Microservices is running';
const STARTUP_TIMEOUT_MS = 60_000;
const TEARDOWN_TIMEOUT_MS = 120_000;
const SIGKILL_DELAY_MS = 10_000;
const FORCE_RETURN_DELAY_MS = 15_000;

const COMPOSE_UP_ARGS = ['compose', 'up', '--build', '--renew-anon-volumes', '--force-recreate', '--remove-orphans'];

const teardownCompose = (): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    exec('docker compose down', { timeout: TEARDOWN_TIMEOUT_MS }, (err) => {
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });

const terminateProcess = (proc: ChildProcess): Promise<void> =>
  new Promise<void>((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      resolve();
      return;
    }

    const killTimer = setTimeout(() => proc.kill('SIGKILL'), SIGKILL_DELAY_MS);
    const abandonTimer = setTimeout(() => resolve(), FORCE_RETURN_DELAY_MS);

    proc.once('close', () => {
      clearTimeout(killTimer);
      clearTimeout(abandonTimer);
      resolve();
    });

    proc.kill();
  });

const awaitReadySignal = async (proc: ChildProcess): Promise<void> => {
  let startupTimer: NodeJS.Timeout | undefined;

  const waitPromise = new Promise<void>((resolve, reject) => {
    startupTimer = setTimeout(() => reject(new Error('Timeout starting e2e environment')), STARTUP_TIMEOUT_MS);

    let carryBuffer = '';
    proc.stdout?.on('data', (chunk: Buffer) => {
      const output = chunk.toString();
      console.log(output);
      const combined = carryBuffer + output;
      if (combined.includes(SERVER_READY_MARKER)) {
        resolve();
      }
      carryBuffer = combined.slice(-SERVER_READY_MARKER.length);
    });

    proc.once('error', reject);
    proc.once('exit', (exitCode, exitSignal) => {
      reject(new Error(`docker compose up exited before the e2e environment was ready (${exitSignal ?? exitCode})`));
    });
  });

  try {
    await waitPromise;
  } finally {
    clearTimeout(startupTimer);
  }
};

const setupComposeEnvironment = async () => {
  const composeProc = spawn('docker', COMPOSE_UP_ARGS, { stdio: 'pipe' });
  composeProc.stderr.on('data', (chunk: Buffer) => {
    console.log(chunk.toString());
  });

  try {
    await awaitReadySignal(composeProc);
  } catch (startupError) {
    await terminateProcess(composeProc);
    try {
      await teardownCompose();
    } catch (teardownError) {
      console.error('docker compose down failed', teardownError);
    }
    throw startupError;
  }

  return teardownCompose;
};

export default setupComposeEnvironment;
