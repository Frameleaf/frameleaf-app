import { Command, CommandRunner, InquirerService, Question, QuestionSet } from 'nest-commander';
import { CliService } from 'src/services/cli.service.js';

const configuredMediaRoot = process.env.FRAMELEAF_MEDIA_LOCATION || '';

const locationPromptLabel = (phase: 'previous' | 'new'): string => {
  const defaultSuffix = configuredMediaRoot ? ` [${configuredMediaRoot}]` : '';
  return `Enter the ${phase} value of FRAMELEAF_MEDIA_LOCATION:${defaultSuffix}`;
};

const formatCompletionNote = (targetRoot: string): string =>
  [
    'Matching database file paths were updated successfully! 🎉',
    '',
    `  You may now set FRAMELEAF_MEDIA_LOCATION=${targetRoot} and restart!`,
    '',
    '  (please remember to update applicable volume mounts e.g',
    '    services:',
    '      frameleaf-server:',
    '        ...',
    '        volumes:',
    '          - ${UPLOAD_LOCATION}:/data',
    '        ...',
    '  )',
  ].join('\n');

@Command({
  name: 'change-media-location',
  description: 'Change database file paths to align with a new media location',
})
export class ChangeMediaLocationCommand extends CommandRunner {
  constructor(
    private readonly cli: CliService,
    private readonly inquirer: InquirerService,
  ) {
    super();
  }

  private async printPathSamples(qualifier?: string): Promise<void> {
    const samples = await this.cli.getSampleFilePaths();
    if (samples.length === 0) {
      return;
    }
    const header = `  Examples from the database${qualifier ? ` (${qualifier})` : ''}:`;
    const bullets = samples.map((entry) => `  - ${entry}`);
    console.log(`\n${header}\n${bullets.join('\n')}\n`);
  }

  async run(): Promise<void> {
    try {
      await this.printPathSamples();

      const { oldValue, newValue } = await this.inquirer.ask<{ oldValue: string; newValue: string }>(
        'prompt-media-location',
        {},
      );

      const updated = await this.cli.migrateFilePaths({
        oldValue,
        newValue,
        confirm: async ({ sourceFolder, targetFolder }) => {
          console.log(
            `\n  Previous value: ${oldValue}\n  Current value:  ${newValue}\n\n  Changing  from "${sourceFolder}/*" to "${targetFolder}/*"\n`,
          );
          const { value } = await this.inquirer.ask<{ value: boolean }>('prompt-confirm-move', {});
          return value;
        },
      });

      console.log(`\n  ${updated ? formatCompletionNote(newValue) : 'No rows were updated'}\n`);
      await this.printPathSamples('after');
    } catch (error) {
      console.error(error);
      console.error('Unable to update database file paths.');
      process.exitCode = 1;
    }
  }
}

@QuestionSet({ name: 'prompt-media-location' })
export class PromptMediaLocationQuestions {
  @Question({ message: locationPromptLabel('previous'), name: 'oldValue' })
  oldValue(input: string): string {
    return input || configuredMediaRoot;
  }

  @Question({ message: locationPromptLabel('new'), name: 'newValue' })
  newValue(input: string): string {
    return input || configuredMediaRoot;
  }
}

@QuestionSet({ name: 'prompt-confirm-move' })
export class PromptConfirmMoveQuestions {
  @Question({
    message: 'Do you want to proceed? [Y/n]',
    name: 'value',
  })
  value(input: string): boolean {
    const normalized = (input || 'y').toLowerCase();
    return normalized === 'y' || normalized === 'yes';
  }
}
