const ADMIN_COMMAND = 'frameleaf-admin';

async function handlePrepareLibraryImport(args: string[]): Promise<void> {
  const [flag, configPath, ...trailing] = args;
  if (flag !== '--config' || !configPath || trailing.length > 0) {
    throw new Error('Invalid preparation arguments');
  }
  const { prepareLibraryImport } = await import('./library-import/prepare-command.js');
  const outcome = await prepareLibraryImport(configPath);
  console.log(JSON.stringify(outcome));
}

async function acquireLibraryImportLock(args: string[]): Promise<boolean> {
  const { loadLibraryImportConfig, parseLibraryImportArguments } = await import('./library-import/command-input.js');
  const { enterImportExecutionLock } = await import('./library-import/execution-lock.js');
  const parsed = parseLibraryImportArguments(args);
  const config = await loadLibraryImportConfig(parsed.configPath);
  return enterImportExecutionLock(config.stateDirectory);
}

async function handleBuddyBackup(args: string[]): Promise<void> {
  const { runBuddyBackupCommand } = await import('./utils/buddy-backup-offline.js');
  await runBuddyBackupCommand(args);
}

/** Frameleaf 1.4.0 process entrypoint dispatching offline admin subcommands and server supervision. */
async function launch(): Promise<void> {
  const [command, subcommand, ...rest] = process.argv.slice(2);

  if (command === ADMIN_COMMAND) {
    switch (subcommand) {
      case 'prepare-library-import': {
        await handlePrepareLibraryImport(rest);
        return;
      }
      case 'import-library': {
        if (!(await acquireLibraryImportLock(rest))) {
          return;
        }
        break;
      }
      case 'buddy-backup': {
        await handleBuddyBackup(rest);
        return;
      }
      default: {
        break;
      }
    }
  } else if (!command) {
    const { loadBuddyBootBinding } = await import('./utils/buddy-boot-binding.js');
    await loadBuddyBootBinding();
  }

  await import('./supervisor.js');
}

void launch().catch(() => {
  console.error('Frameleaf startup configuration could not be validated');
  process.exitCode = 1;
});
