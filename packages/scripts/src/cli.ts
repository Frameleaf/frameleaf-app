import { Command, Option } from 'commander';
import { handleRelease } from './commands/release';
import { RELEASE_TYPES, ReleaseError, ReleaseInputError, type ReleaseType } from './types';

function executeReleaseCommand(program: Command, type: ReleaseType): void {
  try {
    console.log(handleRelease({ type }));
  } catch (error) {
    if (error instanceof ReleaseInputError) {
      console.log(program.usage());
      process.exit(1);
    }

    if (error instanceof ReleaseError) {
      console.log(
        `Invalid pump: ${type}. Pumping from ${error.version} to ${error.newVersion} is not allowed.`,
      );
      process.exit(1);
    }

    throw error;
  }
}

export function cli(argv: string[]) {
  const program = new Command()
    .name('pnpm cli')
    .description('Scripts for managing the Frameleaf repository and releases')
    .version('1.4.0');

  const releaseTypeOption = new Option('-t, --type <type>', 'the type of version pump')
    .choices(RELEASE_TYPES)
    .makeOptionMandatory();

  program
    .command('release')
    .description('Update release versions across workspace manifests and docs')
    .addOption(releaseTypeOption)
    .action(({ type }: { type: ReleaseType }) => executeReleaseCommand(program, type));

  return program.parse(argv);
}
