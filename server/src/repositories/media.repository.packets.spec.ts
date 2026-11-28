import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { OperationDeadlineError, withOperationExecution } from 'src/utils/operation-execution.js';

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: vi.fn(),
}));

it.each(['', '\n'])('enforces the packet limit with trailing newline %j', async (ending) => {
  const probe = (records: string) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: vi.fn(),
    });
    vi.mocked(spawn).mockReturnValueOnce(child as never);
    const result = new MediaRepository({ setContext: vi.fn() } as never).probePackets('fixture.mp4', 0, {
      maxPackets: 1,
    });
    child.stdout.write(records);
    child.emit('close', 0);
    return result;
  };
  await expect(probe(`0,1,K_${ending}`)).resolves.toMatchObject({ packetCount: 1, totalDuration: 1 });
  await expect(probe(`0,1,K_\n1,1,__${ending}`)).rejects.toThrow('Media packet probe exceeds its resource limit');
});

it('preserves inherited operation cancellation before starting a packet probe', async () => {
  vi.mocked(spawn).mockClear();
  await expect(
    withOperationExecution({ renew: () => Promise.resolve(true), leaseMs: 60_000, deadlineMs: 1 }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new MediaRepository({ setContext: vi.fn() } as never).probePackets('must-not-start', 0);
    }),
  ).rejects.toBeInstanceOf(OperationDeadlineError);
  expect(spawn).not.toHaveBeenCalled();
});

it('refuses a pre-cancelled explicit packet signal before starting its child', () => {
  vi.mocked(spawn).mockClear();
  const reason = new Error('cancelled packet scan');
  expect(() =>
    new MediaRepository({ setContext: vi.fn() } as never).probePackets('must-not-start', 0, {
      signal: AbortSignal.abort(reason),
    }),
  ).toThrow(reason);
  expect(spawn).not.toHaveBeenCalled();
});

it('FL-1444: lists every kept frame in presentation order when asked, leaving out discarded packets', async () => {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValueOnce(child as never);
  const result = new MediaRepository({ setContext: vi.fn() } as never).probePackets('fixture.mp4', 0, {
    framePts: true,
  });
  // Decode order with a B-frame, and a discarded pre-roll packet.
  child.stdout.write('-2,1,KD\n0,1,K_\n3,1,__\n1,1,__\n2,1,__\n');
  child.emit('close', 0);
  await expect(result).resolves.toMatchObject({ framePts: [0, 1, 2, 3], keyframePts: [-2, 0] });
});
