import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cli } from './cli';

const invokeCli = (args: string[]) => cli(['node', 'pnpm cli', ...args]);

describe('cli', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code})`);
    });
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('release', () => {
    const invalidInvocations: Array<[string[], string]> = [
      [[], '--type is required'],
      [['--type'], '--type requires a value'],
      [['--type', 'invalid'], 'invalid is not an allowed choice'],
      [['--type', 'major'], 'major is invalid'],
    ];

    it.each(invalidInvocations)('rejects %j (%s)', (args) => {
      expect(() => invokeCli(['release', ...args])).toThrow();
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });
});
