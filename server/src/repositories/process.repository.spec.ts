import { Duplex, Readable, Writable } from 'node:stream';
import { pipeline as runPipeline } from 'node:stream/promises';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { ProcessRepository as ProcRepo } from 'src/repositories/process.repository.js';

const createDiscardSink = () =>
  new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
    final(done) {
      done();
    },
  });

const createPayloadStream = (chunkCount = 64, chunkBytes = 64 * 1024) => {
  const block = Buffer.alloc(chunkBytes, 'x');
  async function* generate() {
    for (let i = 0; i < chunkCount; i++) {
      await new Promise((resolve) => setImmediate(resolve));
      yield block;
    }
  }
  return Readable.from(generate());
};

const unwrapChild = (stream: Duplex) => (stream as unknown as { _process: ChildProcessWithoutNullStreams })._process;

describe('ProcessRepository', () => {
  let repo: ProcRepo;
  let discardSink: Writable;

  beforeAll(() => void (repo = new ProcRepo()));
  beforeEach(() => void (discardSink = createDiscardSink()));

  describe('spawnDuplexStream', () => {
    it('completes cleanly when the spawned command exits with code 0', async () => {
      const stream = repo.spawnDuplexStream('bash', ['-c', 'exit 0']);
      await runPipeline(stream, discardSink);
    });

    it('rejects with stderr output when the spawned command exits non-zero', async () => {
      const stream = repo.spawnDuplexStream('bash', ['-c', 'echo "error message" >&2; exit 1']);
      await expect(runPipeline(stream, discardSink)).rejects.toThrowError(
        'bash non-zero exit code (1)\nerror message\n',
      );
    });

    it('pipes stdin through the child process to stdout', async () => {
      let collected = '';
      const collector = new Writable({
        write(chunk, _encoding, done) {
          collected += chunk;
          done();
        },
        final(done) {
          done();
        },
      });

      const catStream = repo.spawnDuplexStream('cat');
      await runPipeline(Readable.from(['Frameleaf stream payload']), catStream, collector);
      expect(collected).toBe('Frameleaf stream payload');
    });

    it('rejects when the child exits 0 before consuming all stdin (FL-298)', async () => {
      const processClosed = Promise.withResolvers<void>();
      const stdinClosed = Promise.withResolvers<void>();

      async function* delayedInput() {
        yield 'initial chunk';
        await processClosed.promise;
        await stdinClosed.promise;
        yield 'chunk written after process exit';
      }

      const stream = repo.spawnDuplexStream('bash', ['-c', 'exit 0']);
      const child = unwrapChild(stream);
      child.on('close', () => setImmediate(() => processClosed.resolve()));
      child.stdin.on('close', () => setImmediate(() => stdinClosed.resolve()));

      await expect(runPipeline(Readable.from(delayedInput()), stream, discardSink)).rejects.toThrow(
        'bash exited before reading all of its input',
      );
    });

    it('rejects when a compressor exits 0 early after printing option errors to stderr (FL-298)', async () => {
      const stream = repo.spawnDuplexStream('bash', ['-c', 'echo "unrecognized option --rsyncable" >&2; exit 0']);
      await expect(runPipeline(createPayloadStream(), stream, discardSink)).rejects.toThrow(
        /bash exited before reading all of its input\nunrecognized option --rsyncable/,
      );
    });

    it('rejects with signal information when the child is terminated by SIGTERM (FL-298)', async () => {
      const stream = repo.spawnDuplexStream('bash', ['-c', 'echo partial; echo "terminated" >&2; kill -TERM $$']);
      await expect(runPipeline(stream, discardSink)).rejects.toThrow(/bash was stopped by signal SIGTERM\nterminated/);
    });

    it('rejects when the child exits non-zero after closing stdout early (FL-298)', async () => {
      const stream = repo.spawnDuplexStream('bash', ['-c', 'exec >&-; sleep 0.2; echo "late failure" >&2; exit 3']);
      await expect(runPipeline(stream, discardSink)).rejects.toThrow(/bash non-zero exit code \(3\)\nlate failure/);
    });

    it('reports the non-zero exit code rather than truncated input when a failing child stops reading (FL-298)', async () => {
      const stream = repo.spawnDuplexStream('bash', ['-c', 'echo "bad option" >&2; exit 1']);
      await expect(runPipeline(createPayloadStream(), stream, discardSink)).rejects.toThrow(
        /bash non-zero exit code \(1\)\nbad option/,
      );
    });

    it('transfers the entire input payload when the child consumes stdin completely', async () => {
      const block = Buffer.alloc(64 * 1024, 'x');
      let totalBytes = 0;
      const byteCounter = new Writable({
        write(chunk: Buffer, _encoding, done) {
          totalBytes += chunk.length;
          done();
        },
      });

      await runPipeline(
        Readable.from(Array.from({ length: 64 }, () => block)),
        repo.spawnDuplexStream('cat'),
        byteCounter,
      );
      expect(totalBytes).toBe(64 * block.length);
    });

    it('terminates the child process when the duplex stream is destroyed', async () => {
      const stream = repo.spawnDuplexStream('bash', ['-c', 'sleep 60']);
      const child = unwrapChild(stream);

      expect(child.exitCode).toBeNull();

      const waitForExit = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      stream.destroy();
      await waitForExit;

      expect(child.killed).toBe(true);
    });

    it('terminates the child process when downstream pipeline failure tears down the stream', async () => {
      const stream = repo.spawnDuplexStream('yes');
      const child = unwrapChild(stream);
      const brokenSink = new Writable({
        write(_chunk, _encoding, done) {
          done(new Error('sink exploded'));
        },
      });

      const waitForExit = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      await expect(runPipeline(stream, brokenSink)).rejects.toThrow('sink exploded');
      await waitForExit;

      expect(child.killed).toBe(true);
    });
  });
});
