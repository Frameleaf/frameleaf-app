import { Mocked, describe, expect, it, vi } from 'vitest';
import type { ClsService } from 'nestjs-cls';
import type { ConfigRepository } from 'src/repositories/config.repository.js';
import { FrameleafWorker } from 'src/enum.js';
import {
  LoggingRepository as LogRepo,
  MyConsoleLogger as ConsoleLogFormatter,
} from 'src/repositories/logging.repository.js';
import { newConfigRepositoryMock as createConfigMock } from 'test/repositories/config.repository.mock.js';

const buildConsoleLogger = (color: boolean) => {
  const cfg: Mocked<ConfigRepository> = createConfigMock();
  const cls = { getId: vi.fn() } as unknown as Mocked<ClsService>;
  const repo = new LogRepo(cls, cfg);
  repo.setAppName(FrameleafWorker.Api);
  return new ConsoleLogFormatter(cls, { color });
};

describe('LoggingRepository and MyConsoleLogger', () => {
  const formatCases: Array<{ label: string; color: boolean; expected: string }> = [
    {
      label: 'adds ANSI color codes when color is enabled',
      color: true,
      expected: '\u{1B}[33m[Api:context]\u{1B}[39m ',
    },
    { label: 'omits ANSI color codes when color is disabled', color: false, expected: '[Api:context] ' },
  ];

  it.each(formatCases)('formatContext $label', ({ color, expected }) =>
    expect(buildConsoleLogger(color).formatContext('context')).toBe(expected),
  );
});
