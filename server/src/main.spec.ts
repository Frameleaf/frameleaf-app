import { CommandFactory } from 'nest-commander';

vi.mock('src/app.module.js', () => ({ FrameleafAdminModule: vi.fn() }));

// Importing the entrypoint loads the whole application graph, which can take seconds under a busy suite.
it('returns a failing admin exit status when a command rejects (frameleaf-admin)', { timeout: 30_000 }, async () => {
  const argv = process.argv;
  const title = process.title;
  const exitCode = process.exitCode;
  const error = new Error('backfill enqueue failed');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(CommandFactory, 'run').mockImplementation(async (_module, options) => {
    if (options && typeof options === 'object' && 'serviceErrorHandler' in options) {
      await options.serviceErrorHandler?.(error);
    }
  });

  try {
    vi.resetModules();
    process.argv = ['node', 'main.js', 'frameleaf-admin', 'fork-schema', 'start'];
    process.exitCode = undefined;
    await import('src/main.js');

    // Loading the admin module now happens asynchronously after the entrypoint import.
    await vi.waitFor(() => expect(process.exitCode).toBe(1), { timeout: 20_000 });
    expect(log).toHaveBeenCalledWith(error);
    expect(process.title).toBe('frameleaf_admin_cli');
    expect(process.env.FRAMELEAF_LOG_LEVEL).toBe('warn');
  } finally {
    process.argv = argv;
    process.title = title;
    process.exitCode = exitCode;
    vi.unstubAllEnvs();
    delete process.env.FRAMELEAF_LOG_LEVEL;
    vi.restoreAllMocks();
  }
});
